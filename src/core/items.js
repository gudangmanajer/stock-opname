/** Logika domain item: status, hitung, verifikasi. Semua fungsi murni (tidak menyentuh DOM/storage). */
import { STATUS } from './constants.js';
import { toBaseQty } from './units.js';

export function computeVariance(item) {
  if (item.physQty === null || item.physQty === undefined) return null;
  return Math.round((Number(item.physQty) - Number(item.sysQty)) * 10000) / 10000;
}

export function statusFromQty(physQty, sysQty) {
  if (physQty === null || physQty === undefined) return STATUS.PENDING;
  return Number(physQty) === Number(sysQty) ? STATUS.COUNTED : STATUS.VARIANCE;
}

export function isSessionEditable(session) {
  return !!session && session.status === 'OPEN';
}

export function canCountItem(session, item) {
  return isSessionEditable(session) && !!item;
}

/** Counter tidak boleh melihat status selisih / stok sistem. */
export function displayStatusFor(item, canSeeSystemQty) {
  if (canSeeSystemQty) return item.status;
  if (item.status === STATUS.PENDING) return STATUS.PENDING;
  return STATUS.COUNTED; // samarkan VARIANCE/VERIFIED untuk blind count
}

/**
 * Terapkan hitungan fisik ke item (mengembalikan item baru, tidak memutasi).
 * @returns {{ ok: boolean, message?: string, item?: object, log?: object }}
 */
export function applyCount(item, input, { canSeeSystemQty, sessionLocked } = {}) {
  if (!item) return { ok: false, message: 'Barang tidak ditemukan.' };
  if (sessionLocked) return { ok: false, message: 'Sesi sudah ditutup/terkunci.' };

  const unit = input.unit || item.baseUnit || 'Pcs';
  const factor = toBaseQty(item, input.physQty, unit);
  if (!factor.ok) return { ok: false, message: factor.message };

  const prevStatus = item.status;
  const prevPhysQty = item.physQty;
  const nextStatus = statusFromQty(factor.baseQty, item.sysQty);
  const next = {
    ...item,
    physQty: factor.baseQty,
    inputQty: Number(input.physQty),
    inputUnit: unit,
    status: nextStatus,
    note: String(input.note || '').trim(),
    countedAt: new Date().toISOString(),
    verifiedAt: null,
    verifiedBy: null,
    verifiedNote: '',
    isSynced: false,
  };

  const log = {
    action: 'COUNT',
    itemId: item.id,
    itemName: item.name,
    detail: canSeeSystemQty
      ? `${input.physQty} ${unit} = ${factor.baseQty} ${item.baseUnit}; status ${prevStatus} → ${nextStatus}`
      : `${input.physQty} ${unit} tersimpan`,
    oldQty: prevPhysQty,
    newQty: factor.baseQty,
    unit: item.baseUnit,
    statusBefore: prevStatus,
    statusAfter: nextStatus,
  };
  return { ok: true, item: next, log };
}

/**
 * Verifikasi item (CHECKER/SUPERVISOR/ADMIN).
 * @returns {{ ok: boolean, message?: string, item?: object, log?: object }}
 */
export function applyVerify(item, { reason = '', canVerify = false, sessionLocked = false } = {}) {
  if (!item) return { ok: false, message: 'Barang tidak ditemukan.' };
  if (!canVerify) return { ok: false, message: 'Hanya Checker/Supervisor/Admin yang dapat memverifikasi.' };
  if (sessionLocked) return { ok: false, message: 'Sesi sudah ditutup/terkunci.' };
  if (item.status !== STATUS.VARIANCE) {
    return { ok: false, message: 'Hanya barang berstatus Selisih (Varian) yang dapat diverifikasi.' };
  }
  const note = String(reason || '').trim();
  const now = new Date().toISOString();
  const next = {
    ...item,
    status: STATUS.VERIFIED,
    verifiedAt: now,
    verifiedNote: note,
    isSynced: false,
  };
  const log = {
    action: 'VERIFY',
    itemId: item.id,
    itemName: item.name,
    detail: note ? `Diverifikasi: ${note}` : 'Diverifikasi setelah recheck',
    oldQty: item.physQty,
    newQty: item.physQty,
    unit: item.baseUnit,
    statusBefore: item.status,
    statusAfter: STATUS.VERIFIED,
  };
  return { ok: true, item: next, log };
}

export function canVerifyRole(perms) {
  return !!(perms && perms.canVerify);
}
