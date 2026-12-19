/** Uji infrastruktur: outbox queue (retry, backoff, dead-letter, pause saat sesi habis) + mapper + importer + higiene build. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// localStorage tiruan untuk opQueue
globalThis.window = {
  localStorage: (() => {
    const m = new Map();
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), clear: () => m.clear() };
  })(),
};

const { createOpQueue } = await import('../src/core/opQueue.js');
const { stateFromServer, itemFromServer, logFromServer } = await import('../src/core/mappers.js');
const { parseSpreadsheetFile, mapRowsToItems, setXlsxLoader } = await import('../src/core/importer.js');
const XLSX = await import('xlsx');
setXlsxLoader(async () => (XLSX.default || XLSX));

test('opQueue: enqueue → kirim sukses → kosong; id unik dipakai sebagai op_id', async () => {
  const sent = [];
  const q = createOpQueue({ storageKey: 'test_q1', sendFn: async (op) => { sent.push(op); } });
  const op1 = q.enqueue('count', { p_item_id: 'i1' }, 'u1');
  const op2 = q.enqueue('verify', { p_item_id: 'i2' }, 'u1');
  assert.notEqual(op1.id, op2.id);
  assert.equal(typeof op1.id, 'string');
  assert.ok(op1.id.length >= 32, 'harus UUID');
  assert.equal(q.pendingCount(), 2);
  await q.flush();
  assert.equal(sent.length, 2);
  assert.equal(sent[0].id, op1.id);
  assert.equal(q.pendingCount(), 0);
});

test('opQueue: gagal sementara → operasi tetap di antrean, lalu terkirim saat flush berikutnya', async () => {
  let failNext = true;
  let calls = 0;
  const q = createOpQueue({ storageKey: 'test_q2', sendFn: async () => { calls += 1; if (failNext) { failNext = false; throw new Error('network'); } } });
  q.enqueue('count', {}, 'u1');
  await q.flush();
  assert.equal(q.pendingCount(), 1, 'tidak hilang saat gagal');
  assert.equal(q.pendingOps()[0].attempts, 1);
  await q.flush();
  assert.equal(q.pendingCount(), 0);
  assert.equal(calls, 2);
});

test('opQueue: pause saat sesi kedaluwarsa — antrean ditahan dan flush diabaikan sampai resume', async () => {
  let sent = 0;
  const q = createOpQueue({ storageKey: 'test_q3', sendFn: async () => { sent += 1; const e = new Error('Sesi invalid'); e.pauseQueue = true; throw e; } });
  q.enqueue('count', {}, 'u1');
  await q.flush();
  assert.equal(q.isPaused(), true);
  assert.equal(q.pendingCount(), 1, 'operasi tidak dibuang saat sesi habis');
  await q.flush();
  assert.equal(sent, 1, 'tidak mencoba kirim saat paused');
});

test('opQueue: setelah maxAttempts → dead-letter, tidak memblokir antrean', async () => {
  const q = createOpQueue({ storageKey: 'test_q4', sendFn: async () => { throw new Error('permanen'); }, maxAttempts: 2 });
  q.enqueue('count', {}, 'u1');
  await q.flush();
  await q.flush();
  assert.equal(q.pendingCount(), 0);
  const dead = q.deadLetters();
  assert.equal(dead.length, 1);
  assert.equal(dead[0].lastError, 'permanen');
});

test('mapper: stateFromServer memetakan sesi/item/log + units & blind count (sysQty null)', () => {
  const payload = {
    user: { id: 'u1', name: 'Andi', role: 'COUNTER', warehouseCode: 'PCL', mustChangePin: false, pinHash: 'pbkdf2-sha256$1$x$y' },
    warehouses: [{ code: 'PCL', name: 'Gudang', subWarehouses: [{ id: 's1', name: 'Sub A' }], areas: [{ id: 'a1', code: 'A-01', subWarehouseId: 's1' }] }],
    users: [{ id: 'u1', name: 'Andi', role: 'COUNTER', warehouseCode: 'PCL' }],
    rolePermissions: { COUNTER: { formSo: true } },
    driveUrl: 'https://drive.google.com/x',
    sessions: {
      'PCL-2026-12-19': {
        id: '00000000-0000-4000-8000-000000000001', code: 'PCL-2026-12-19', warehouseCode: 'PCL', status: 'OPEN',
        items: [{ id: 'i1', sku: 'S1', name: 'Barang', sessionCode: 'PCL-2026-12-19', subWarehouse: 'Sub A', area: 'A-01', baseUnit: 'Pcs', units: [{ unit: 'Dus', factorToBase: 12 }], sysQty: null, physQty: 24, inputQty: 2, inputUnit: 'Dus', status: 'COUNTED' }],
        auditLogs: [{ id: 'l1', action: 'COUNT', itemName: 'Barang', detail: '2 dus tersimpan', time: '2026-12-19T01:00:00Z' }],
      },
    },
  };
  const s = stateFromServer(payload);
  assert.equal(s.user.pinHash, 'pbkdf2-sha256$1$x$y');
  assert.equal(s.users[0].pinHash, null);
  const sess = s.sessions['PCL-2026-12-19'];
  assert.equal(sess.code, 'PCL-2026-12-19');
  assert.equal(sess.items[0].sysQty, null);
  assert.equal(sess.items[0].units[0].factorToBase, 12);
  assert.equal(sess.auditLogs[0].isSynced, true);
  const it = itemFromServer({ id: 'i2', status: 'VARIANCE', sysQty: '10', physQty: '9' });
  assert.equal(it.sysQty, 10);
  assert.equal(it.status, 'VARIANCE');
  assert.equal(logFromServer({ action: 'VERIFY', userRole: 'CHECKER', oldQty: '9' }).oldQty, 9);
});

test('importer: modul xlsx dimuat lazy (global XLSX via script vendor/xlsx.js) saat pertama dipakai', async () => {
  setXlsxLoader(null);
  const had = 'XLSX' in globalThis;
  const prevXlsx = globalThis.XLSX;
  globalThis.XLSX = XLSX.default || XLSX;
  try {
    const csv = 'SKU,Nama_Barang,Qty,Satuan\nBRG-9,Pulpen,10,Pcs\n';
    const file = { name: 'x.csv', size: csv.length, arrayBuffer: async () => new TextEncoder().encode(csv).buffer };
    const rows = await parseSpreadsheetFile(file);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].SKU, 'BRG-9');
  } finally {
    if (had) globalThis.XLSX = prevXlsx; else delete globalThis.XLSX;
    setXlsxLoader(async () => (XLSX.default || XLSX));
  }
});

test('importer: file CSV dibaca lewat xlsx lazy import; tipe file ditolak dengan pesan jelas', async () => {
  await assert.rejects(() => parseSpreadsheetFile(null), /belum dipilih/i);
  await assert.rejects(() => parseSpreadsheetFile({ name: 'a.txt', size: 10 }), /Format file/i);
  await assert.rejects(() => parseSpreadsheetFile({ name: 'a.xlsx', size: 11 * 1024 * 1024 }), /maksimal 10 MB/i);

  const csv = 'SKU,Nama_Barang,Qty,Satuan,Area,Sub Gudang,Konversi\nBRG-1,Kertas A4,120,Rim,A-01,Sub A,Dus=5\nBRG-2,Pulpen,240,Pcs,A-02,Sub A,\n';
  const file = { name: 'stock.csv', size: csv.length, arrayBuffer: async () => new TextEncoder().encode(csv).buffer };
  const rows = await parseSpreadsheetFile(file);
  assert.equal(rows.length, 2);
  const { items, errors } = mapRowsToItems(rows);
  assert.equal(errors.length, 0);
  assert.equal(items[0].sku, 'BRG-1');
  assert.equal(items[0].sysQty, 120);
  assert.deepEqual(items[0].units, [{ unit: 'Dus', factorToBase: 5 }]);
  assert.equal(items[1].baseUnit, 'Pcs');
});

test('higiene build: tidak ada ketergantungan CDN eksternal atau API berbahaya di index.html', () => {
  const html = readFileSync(join(root, 'index.html'), 'utf8');
  assert.ok(!/cdn\.tailwindcss\.com|unpkg\.com|cdn\.jsdelivr|fonts\.googleapis|fonts\.gstatic|esm\.sh/.test(html), 'tidak ada CDN eksternal');
  assert.ok(!/http:\/\//.test(html), 'tidak ada http:// (mixed content)');
  assert.ok(!/user-scalable\s*=\s*no|maximum-scale\s*=\s*1(\.0)?\b/.test(html), 'zoom tidak dimatikan (WCAG 1.4.4)');
  assert.ok(!/\son[a-z]+\s*=/i.test(html), 'tidak ada inline event handler on* di HTML (CSP-friendly)');
  assert.ok(!/<script(?![^>]*\ssrc=)[^>]*>[\s\S]*?<\/script>/i.test(html), 'tidak ada inline <script> di HTML');
  assert.ok(html.includes('rel="manifest"'), 'manifest PWA ditautkan');
  assert.ok(html.includes('./app.js'), 'bundle app.js ditautkan');
  assert.ok(!html.includes('so_state'), 'tidak ada referensi tabel JSON lama so_state');
});

test('higiene build: source tidak memakai innerHTML dengan data dinamis, tidak ada PIN plaintext/seed demo', () => {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (name.endsWith('.js')) files.push(full);
    }
  };
  walk(join(root, 'src'));
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    assert.ok(!/\.innerHTML\s*=\s*(?!['"`]\s*['"`])/.test(src), `${f}: hindari innerHTML dengan data dinamis`);
    assert.ok(!/document\.write\(/.test(src), `${f}: jangan pakai document.write`);
    assert.ok(!/eval\(/.test(src), `${f}: jangan pakai eval`);
    assert.ok(!/\bpin\s*:\s*['"]\d{4,6}['"]/.test(src), `${f}: PIN plaintext default tidak boleh ada`);
  }
});

test('higiene build: artefak build ada & service worker tidak meng-cache origin lain', () => {
  for (const f of ['index.html', 'app.js', 'styles.css', 'fonts.css', 'manifest.webmanifest', 'sw.js', 'vendor/xlsx.js', 'icons/icon-192.png', 'icons/icon-512.png']) {
    assert.ok(existsSync(join(root, f)), `artefak ${f} harus ada (jalankan npm run build)`);
  }
  const sw = readFileSync(join(root, 'sw.js'), 'utf8');
  assert.ok(sw.includes("url.origin !== self.location.origin"), 'service worker tidak boleh cache request lintas origin');
  assert.ok(sw.includes("req.method !== 'GET'"), 'hanya GET yang di-cache');
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.display, 'standalone');
  assert.ok(manifest.icons.some((i) => i.purpose === 'maskable'));
  assert.ok(manifest.icons.every((i) => i.src.startsWith('./')), 'path ikon relatif agar bisa di-deploy di sub-path');
});
