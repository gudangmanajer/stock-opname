/** Uji ketahanan storage: quota penuh, JSON rusak, dan backup otomatis. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const jsonStore = await import('../src/core/jsonStore.js');
const stateMod = await import('../src/core/state.js');

function makeStore(quotaBytes = Infinity) {
  const map = new Map();
  return {
    map,
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) {
      const s = String(v);
      let total = s.length;
      for (const [key, val] of map) if (key !== k) total += val.length;
      if (total > quotaBytes) throw Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' });
      map.set(k, s);
    },
    removeItem(k) { map.delete(k); },
  };
}

function useStore(store) {
  globalThis.localStorage = store;
  globalThis.window = globalThis.window || {};
  globalThis.window.localStorage = store;
}

test('jsonStore: readJson mengembalikan fallback saat JSON rusak atau kosong', () => {
  const store = makeStore();
  useStore(store);
  store.setItem('k1', '{rusak');
  assert.deepEqual(jsonStore.readJson('k1', { ok: true }), { ok: true });
  assert.equal(jsonStore.readJson('tidak-ada', 7), 7);
  store.setItem('k2', '{"a":1}');
  assert.deepEqual(jsonStore.readJson('k2', null), { a: 1 });
});

test('jsonStore: writeJson tidak melempar saat kuota penuh (tidak meng-crash app)', () => {
  useStore(makeStore(50));
  assert.doesNotThrow(() => jsonStore.writeJson('big', { data: 'x'.repeat(200) }));
});

test('normalizeState: memulihkan state dari bentuk v1/rusak tanpa crash', () => {
  assert.equal((stateMod.normalizeState(null).users || []).length, 0);
  const s1 = stateMod.normalizeState('bukan objek');
  assert.ok(s1 && typeof s1 === 'object', 'state tetap berupa objek');
  assert.equal((s1.warehouses || []).length, 0);
  const raw = {
    warehouses: ['PCL', null, 3, { code: 'pcl', name: 'Gudang Poncol' }],
    users: [{ name: 'A' }],
    sessions: {
      A: { items: [{ name: 'Barang', sysQty: '10', physQty: 8, units: [{ unit: 'Dus', factorToBase: 2 }, { unit: 'Rusak', factorToBase: -1 }] }], auditLogs: ['x', null, { action: 'COUNT' }] },
    },
    auditLogs: ['x', null, 5],
    rolePermissions: { ADMIN: { settings: false }, HACK: { settings: true } },
  };
  const st = stateMod.normalizeState(raw);
  assert.equal(st.warehouses.length, 1);
  assert.equal(st.warehouses[0].code, 'pcl');
  assert.equal(st.users.length, 1);
  assert.equal(st.users[0].name, 'A');
  assert.ok(st.sessions.A, 'sesi dipertahankan');
  const item = st.sessions.A.items[0];
  assert.equal(item.sysQty, 10);
  assert.equal(item.physQty, 8);
  assert.equal(item.units.length, 1, 'faktor <= 0 dibuang');
  assert.equal(st.sessions.A.auditLogs.length, 1);
  assert.equal(st.rolePermissions.ADMIN.settings, true, 'ADMIN tidak bisa kehilangan izin settings lewat data rusak');
  assert.equal(st.rolePermissions.HACK, undefined, 'role tak dikenal dibuang');
});

test('state.js: semua sumber kode tetap tanpa innerHTML/eval & build artefak sinkron', () => {
  const app = readFileSync(join(root, 'app.js'), 'utf8');
  assert.ok(app.length > 100000, 'bundle app.js ada dan berisi');
  assert.ok(!/\beval\s*\(/.test(app), 'tidak ada eval di bundle');
  assert.ok(!/innerHTML\s*=/.test(app), 'tidak ada innerHTML di bundle');
  const sw = readFileSync(join(root, 'sw.js'), 'utf8');
  for (const asset of ['app.js', 'styles.css', 'fonts.css', 'vendor/xlsx.js', 'manifest.webmanifest']) {
    assert.ok(sw.includes(`"${asset}"`), `${asset} ada di precache sw.js`);
  }
});
