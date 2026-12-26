/** Status item (selaras dengan tabel `items` di Supabase). */
export const STATUS = Object.freeze({
  PENDING: 'PENDING',
  COUNTED: 'COUNTED',
  VARIANCE: 'VARIANCE',
  VERIFIED: 'VERIFIED',
});

export const STATUS_LABEL = Object.freeze({
  [STATUS.PENDING]: 'Belum SO',
  [STATUS.COUNTED]: 'Sudah Dihitung',
  [STATUS.VARIANCE]: 'Selisih',
  [STATUS.VERIFIED]: 'Terverifikasi',
});

export const STATUS_BADGE_CLASS = Object.freeze({
  [STATUS.PENDING]: 'bg-amber-100 text-amber-700',
  [STATUS.COUNTED]: 'bg-sky-100 text-sky-700',
  [STATUS.VARIANCE]: 'bg-rose-100 text-rose-700',
  [STATUS.VERIFIED]: 'bg-emerald-100 text-emerald-700',
});

export const SESSION_STATUS = Object.freeze({
  OPEN: 'OPEN',
  LOCKED: 'LOCKED',
  CLOSED: 'CLOSED',
});

export const SESSION_STATUS_LABEL = Object.freeze({
  OPEN: 'Terbuka',
  LOCKED: 'Terkunci',
  CLOSED: 'Ditutup',
});

export const ROLE = Object.freeze({
  ADMIN: 'ADMIN',
  SUPERVISOR: 'SUPERVISOR',
  CHECKER: 'CHECKER',
  COUNTER: 'COUNTER',
});

export const ROLE_LABEL = Object.freeze({
  ADMIN: 'Admin',
  SUPERVISOR: 'Supervisor',
  CHECKER: 'Checker',
  COUNTER: 'Counter',
});

/**
 * Izin per role. Ini HANYA untuk UX (menampilkan/menyembunyikan menu).
 * Sumber kebenaran tetap RLS + RPC di server (lihat supabase/migrations).
 */
export const ROLE_PERMISSIONS = Object.freeze({
  ADMIN: Object.freeze({
    dashboard: true, formSo: true, barcode: true, variant: true, audit: true, settings: true,
    uploadData: true, allWarehouses: true,
    canVerify: true, canSeeSystemQty: true, canExportSystemQty: true, canManageSessions: true,
  }),
  SUPERVISOR: Object.freeze({
    dashboard: true, formSo: true, barcode: true, variant: true, audit: true, settings: true,
    uploadData: true, allWarehouses: false,
    canVerify: true, canSeeSystemQty: true, canExportSystemQty: true, canManageSessions: true,
  }),
  CHECKER: Object.freeze({
    dashboard: true, formSo: true, barcode: true, variant: true, audit: true, settings: false,
    uploadData: false, allWarehouses: false,
    canVerify: true, canSeeSystemQty: true, canExportSystemQty: true, canManageSessions: false,
  }),
  COUNTER: Object.freeze({
    dashboard: true, formSo: true, barcode: true, variant: false, audit: true, settings: false,
    uploadData: false, allWarehouses: false,
    canVerify: false, canSeeSystemQty: false, canExportSystemQty: false, canManageSessions: false,
  }),
});

export const PERMISSION_LABELS = Object.freeze({
  dashboard: 'Dashboard',
  formSo: 'Form SO',
  barcode: 'Barcode',
  variant: 'Recheck',
  audit: 'Audit Log',
  settings: 'Pengaturan',
  uploadData: 'Upload Data',
  allWarehouses: 'Akses Semua Gudang',
  canVerify: 'Verifikasi',
  canSeeSystemQty: 'Lihat Stok Sistem',
  canExportSystemQty: 'Export Stok Sistem',
  canManageSessions: 'Kelola Sesi',
});

/** Menolak PIN yang terlalu lemah: harus 6 digit angka dan tidak berurutan/berulang. */
export function validateNewPin(pin) {
  const p = String(pin ?? '').trim();
  if (!/^\d{6}$/.test(p)) return { ok: false, message: 'PIN harus 6 digit angka.' };
  if (/^(\d)\1{5}$/.test(p)) return { ok: false, message: 'PIN tidak boleh angka yang sama semua.' };
  const seqAsc = '0123456789';
  const seqDesc = '9876543210';
  if (seqAsc.includes(p) || seqDesc.includes(p)) {
    return { ok: false, message: 'PIN tidak boleh berurutan (mis. 123456).' };
  }
  const common = new Set(['123456', '111111', '000000', '654321', '112233', '121212', '123123']);
  if (common.has(p)) return { ok: false, message: 'PIN terlalu mudah ditebak.' };
  return { ok: true, message: '' };
}

/**
 * Lockout login: 5 percobaan gagal -> kunci 5 menit (dihitung di klien untuk UX;
 * server tetap wajib punya rate limit sendiri).
 */
export const LOGIN_MAX_ATTEMPTS = 5;
export const LOGIN_LOCK_MS = 5 * 60 * 1000;

export const MAX_DECIMALS = 2;
export const MAX_QTY = 1_000_000_000;
