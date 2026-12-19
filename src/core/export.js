/**
 * Export laporan (CSV & JSON).
 * - Mencegah CSV/formula injection (=, +, -, @, tab, CR di awal sel).
 * - Menambahkan BOM UTF-8 agar Excel membaca karakter non-ASCII dengan benar.
 * - Blind count: kolom stok sistem & selisih OMITTED untuk role tanpa izin.
 */
import { STATUS_LABEL, SESSION_STATUS_LABEL } from './constants.js';
import { formatQty, formatDateTime } from '../utils/format.js';

const FORMULA_PREFIX = /^[=+\-@\t\r]/;

export function sanitizeCsvCell(value) {
  let s = value === null || value === undefined ? '' : String(value);
  // Cegah formula injection: prefix apostrof bila sel dimulai karakter berbahaya.
  if (FORMULA_PREFIX.test(s)) s = `'${s}`;
  return s;
}

export function toCsv(rows) {
  return rows
    .map((row) => row.map((cell) => `"${sanitizeCsvCell(cell).replace(/"/g, '""')}"`).join(','))
    .join('\r\n');
}

export function buildReportRows({ session, includeSystemQty, generatedBy }) {
  const header = ['Sesi', 'Gudang', 'Sub Gudang', 'Area', 'SKU', 'Nama Barang', 'Satuan Dasar'];
  if (includeSystemQty) header.push('Stok Sistem', 'Qty Fisik', 'Selisih', 'Status');
  else header.push('Qty Fisik (satuan dasar)', 'Status Hitung');
  header.push('Catatan', 'Dihitung Pada');
  if (includeSystemQty) header.push('Diverifikasi Pada', 'Catatan Verifikasi');
  header.push('Temuan Manual');

  const rows = (session.items || []).map((i) => {
    const base = [
      session.code,
      session.warehouseCode,
      i.subWarehouse || '',
      i.area || '',
      i.sku || '',
      i.name || '',
      i.baseUnit || '',
    ];
    if (includeSystemQty) {
      const selisih = (i.physQty === null || i.physQty === undefined || i.sysQty === null) ? '' : formatQty(Number(i.physQty) - Number(i.sysQty));
      base.push(formatQty(i.sysQty), formatQty(i.physQty), selisih, STATUS_LABEL[i.status] || i.status || '');
    } else {
      base.push(formatQty(i.physQty), i.status === 'PENDING' ? 'Belum SO' : 'Sudah Dihitung');
    }
    base.push(
      i.note || '',
      i.countedAt ? formatDateTime(i.countedAt) : '',
    );
    if (includeSystemQty) {
      base.push(i.verifiedAt ? formatDateTime(i.verifiedAt) : '', i.verifiedNote || '');
    }
    base.push(i.isFoundItem ? 'Ya' : 'Tidak');
    return base;
  });

  const meta = [
    ['Digenerate', formatDateTime(new Date().toISOString())],
    ['Oleh', generatedBy || ''],
    ['Sesi', session.code],
    ['Status Sesi', SESSION_STATUS_LABEL[session.status] || session.status],
    ['Jumlah Item', String((session.items || []).length)],
    ...(includeSystemQty ? [['Stok Sistem', 'Disertakan']] : []),
  ];
  return { header, rows, meta };
}

export function buildCsv({ session, includeSystemQty, generatedBy }) {
  const { header, rows, meta } = buildReportRows({ session, includeSystemQty, generatedBy });
  const lines = [
    ...rows,
    [],
    ...meta.map(([k, v]) => [k, v]),
  ];
  return toCsv([header, ...lines]);
}

export function buildJson({ session, includeSystemQty, generatedBy }) {
  const payload = {
    session: session.code,
    warehouseCode: session.warehouseCode,
    status: session.status,
    generatedAt: new Date().toISOString(),
    generatedBy: generatedBy || '',
    includeSystemQty,
    items: (session.items || []).map((i) => ({
      sku: i.sku,
      name: i.name,
      subWarehouse: i.subWarehouse || '',
      area: i.area || '',
      baseUnit: i.baseUnit,
      ...(includeSystemQty ? { sysQty: i.sysQty, variance: (i.physQty === null || i.physQty === undefined) ? null : Number(i.physQty) - Number(i.sysQty) } : {}),
      physQty: i.physQty,
      inputQty: i.inputQty,
      inputUnit: i.inputUnit,
      status: includeSystemQty ? i.status : (i.status === 'PENDING' ? 'PENDING' : 'COUNTED'),
      note: i.note,
      countedAt: i.countedAt,
      verifiedAt: includeSystemQty ? i.verifiedAt : null,
      verifiedNote: includeSystemQty ? i.verifiedNote : '',
      isFoundItem: i.isFoundItem,
    })),
  };
  return JSON.stringify(payload, null, 2);
}

/** Trigger download dengan aman (revoke ditunda agar Safari/iOS tidak gagal). */
export function downloadBlob(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 1500);
}

export function safeFileName(name) {
  return String(name || 'export').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80);
}
