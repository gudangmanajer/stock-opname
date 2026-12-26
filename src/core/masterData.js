/**
 * Master data stock opname (upload .xlsx).
 *
 * Tiga jenis unggahan:
 *  1. `stock`       — stok harian sebagai acuan data sistem.
 *                     Kolom: Kode Barang, Nama Barang, Kategori, Satuan, Qty, Harga Jual.
 *  2. `locations`   — sebaran stok per sub gudang & lokasi/area.
 *                     Kolom: Kode Barang, Nama Barang, Area (opsional: Sub Gudang).
 *                     Satu barang boleh berada di lebih dari satu area/sub gudang.
 *  3. `conversions` — master konversi satuan.
 *                     Kolom: Kode Barang, Satuan, TBA (faktor ke satuan dasar = "to base amount").
 *
 * Fungsi di sini hanya memetakan baris mentah (hasil parse xlsx) menjadi objek bersih
 * + pesan kesalahan per baris; validasi otoritatif tetap di backend (RPC / backend lokal).
 */

export const UPLOAD_KINDS = Object.freeze({
  STOCK: 'stock',
  LOCATIONS: 'locations',
  CONVERSIONS: 'conversions',
});

export const UPLOAD_LABELS = Object.freeze({
  [UPLOAD_KINDS.STOCK]: 'Stok Harian',
  [UPLOAD_KINDS.LOCATIONS]: 'Stok per Area',
  [UPLOAD_KINDS.CONVERSIONS]: 'Master Konversi',
});

/** Header contoh untuk template & petunjuk di UI. */
export const UPLOAD_COLUMNS = Object.freeze({
  [UPLOAD_KINDS.STOCK]: ['Kode Barang', 'Nama Barang', 'Kategori', 'Satuan', 'Qty', 'Harga Jual'],
  [UPLOAD_KINDS.LOCATIONS]: ['Kode Barang', 'Nama Barang', 'Area', 'Sub Gudang'],
  [UPLOAD_KINDS.CONVERSIONS]: ['Kode Barang', 'Satuan', 'TBA'],
});

const HEADERS = {
  sku: ['sku', 'kode', 'kode barang', 'kode_barang', 'kodebarang', 'kode item', 'kode_item', 'item code', 'itemcode', 'kode brg'],
  name: ['nama barang', 'nama_barang', 'nama', 'name', 'nama item', 'item name', 'deskripsi', 'keterangan barang'],
  category: ['kategori', 'category', 'kategori barang', 'kategori_barang', 'group', 'grup', 'kelompok', 'type', 'tipe'],
  unit: ['satuan', 'unit', 'uom', 'satuan dasar', 'base unit', 'base_unit'],
  qty: ['qty', 'quantity', 'stok', 'stok sistem', 'stok_sistem', 'stock', 'saldo', 'jumlah', 'qty sistem'],
  price: ['harga jual', 'harga_jual', 'harga', 'price', 'selling price', 'harga sell', 'harga satuan'],
  area: ['area', 'lokasi', 'rak', 'area/rak', 'location', 'lokasi/rak', 'kode area', 'area code'],
  subWarehouse: ['sub gudang', 'sub_gudang', 'subgudang', 'sub warehouse', 'sub_warehouse', 'gudang kecil', 'sub area'],
  tba: ['tba', 'faktor', 'factor', 'faktor konversi', 'faktor_konversi', 'to base', 'to_base', 'to base amount', 'isi', 'qty dasar', 'konversi', 'multiplier'],
};

/** Normalisasi nama header: huruf kecil, tanpa spasi ganda, tanpa karakter aneh. */
function normalizeHeader(key) {
  return String(key ?? '')
    .replace(/\u00a0/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ');
}

function buildIndex(row) {
  const map = new Map();
  for (const key of Object.keys(row || {})) {
    map.set(normalizeHeader(key), row[key]);
  }
  return map;
}

function pickHeader(map, keys) {
  for (const key of keys) {
    const k = normalizeHeader(key);
    if (map.has(k)) {
      const value = map.get(k);
      if (value !== undefined && value !== null && String(value).trim() !== '') return String(value).trim();
    }
  }
  return '';
}

/** Angka gaya Indonesia ("1.234,5") maupun internasional ("1234.5"), boleh berisi "Rp". */
export function parseNumber(raw, fallback = 0) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return fallback;
  let s = String(raw).replace(/[^\d.,-]/g, '');
  if (s === '' || s === '-' || s === '.' || s === ',') return fallback;
  const hasDot = s.includes('.');
  const hasComma = s.includes(',');
  if (hasDot && hasComma) {
    // Anggap pemisah ribuan adalah yang muncul lebih dulu.
    if (s.lastIndexOf('.') < s.lastIndexOf(',')) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
  } else if (hasComma) {
    s = s.replace(/,/g, '.');
  } else if (hasDot) {
    // Konteks Indonesia: titik = pemisah ribuan ("1.250" = 1250, "1.234.567" = 1234567).
    // Titik tunggal dianggap desimal bila jumlah digit di belakangnya bukan 3 atau di depan 0.
    const parts = s.split('.');
    if (parts.length > 2) {
      s = parts.join('');
    } else if (parts[1] && parts[1].length === 3 && parts[0] !== '0' && parts[0] !== '') {
      s = parts.join('');
    }
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : fallback;
}

function cleanSku(raw) {
  return String(raw ?? '').trim().replace(/\s+/g, ' ');
}

/**
 * Petakan baris mentah menjadi payload siap kirim.
 * @param {'stock'|'locations'|'conversions'} kind
 * @param {Array<Record<string, any>>} rows
 * @returns {{ rows: any[], errors: string[], skipped: number }}
 */
export function mapUploadRows(kind, rows) {
  const out = [];
  const errors = [];
  let skipped = 0;
  const seen = new Set();

  (rows || []).forEach((row, idx) => {
    const line = idx + 2; // baris 1 = header
    const map = buildIndex(row);
    const sku = cleanSku(pickHeader(map, HEADERS.sku));
    const name = pickHeader(map, HEADERS.name);

    if (!sku && !name) { skipped += 1; return; }
    if (!sku) { errors.push(`Baris ${line}: Kode Barang wajib diisi.`); return; }
    if (!name && kind !== UPLOAD_KINDS.CONVERSIONS) {
      errors.push(`Baris ${line}: Nama Barang wajib diisi.`);
      return;
    }

    if (kind === UPLOAD_KINDS.STOCK) {
      const qty = parseNumber(pickHeader(map, HEADERS.qty), 0);
      const price = parseNumber(pickHeader(map, HEADERS.price), 0);
      if (qty < 0) { errors.push(`Baris ${line}: Qty tidak boleh negatif.`); return; }
      if (price < 0) { errors.push(`Baris ${line}: Harga jual tidak boleh negatif.`); return; }
      const key = `s:${sku.toLowerCase()}`;
      if (seen.has(key)) { errors.push(`Baris ${line}: Kode Barang ${sku} duplikat di file.`); return; }
      seen.add(key);
      out.push({
        sku,
        name: name || sku,
        category: pickHeader(map, HEADERS.category),
        baseUnit: pickHeader(map, HEADERS.unit) || 'Pcs',
        qty,
        price,
      });
      return;
    }

    if (kind === UPLOAD_KINDS.LOCATIONS) {
      const area = pickHeader(map, HEADERS.area);
      const sub = pickHeader(map, HEADERS.subWarehouse);
      // "A-01:Sub A" pada kolom area juga diterima.
      let areaCode = area;
      let subName = sub;
      if (area.includes(':')) {
        const [codePart, subPart] = area.split(':');
        areaCode = codePart.trim();
        subName = subName || (subPart || '').trim();
      }
      if (!areaCode && !subName) {
        errors.push(`Baris ${line}: Area atau Sub Gudang wajib diisi.`);
        return;
      }
      const key = `l:${sku.toLowerCase()}|${areaCode.toLowerCase()}|${subName.toLowerCase()}`;
      if (seen.has(key)) { skipped += 1; return; }
      seen.add(key);
      out.push({ sku, name: name || sku, areaCode, subWarehouseName: subName });
      return;
    }

    // conversions
    const unit = pickHeader(map, HEADERS.unit);
    const tba = parseNumber(pickHeader(map, HEADERS.tba), NaN);
    if (!unit) { errors.push(`Baris ${line}: Satuan wajib diisi.`); return; }
    if (!Number.isFinite(tba) || tba <= 0) {
      errors.push(`Baris ${line}: TBA (faktor ke satuan dasar) harus angka > 0.`);
      return;
    }
    const key = `c:${sku.toLowerCase()}|${unit.toLowerCase()}`;
    if (seen.has(key)) { errors.push(`Baris ${line}: Satuan ${unit} untuk ${sku} duplikat.`); return; }
    seen.add(key);
    out.push({ sku, unit, factorToBase: tba });
  });

  return { rows: out, errors, skipped };
}

/** Isi template CSV untuk diunduh user (header + 1 baris contoh). */
export function templateCsv(kind) {
  const headers = UPLOAD_COLUMNS[kind] || [];
  const example = {
    [UPLOAD_KINDS.STOCK]: ['BRG-001', 'Baut 10 mm', 'Fastener', 'Pcs', '120', '2500'],
    [UPLOAD_KINDS.LOCATIONS]: ['BRG-001', 'Baut 10 mm', 'A-01', 'Sub A'],
    [UPLOAD_KINDS.CONVERSIONS]: ['BRG-001', 'Box', '12'],
  }[kind] || [];
  return `${headers.join(',')}\n${example.join(',')}\n`;
}
