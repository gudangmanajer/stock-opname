/** Uji beban ringan: skala domain 5.000 item (bukan pengukuran render browser). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSummary, buildSummaryCsv, buildSummaryHtml } from '../src/core/report.js';
import { buildCsv } from '../src/core/export.js';
import { normalizeState } from '../src/core/state.js';

function bigSession(n = 5000) {
  const items = [];
  for (let i = 0; i < n; i += 1) {
    items.push({
      id: `i-${i}`, sku: `SKU-${i}`, name: `Barang ${i}`,
      subWarehouse: `Sub ${i % 12}`, area: `A-${i % 60}`,
      baseUnit: 'Pcs', units: [], sysQty: 100 + (i % 20),
      physQty: i % 3 === 0 ? null : 90 + (i % 30),
      status: i % 3 === 0 ? 'PENDING' : (i % 7 === 0 ? 'VARIANCE' : 'COUNTED'),
      isFoundItem: false,
    });
  }
  return { code: 'SO-LOAD', warehouseCode: 'JKT', status: 'OPEN', items };
}

test('beban: 5.000 item — normalisasi, rekap, CSV & HTML selesai cepat (< 3 dtk)', () => {
  const session = bigSession(5000);
  const t0 = performance.now();
  const state = normalizeState({ warehouses: [{ code: 'JKT', name: 'Gudang JKT' }], sessions: { 'SO-LOAD': session } });
  const s = state.sessions['SO-LOAD'];
  const summary = buildSummary(s, { includeSystemQty: true });
  const csv = buildSummaryCsv({ session: s, includeSystemQty: true });
  const html = buildSummaryHtml({ session: s, includeSystemQty: true });
  const detail = buildCsv({ session: s, includeSystemQty: true });
  const elapsed = performance.now() - t0;

  assert.equal(s.items.length, 5000);
  assert.equal(summary.totals.items, 5000);
  assert.equal(summary.byArea.length, 60);
  assert.equal(summary.bySub.length, 12);
  assert.ok(csv.length > 0 && csv.includes('TOTAL'));
  assert.ok(html.includes('5000'));
  assert.ok(detail.split('\n').length >= 5000);
  assert.ok(elapsed < 3000, `terlalu lambat: ${Math.round(elapsed)} ms`);
});
