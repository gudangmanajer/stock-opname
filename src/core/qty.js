/** Parsing & validasi qty. Menerima koma desimal lokal (mis. "1,5" atau "1.500,25"). */
import { MAX_DECIMALS, MAX_QTY } from './constants.js';

export function parseQty(raw, { allowDecimals = false } = {}) {
  if (raw === null || raw === undefined) return { ok: false, message: 'Qty wajib diisi.' };
  let s = String(raw).trim();
  if (s === '') return { ok: false, message: 'Qty wajib diisi.' };

  // Format Indonesia: titik ribuan + koma desimal (mis. 1.250,5)
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) {
    s = s.replace(/\./g, '').replace(',', '.');
  } else if (/^\d+,\d+$/.test(s)) {
    s = s.replace(',', '.');
  } else if (s.includes(',')) {
    return { ok: false, message: 'Format angka tidak valid.' };
  }

  if (!/^-?\d+(\.\d+)?$/.test(s)) return { ok: false, message: 'Format angka tidak valid.' };
  const n = Number(s);
  if (!Number.isFinite(n)) return { ok: false, message: 'Qty tidak valid.' };
  if (n < 0) return { ok: false, message: 'Qty tidak boleh negatif.' };
  if (n > MAX_QTY) return { ok: false, message: 'Qty terlalu besar.' };

  if (!allowDecimals) {
    if (!Number.isInteger(n)) return { ok: false, message: 'Satuan ini harus bilangan bulat.' };
    return { ok: true, value: n };
  }
  const decimals = (s.split('.')[1] || '').length;
  if (decimals > MAX_DECIMALS) return { ok: false, message: `Maksimal ${MAX_DECIMALS} angka desimal.` };
  return { ok: true, value: Math.round(n * 100) / 100 };
}
