/** Utilitas sesi (sesi = satu periode stock opname per gudang). */
import { todayStr } from '../utils/format.js';

export function sessionCodeFor(warehouseCode, date = new Date()) {
  return `${warehouseCode}-${todayStr(date)}`;
}

export function nextSessionCode(sessions, warehouseCode, date = new Date()) {
  const base = sessionCodeFor(warehouseCode, date);
  const existing = new Set(Object.keys(sessions || {}));
  if (!existing.has(base)) return base;
  let n = 2;
  while (existing.has(`${base}-${String(n).padStart(2, '0')}`)) n += 1;
  return `${base}-${String(n).padStart(2, '0')}`;
}

export function sessionsForWarehouse(sessions, warehouseCode) {
  return Object.values(sessions || {})
    .filter((s) => s && s.warehouseCode === warehouseCode)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export function defaultSessionForUser(sessions, user, date = new Date()) {
  if (!user) return null;
  const code = sessionCodeFor(user.warehouseCode, date);
  const list = sessionsForWarehouse(sessions, user.warehouseCode);
  return list.find((s) => s.id === code) || list[0] || null;
}
