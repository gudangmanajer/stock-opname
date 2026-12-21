import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSummary, buildSummaryCsv, buildSummaryHtml } from '../src/core/report.js';
import { createRealtime } from '../src/core/realtime.js';
import { storageInfo, hydrate, readJson, writeJson, removeKey } from '../src/core/jsonStore.js';
import { loadApp, qs, qsa, wait } from './check-export.mjs';

function makeSession() {
  return {
    code: 'SO-TEST-01', warehouseCode: 'JKT', status: 'OPEN',
    items: [
      { id: '1', name: 'Kertas', area: 'A1', subWarehouse: 'Gudang 1', status: 'PENDING', physQty: null, sysQty: 10 },
      { id: '2', name: 'Pena', area: 'A2', subWarehouse: 'Gudang 1', status: 'VARIANCE', physQty: 8, sysQty: 10 },
      { id: '3', name: 'Tinta', area: 'B1', subWarehouse: 'Gudang 2', status: 'VERIFIED', physQty: 12, sysQty: 10 },
      { id: '4', name: 'Temuan <script>', area: 'B1', subWarehouse: 'Gudang 2', status: 'COUNTED', physQty: 1, sysQty: 0, isFoundItem: true },
    ],
  };
}

test('report: rekap per area/sub gudang, blind count tanpa angka sistem', () => {
  const session = makeSession();
  const blind = buildSummary(session, { includeSystemQty: false });
  assert.equal(blind.totals.items, 4);
  assert.equal(blind.totals.pending, 1);
  assert.equal(blind.totals.counted, 3);
  assert.equal(blind.totals.variance, 1);
  assert.equal(blind.totals.verified, 1);
  assert.equal(blind.totals.diffAbs, 0, 'tanpa izin sistem, selisih tidak dihitung');
  assert.equal(blind.bySub.length, 2);
  assert.equal(blind.progressPct, 75);

  const csvBlind = buildSummaryCsv({ session, includeSystemQty: false, generatedBy: 'Andi' });
  assert.ok(csvBlind.includes('Sub Gudang'));
  assert.ok(!csvBlind.includes('Selisih Absolut'), 'kolom selisih tidak ada');
  assert.ok(!csvBlind.includes('240'));
  assert.ok(csvBlind.includes('TOTAL'));

  const full = buildSummary(session, { includeSystemQty: true });
  assert.equal(full.totals.diffAbs, 5, '|8-10| + |12-10| + |1-0|');
  assert.equal(full.totals.shortage, 1);
  assert.equal(full.totals.surplus, 2);

  const csvFull = buildSummaryCsv({ session, includeSystemQty: true });
  assert.ok(csvFull.includes('Selisih Absolut'));
  assert.ok(csvFull.includes('Selisih Netto'));
});

test('report: HTML ringkasan aman dari XSS & memuat elemen cetak', () => {
  const session = makeSession();
  const htmlBlind = buildSummaryHtml({ session, includeSystemQty: false, generatedBy: '<b>x</b>', warehouseName: 'Gudang <Utama>' });
  assert.ok(htmlBlind.includes('<!DOCTYPE html>'));
  assert.ok(htmlBlind.includes('@media print'));
  assert.ok(!htmlBlind.includes('<script>'), 'tidak ada tag script mentah di HTML ringkasan');
  assert.ok(htmlBlind.includes('Gudang &lt;Utama&gt;'), 'nama gudang di-escape');
  assert.ok(htmlBlind.includes('&lt;b&gt;x&lt;/b&gt;'), 'nama pembuat di-escape');
  assert.ok(!htmlBlind.includes('Selisih (abs)'), 'blind: tidak ada kolom selisih');

  const htmlFull = buildSummaryHtml({ session, includeSystemQty: true });
  assert.ok(htmlFull.includes('Selisih (abs)'));
});

test('realtime: polling adaptif + backoff + BroadcastChannel lintas-tab', async () => {
  let refreshCount = 0;
  let pingCount = 0;
  const backend = { kind: 'cloud', async refresh() { refreshCount += 1; }, async pingSession() { pingCount += 1; return { valid: true }; } };
  const remote = [];
  const rt = createRealtime({
    backend,
    isVisible: () => true,
    isOnline: () => true,
    isAuthenticated: () => true,
    onRemoteChange: (d) => remote.push(d),
  });
  rt.start();
  await rt.syncNow();
  assert.equal(refreshCount, 1, 'syncNow memanggil refresh');
  assert.equal(pingCount, 1, 'cek sesi ringan dipanggil lebih dulu');
  rt.notifyLocalActivity();
  rt.broadcastChange({ userId: 'u1', sessionCode: 'SO-1' });
  assert.equal(rt.stats().failures, 0);
  assert.ok(rt.stats().running);
  rt.stop();
  assert.equal(rt.isRunning(), false);
  rt.destroy();

  // backoff saat gagal jaringan → failures naik, tetap hidup
  const failing = { kind: 'cloud', async refresh() { throw new Error('offline'); } };
  const statuses = [];
  const rt2 = createRealtime({
    backend: failing, onStatus: (s) => statuses.push(s), isVisible: () => true, isOnline: () => true, isAuthenticated: () => true,
  });
  rt2.start();
  await rt2.syncNow();
  assert.equal(rt2.stats().failures, 1);
  assert.equal(statuses.at(-1).online, false);
  await rt2.syncNow();
  assert.equal(rt2.stats().failures, 2, 'backoff menaikkan kegagalan beruntun');
  rt2.destroy();
});

test('realtime: sesi kedaluwarsa memicu onSessionExpired tanpa refresh', async () => {
  let expired = 0;
  let refreshes = 0;
  const backend = {
    kind: 'cloud',
    async pingSession() { return { valid: false }; },
    async refresh() { refreshes += 1; },
  };
  const rt = createRealtime({ backend, onSessionExpired: () => { expired += 1; } });
  rt.start();
  await rt.syncNow();
  assert.equal(expired, 1);
  assert.equal(refreshes, 0);
  rt.destroy();
});

test('jsonStore: hydrate & storageInfo berjalan tanpa IndexedDB (fallback localStorage)', async () => {
  const info = await storageInfo();
  assert.equal(typeof info.idb, 'boolean');
  assert.equal(typeof info.localItems, 'number');
  assert.equal(typeof info.localBytes, 'number');
  assert.equal(info.idb, false, 'lingkungan uji tanpa IndexedDB');
  await hydrate();
  writeJson('so_test_feature', { a: 1 });
  assert.deepEqual(readJson('so_test_feature', null), { a: 1 });
  removeKey('so_test_feature');
  assert.equal(readJson('so_test_feature', 'missing'), 'missing');
});

async function loginDemo(app, label = 'Admin Demo') {
  const sel = qs(app.document, '#loginUserSelect');
  const opt = Array.from(sel.options).find((o) => o.textContent.includes(label));
  assert.ok(opt, `user ${label} ada di dropdown demo`);
  sel.value = opt.value;
  qs(app.document, '#loginPinInput').value = '482913';
  app.click(qsa(app.document, 'button').find((b) => b.textContent.trim() === 'Masuk'));
  for (let i = 0; i < 40; i += 1) {
    await wait(50);
    if (qs(app.document, '#mainApp').classList.contains('hidden') === false) return;
  }
  assert.fail('login demo tidak selesai');
}

test('UI: tombol mode demo muncul di layar login & mengaktifkan mode demo', async () => {
  const app = await loadApp({ saved: { so_demo_v2: false } });
  await wait(140);
  const demoBtn = qs(app.document, '#btnEnterDemo');
  assert.ok(demoBtn, 'tombol masuk demo tersedia saat belum ada admin & bukan mode demo');
  assert.equal(demoBtn.hidden, false);
  app.click(demoBtn);
  for (let i = 0; i < 40; i += 1) {
    await wait(50);
    if (qs(app.document, '#mainApp').classList.contains('hidden') === false) break;
  }
  assert.equal(qs(app.document, '#authScreen').classList.contains('hidden'), true, 'langsung masuk aplikasi demo');
  assert.equal(qs(app.document, '#mainApp').classList.contains('hidden'), false);
});

test('UI: sheet ekspor punya 4 opsi & rekap CSV/PDF tersedia untuk admin', async () => {
  const app = await loadApp({ demo: true });
  await wait(140);
  await loginDemo(app, 'Admin Demo');
  assert.ok(qs(app.document, '#exportSheetModal'));
  const nav = qs(app.document, '#nav-EXPORT');
  assert.ok(nav, 'menu ekspor ada');
  app.click(nav);
  await wait(60);
  assert.equal(qs(app.document, '#exportSheetModal').hidden, false);
  assert.ok(qs(app.document, '#btnExportCsv'));
  assert.ok(qs(app.document, '#btnExportJson'));
  assert.ok(qs(app.document, '#btnExportSummaryCsv'));
  assert.ok(qs(app.document, '#btnExportSummaryPdf'));
  app.click(qs(app.document, '#btnCloseExport'));
  await wait(40);
  assert.equal(qs(app.document, '#exportSheetModal').hidden, true);
});

test('UI: daftar item demo tampil dengan data-item-id (dasar virtualisasi)', async () => {
  const app = await loadApp({ demo: true });
  await wait(140);
  await loginDemo(app, 'Admin Demo');
  const list = qs(app.document, '#itemListContainer');
  assert.ok(qsa(list, 'button[data-item-id]').length > 0, 'daftar item tampil');
});
