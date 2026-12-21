/**
 * Laporan ringkasan (rekap) stock opname:
 * - Rekap per Area & per Sub Gudang: jumlah item, belum SO, sudah dihitung, selisih, terverifikasi.
 * - Rekap per Sub Gudang (rollup area).
 * - CSV siap Excel (aman formula injection) dan HTML siap cetak/PDF (print via browser → "Save as PDF").
 *
 * Blind count: bila `includeSystemQty` false, kolom selisih/total selisih TIDAK dihitung sama sekali
 * (bukan hanya disembunyikan) sehingga angkanya tidak pernah ada di file.
 */
import { STATUS_LABEL, SESSION_STATUS_LABEL } from './constants.js';
import { formatQty, formatDateTime } from '../utils/format.js';
import { escapeHtml } from '../utils/html.js';
import { toCsv } from './export.js';

function round4(n) {
  return Math.round(Number(n) * 10000) / 10000;
}

function itemMetrics(item, includeSystemQty) {
  const pending = item.status === 'PENDING';
  const counted = !pending;
  const variance = item.status === 'VARIANCE';
  const verified = item.status === 'VERIFIED' || (includeSystemQty && false);
  let diff = null;
  if (includeSystemQty && item.physQty !== null && item.physQty !== undefined && item.sysQty !== null && item.sysQty !== undefined) {
    diff = round4(Number(item.physQty) - Number(item.sysQty));
  }
  return { pending, counted, variance, verified, diff, sysQty: item.sysQty, physQty: item.physQty };
}

function emptyBucket(key) {
  return {
    key,
    items: 0, pending: 0, counted: 0, variance: 0, verified: 0, found: 0,
    diffAbs: 0, diffNet: 0, shortage: 0, surplus: 0,
  };
}

function accumulate(bucket, m) {
  bucket.items += 1;
  if (m.pending) bucket.pending += 1;
  if (m.counted) bucket.counted += 1;
  if (m.variance) bucket.variance += 1;
  if (m.verified) bucket.verified += 1;
  if (m.found) bucket.found += 1;
  if (m.diff !== null && m.diff !== undefined) {
    bucket.diffAbs += Math.abs(m.diff);
    bucket.diffNet += m.diff;
    if (m.diff < 0) bucket.shortage += 1;
    else if (m.diff > 0) bucket.surplus += 1;
  }
}

/**
 * @param {object} session - sesi (dengan items)
 * @param {{includeSystemQty: boolean}} opts
 */
export function buildSummary(session, { includeSystemQty = false } = {}) {
  const items = session?.items || [];
  const byAreaMap = new Map();
  const bySubMap = new Map();
  const totals = emptyBucket('TOTAL');

  for (const item of items) {
    const m = itemMetrics(item, includeSystemQty);
    m.found = Boolean(item.isFoundItem);
    const areaKey = item.area || 'Tanpa Area';
    const subKey = item.subWarehouse || 'Tanpa Sub Gudang';

    if (!byAreaMap.has(areaKey)) byAreaMap.set(areaKey, { ...emptyBucket(areaKey), subWarehouse: subKey, area: areaKey });
    const areaBucket = byAreaMap.get(areaKey);
    accumulate(areaBucket, m);

    if (!bySubMap.has(subKey)) bySubMap.set(subKey, { ...emptyBucket(subKey), subWarehouse: subKey });
    accumulate(bySubMap.get(subKey), m);

    accumulate(totals, m);
  }

  const byArea = [...byAreaMap.values()].sort((a, b) => String(a.subWarehouse).localeCompare(String(b.subWarehouse)) || String(a.area).localeCompare(String(b.area)));
  const bySub = [...bySubMap.values()].sort((a, b) => String(a.subWarehouse).localeCompare(String(b.subWarehouse)));
  const total = items.length;
  const progressPct = total > 0 ? Math.round((totals.counted / total) * 100) : 0;

  return {
    sessionCode: session?.code || '',
    warehouseCode: session?.warehouseCode || '',
    sessionStatus: session?.status || '',
    generatedAt: new Date().toISOString(),
    includeSystemQty: Boolean(includeSystemQty),
    progressPct,
    totals,
    byArea,
    bySub,
  };
}

export function buildSummaryCsv({ session, includeSystemQty = false, generatedBy = '', summary = null } = {}) {
  const s = summary || buildSummary(session, { includeSystemQty });
  const header = ['Sub Gudang', 'Area', 'Jumlah Item', 'Belum SO', 'Sudah Dihitung', 'Varian', 'Terverifikasi', 'Temuan Manual'];
  if (includeSystemQty) header.push('Selisih Absolut', 'Selisih Netto', 'Item Kurang', 'Item Lebih');
  header.push('Progres (%)');

  const rowFor = (b, subLabel, areaLabel) => {
    const row = [subLabel, areaLabel, b.items, b.pending, b.counted, b.variance, b.verified, b.found];
    if (includeSystemQty) row.push(round4(b.diffAbs), round4(b.diffNet), b.shortage, b.surplus);
    const pct = b.items > 0 ? Math.round((b.counted / b.items) * 100) : 0;
    row.push(pct);
    return row;
  };

  const rows = s.byArea.map((b) => rowFor(b, b.subWarehouse, b.area));
  const totalsRow = rowFor(s.totals, 'TOTAL', 'Semua Area');

  const meta = [
    ['Digenerate', formatDateTime(s.generatedAt)],
    ['Oleh', generatedBy || ''],
    ['Sesi', s.sessionCode],
    ['Status Sesi', SESSION_STATUS_LABEL[s.sessionStatus] || s.sessionStatus],
    ['Jumlah Item', String(s.totals.items)],
    ['Progres', `${s.progressPct}%`],
    ...(includeSystemQty ? [['Kolom Selisih', 'Disertakan']] : []),
  ];

  return toCsv([header, ...rows, totalsRow, [], ...meta]);
}

function pct(b) {
  if (!b) return '0%';
  return `${b.items > 0 ? Math.round((b.counted / b.items) * 100) : 0}%`;
}

/**
 * HTML mandiri (self-contained, inline CSS) siap dicetak jadi PDF lewat dialog cetak browser.
 * Semua teks di-escape sehingga aman dari XSS tersimpan.
 */
export function buildSummaryHtml({ session, includeSystemQty = false, generatedBy = '', warehouseName = '', summary = null } = {}) {
  const s = summary || buildSummary(session, { includeSystemQty });
  const e = escapeHtml;
  const t = s.totals;
  const diffCols = includeSystemQty
    ? `<th>Selisih (abs)</th><th>Selisih (netto)</th><th>Kurang</th><th>Lebih</th>`
    : '';
  const diffCells = (b) => (includeSystemQty
    ? `<td class="num">${e(formatQty(round4(b.diffAbs)))}</td><td class="num">${e(formatQty(round4(b.diffNet)))}</td><td class="num">${b.shortage}</td><td class="num">${b.surplus}</td>`
    : '');

  const areaRows = s.byArea.map((b) => `
      <tr>
        <td>${e(b.subWarehouse)}</td>
        <td>${e(b.area)}</td>
        <td class="num">${b.items}</td>
        <td class="num">${b.pending}</td>
        <td class="num">${b.counted}</td>
        <td class="num">${b.variance}</td>
        <td class="num">${b.verified}</td>
        ${diffCells(b)}
        <td class="num">${e(pct(b))}</td>
      </tr>`).join('');

  const subRows = s.bySub.map((b) => `
      <tr>
        <td>${e(b.subWarehouse)}</td>
        <td class="num">${b.items}</td>
        <td class="num">${b.pending}</td>
        <td class="num">${b.counted}</td>
        <td class="num">${b.variance}</td>
        <td class="num">${b.verified}</td>
        ${diffCells(b)}
        <td class="num">${e(pct(b))}</td>
      </tr>`).join('');

  return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8">
<title>Ringkasan Stock Opname ${e(s.sessionCode)}</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; color: #0f172a; margin: 24px; font-size: 12px; }
  h1 { font-size: 18px; margin: 0 0 2px; }
  h2 { font-size: 13px; margin: 20px 0 6px; }
  .muted { color: #64748b; font-size: 11px; }
  .cards { display: flex; flex-wrap: wrap; gap: 8px; margin: 14px 0; }
  .card { border: 1px solid #cbd5e1; border-radius: 8px; padding: 8px 12px; min-width: 110px; }
  .card b { display: block; font-size: 18px; }
  .card span { color: #64748b; font-size: 10px; text-transform: uppercase; letter-spacing: .04em; }
  table { border-collapse: collapse; width: 100%; margin-top: 4px; }
  th, td { border: 1px solid #cbd5e1; padding: 5px 7px; text-align: left; }
  th { background: #f1f5f9; font-size: 10px; text-transform: uppercase; letter-spacing: .03em; }
  td.num, th.num { text-align: right; }
  tfoot td { font-weight: 700; background: #f8fafc; }
  .foot { margin-top: 18px; color: #64748b; font-size: 10px; }
  @media print { body { margin: 10mm; } .noprint { display: none; } }
</style>
</head>
<body>
  <h1>Ringkasan Stock Opname</h1>
  <p class="muted">Sesi ${e(s.sessionCode)} &bull; Gudang ${e(warehouseName || s.warehouseCode)} &bull; Status: ${e(SESSION_STATUS_LABEL[s.sessionStatus] || s.sessionStatus)}</p>

  <div class="cards">
    <div class="card"><span>Total Item</span><b>${t.items}</b></div>
    <div class="card"><span>Belum SO</span><b>${t.pending}</b></div>
    <div class="card"><span>Sudah Dihitung</span><b>${t.counted}</b></div>
    <div class="card"><span>Varian</span><b>${t.variance}</b></div>
    <div class="card"><span>Terverifikasi</span><b>${t.verified}</b></div>
    <div class="card"><span>Progres</span><b>${s.progressPct}%</b></div>
  </div>

  <h2>Rekap per Sub Gudang</h2>
  <table>
    <thead>
      <tr><th>Sub Gudang</th><th class="num">Item</th><th class="num">Belum</th><th class="num">Dihitung</th><th class="num">Varian</th><th class="num">Verif</th>${diffCols}<th class="num">Progres</th></tr>
    </thead>
    <tbody>${subRows || '<tr><td colspan="9">Belum ada item.</td></tr>'}</tbody>
  </table>

  <h2>Rekap per Area</h2>
  <table>
    <thead>
      <tr><th>Sub Gudang</th><th>Area</th><th class="num">Item</th><th class="num">Belum</th><th class="num">Dihitung</th><th class="num">Varian</th><th class="num">Verif</th>${diffCols}<th class="num">Progres</th></tr>
    </thead>
    <tbody>${areaRows || '<tr><td colspan="10">Belum ada item.</td></tr>'}</tbody>
    <tfoot>
      <tr>
        <td>TOTAL</td><td>${e('Semua Area')}</td>
        <td class="num">${t.items}</td><td class="num">${t.pending}</td><td class="num">${t.counted}</td>
        <td class="num">${t.variance}</td><td class="num">${t.verified}</td>${diffCells(t)}
        <td class="num">${e(pct(t))}</td>
      </tr>
    </tfoot>
  </table>

  <p class="foot">
    Dibuat ${e(formatDateTime(s.generatedAt))} oleh ${e(generatedBy || '-')}.
    ${includeSystemQty ? '' : 'Laporan blind count: kolom selisih terhadap stok sistem tidak disertakan.'}
    Status final: ${e(STATUS_LABEL[s.totals.variance ? 'VARIANCE' : 'COUNTED'] || '')}.
  </p>
  <p class="noprint muted">Gunakan menu cetak browser (Ctrl/Cmd+P) lalu pilih &ldquo;Simpan sebagai PDF&rdquo;.</p>
</body>
</html>`;
}
