/**
 * Import daftar item stok (.xlsx / .csv).
 * SheetJS dimuat secara lazy (dynamic import) hanya saat fitur import dipakai.
 */
import { AppError } from './errors.js';

function pick(obj, keys) {
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null && String(obj[key]).trim() !== '') return obj[key];
  }
  return '';
}

function normalizeUnitList(raw) {
  if (!raw) return [];
  const out = [];
  for (const part of String(raw).split(/[;|]/)) {
    const m = part.trim().match(/^(.+?)\s*[=:]\s*(\d+(?:[.,]\d+)?)$/);
    if (!m) continue;
    const factor = Number(m[2].replace(',', '.'));
    if (!Number.isFinite(factor) || factor <= 0) continue;
    out.push({ unit: m[1].trim(), factorToBase: factor });
  }
  return out;
}

/** Baris mentah -> item standar (tanpa lookup area/sub gudang). */
export function mapRowsToItems(rows) {
  const items = [];
  const errors = [];
  rows.forEach((row, idx) => {
    const sku = String(pick(row, ['sku', 'SKU', 'kode', 'Kode', 'kode_barang', 'Kode Barang'])).trim();
    const name = String(pick(row, ['name', 'Nama_Barang', 'nama', 'Nama Barang', 'Nama', 'nama_barang'])).trim();
    if (!sku && !name) return; // baris kosong
    if (!sku || !name) {
      errors.push(`Baris ${idx + 2}: SKU dan Nama wajib diisi.`);
      return;
    }
    const rawQty = pick(row, ['sysQty', 'Qty', 'qty', 'Stok', 'stok', 'Stock', 'stok_sistem', 'Stok Sistem']);
    const sysQty = rawQty === '' ? 0 : Number(String(rawQty).replace(/\./g, '').replace(',', '.'));
    if (!Number.isFinite(sysQty) || sysQty < 0) {
      errors.push(`Baris ${idx + 2}: Qty tidak valid.`);
      return;
    }
    items.push({
      sku,
      name,
      barcode: String(pick(row, ['barcode', 'Barcode', 'kode_barcode'])).trim() || sku,
      sysQty,
      baseUnit: String(pick(row, ['baseUnit', 'Satuan', 'satuan', 'unit', 'Unit', 'UOM'])).trim() || 'Pcs',
      areaCode: String(pick(row, ['area', 'Area', 'Area/Rak', 'rak', 'Rak', 'lokasi', 'Lokasi'])).trim(),
      subWarehouseName: String(pick(row, ['subWarehouse', 'Sub Gudang', 'sub_gudang', 'SubGudang'])).trim(),
      units: normalizeUnitList(pick(row, ['konversi', 'Konversi', 'units', 'Units', 'Konversi Satuan'])),
    });
  });
  return { items, errors };
}

let xlsxLoader = null;
let xlsxPromise = null;

/**
 * Muat modul xlsx secara lazy dari ./vendor/xlsx.js (script klasik same-origin → global XLSX).
 * Tidak di-bundle ke app.js agar ukuran awal tetap kecil; hanya diunduh saat fitur import dipakai.
 * @param {(loader: () => Promise<any>) => void} [override] - hook untuk pengujian.
 */
export function setXlsxLoader(override) {
  xlsxLoader = override;
  xlsxPromise = null;
}

async function loadXlsx() {
  if (xlsxLoader) return xlsxLoader();
  const globalXlsx = typeof globalThis !== 'undefined' ? globalThis.XLSX : null;
  if (globalXlsx && typeof globalXlsx.read === 'function') return globalXlsx;
  if (xlsxPromise) return xlsxPromise;
  xlsxPromise = new Promise((resolve, reject) => {
    if (typeof document === 'undefined') { reject(new Error('DOM tidak tersedia')); return; }
    const check = () => {
      const X = globalThis.XLSX;
      if (X && typeof X.read === 'function') resolve(X);
      else reject(new Error('Modul Excel tidak menyediakan global XLSX'));
    };
    let script = document.querySelector('script[data-so-xlsx]');
    if (!script) {
      script = document.createElement('script');
      script.src = './vendor/xlsx.js';
      script.async = true;
      script.setAttribute('data-so-xlsx', '1');
      script.addEventListener('load', check, { once: true });
      script.addEventListener('error', () => reject(new Error('Gagal memuat vendor/xlsx.js')), { once: true });
      document.head.appendChild(script);
    } else {
      script.addEventListener('load', check, { once: true });
      script.addEventListener('error', () => reject(new Error('Gagal memuat vendor/xlsx.js')), { once: true });
    }
  });
  xlsxPromise = xlsxPromise.catch((err) => { xlsxPromise = null; throw err; });
  return xlsxPromise;
}

export async function parseSpreadsheetFile(file) {
  if (!file) throw new AppError('File belum dipilih.');
  const lower = (file.name || '').toLowerCase();
  if (!/\.(xlsx|xls|csv)$/.test(lower)) {
    throw new AppError('Format file harus .xlsx, .xls, atau .csv.');
  }
  if (file.size > 10 * 1024 * 1024) throw new AppError('Ukuran file maksimal 10 MB.');

  let XLSX;
  try {
    XLSX = await loadXlsx();
  } catch {
    throw new AppError('Gagal memuat modul Excel. Periksa koneksi lalu muat ulang halaman.');
  }
  const buffer = await file.arrayBuffer();
  let workbook;
  try {
    workbook = XLSX.read(buffer, { type: 'array' });
  } catch {
    throw new AppError('File tidak dapat dibaca sebagai spreadsheet.');
  }
  const firstSheet = workbook.SheetNames[0];
  if (!firstSheet) throw new AppError('File tidak memiliki sheet.');
  const rows = XLSX.utils.sheet_to_json(workbook.Sheets[firstSheet], { defval: '' });
  if (!rows.length) throw new AppError('Sheet kosong.');
  if (rows.length > 5000) throw new AppError('Maksimal 5000 baris per import.');
  return rows;
}
