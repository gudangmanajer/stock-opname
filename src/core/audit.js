/** Audit log terstruktur: mencatat nilai lama/baru, siapa, kapan (ISO + timezone). */
import { uuid } from './id.js';

export function buildAuditLog({ sessionId, user, action, item, detail, oldQty, newQty, unit, statusBefore, statusAfter }) {
  return {
    id: uuid(),
    sessionId,
    time: new Date().toISOString(),
    userId: user?.id || null,
    user: user?.name || 'Sistem',
    role: user?.role || '',
    action,
    itemId: item?.id || null,
    itemName: item?.name || '',
    detail: detail || '',
    oldQty: oldQty ?? null,
    newQty: newQty ?? null,
    unit: unit || item?.baseUnit || '',
    statusBefore: statusBefore ?? null,
    statusAfter: statusAfter ?? null,
    isSynced: false,
  };
}

export function describeLog(log) {
  if (!log) return '';
  const parts = [];
  if (log.detail) parts.push(log.detail);
  else {
    if (log.oldQty !== null && log.oldQty !== undefined || log.newQty !== null && log.newQty !== undefined) {
      parts.push(`Qty ${log.oldQty ?? '—'} → ${log.newQty ?? '—'} ${log.unit || ''}`.trim());
    }
  }
  return parts.join(' ');
}
