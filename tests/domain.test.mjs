/** Unit test domain murni (tanpa DOM). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseQty } from '../src/core/qty.js';
import { toBaseQty, getUnitOptions, factorForUnit } from '../src/core/units.js';
import { applyCount, applyVerify, statusFromQty, computeVariance } from '../src/core/items.js';
import { validateNewPin, STATUS } from '../src/core/constants.js';
import { sanitizeCsvCell, toCsv, buildCsv, buildJson, safeFileName } from '../src/core/export.js';
import { mapRowsToItems } from '../src/core/importer.js';
import { normalizeState, buildDemoState } from '../src/core/state.js';
import { nextSessionCode, sessionsForWarehouse } from '../src/core/sessions.js';
import { escapeHtml, safeHttpUrl } from '../src/utils/html.js';
import { parseQty as _p } from '../src/core/qty.js';

test('parseQty: validasi ketat (negatif, Infinity, desimal, format Indonesia)', () => {
  assert.deepEqual(parseQty('12'), { ok: true, value: 12 });
  assert.deepEqual(parseQty(' 0 '), { ok: true, value: 0 });
  assert.equal(parseQty('-5').ok, false);
  assert.equal(parseQty('1e309').ok, false);
  assert.equal(parseQty('Infinity').ok, false);
  assert.equal(parseQty('NaN').ok, false);
  assert.equal(parseQty('12.5').ok, false, 'integer unit menolak desimal');
  assert.deepEqual(parseQty('12,5', { allowDecimals: true }), { ok: true, value: 12.5 });
  assert.deepEqual(parseQty('1.250,5', { allowDecimals: true }), { ok: true, value: 1250.5 });
  assert.deepEqual(parseQty('12,50', { allowDecimals: true }), { ok: true, value: 12.5 });
  assert.equal(parseQty('', {}).ok, false);
  assert.equal(parseQty('12,345', { allowDecimals: true }).ok, false, 'maks 2 desimal');
});

test('konversi satuan: 2 Dus x 12 = 24 Pcs terhadap stok sistem 24 → COUNTED', () => {
  const item = { baseUnit: 'Pcs', units: [{ unit: 'Dus', factorToBase: 12 }, { unit: 'Box', factorToBase: 6 }] };
  assert.deepEqual(getUnitOptions(item).map((o) => o.unit), ['Pcs', 'Dus', 'Box']);
  assert.equal(factorForUnit(item, 'dus'), 12);
  assert.equal(factorForUnit(item, 'Rim'), null);
  const conv = toBaseQty(item, 2, 'Dus');
  assert.equal(conv.ok, true);
  assert.equal(conv.baseQty, 24);
  const res = applyCount({ ...item, id: 'i1', name: 'X', sysQty: 24, status: STATUS.PENDING, physQty: null }, { physQty: 2, unit: 'Dus', note: '' }, { canSeeSystemQty: true });
  assert.equal(res.ok, true);
  assert.equal(res.item.physQty, 24);
  assert.equal(res.item.status, STATUS.COUNTED, 'bukan VARIANCE — inilah bug lama yang diperbaiki');
  assert.equal(toBaseQty(item, 1, 'TidakAda').ok, false);
});

test('status & verifikasi: hanya VARIANCE yang bisa diverifikasi, butuh izin, sesi harus OPEN', () => {
  assert.equal(statusFromQty(null, 10), STATUS.PENDING);
  assert.equal(statusFromQty(10, 10), STATUS.COUNTED);
  assert.equal(statusFromQty(9, 10), STATUS.VARIANCE);
  assert.equal(computeVariance({ sysQty: 10, physQty: 7.5 }), -2.5);

  const varianceItem = { id: 'i2', name: 'Y', sysQty: 10, physQty: 8, status: STATUS.VARIANCE, baseUnit: 'Pcs' };
  assert.equal(applyVerify(varianceItem, { canVerify: false }).ok, false);
  assert.equal(applyVerify(varianceItem, { canVerify: true, sessionLocked: true }).ok, false);
  const ok = applyVerify(varianceItem, { canVerify: true, reason: 'rusak 2' });
  assert.equal(ok.ok, true);
  assert.equal(ok.item.status, STATUS.VERIFIED);
  assert.equal(ok.item.verifiedNote, 'rusak 2');
  assert.equal(applyVerify({ ...varianceItem, status: STATUS.COUNTED }, { canVerify: true }).ok, false);
  assert.equal(applyCount(varianceItem, { physQty: 1, unit: 'Pcs' }, { sessionLocked: true }).ok, false);
});

test('validateNewPin: tolak 123456, berulang, berurutan, kurang dari 6 digit', () => {
  assert.equal(validateNewPin('123456').ok, false);
  assert.equal(validateNewPin('654321').ok, false);
  assert.equal(validateNewPin('111111').ok, false);
  assert.equal(validateNewPin('1234').ok, false);
  assert.equal(validateNewPin('abcdef').ok, false);
  assert.equal(validateNewPin('482913').ok, true);
});

test('export CSV: formula injection disanitasi + BOM + blind count tanpa stok sistem', () => {
  assert.equal(sanitizeCsvCell('=HYPERLINK("x")'), '\'=HYPERLINK("x")');
  assert.equal(sanitizeCsvCell('+1'), '\'+1');
  assert.equal(sanitizeCsvCell('@a'), '\'@a');
  assert.equal(sanitizeCsvCell('-2'), '\'-2');
  assert.equal(sanitizeCsvCell('Aman'), 'Aman');
  assert.ok(toCsv([['a"b', 'c,d']]).includes('"a""b","c,d"'));
  assert.ok(!toCsv([['=1+1']]).includes('"=1+1"'));

  const session = {
    code: 'PCL-2026-12-19', warehouseCode: 'PCL', status: 'OPEN',
    items: [{ sku: 'S1', name: '=EVIL()', subWarehouse: 'Sub A', area: 'A-01', baseUnit: 'Pcs', sysQty: 87321, physQty: 44210, status: 'VARIANCE', note: '@cmd', isFoundItem: false }],
  };
  const blind = buildCsv({ session, includeSystemQty: false, generatedBy: 'Counter' });
  assert.ok(!blind.includes('Stok Sistem'), 'kolom stok sistem tidak boleh muncul untuk Counter');
  assert.ok(!/blind count/i.test(blind), 'tidak ada jejak mode blind count di file');
  assert.ok(!blind.includes('87321'), 'angka stok sistem tidak boleh bocor ke CSV Counter');
  assert.ok(blind.includes('44210'), 'qty fisik tetap ada');
  assert.ok(blind.includes("'=EVIL()"), 'nama barang berawalan = disanitasi jadi apostrof');
  assert.ok(blind.includes("'@cmd"));

  const full = buildCsv({ session, includeSystemQty: true, generatedBy: 'Admin' });
  assert.ok(full.includes('Stok Sistem'));
  assert.ok(full.includes('"87321"'));
  assert.ok(full.includes('-43111'), 'kolom selisih dihitung');
  assert.ok(full.includes('Selisih'));

  const jsonBlind = JSON.parse(buildJson({ session, includeSystemQty: false }));
  assert.equal(jsonBlind.items[0].sysQty, undefined);

  assert.equal(safeFileName('SO_PCL/2026 x'), 'SO_PCL_2026_x');
});

test('importer: mapping kolom Excel/CSV + validasi baris', () => {
  const rows = [
    { SKU: 'A1', Nama_Barang: 'Kertas', Qty: '120', Satuan: 'Rim', Area: 'A-01', 'Sub Gudang': 'Sub A', Konversi: 'Dus=5' },
    { sku: 'B2', name: 'Pulpen', sysQty: 24, baseUnit: 'Pcs' },
    { sku: '', name: 'Tanpa SKU' },
    { sku: 'C3', name: 'Qty negatif', sysQty: -1 },
  ];
  const { items, errors } = mapRowsToItems(rows);
  assert.equal(items.length, 2);
  assert.equal(errors.length, 2);
  assert.equal(items[0].sysQty, 120);
  assert.deepEqual(items[0].units, [{ unit: 'Dus', factorToBase: 5 }]);
  assert.equal(items[0].areaCode, 'A-01');
  assert.equal(items[1].barcode, 'B2');
});

test('normalizeState: tahan payload rusak/aneh, tidak ada PIN plaintext, migrasi area-string & sessions map', () => {
  const legacy = {
    warehouses: [{ code: 'PCL', name: 'Gudang', subWarehouses: ['Sub A'], areas: ['A-01'] }],
    users: [{ id: 'u1', name: 'Admin', role: 'ADMIN', warehouseCode: 'PCL', pin: '1234' }],
    sessions: {
      'PCL-2026-12-19': {
        warehouseCode: 'PCL',
        items: [{ id: 'i1', name: 'Barang', sysQty: '120', physQty: '120', status: 'Balance', unit: 'Rim' }],
        auditLogs: [{ time: '2026-12-19 09:00', action: 'INPUT SO', detail: 'x' }],
      },
    },
  };
  const s = normalizeState(legacy);
  assert.equal(s.users[0].pin, undefined, 'field pin plaintext harus hilang');
  assert.equal(s.users[0].pinHash, null);
  assert.equal(s.users[0].role, 'ADMIN');
  assert.equal(s.warehouses[0].areas[0].code, 'A-01');
  assert.equal(s.sessions['PCL-2026-12-19'].items[0].sysQty, 120);
  assert.equal(s.sessions['PCL-2026-12-19'].items[0].baseUnit, 'Rim');

  // Null / sampah
  const broken = normalizeState({ warehouses: null, users: 'x', sessions: { a: null, b: { items: 'x', auditLogs: [null, 1, 'z'] } } });
  assert.equal(broken.sessions.a, undefined);
  assert.deepEqual(broken.sessions.b.items, []);
  assert.deepEqual(broken.sessions.b.auditLogs, [], 'log sampah dibuang, tidak crash');
  assert.deepEqual(broken.warehouses, []);
  assert.deepEqual(broken.users, []);


  const demo = buildDemoState(new Date('2026-12-19T03:00:00Z'));
  assert.ok(Object.keys(demo.sessions).length >= 2);
  assert.equal(demo.sessions['PCL-2026-12-19'].items.find((i) => i.id === 'demo-i1').units[0].factorToBase, 5);
});

test('sesi: kode unik per gudang & daftar sesi terisolasi per gudang', () => {
  const date = new Date('2026-12-19T10:00:00');
  const sessions = { 'PCL-2026-12-19': { code: 'PCL-2026-12-19', warehouseCode: 'PCL', createdAt: '1' }, 'NGY-2026-12-19': { code: 'NGY-2026-12-19', warehouseCode: 'NGY', createdAt: '2' } };
  assert.equal(nextSessionCode(sessions, 'PCL', date), 'PCL-2026-12-19-02');
  assert.equal(nextSessionCode(sessions, 'NGY', date), 'NGY-2026-12-19-02');
  assert.equal(nextSessionCode(sessions, 'JKT', date), 'JKT-2026-12-19');
  assert.equal(sessionsForWarehouse(sessions, 'PCL').length, 1);
  assert.equal(sessionsForWarehouse(sessions, 'PCL')[0].warehouseCode, 'PCL');
});

test('keamanan HTML: escapeHtml & safeHttpUrl (blokir javascript:)', async () => {
  assert.equal(escapeHtml('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
  assert.equal(escapeHtml(`"'&`), '&quot;&#39;&amp;');
  globalThis.window = globalThis.window || { location: { origin: 'https://app.example' } };
  assert.equal(safeHttpUrl(['java', 'script:alert(1)'].join('')), '', 'skema javascript ditolak walau diobfuskasi');
  assert.equal(safeHttpUrl('data:text/html,x'), '');
  assert.equal(safeHttpUrl('https://drive.google.com/x'), 'https://drive.google.com/x');
  assert.equal(safeHttpUrl(''), '');
  void _p;
});
