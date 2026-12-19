/**
 * Konversi satuan.
 * Setiap item punya `baseUnit` (mis. Pcs) dan daftar `units`: [{ unit, factorToBase }].
 * Satuan dasar SELALU tersedia dengan faktor 1.
 */
import { MAX_QTY } from './constants.js';

export function getUnitOptions(item) {
  const options = [];
  const seen = new Set();
  const push = (unit, factorToBase) => {
    const u = String(unit || '').trim();
    if (!u || seen.has(u.toLowerCase())) return;
    seen.add(u.toLowerCase());
    options.push({ unit: u, factorToBase });
  };
  push(item.baseUnit || item.unit || 'Pcs', 1);
  for (const conv of item.units || []) {
    if (!conv || !conv.unit) continue;
    const factor = Number(conv.factorToBase);
    if (!Number.isFinite(factor) || factor <= 0) continue;
    push(conv.unit, factor);
  }
  return options;
}

export function factorForUnit(item, unit) {
  const options = getUnitOptions(item);
  const target = String(unit || '').toLowerCase();
  const found = options.find((o) => o.unit.toLowerCase() === target);
  return found ? found.factorToBase : null;
}

/**
 * Konversi qty input ke satuan dasar.
 * @returns {{ ok: boolean, message?: string, baseQty?: number, factor?: number }}
 */
export function toBaseQty(item, inputQty, unit) {
  const qty = Number(inputQty);
  if (!Number.isFinite(qty) || qty < 0) {
    return { ok: false, message: 'Qty harus angka ≥ 0.' };
  }
  const factor = factorForUnit(item, unit || item.baseUnit || 'Pcs');
  if (factor === null) {
    return { ok: false, message: `Satuan "${unit}" tidak dikenal untuk barang ini.` };
  }
  const baseQty = Math.round(qty * factor * 10000) / 10000;
  if (!Number.isFinite(baseQty) || baseQty > MAX_QTY) {
    return { ok: false, message: 'Qty terlalu besar.' };
  }
  return { ok: true, baseQty, factor };
}
