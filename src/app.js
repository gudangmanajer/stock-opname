/**
 * Stock Opname v2 — orchestrator aplikasi.
 * - Mode "cloud": backend Supabase (RPC + RLS + outbox idempotent + cache offline).
 * - Mode "authonly": Supabase auth saja, data operasional lokal.
 * - Mode "local": 100% offline di perangkat (default bila config.js tidak diisi).
 * - Mode "demo": lokal + data contoh (hanya jika window.SO_DEMO_MODE === true).
 */
import { readJson, writeJson, removeKey, hydrate as hydrateStore, storageInfo } from './core/jsonStore.js';
import {
  STATUS, STATUS_LABEL, STATUS_BADGE_CLASS, SESSION_STATUS_LABEL, ROLE, ROLE_LABEL,
  ROLE_PERMISSIONS, PERMISSION_LABELS, validateNewPin, LOGIN_MAX_ATTEMPTS, LOGIN_LOCK_MS,
} from './core/constants.js';
import { normalizeState, emptyState } from './core/state.js';
import { getUnitOptions, factorForUnit, toBaseQty } from './core/units.js';
import { parseQty } from './core/qty.js';
import { applyCount, applyVerify, canVerifyRole } from './core/items.js';
import { sessionCodeFor, nextSessionCode, sessionsForWarehouse } from './core/sessions.js';
import { buildCsv, buildJson, downloadBlob, safeFileName } from './core/export.js';
import { parseSpreadsheetFile } from './core/importer.js';
import { UPLOAD_KINDS, UPLOAD_LABELS, UPLOAD_COLUMNS, mapUploadRows, templateCsv } from './core/masterData.js';
import { buildSummaryCsv, buildSummaryHtml } from './core/report.js';
import { createRealtime } from './core/realtime.js';
import { formatDateTime, formatQty, formatSigned, debounce } from './utils/format.js';
import { h, setChildren, clear, qs, safeHttpUrl } from './utils/html.js';
import {
  refreshIcons, icon, showToast, openModal, closeModal, closeAllModals, setupModalAccessibility,
} from './ui/view.js';
import { renderAuthScreen, renderConnectionScreen, describeConnection } from './ui/authView.js';
import { renderExportSheet } from './ui/exportView.js';
import { createLocalBackend } from './backends/localBackend.js';
import { createAuthOnlyBackend } from './backends/authOnlyBackend.js';

const DECIMAL_UNITS = new Set(['kg', 'gram', 'g', 'liter', 'l', 'ml', 'm', 'm2', 'm3', 'ton', 'meter']);
const PREF_KEY = 'so_prefs_v2';
const SESSION_KEY = 'so_session_v2';
const CONN_KEY = 'so_connection_v2';

const ctx = {
  backend: null,
  token: null,
  user: null,
  state: normalizeState(emptyState()),
  connection: null,
  pendingLogin: null,
  ui: {
    view: 'FORM_SO', filter: 'ALL', subWarehouse: 'ALL', areas: [], search: '',
    adminTab: 'UPLOAD', settingsTab: 'GUDANG', uploadKind: 'stock', whCode: null,
    countItemId: null, verifyItemId: null, hiddenIds: new Set(),
  },
  sync: { online: true, pending: 0, message: '' },
  authBusy: false,
  authError: '',
  authMode: 'login',
  authUsers: [],
  lockedUntil: {},
  scan: { stream: null, raf: null, detector: null, running: false, lastCode: '', lastAt: 0 },
  syncing: false,
  realtime: null,
};

/* ======================================================================
 * BOOT & BACKEND
 * ==================================================================== */
function readConnection() {
  const saved = readJson(CONN_KEY, null);
  if (saved) return saved;
  const cfg = window.SO_SUPABASE_CONFIG || {};
  if (cfg.url && cfg.anonKey && !/YOUR-|xxxx/i.test(cfg.url)) return { url: cfg.url, anonKey: cfg.anonKey };
  return { url: '', anonKey: '' };
}

const DEMO_FLAG_KEY = 'so_demo_v2';

function isDemoRequested() {
  return window.SO_DEMO_MODE === true || readJson(DEMO_FLAG_KEY, false) === true;
}

/** Aktifkan/matikan mode demo lalu muat ulang (tombol di layar login / panel Pengaturan). */
function setDemoMode(on) {
  if (on) writeJson(DEMO_FLAG_KEY, true);
  else removeKey(DEMO_FLAG_KEY);
  if (!on) {
    showAuth('login');
    return;
  }
  // Masuk mode demo tanpa reload: boot ulang backend lokal (seed data contoh) + login admin demo.
  enterDemoMode();
}

async function enterDemoMode() {
  ctx.backend = createLocalBackend({ demoMode: true });
  ctx.backendInfo = { kind: 'local', demo: true };
  subscribeBackend();
  let info = null;
  try { info = await ctx.backend.bootstrap(); } catch (err) { console.warn('[demo]', err); }
  ctx.authUsers = info?.users || ctx.state.users || [];
  ctx.backendInfo = { kind: 'local', demo: info?.demo !== false };
  const admin = (ctx.authUsers || []).find((u) => String(u.role).toUpperCase() === 'ADMIN');
  const demoPin = ctx.backend.demoPin;
  if (!admin || !demoPin) { showAuth('login'); return; }
  await handleLogin(admin.id, demoPin);
}

function createBackend(conn, demoMode) {
  if (conn.url && conn.anonKey) return createSupabaseBackendLazy(conn);
  return createLocalBackend({ demoMode });
}

function createSupabaseBackendLazy(conn) {
  // Import dinamis: supabase-js hanya dimuat bila memang memakai mode cloud.
  const holder = { kind: 'cloud' };
  let real = null;
  const proxy = new Proxy(holder, {
    get(target, prop) {
      if (prop === 'ready') return ensure();
      if (prop === 'kind') return real ? real.kind : 'cloud';
      if (prop === 'swap') return (b) => { real = b; };
      if (real) {
        const v = real[prop];
        return typeof v === 'function' ? v.bind(real) : v;
      }
      return async (...args) => {
        await ensure();
        const v = real[prop];
        return typeof v === 'function' ? v.apply(real, args) : v;
      };
    },
  });
  async function ensure() {
    if (!real) {
      const mod = await import('./backends/supabaseBackend.js');
      real = mod.createSupabaseBackend(conn);
    }
    return real;
  }
  proxy.swap = (b) => { real = b; };
  return proxy;
}

async function boot() {
  const watchdog = setTimeout(() => {
    if (isBootScreenVisible()) failBoot(new Error('Aplikasi tidak selesai memuat dalam 15 detik. Periksa koneksi internet lalu muat ulang.'));
  }, 15000);
  try {
    setupModalAccessibility();
    wireStaticHandlers();
    wireServiceWorkerPrompt();
    // Muat penyimpanan berlapis (IndexedDB → memori, migrasi dari localStorage) sebelum backend dibuat.
    try { await hydrateStore(); } catch (err) { console.warn('[boot] hydrate storage gagal', err); }
    ctx.connection = readConnection();
    const demoMode = isDemoRequested();
    ctx.backend = createBackend(ctx.connection, demoMode);
    // Storage info ditampilkan di panel Pengaturan (tanpa memblokir boot).
    storageInfo().then((info) => { ctx.storageInfo = info; }).catch(() => {});
    await setupWithBackend();
  } catch (err) {
    console.error('[boot]', err);
    failBoot(err);
  } finally {
    clearTimeout(watchdog);
  }
}

function isBootScreenVisible() {
  const el = qs('#bootScreen');
  return !!el && el.style.display !== 'none';
}

/** Sembunyikan overlay boot; dipakai layar auth maupun aplikasi utama. */
function hideBootScreen() {
  const el = qs('#bootScreen');
  if (el) el.style.display = 'none';
}

async function setupWithBackend() {
  let info;
  try {
    info = await ctx.backend.bootstrap();
  } catch (err) {
    console.warn('[boot] bootstrap cloud gagal, beralih ke mode data lokal', err);
    const authOnly = createAuthOnlyBackend(ctx.connection);
    if (typeof ctx.backend.swap === 'function') ctx.backend.swap(authOnly);
    else ctx.backend = authOnly;
    info = await ctx.backend.bootstrap();
    info = { ...info, offlineFallback: true };
  }
  if (info && info.notMigrated) {
    // Database Supabase ada tapi belum dimigrasi → jangan pakai tabel JSON lama.
    const authOnly = createAuthOnlyBackend(ctx.connection);
    if (typeof ctx.backend.swap === 'function') ctx.backend.swap(authOnly);
    else ctx.backend = authOnly;
    info = await ctx.backend.bootstrap();
    ctx.authOnly = true;
  }
  ctx.backendInfo = info;
  ctx.authUsers = info.users || [];

  if (!info.hasAdmin) {
    showAuth('claim-admin');
    return;
  }

  // Coba pulihkan sesi tersimpan
  const restored = await tryRestoreSession();
  if (!restored) showAuth('login');
}

async function tryRestoreSession() {
  let token = null;
  if (ctx.backend.kind === 'cloud') {
    const saved = readJson(SESSION_KEY, null);
    if (saved && saved.token) token = saved.token;
  } else if (typeof ctx.backend.restoreSession === 'function') {
    token = ctx.backend.restoreSession();
  }
  if (!token) return false;
  try {
    const payload = await ctx.backend.getState(token);
    ctx.token = token;
    await onAuthenticated(payload, { skipPrefsPersist: false });
    return true;
  } catch (err) {
    console.warn('[boot] restore gagal', err);
    if (ctx.backend.kind === 'cloud') { removeKey(SESSION_KEY); ctx.backend.pauseQueue?.(); }
    else if (ctx.backend.logout) { try { await ctx.backend.logout(); } catch { /* ignore */ } }
    return false;
  }
}

function failBoot(err) {
  const bootScreen = qs('#bootScreen');
  if (bootScreen) {
    clear(bootScreen);
    bootScreen.appendChild(h('div', { class: 'text-center space-y-2 max-w-xs' }, [
      icon('cloud-off', 'w-8 h-8 text-rose-500 mx-auto'),
      h('p', { class: 'font-bold text-slate-700' }, 'Gagal memuat aplikasi'),
      h('p', { class: 'text-[11px] text-slate-500 break-words' }, String(err?.message || err)),
      h('button', { type: 'button', class: 'mt-2 bg-blue-600 text-white text-xs font-bold px-4 py-2 rounded-xl', onclick: () => window.location.reload() }, 'Muat Ulang'),
    ]));
  }
}

/* ======================================================================
 * AUTH SCREEN
 * ==================================================================== */
function showAuth(mode) {
  ctx.authMode = mode;
  ctx.authBusy = false;
  hideBootScreen();
  qs('#mainApp').style.display = 'none';
  qs('#mainApp').classList.add('hidden');
  const el = qs('#authScreen');
  el.style.display = '';
  el.removeAttribute('aria-hidden');
  el.classList.remove('hidden');
  renderAuthScreen(el, {
    mode: ctx.pendingLogin && mode === 'force-change-pin' ? 'force-change-pin' : mode,
    users: ctx.authUsers,
    selectedUserId: ctx.authSelectedUserId || '',
    busy: ctx.authBusy,
    error: ctx.authError,
    user: ctx.pendingLogin?.user,
    connectionInfo: describeConnection({ kind: ctx.backend.kind, demo: ctx.backendInfo?.demo }),
    onSubmit: mode === 'claim-admin' ? handleClaimAdmin : (mode === 'force-change-pin' ? handleForceChangePin : handleLogin),
    onOpenConnection: openConnectionScreen,
    onLogout: handleLogout,
    canDemo: ctx.backend.kind === 'local' && !ctx.backendInfo?.demo,
    onEnterDemo: () => setDemoMode(true),
  });
}

function showAuthError(msg) {
  ctx.authError = msg;
  ctx.authBusy = false;
  showAuth(ctx.pendingLogin ? 'force-change-pin' : (ctx.authUsers.length === 0 ? 'claim-admin' : 'login'));
}

function openConnectionScreen() {
  const el = qs('#authScreen');
  el.style.display = '';
  el.classList.remove('hidden');
  renderConnectionScreen(el, {
    current: ctx.connection,
    hasConfig: Boolean(ctx.connection.url),
    onSave: ({ url, anonKey }) => {
      writeJson(CONN_KEY, { url, anonKey });
      window.location.reload();
    },
    onBack: () => showAuth(ctx.authMode),
    demoActive: ctx.backendInfo?.demo === true,
    onToggleDemo: () => setDemoMode(!ctx.backendInfo?.demo),
  });
}

async function handleClaimAdmin(payload) {
  ctx.authBusy = true;
  ctx.authError = '';
  showAuth('claim-admin');
  try {
    let res = await ctx.backend.claimAdmin(payload);
    // Kompatibilitas: so_claim_admin versi lama hanya mengembalikan objek user (tanpa token),
    // sehingga klien tertahan di layar Setup Admin padahal admin sudah terbuat.
    if (!res || !res.token) {
      const userId = res?.id || res?.user?.id;
      if (!userId) throw new Error('Admin dibuat, tetapi sesi tidak terbentuk. Silakan login.');
      res = await ctx.backend.login(userId, payload.pin);
    }
    if (ctx.backend.kind === 'cloud') writeJson(SESSION_KEY, { token: res.token, backend: 'cloud' });
    ctx.token = res.token;
    const statePayload = await ctx.backend.getState(res.token);
    await onAuthenticated(statePayload);
  } catch (err) {
    const msg = String(err?.message || 'Gagal membuat admin.');
    if (/admin sudah ada/i.test(msg)) {
      // Admin sudah dibuat sebelumnya (mis. klik ganda / percobaan sebelumnya berhasil di server).
      // Segarkan daftar user lalu arahkan ke layar login.
      try { ctx.authUsers = (await ctx.backend.bootstrap()).users || ctx.authUsers; } catch { /* tetap lanjut */ }
      ctx.authUsers = (ctx.authUsers || []).length ? ctx.authUsers : [];
      showAuthError(ctx.authUsers.length ? 'Admin sudah ada. Silakan login dengan PIN Anda.' : 'Admin sudah ada. Minta admin menambah user.');
      return;
    }
    showAuthError(msg);
  }
}

async function handleLogin(userId, pin) {
  const locked = ctx.lockedUntil[userId];
  if (locked && locked > Date.now()) {
    const mins = Math.max(1, Math.ceil((locked - Date.now()) / 60000));
    showAuthError(`Terlalu banyak percobaan salah. Coba lagi dalam ${mins} menit.`);
    return;
  }
  ctx.authBusy = true;
  ctx.authError = '';
  ctx.authSelectedUserId = userId;
  showAuth('login');
  try {
    const res = await ctx.backend.login(userId, pin);
    delete ctx.lockedUntil[userId];
    ctx.token = res.token;
    if (ctx.backend.kind === 'cloud') writeJson(SESSION_KEY, { token: res.token, backend: 'cloud' });
    if (res.user?.mustChangePin) {
      ctx.pendingLogin = { token: res.token, user: res.user, oldPin: pin };
      ctx.authBusy = false;
      showAuth('force-change-pin');
      return;
    }
    const statePayload = await ctx.backend.getState(res.token);
    await onAuthenticated(statePayload);
  } catch (err) {
    let msg = String(err?.message || 'Login gagal.');
    if (/PIN salah/i.test(msg)) {
      ctx._attempts = ctx._attempts || {};
      const attempts = (ctx._attempts[userId] || 0) + 1;
      ctx._attempts[userId] = attempts;
      if (attempts >= LOGIN_MAX_ATTEMPTS) {
        ctx.lockedUntil[userId] = Date.now() + LOGIN_LOCK_MS;
        ctx._attempts[userId] = 0;
        msg = `Terlalu banyak percobaan salah. Coba lagi dalam ${Math.ceil(LOGIN_LOCK_MS / 60000)} menit.`;
      }
    }
    showAuthError(msg);
  }
}

async function handleForceChangePin(newPin) {
  ctx.authBusy = true;
  ctx.authError = '';
  showAuth('force-change-pin');
  try {
    const { token, oldPin } = ctx.pendingLogin || {};
    await ctx.backend.changePin(token, oldPin || '', newPin);
    ctx.pendingLogin = null;
    const payload = await ctx.backend.getState(token);
    await onAuthenticated(payload);
  } catch (err) {
    showAuthError(String(err?.message || 'Gagal mengganti PIN.'));
  }
}

async function handleLogout() {
  try {
    if (ctx.backend?.logout) await ctx.backend.logout();
  } catch (err) {
    console.warn('[logout]', err);
  }
  ctx.token = null;
  ctx.user = null;
  ctx.pendingLogin = null;
  ctx.state = normalizeState(emptyState());
  ctx.ui = { view: 'FORM_SO', filter: 'DONE', subWarehouse: 'ALL', areas: [], search: '', adminTab: 'GUDANG', countItemId: null, verifyItemId: null, hiddenIds: new Set() };
  stopRealtime();
  removeKey(SESSION_KEY);
  closeAllModals();
  ctx.authError = '';
  ctx.authSelectedUserId = '';
  try { ctx.authUsers = (await ctx.backend.bootstrap()).users || ctx.authUsers; } catch { /* ignore */ }
  showAuth(ctx.authUsers.length ? 'login' : 'claim-admin');
}

/* ======================================================================
 * STATE & PREFS
 * ==================================================================== */
function readPrefs() {
  return readJson(PREF_KEY, {}) || {};
}

function savePrefPrefs() {
  if (!ctx.user) return;
  const all = readPrefs();
  all[ctx.user.id] = {
    sessionCode: ctx.ui.sessionCode || null,
    subWarehouse: ctx.ui.subWarehouse,
    areas: ctx.ui.areas,
    view: ctx.ui.view,
    filter: ctx.ui.filter,
  };
  writeJson(PREF_KEY, all);
}

function loadPrefsFor(user) {
  const all = readPrefs();
  return all[user.id] || null;
}

function applyStatePayload(payload) {
  const warehouses = Array.isArray(payload.warehouses) ? payload.warehouses : [];
  const users = Array.isArray(payload.users) ? payload.users : [];
  ctx.state.warehouses = warehouses.map((w) => ({
    code: w.code,
    name: w.name || w.code,
    subWarehouses: (w.subWarehouses || []).map((s) => ({ id: s.id, name: s.name })),
    areas: (w.areas || []).map((a) => ({ id: a.id, code: a.code, subWarehouseId: a.subWarehouseId || null })),
  }));
  ctx.state.users = users.map((u) => {
    const primary = u.warehouseCode || '';
    const codes = Array.isArray(u.warehouseCodes) && u.warehouseCodes.length
      ? u.warehouseCodes.filter(Boolean)
      : (primary ? [primary] : []);
    if (primary && !codes.includes(primary)) codes.unshift(primary);
    return {
      id: u.id, name: u.name || 'User', role: u.role || ROLE.COUNTER,
      warehouseCode: primary, warehouseCodes: codes,
      mustChangePin: u.mustChangePin === true, active: u.active !== false, pinHash: u.pinHash || null,
    };
  });
  ctx.state.rolePermissions = normalizeState({ ...emptyState(), rolePermissions: payload.rolePermissions || {} }).rolePermissions;
  ctx.state.driveUrl = payload.driveUrl || '';

  const sessions = {};
  for (const [key, s] of Object.entries(payload.sessions || {})) {
    if (!s || typeof s !== 'object') continue;
    const code = s.code || key;
    sessions[code] = {
      id: s.id || code,
      code,
      warehouseCode: s.warehouseCode || ctx.user?.warehouseCode || '',
      status: ['OPEN', 'LOCKED', 'CLOSED'].includes(s.status) ? s.status : 'OPEN',
      note: s.note || '',
      createdAt: s.createdAt || new Date().toISOString(),
      closedAt: s.closedAt || null,
      closedBy: s.closedBy || null,
      items: (s.items || []).map(fixRawItem),
      auditLogs: (s.auditLogs || []).map((l) => ({ ...l, time: l.time || new Date().toISOString(), isSynced: l.isSynced !== false })),
    };
  }
  ctx.state.sessions = sessions;

  const payloadUser = payload.user ? { ...payload.user } : (ctx.user ? { id: ctx.user.id } : null);
  ctx.user = mergeUser(payloadUser);
  if (payload.activeWarehouse) ctx.ui.whCode = payload.activeWarehouse;
  if (ctx.user && !ctx.state.users.some((u) => u.id === ctx.user.id)) ctx.state.users.push(ctx.user);
}

const ITEM_SIG = (i) => `${i.status}|${i.physQty}|${i.inputQty}|${i.inputUnit}|${i.note}|${i.verifiedNote}|${i.isFoundItem}`;

/** Gabungkan sesi terbaru dari server dengan perubahan lokal yang belum tersinkron. */
function mergeSessionFresh(prev, fresh) {
  if (!prev) return fresh;
  const pendingItems = (prev.items || []).filter((i) => i.isSynced === false);
  const pendingOpIds = new Set((ctx.backend?.pendingOps?.() || []).map((o) => o.id));

  const items = (fresh.items || []).map((fi) => {
    const p = pendingItems.find((x) => x.id === fi.id);
    if (!p) return fi;
    if (ITEM_SIG(p) === ITEM_SIG(fi)) return { ...fi, isSynced: true };
    return { ...p, isSynced: false };
  });
  for (const p of pendingItems) {
    if (String(p.id).startsWith('pending-') && pendingOpIds.has(String(p.id).slice(8)) && !items.some((x) => x.id === p.id)) {
      items.push(p);
    }
  }
  const freshLogIds = new Set((fresh.auditLogs || []).map((l) => l.id));
  const pendingLogs = (prev.auditLogs || []).filter((l) => {
    if (l.isSynced !== false || freshLogIds.has(l.id)) return false;
    if (String(l.id).startsWith('pending-')) return pendingOpIds.has(String(l.id).slice(8));
    return false;
  });
  return { ...fresh, items, auditLogs: [...(fresh.auditLogs || []), ...pendingLogs] };
}

function fixRawItem(it) {
  return {
    ...it,
    id: it.id,
    sku: it.sku || '',
    name: it.name || '',
    barcode: it.barcode || it.sku || '',
    baseUnit: it.baseUnit || 'Pcs',
    units: Array.isArray(it.units) ? it.units : [],
    sysQty: it.sysQty === null || it.sysQty === undefined ? null : Number(it.sysQty),
    physQty: it.physQty === null || it.physQty === undefined ? null : Number(it.physQty),
    inputQty: it.inputQty === null || it.inputQty === undefined ? null : Number(it.inputQty),
    inputUnit: it.inputUnit || '',
    status: [STATUS.PENDING, STATUS.COUNTED, STATUS.VARIANCE, STATUS.VERIFIED].includes(it.status) ? it.status : STATUS.PENDING,
    subWarehouse: it.subWarehouse || '',
    area: it.area || '',
    note: it.note || '',
    isFoundItem: it.isFoundItem === true,
    sessionCode: it.sessionCode || it.sessionId || '',
    verifiedNote: it.verifiedNote || '',
    verifiedBy: it.verifiedBy || null,
    countedAt: it.countedAt || null,
    verifiedAt: it.verifiedAt || null,
    isSynced: it.isSynced !== false,
  };
}

function mergeUser(u) {
  if (!u) return ctx.user;
  const full = ctx.state.users.find((x) => x.id === u.id);
  return { ...(full || {}), ...u, pinHash: u.pinHash || full?.pinHash || null };
}

async function onAuthenticated(payload, { skipPrefsPersist = false } = {}) {
  ctx.state = normalizeState(emptyState());
  applyStatePayload(payload);
  ctx.ui.hiddenIds = new Set();

  const prefs = loadPrefsFor(ctx.user);
  if (!ctx.ui.whCode) ctx.ui.whCode = ctx.user.warehouseCode;
  const whCode = activeWarehouseCode();
  const availableSessions = sessionsForWarehouse(ctx.state.sessions, whCode);
  const wanted = prefs?.sessionCode && ctx.state.sessions[prefs.sessionCode] && ctx.state.sessions[prefs.sessionCode].warehouseCode === whCode
    ? prefs.sessionCode
    : null;
  ctx.ui.sessionCode = wanted || availableSessions[0]?.code || sessionCodeFor(whCode);
  ctx.ui.subWarehouse = 'ALL';
  ctx.ui.areas = [];
  ctx.ui.filter = prefs?.filter === 'PENDING' ? 'PENDING' : 'DONE';
  ctx.ui.view = 'FORM_SO';

  if (availableSessions.length === 0) {
    // Belum ada sesi untuk gudang ini → tawarkan buat sesi otomatis
    await ensureSessionExists();
  }
  if (!skipPrefsPersist) savePrefPrefs();

  showMainApp();
  subscribeBackend();
  startRealtime();
}

/** Sesi yang sudah dicoba diisi otomatis dari master (menghindari pengulangan). */
const autoFilledSessions = new Set();

/**
 * Isi/perbarui item sesi dari master stok harian (Upload Data).
 * Dipakai otomatis setelah unggahan dan saat sesi masih kosong, sehingga form SO
 * langsung memuat nama barang dari stok harian yang diunggah.
 */
async function syncSessionFromMaster({ silent = false, onlyIfEmpty = false } = {}) {
  const session = currentSession();
  if (!session || session.status !== 'OPEN') return null;
  if (!perms().settings) return null; // RPC so_master_generate_items butuh izin 'settings'
  if (onlyIfEmpty) {
    if ((session.items || []).length > 0) return null;
    if (autoFilledSessions.has(session.code)) return null;
    autoFilledSessions.add(session.code);
  }
  try {
    const res = await ctx.backend.generateItemsFromMaster(ctx.token, session.code);
    if (res && (res.inserted || res.updated)) {
      if (!silent) {
        showToast(`Daftar barang sesi ${session.code}: ${res.inserted} ditambah, ${res.updated} diperbarui.`, { tone: 'success' });
      }
      await refreshLocalFromServer();
    }
    return res;
  } catch (err) {
    autoFilledSessions.delete(session.code);
    if (!silent) showToast(String(err?.message || 'Gagal mengisi item sesi dari master'), { tone: 'error' });
    return null;
  }
}

async function ensureSessionExists() {
  if (!ctx.user) return;
  const whCode = activeWarehouseCode();
  const list = sessionsForWarehouse(ctx.state.sessions, whCode);
  if (list.length > 0) {
    if (!ctx.state.sessions[ctx.ui.sessionCode]) ctx.ui.sessionCode = list[0].code;
    // Sesi kosong + master stok harian sudah diunggah → isi otomatis agar form SO terisi.
    await syncSessionFromMaster({ onlyIfEmpty: true });
    return;
  }
  const code = sessionCodeFor(whCode);
  try {
    const res = await ctx.backend.createSession(ctx.token, whCode, code, '');
    if (res) {
      ctx.state.sessions[res.code] = {
        id: res.id || res.code, code: res.code, warehouseCode: res.warehouseCode, status: res.status || 'OPEN',
        note: res.note || '', createdAt: res.createdAt || new Date().toISOString(), closedAt: null, closedBy: null,
        items: [], auditLogs: [],
      };
      ctx.ui.sessionCode = res.code;
    }
  } catch (err) {
    showToast(String(err?.message || 'Gagal membuat sesi'), { tone: 'error' });
  }
}

let unsubState = null;
let unsubSession = null;
let unsubStatus = null;

function subscribeBackend() {
  if (unsubState) { unsubState(); unsubState = null; }
  if (unsubSession) { unsubSession(); unsubSession = null; }
  if (unsubStatus) { unsubStatus(); unsubStatus = null; }
  if (ctx.backend.kind === 'cloud') {
    unsubState = ctx.backend.subscribeState((patch) => onCloudPatch(patch));
    unsubSession = ctx.backend.subscribeSession((user) => {
      if (!user) {
        showToast('Sesi berakhir. Silakan login ulang.', { tone: 'error' });
        ctx.pendingLogin = null;
        ctx.authUsers = ctx.state.users;
        showAuth('login');
      }
    });
    unsubStatus = ctx.backend.subscribeStatus((status) => {
      ctx.sync.online = status.online !== false;
      ctx.sync.message = status.message || '';
      renderSyncBadge();
    });
    ctx.backend.queue?.onChange?.(() => {
      ctx.sync.pending = ctx.backend.pendingCount();
      renderSyncBadge();
    });
    ctx.sync.pending = ctx.backend.pendingCount();
  } else {
    unsubState = ctx.backend.subscribeState?.((patch) => onCloudPatch(patch));
  }
  renderSyncBadge();
}

let rtVisibilityHandler = null;
let rtOnlineHandler = null;
let rtOfflineHandler = null;

function stopRealtime() {
  if (ctx.realtime) {
    ctx.realtime.destroy();
    ctx.realtime = null;
  }
  if (rtVisibilityHandler) { document.removeEventListener('visibilitychange', rtVisibilityHandler); rtVisibilityHandler = null; }
  if (rtOnlineHandler) { window.removeEventListener('online', rtOnlineHandler); rtOnlineHandler = null; }
  if (rtOfflineHandler) { window.removeEventListener('offline', rtOfflineHandler); rtOfflineHandler = null; }
}

/** Sinkronisasi realtime: polling adaptif (cloud) + BroadcastChannel lintas-tab (semua mode). */
function startRealtime() {
  stopRealtime();
  if (!ctx.user) return;
  const rt = createRealtime({
    backend: ctx.backend,
    isVisible: () => document.visibilityState !== 'hidden',
    isOnline: () => ctx.sync.online !== false && (typeof navigator === 'undefined' || navigator.onLine !== false),
    isAuthenticated: () => Boolean(ctx.token && ctx.user),
    onSync: ({ at }) => { ctx.sync.lastSyncAt = at; ctx.sync.online = true; renderSyncBadge(); },
    onStatus: (st) => { ctx.sync.online = st.online !== false; ctx.sync.message = st.message || ''; renderSyncBadge(); },
    onRemoteChange: () => {
      // Tab/perangkat lain mengubah data → tarik state terbaru (tanpa menutup modal).
      if (ctx.backend.kind === 'cloud') ctx.realtime?.wake();
      else if (typeof ctx.backend.refresh === 'function') ctx.backend.refresh().catch(() => {});
    },
    onSessionExpired: () => {
      showToast('Sesi berakhir. Silakan login ulang.', { tone: 'error' });
      stopRealtime();
      ctx.pendingLogin = null;
      ctx.authUsers = ctx.state.users;
      showAuth('login');
    },
  });
  ctx.realtime = rt;
  rt.start();
  rtVisibilityHandler = () => { if (document.visibilityState === 'visible') rt.wake(); };
  document.addEventListener('visibilitychange', rtVisibilityHandler);
  rtOnlineHandler = () => { ctx.sync.online = true; rt.wake(); };
  rtOfflineHandler = () => { ctx.sync.online = false; renderSyncBadge(); };
  window.addEventListener('online', rtOnlineHandler);
  window.addEventListener('offline', rtOfflineHandler);
}

/** Beri tahu tab lain & percepat polling setelah ada perubahan lokal. */
function noteLocalChange() {
  if (ctx.realtime) {
    ctx.realtime.notifyLocalActivity();
    ctx.realtime.broadcastChange({ userId: ctx.user?.id || null, sessionCode: ctx.ui.sessionCode || null });
  }
}

/** Patch dari backend cloud: update bagian yang berubah tanpa menutup modal. */
function onCloudPatch(patch) {
  if (!patch) return;
  if (patch.changedSessions) {
    for (const [code, sess] of Object.entries(patch.changedSessions)) {
      ctx.state.sessions[code] = mergeSessionFresh(ctx.state.sessions[code], sess);
    }
  }
  if (patch.full && patch.sessions) {
    for (const [code, fresh] of Object.entries(patch.sessions)) {
      ctx.state.sessions[code] = mergeSessionFresh(ctx.state.sessions[code], fresh);
    }
    for (const code of Object.keys(ctx.state.sessions)) {
      if (!patch.sessions[code]) delete ctx.state.sessions[code];
    }
    if (patch.warehouses) {
      ctx.state.warehouses = patch.warehouses.map((w) => ({
        code: w.code, name: w.name || w.code,
        subWarehouses: (w.subWarehouses || []).map((s) => ({ id: s.id, name: s.name })),
        areas: (w.areas || []).map((a) => ({ id: a.id, code: a.code, subWarehouseId: a.subWarehouseId || null })),
      }));
    }
    if (patch.users) {
      ctx.state.users = patch.users.map((u) => ({
        id: u.id, name: u.name || 'User', role: u.role || ROLE.COUNTER, warehouseCode: u.warehouseCode || '',
        mustChangePin: u.mustChangePin === true, active: u.active !== false, pinHash: u.pinHash || null,
      }));
    }
    if (patch.rolePermissions) ctx.state.rolePermissions = normalizeState({ ...ctx.state, rolePermissions: patch.rolePermissions }).rolePermissions;
    if (patch.driveUrl !== undefined) ctx.state.driveUrl = patch.driveUrl || '';
    if (patch.user) ctx.user = mergeUser(patch.user);
    ctx.sync.online = true;
  }
  if (patch.users && !patch.full) ctx.state.users = patch.users;
  if (patch.warehouses && !patch.full) {
    ctx.state.warehouses = patch.warehouses.map((w) => ({
      code: w.code, name: w.name || w.code,
      subWarehouses: (w.subWarehouses || []).map((s) => ({ id: s.id, name: s.name })),
      areas: (w.areas || []).map((a) => ({ id: a.id, code: a.code, subWarehouseId: a.subWarehouseId || null })),
    }));
  }
  renderAll();
}

/* ======================================================================
 * RENDER UTAMA
 * ==================================================================== */
function showMainApp() {
  const auth = qs('#authScreen');
  auth.classList.add('hidden');
  auth.style.display = 'none'; // jangan bergantung pada urutan CSS .hidden vs .auth-screen
  auth.setAttribute('aria-hidden', 'true');
  const main = qs('#mainApp');
  main.style.display = '';
  main.classList.remove('hidden');
  main.classList.add('flex');
  hideBootScreen();
  renderAll();
}

function perms() {
  const role = ctx.user?.role || ROLE.COUNTER;
  const defaults = ROLE_PERMISSIONS[role] || ROLE_PERMISSIONS.COUNTER;
  const stored = ctx.state.rolePermissions?.[role] || {};
  return { ...defaults, ...stored };
}

function currentSession() {
  return ctx.state.sessions[ctx.ui.sessionCode] || null;
}

/** Daftar gudang milik user (checklist Staf & PIN); elemen pertama = gudang utama. */
function userWarehouseCodes(user = ctx.user) {
  const list = Array.isArray(user?.warehouseCodes) ? user.warehouseCodes.filter(Boolean) : [];
  if (user?.warehouseCode && !list.includes(user.warehouseCode)) list.unshift(user.warehouseCode);
  return list.length ? list : (user?.warehouseCode ? [user.warehouseCode] : []);
}

/** Gudang yang boleh dipilih di header: Admin semua gudang, role lain gudang pilihannya. */
function accessibleWarehouseCodes() {
  if (!ctx.user) return [];
  const all = ctx.state.warehouses.map((w) => w.code);
  if (perms().allWarehouses) return all;
  return userWarehouseCodes().filter((code) => all.includes(code));
}

/**
 * Kode gudang aktif. Default: gudang utama user yang login (poin 5).
 * Pilihan header dibatasi ke gudang yang boleh diakses (poin 4 & checklist gudang di Staf & PIN).
 */
function activeWarehouseCode() {
  const allowed = accessibleWarehouseCodes();
  const wanted = ctx.ui.whCode;
  if (wanted && allowed.includes(wanted)) return wanted;
  return ctx.user?.warehouseCode || allowed[0] || '';
}

function warehouse() {
  const code = activeWarehouseCode();
  return ctx.state.warehouses.find((w) => w.code === code) || ctx.state.warehouses[0] || null;
}

function renderAll() {
  if (!ctx.user) return;
  renderHeader();
  renderSyncBadge();
  renderDashboard();
  renderFormControls();
  renderItemList();
  renderVariantList();
  renderNav();
  refreshIcons(document);
}

function renderHeader() {
  const p = perms();
  const whCode = activeWarehouseCode();
  const wh = ctx.state.warehouses.find((w) => w.code === whCode);
  qs('#headerUserInfo').textContent = `${ctx.user.name} • ${ROLE_LABEL[ctx.user.role] || ctx.user.role} • ${wh ? `${wh.code} — ${wh.name}` : whCode}`;
  qs('#btnOpenAdmin').hidden = !p.settings;
  qs('#mview-VARIANT').hidden = !p.variant;
  qs('#nav-VARIANT').hidden = !p.variant;
  renderWarehouseSwitch(p, whCode);

  const sessList = sessionsForWarehouse(ctx.state.sessions, whCode);
  const sel = qs('#sessionSelect');
  setChildren(sel, sessList.map((s) => h('option', { value: s.code, selected: s.code === ctx.ui.sessionCode },
    `${s.code} • ${SESSION_STATUS_LABEL[s.status] || s.status}`)));
  if (!sessList.some((s) => s.code === ctx.ui.sessionCode) && sessList[0]) {
    ctx.ui.sessionCode = sessList[0].code;
    sel.value = sessList[0].code;
  }

  const session = currentSession();
  const variantCount = session ? session.items.filter((i) => i.status === STATUS.VARIANCE).length : 0;
  qs('#variantBadgeCount').textContent = String(variantCount);
  qs('#variantBadgeCount').classList.toggle('hidden', !p.variant);

  const btnStatus = qs('#btnSessionStatus');
  btnStatus.hidden = !p.canManageSessions;
  if (session) {
    btnStatus.textContent = session.status === 'OPEN' ? 'Kunci' : 'Buka';
    btnStatus.title = session.status === 'OPEN' ? 'Kunci sesi (tidak bisa diubah)' : 'Buka kembali sesi';
  }
  qs('#btnNewSession').hidden = false;
  for (const view of ['DASHBOARD', 'FORM_SO', 'VARIANT']) {
    const btn = qs(`#mview-${view}`);
    if (!btn) continue;
    btn.className = 'py-2 px-1 rounded-lg transition flex items-center justify-center gap-1 whitespace-nowrap ' +
      (view === ctx.ui.view ? 'bg-white text-blue-700' : 'text-blue-100 hover:bg-white/10');
  }
  qs('#fabAddManual').hidden = ctx.ui.view !== 'FORM_SO' || !session || session.status !== 'OPEN';
}

function renderSyncBadge() {
  const el = qs('#syncStatusBadge');
  const banner = qs('#syncBanner');
  if (!el) return;
  const kind = ctx.backend.kind;
  const pending = ctx.sync.pending || 0;
  let dot = 'bg-emerald-400';
  let label = 'Lokal';
  let bannerText = '';
  let bannerTone = 'amber';

  if (kind === 'cloud' || kind === 'authonly') {
    if (!ctx.sync.online) { dot = 'bg-amber-400'; label = pending ? `Offline • ${pending} antrean` : 'Offline'; bannerText = 'Anda sedang offline. Perubahan disimpan di perangkat dan dikirim otomatis saat koneksi kembali.'; }
    else if (pending > 0) { dot = 'bg-amber-400'; label = `Mengirim… ${pending}`; bannerText = `${pending} perubahan menunggu dikirim ke server.`; }
    else { dot = 'bg-emerald-400'; label = 'Tersinkron'; }
    if (kind === 'authonly') {
      label = 'Data Lokal';
      if (!bannerText) bannerText = 'Database Supabase belum dimigrasi ke skema v2. Data operasional tersimpan lokal di perangkat ini.';
    }
  } else if (ctx.backendInfo?.demo) {
    label = 'Demo';
    bannerText = 'Mode demo: data contoh tersimpan lokal. Jangan masukkan data produksi.';
    bannerTone = 'blue';
  } else {
    label = 'Lokal';
  }

  while (el.firstChild) el.removeChild(el.firstChild);
  el.appendChild(h('span', { class: `w-1.5 h-1.5 rounded-full ${dot} ${dot === 'bg-emerald-400' && kind !== 'local' ? 'animate-pulse' : ''}` }));
  el.appendChild(document.createTextNode(' ' + label));

  if (bannerText) {
    banner.hidden = false;
    banner.className = `text-[11px] font-semibold px-3 py-1.5 flex items-center gap-2 border-b ${
      bannerTone === 'blue' ? 'bg-blue-50 border-blue-200 text-blue-900' : 'bg-amber-100 border-amber-200 text-amber-900'}`;
    clear(banner);
    banner.appendChild(icon(ctx.sync.online ? 'info' : 'wifi-off', 'w-3.5 h-3.5 shrink-0'));
    banner.appendChild(h('span', { class: 'flex-1' }, bannerText));
    if (pending > 0 && ctx.sync.online && typeof ctx.backend.flushQueue === 'function') {
      banner.appendChild(h('button', { type: 'button', class: 'font-bold underline shrink-0', onclick: () => ctx.backend.flushQueue() }, 'Kirim sekarang'));
    }
  } else {
    banner.hidden = true;
  }
}

function renderDashboard() {
  const session = currentSession();
  if (!session) return;
  const items = session.items || [];
  const total = items.length;
  const pending = items.filter((i) => i.status === STATUS.PENDING).length;
  const variance = items.filter((i) => i.status === STATUS.VARIANCE).length;
  const counted = items.filter((i) => i.status === STATUS.COUNTED).length;
  const verified = items.filter((i) => i.status === STATUS.VERIFIED).length;
  const done = total - pending;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  const pctVerified = total > 0 ? Math.round((verified / total) * 100) : 0;

  qs('#dashSessionLabel').textContent = `${session.code} • ${SESSION_STATUS_LABEL[session.status] || session.status}`;
  qs('#dashProgressBar').style.width = `${pct}%`;
  qs('#dashProgressBarOuter').setAttribute('aria-valuenow', String(pct));
  qs('#dashProgressText').textContent = `${done} / ${total} barang sudah dihitung (${pct}%)`;
  qs('#dashVerifyText').textContent = `Sudah dihitung: ${counted} • Selisih: ${variance} • Terverifikasi: ${verified} (${pctVerified}%)`;
  qs('#statTotal').textContent = String(total);
  qs('#statPending').textContent = String(pending);
  qs('#statVariant').textContent = String(variance);
  qs('#statVerified').textContent = String(verified);
}

function renderFormControls() {
  const wh = warehouse();
  const areaText = (ctx.ui.subWarehouse === 'ALL' ? 'Semua Sub Gudang' : ctx.ui.subWarehouse) +
    ' • ' + (ctx.ui.areas.length === 0 ? 'Semua Area' : ctx.ui.areas.join(', '));
  qs('#activeAreaLabel').textContent = areaText;
  const sel = qs('#mobileItemDropdown');
  // Dropdown = pilih nama barang untuk dihitung: semua item pada filter area/pencarian,
  // tanpa menampilkan area, dan yang belum dihitung diletakkan di atas.
  const items = dropdownItems();
  const pending = items.filter((i) => i.status === STATUS.PENDING);
  const done = items.filter((i) => i.status !== STATUS.PENDING);
  setChildren(sel, [
    h('option', { value: '' }, `-- Pilih Nama Barang (${pending.length} belum / ${items.length} total) --`),
    ...(pending.length ? [h('optgroup', { label: 'Belum di-SO' }, pending.map((i) => dropdownOption(i)))] : []),
    ...(done.length ? [h('optgroup', { label: 'Sudah di-SO' }, done.map((i) => dropdownOption(i)))] : []),
  ]);
  sel.value = '';
  const session = currentSession();
  const editable = session && session.status === 'OPEN';
  qs('#btnScanForm').disabled = false;
  qs('#fabAddManual').hidden = ctx.ui.view !== 'FORM_SO' || !editable;
  if (wh) qs('#btnOpenArea').hidden = false;
}

function matchesArea(item) {
  if (ctx.ui.areas.length === 0) return true;
  const wh = warehouse();
  const codes = ctx.ui.areas.map((name) => {
    const a = wh?.areas.find((x) => x.code === name);
    return a ? a.id : null;
  }).filter(Boolean);
  const byId = item.areaId && codes.includes(item.areaId);
  const byCode = item.area && ctx.ui.areas.includes(item.area);
  return Boolean(byId || byCode);
}

function matchesSub(item) {
  if (ctx.ui.subWarehouse === 'ALL') return true;
  const wh = warehouse();
  const sub = wh?.subWarehouses.find((s) => s.name === ctx.ui.subWarehouse);
  return (sub && item.subWarehouseId === sub.id) || item.subWarehouse === ctx.ui.subWarehouse;
}

/** Item untuk dropdown "Pilih Nama Barang": ikut filter sub gudang/area/pencarian, tanpa teks area. */
function dropdownItems() {
  const session = currentSession();
  if (!session) return [];
  const q = (ctx.ui.search || '').trim().toLowerCase();
  return (session.items || [])
    .filter((item) => matchesSub(item) && matchesArea(item) && !ctx.ui.hiddenIds.has(item.id))
    .filter((item) => !q || `${item.name} ${item.sku} ${item.barcode}`.toLowerCase().includes(q))
    .sort((a, b) => {
      const ap = a.status === STATUS.PENDING ? 0 : 1;
      const bp = b.status === STATUS.PENDING ? 0 : 1;
      if (ap !== bp) return ap - bp;
      return String(a.name).localeCompare(String(b.name), 'id');
    });
}

function dropdownOption(item) {
  return h('option', { value: item.id }, item.name);
}

function filteredItems() {
  const session = currentSession();
  if (!session) return [];
  const q = (ctx.ui.search || '').trim().toLowerCase();
  return (session.items || []).filter((item) => {
    if (!matchesSub(item)) return false;
    if (!matchesArea(item)) return false;
    if (ctx.ui.hiddenIds.has(item.id)) return false;
    if (ctx.ui.filter === 'PENDING' && item.status !== STATUS.PENDING) return false;
    // Default daftar FORM SO hanya menampilkan barang yang SUDAH di-SO (bukan semua item).
    if (ctx.ui.filter !== 'PENDING' && ctx.ui.filter !== 'ALL' && item.status === STATUS.PENDING) return false;
    if (q) {
      const hay = `${item.name} ${item.sku} ${item.barcode} ${item.area} ${item.subWarehouse}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function displayStatus(item) {
  const p = perms();
  if (p.canSeeSystemQty) return { status: item.status, label: STATUS_LABEL[item.status] || item.status, cls: STATUS_BADGE_CLASS[item.status] || STATUS_BADGE_CLASS[STATUS.PENDING] };
  if (item.status === STATUS.PENDING) return { status: item.status, label: STATUS_LABEL[STATUS.PENDING], cls: STATUS_BADGE_CLASS[STATUS.PENDING] };
  return { status: STATUS.COUNTED, label: 'Sudah Dihitung', cls: STATUS_BADGE_CLASS[STATUS.COUNTED] };
}

function itemRowElement(item, session) {
  const ds = displayStatus(item);
  const p = perms();
  const locked = session.status !== 'OPEN';
  return h('button', {
    type: 'button',
    class: `vlist-row w-full text-left bg-white hover:bg-blue-50/40 rounded-2xl p-3 border ${ds.status === STATUS.VARIANCE ? 'border-rose-200' : 'border-slate-200'} shadow-sm transition flex items-center justify-between gap-2 ${locked ? 'opacity-60' : ''}`,
    'data-item-id': item.id,
    onclick: () => openCountModal(item.id),
  }, [
    h('div', { class: 'min-w-0' }, [
      h('p', { class: 'text-xs font-extrabold text-slate-800 truncate' }, item.name),
      h('p', { class: 'text-[11px] text-slate-500 mt-0.5 truncate' },
        `${item.subWarehouse || 'Tanpa sub'} • Area ${item.area || '—'}${item.isFoundItem ? ' • Temuan' : ''}`),
    ]),
    h('div', { class: 'flex items-center gap-1.5 shrink-0' }, [
      (p.canSeeSystemQty && item.physQty !== null && item.physQty !== undefined)
        ? h('span', { class: 'text-[10px] font-bold text-slate-500' }, formatQty(item.physQty))
        : null,
      h('span', { class: `text-[10px] font-bold px-2.5 py-1 rounded-full ${ds.cls}` }, ds.label),
    ]),
  ]);
}

const VLIST_ROW_PX = 62;
const VLIST_GAP_PX = 8;
const VLIST_OVERSCAN = 4;

/** Virtualisasi daftar item: hanya merender baris di sekitar viewport (skala ribuan item). */
function renderVirtualList(container, items, session) {
  const total = items.length;
  const rowH = VLIST_ROW_PX;
  const gap = VLIST_GAP_PX;
  const step = rowH + gap;
  const totalH = total * rowH + Math.max(0, total - 1) * gap;
  const scroller = container.closest('.app-main') || container.closest('[data-scroll]') || null;

  const spacer = h('div', { class: 'vlist-spacer', style: { height: `${totalH}px` } });
  const win = h('div', { class: 'vlist-window' });
  container.className = 'vlist pb-16';
  setChildren(container, [spacer, win]);

  let first = -1;
  let last = -1;
  let raf = null;

  function viewport() {
    // Posisi container relatif terhadap area scroll yang terlihat.
    const cRect = typeof container.getBoundingClientRect === 'function' ? container.getBoundingClientRect() : null;
    if (scroller && cRect) {
      const sRect = scroller.getBoundingClientRect();
      if (sRect.height > 0) {
        return { top: Math.max(0, sRect.top - cRect.top), height: sRect.height };
      }
    }
    if (cRect && cRect.height > 0 && typeof window !== 'undefined' && window.innerHeight) {
      return { top: Math.max(0, -cRect.top), height: window.innerHeight };
    }
    // Lingkungan tanpa layout (mis. happy-dom / jsdom): tampilkan jendela awal saja.
    return { top: 0, height: 900 };
  }

  function paint(force = false) {
    const vp = viewport();
    const start = Math.max(0, Math.floor(vp.top / step) - VLIST_OVERSCAN);
    const count = Math.ceil(vp.height / step) + VLIST_OVERSCAN * 2;
    const end = Math.min(total, start + count);
    if (!force && start === first && end === last) return;
    first = start;
    last = end;
    clear(win);
    win.style.transform = `translateY(${start * step}px)`;
    const frag = document.createDocumentFragment();
    for (let i = start; i < end; i += 1) frag.appendChild(itemRowElement(items[i], session));
    win.appendChild(frag);
  }

  paint(true);
  const onScroll = () => {
    if (raf) return;
    raf = (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb) => setTimeout(cb, 16))(() => {
      raf = null;
      paint();
    });
  };
  const target = scroller || container;
  // Lepas listener render sebelumnya agar tidak menumpuk.
  if (renderVirtualList._cleanup) renderVirtualList._cleanup();
  target.addEventListener('scroll', onScroll, { passive: true });
  renderVirtualList._cleanup = () => {
    target.removeEventListener('scroll', onScroll);
    renderVirtualList._cleanup = null;
  };
}

function renderItemList() {
  const container = qs('#itemListContainer');
  const items = filteredItems();
  const session = currentSession();
  if (!session) {
    setChildren(container, [h('div', { class: 'bg-white border border-dashed border-slate-300 rounded-2xl p-6 text-center text-xs text-slate-400' }, 'Belum ada sesi.')]);
    return;
  }
  if (items.length === 0) {
    const total = (session.items || []).length;
    const pendingCount = (session.items || []).filter((i) => i.status === STATUS.PENDING).length;
    const onlyDone = ctx.ui.filter !== 'PENDING' && ctx.ui.filter !== 'ALL';
    let msg = 'Tidak ada barang pada filter/pencarian ini.';
    let hint = null;
    if (total === 0) {
      msg = 'Belum ada barang di sesi ini.';
      hint = perms().settings
        ? 'Daftar barang diambil dari Stok Harian: unggah di menu Upload Data, lalu daftar barang otomatis masuk ke sesi ini.'
        : 'Minta Admin/Supervisor mengunggah Stok Harian di menu Upload Data.';
    } else if (onlyDone && pendingCount > 0) {
      msg = 'Belum ada barang yang di-SO.';
      hint = `Pilih nama barang pada dropdown di atas untuk mulai menghitung (${pendingCount} barang belum di-SO).`;
    }
    setChildren(container, [h('div', { class: 'bg-white border border-dashed border-slate-300 rounded-2xl p-6 text-center text-xs text-slate-400 space-y-1' }, [
      h('p', {}, msg),
      hint ? h('p', { class: 'text-[10px] text-slate-400' }, hint) : null,
      total > 0 && ctx.ui.areas.length > 0 ? h('button', { type: 'button', class: 'text-blue-600 font-bold', onclick: resetFilters }, 'Reset filter area') : null,
      total === 0 && perms().settings
        ? h('button', { type: 'button', class: 'text-blue-600 font-bold', onclick: () => syncSessionFromMaster() }, 'Muat daftar barang dari Stok Harian')
        : null,
      total > 0 && onlyDone && pendingCount > 0
        ? h('button', { type: 'button', class: 'text-blue-600 font-bold', onclick: () => setFilter('PENDING') }, `Lihat ${pendingCount} barang belum di-SO`)
        : null,
    ])]);
    return;
  }
  // Daftar besar → virtualisasi; daftar kecil → render biasa (lebih sederhana & ramah pembaca layar).
  if (items.length > 60) {
    renderVirtualList(container, items, session);
    return;
  }
  container.className = '';
  const frag = document.createDocumentFragment();
  for (const item of items) frag.appendChild(itemRowElement(item, session));
  setChildren(container, [frag]);
}

function renderVariantList() {
  const container = qs('#variantListContainer');
  const session = currentSession();
  const p = perms();
  const items = (session?.items || []).filter((i) => i.status === STATUS.VARIANCE);
  if (!p.variant) { setChildren(container, []); return; }
  if (items.length === 0) {
    setChildren(container, [h('div', { class: 'bg-white border border-dashed border-emerald-300 rounded-2xl p-6 text-center text-xs text-emerald-600 font-semibold' }, 'Semua stok sudah sesuai / terverifikasi.')]);
    return;
  }
  setChildren(container, items.map((item) => h('button', {
    type: 'button',
    class: 'w-full text-left bg-white hover:bg-rose-50/40 rounded-2xl p-3 border border-rose-200 shadow-sm transition flex items-center justify-between gap-2',
    onclick: () => openCountModal(item.id),
  }, [
    h('div', { class: 'min-w-0' }, [
      h('p', { class: 'text-xs font-extrabold text-slate-800 truncate' }, item.name),
      h('p', { class: 'text-[11px] text-slate-500 mt-0.5 truncate' },
        `${item.subWarehouse || 'Tanpa sub'} • Area ${item.area || '—'} • Sistem ${formatQty(item.sysQty)} ${item.baseUnit} • Fisik ${formatQty(item.physQty)} ${item.baseUnit}`),
    ]),
    h('span', { class: 'shrink-0 text-[10px] font-bold px-2.5 py-1 rounded-full bg-rose-100 text-rose-700' },
      `Selisih ${formatSigned(Number(item.physQty) - Number(item.sysQty))}`),
  ])));
}

function renderNav() {
  const map = { DONE: 'nav-ALL', PENDING: 'nav-PENDING', VARIANT: 'nav-VARIANT' };
  for (const [key, id] of Object.entries(map)) {
    const el = qs(`#${id}`);
    if (!el) continue;
    const active = (key === 'VARIANT' && ctx.ui.view === 'VARIANT') || (key !== 'VARIANT' && ctx.ui.view === 'FORM_SO' && ctx.ui.filter === key);
    const base = 'flex flex-col items-center justify-center gap-0.5 text-[10px] py-1 rounded-lg';
    el.className = `${base} ${active ? 'text-blue-600 font-semibold' : (key === 'BARCODE' ? '' : 'text-slate-400 font-medium')}`;
  }
  const bc = qs('#nav-BARCODE');
  if (bc) bc.className = 'flex flex-col items-center justify-center gap-0.5 text-amber-600 text-[10px] font-semibold py-1 rounded-lg';
}

/* ======================================================================
 * VIEW / FILTER
 * ==================================================================== */
function switchView(view) {
  const p = perms();
  if (view === 'VARIANT' && !p.variant) {
    showToast('Akses Varian khusus Checker/Supervisor/Admin', { tone: 'error' });
    return;
  }
  ctx.ui.view = view;
  for (const v of ['DASHBOARD', 'FORM_SO', 'VARIANT']) {
    qs(`#view-${v}`).classList.toggle('hidden', v !== view);
  }
  savePrefPrefs();
  renderAll();
}

function setFilter(filter) {
  if (filter === 'VARIANT') { switchView('VARIANT'); return; }
  ctx.ui.filter = filter;
  if (ctx.ui.view !== 'FORM_SO') switchView('FORM_SO');
  else { savePrefPrefs(); renderAll(); }
}

function resetFilters() {
  ctx.ui.subWarehouse = 'ALL';
  ctx.ui.areas = [];
  ctx.ui.search = '';
  qs('#searchInput').value = '';
  savePrefPrefs();
  renderAll();
}

/* ======================================================================
 * AREA SETUP
 * ==================================================================== */
const areaDraft = { subWarehouse: 'ALL', areas: [] };

function openAreaSetup() {
  const wh = warehouse();
  if (!wh) return;
  areaDraft.subWarehouse = ctx.ui.subWarehouse;
  areaDraft.areas = [...ctx.ui.areas];
  qs('#setupWarehouseDisplay').value = `${wh.code} — ${wh.name}`;
  const subSel = qs('#setupSubWarehouse');
  setChildren(subSel, [
    h('option', { value: 'ALL' }, 'Semua Sub Gudang'),
    ...wh.subWarehouses.map((s) => h('option', { value: s.name }, s.name)),
  ]);
  subSel.value = areaDraft.subWarehouse;
  subSel.onchange = () => {
    areaDraft.subWarehouse = subSel.value;
    renderAreaChips();
  };
  renderAreaChips();
  openModal('areaSetupModal');
}

function areasForSub(wh, subName) {
  if (subName === 'ALL') return wh.areas;
  const sub = wh.subWarehouses.find((s) => s.name === subName);
  if (!sub) return [];
  const linked = wh.areas.filter((a) => a.subWarehouseId === sub.id);
  return linked.length ? linked : wh.areas.filter((a) => !a.subWarehouseId);
}

function renderAreaChips() {
  const wh = warehouse();
  if (!wh) return;
  const list = areasForSub(wh, areaDraft.subWarehouse);
  const box = qs('#setupAreaChips');
  if (list.length === 0) {
    setChildren(box, [h('p', { class: 'text-[11px] text-slate-400' }, 'Belum ada area terdaftar untuk sub gudang ini. Admin dapat menambahkannya di Pengaturan → List Gudang.')]);
    return;
  }
  setChildren(box, list.map((area) => {
    const active = areaDraft.areas.includes(area.code);
    return h('button', {
      type: 'button',
      class: `px-3 py-1.5 rounded-xl text-xs font-bold border transition ${active ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-slate-700 border-slate-300'}`,
      'aria-pressed': active ? 'true' : 'false',
      onclick: () => {
        if (areaDraft.areas.includes(area.code)) areaDraft.areas = areaDraft.areas.filter((a) => a !== area.code);
        else areaDraft.areas.push(area.code);
        renderAreaChips();
      },
    }, area.code);
  }));
}

function toggleAllAreas() {
  const wh = warehouse();
  if (!wh) return;
  const list = areasForSub(wh, areaDraft.subWarehouse).map((a) => a.code);
  const allSelected = list.length > 0 && list.every((c) => areaDraft.areas.includes(c));
  areaDraft.areas = allSelected ? areaDraft.areas.filter((c) => !list.includes(c)) : Array.from(new Set([...areaDraft.areas, ...list]));
  renderAreaChips();
}

function applyAreaSetup() {
  ctx.ui.subWarehouse = areaDraft.subWarehouse;
  ctx.ui.areas = areaDraft.areas.filter((code) => {
    const wh = warehouse();
    return wh && wh.areas.some((a) => a.code === code);
  });
  closeModal('areaSetupModal');
  savePrefPrefs();
  switchView('FORM_SO');
}

/* ======================================================================
 * COUNT / VERIFY FLOWS
 * ==================================================================== */
function findItem(itemId) {
  const session = currentSession();
  if (!session) return null;
  return session.items.find((i) => i.id === itemId) || null;
}

function unitAllowsDecimal(item, unit) {
  const factor = factorForUnit(item, unit);
  if (DECIMAL_UNITS.has(String(item.baseUnit || '').toLowerCase())) return true;
  if (factor !== null && !Number.isInteger(factor)) return true;
  return false;
}

function openCountModal(itemId) {
  const session = currentSession();
  const item = findItem(itemId);
  if (!session || !item) return;
  if (String(item.id).startsWith('pending-')) {
    showToast('Barang ini masih menunggu sinkronisasi. Coba lagi sebentar.');
    return;
  }
  const p = perms();
  ctx.ui.countItemId = itemId;
  const ds = displayStatus(item);

  qs('#countModalName').textContent = item.name;
  qs('#countModalLocation').textContent = `${item.subWarehouse || 'Tanpa sub'} • Area ${item.area || '—'}${item.isFoundItem ? ' • Temuan manual' : ''}`;
  qs('#countModalSku').textContent = item.sku ? `SKU/Barcode: ${item.sku}` : '';
  const st = qs('#countModalStatus');
  st.textContent = ds.label;
  st.className = `text-[10px] font-bold px-2 py-0.5 rounded-full ${ds.cls}`;

  const sessionLocked = session.status !== 'OPEN';
  const sysBox = qs('#countSystemInfo');
  sysBox.classList.toggle('hidden', !p.canSeeSystemQty);
  qs('#countSystemQty').textContent = `${formatQty(item.sysQty)} ${item.baseUnit}`;
  const prevInfo = qs('#countPrevInfo');
  if (p.canSeeSystemQty && item.physQty !== null && item.physQty !== undefined) {
    prevInfo.classList.remove('hidden');
    qs('#countPrevQty').textContent = item.inputQty !== null && item.inputQty !== undefined
      ? `${formatQty(item.inputQty)} ${item.inputUnit || item.baseUnit} (= ${formatQty(item.physQty)} ${item.baseUnit})`
      : `${formatQty(item.physQty)} ${item.baseUnit}`;
  } else {
    prevInfo.classList.add('hidden');
  }
  const verifyInfo = qs('#countVerifyInfo');
  if (item.status === STATUS.VERIFIED) {
    verifyInfo.classList.remove('hidden');
    verifyInfo.textContent = `Terverifikasi ${item.verifiedAt ? formatDateTime(item.verifiedAt) : ''}${item.verifiedNote ? ` — ${item.verifiedNote}` : ''}. Menyimpan hitungan baru akan membatalkan verifikasi (tercatat di audit log).`;
  } else {
    verifyInfo.classList.add('hidden');
  }

  // Satuan: hanya dari daftar konversi item (jika ada)
  const options = getUnitOptions(item);
  const unitSel = qs('#countUnitSelect');
  setChildren(unitSel, options.map((o) => h('option', { value: o.unit },
    o.factorToBase === 1 ? `${o.unit} (dasar)` : `${o.unit} (= ${formatQty(o.factorToBase)} ${item.baseUnit})`)));
  unitSel.value = item.inputUnit && options.some((o) => o.unit === item.inputUnit) ? item.inputUnit : options[0].unit;
  unitSel.disabled = sessionLocked;

  const input = qs('#countPhysicalInput');
  input.value = item.inputQty !== null && item.inputQty !== undefined ? formatQty(item.inputQty) : '';
  input.disabled = sessionLocked;
  input.readOnly = false;
  const note = qs('#countNoteInput');
  note.value = item.note || '';
  note.disabled = sessionLocked;
  qs('#countError').classList.add('hidden');

  const btnSave = qs('#btnSaveCount');
  btnSave.disabled = sessionLocked;
  btnSave.textContent = sessionLocked ? `Sesi ${SESSION_STATUS_LABEL[session.status] || session.status}` : 'Simpan Hitungan';

  const btnVerify = qs('#btnVerifyVariant');
  btnVerify.hidden = !(p.canVerify && item.status === STATUS.VARIANCE && !sessionLocked);

  updateConvertHint(item);
  openModal('countModal', { focusEl: sessionLocked ? null : '#countPhysicalInput' });
}

function updateConvertHint(item) {
  const hint = qs('#countConvertHint');
  const raw = qs('#countPhysicalInput').value;
  const unit = qs('#countUnitSelect').value;
  const factor = factorForUnit(item, unit);
  if (!raw || factor === null || factor === 1) { hint.classList.add('hidden'); return; }
  const parsed = parseQty(raw.replace('.', ','), { allowDecimals: true });
  if (!parsed.ok) { hint.classList.add('hidden'); return; }
  const base = Math.round(parsed.value * factor * 10000) / 10000;
  hint.textContent = `${formatQty(parsed.value)} ${unit} = ${formatQty(base)} ${item.baseUnit}${perms().canSeeSystemQty ? ` (Sistem: ${formatQty(item.sysQty)} ${item.baseUnit})` : ''}`;
  hint.classList.remove('hidden');
}

function showCountError(msg) {
  const el = qs('#countError');
  el.textContent = msg;
  el.classList.remove('hidden');
}

function readCountForm() {
  const item = findItem(ctx.ui.countItemId);
  if (!item) return { ok: false, message: 'Barang tidak ditemukan.' };
  const unit = qs('#countUnitSelect').value;
  const raw = qs('#countPhysicalInput').value;
  const allowDecimals = unitAllowsDecimal(item, unit);
  const parsed = parseQty(raw, { allowDecimals });
  if (!parsed.ok) return { ok: false, message: parsed.message };
  const conv = toBaseQty(item, parsed.value, unit);
  if (!conv.ok) return { ok: false, message: conv.message };
  return { ok: true, item, qty: parsed.value, unit, baseQty: conv.baseQty };
}

async function submitCount() {
  const session = currentSession();
  const p = perms();
  if (!session || session.status !== 'OPEN') { showCountError('Sesi sudah ditutup/terkunci.'); return; }
  const form = readCountForm();
  if (!form.ok) { showCountError(form.message); return; }
  const item = form.item;
  const note = qs('#countNoteInput').value.trim();

  const applied = applyCount(item, { physQty: form.qty, unit: form.unit, note }, {
    canSeeSystemQty: p.canSeeSystemQty,
    sessionLocked: session.status !== 'OPEN',
  });
  if (!applied.ok) { showCountError(applied.message); return; }

  const nextItem = { ...applied.item, inputQty: form.qty, inputUnit: form.unit, physQty: form.baseQty, isSynced: false };
  if (!p.canSeeSystemQty) nextItem.status = STATUS.COUNTED;
  const log = {
    id: `pending-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    sessionId: session.code,
    time: new Date().toISOString(),
    userId: ctx.user.id,
    user: ctx.user.name,
    role: ctx.user.role,
    action: 'COUNT',
    itemId: item.id,
    itemName: item.name,
    detail: applied.log.detail,
    oldQty: item.physQty,
    newQty: form.baseQty,
    unit: item.baseUnit,
    statusBefore: p.canSeeSystemQty ? item.status : null,
    statusAfter: p.canSeeSystemQty ? nextItem.status : null,
    isSynced: false,
  };

  try {
    if (ctx.backend.kind === 'cloud') {
      const { opId } = ctx.backend.saveCount(ctx.token, item.id, form.qty, form.unit, note);
      log.id = `pending-${opId}`;
      replaceItem(session, item.id, nextItem);
      session.auditLogs.push(log);
      closeModal('countModal');
      showToast('Tersimpan di perangkat — menunggu sinkronisasi');
      savePrefPrefs();
      noteLocalChange();
      renderAll();
    } else {
      const res = await ctx.backend.saveCount(ctx.token, item.id, form.qty, form.unit, note);
      replaceItem(session, item.id, { ...nextItem, ...res.item, isSynced: true });
      session.auditLogs.push({ ...res.log, isSynced: true });
      closeModal('countModal');
      showToast(p.canSeeSystemQty ? `Tersimpan (${STATUS_LABEL[res.item.status] || res.item.status})` : 'Tersimpan — menunggu verifikasi', { tone: 'success' });
      noteLocalChange();
      renderAll();
    }
  } catch (err) {
    showCountError(String(err?.message || 'Gagal menyimpan hitungan.'));
  }
}

function replaceItem(session, itemId, next) {
  const idx = session.items.findIndex((i) => i.id === itemId);
  if (idx >= 0) session.items[idx] = { ...session.items[idx], ...next };
}

function openVerifyModal() {
  const item = findItem(ctx.ui.countItemId);
  if (!item) return;
  const p = perms();
  if (!p.canVerify) { showToast('Hanya Checker/Supervisor/Admin yang dapat memverifikasi.', { tone: 'error' }); return; }
  if (item.status !== STATUS.VARIANCE) { showToast('Hanya barang Selisih yang dapat diverifikasi.', { tone: 'error' }); return; }
  ctx.ui.verifyItemId = item.id;
  qs('#verifyItemName').textContent = `${item.name} — ${item.subWarehouse || 'Tanpa sub'} • Area ${item.area || '—'}`;
  qs('#verifySysQty').textContent = `${formatQty(item.sysQty)} ${item.baseUnit}`;
  qs('#verifyPhysQty').textContent = `${formatQty(item.physQty)} ${item.baseUnit}`;
  const diff = Number(item.physQty) - Number(item.sysQty);
  qs('#verifyDiff').textContent = `${formatSigned(diff)} ${item.baseUnit}`;
  qs('#verifyReasonInput').value = '';
  openModal('verifyModal', { focusEl: '#verifyReasonInput' });
}

async function confirmVerify() {
  const session = currentSession();
  const item = findItem(ctx.ui.verifyItemId || ctx.ui.countItemId);
  const p = perms();
  if (!session || !item) return;
  const reason = qs('#verifyReasonInput').value.trim();
  const applied = applyVerify(item, { reason, canVerify: canVerifyRole(p), sessionLocked: session.status !== 'OPEN' });
  if (!applied.ok) { showToast(applied.message, { tone: 'error' }); return; }

  try {
    if (ctx.backend.kind === 'cloud') {
      const { opId } = ctx.backend.verifyItem(ctx.token, item.id, reason);
      replaceItem(session, item.id, { ...applied.item, isSynced: false });
      session.auditLogs.push({
        id: `pending-${opId}`, sessionId: session.code, time: new Date().toISOString(),
        userId: ctx.user.id, user: ctx.user.name, role: ctx.user.role, action: 'VERIFY',
        itemId: item.id, itemName: item.name, detail: applied.log.detail,
        oldQty: item.physQty, newQty: item.physQty, unit: item.baseUnit,
        statusBefore: STATUS.VARIANCE, statusAfter: STATUS.VERIFIED, isSynced: false,
      });
      closeModal('verifyModal');
      closeModal('countModal');
      showToast('Verifikasi tersimpan di perangkat — menunggu sinkronisasi');
      renderAll();
    } else {
      const res = await ctx.backend.verifyItem(ctx.token, item.id, reason);
      replaceItem(session, item.id, { ...applied.item, ...res.item, isSynced: true });
      session.auditLogs.push({ ...res.log, isSynced: true });
      closeModal('verifyModal');
      closeModal('countModal');
      showToast('Barang berhasil diverifikasi', { tone: 'success' });
      renderAll();
    }
  } catch (err) {
    showToast(String(err?.message || 'Gagal verifikasi'), { tone: 'error' });
  }
}

/* ======================================================================
 * TAMBAH BARANG TEMUAN
 * ==================================================================== */
function openAddManual() {
  const session = currentSession();
  if (!session || session.status !== 'OPEN') { showToast('Sesi terkunci/ditutup.', { tone: 'error' }); return; }
  const wh = warehouse();
  qs('#manualName').value = '';
  qs('#manualQty').value = '';
  qs('#manualNote').value = '';
  qs('#manualUnit').value = 'Pcs';
  qs('#manualError').classList.add('hidden');
  const areaSel = qs('#manualArea');
  const options = ctx.ui.areas.length
    ? wh.areas.filter((a) => ctx.ui.areas.includes(a.code))
    : wh.areas;
  setChildren(areaSel, [
    h('option', { value: '' }, '-- Pilih Area --'),
    ...options.map((a) => h('option', { value: a.id }, `${a.code}${a.subWarehouseId ? ` (${(wh.subWarehouses.find((s) => s.id === a.subWarehouseId) || {}).name || ''})` : ''}`)),
  ]);
  if (options.length === 1) areaSel.value = options[0].id;
  openModal('addManualModal', { focusEl: '#manualName' });
}

function showManualError(msg) {
  const el = qs('#manualError');
  el.textContent = msg;
  el.classList.remove('hidden');
}

async function saveManualItem() {
  const session = currentSession();
  if (!session) return;
  const name = qs('#manualName').value.trim();
  if (!name) { showManualError('Nama barang wajib diisi.'); return; }
  const wh = warehouse();
  const areaId = qs('#manualArea').value || null;
  const area = wh.areas.find((a) => a.id === areaId) || null;
  const baseUnit = (qs('#manualUnit').value.trim() || 'Pcs').slice(0, 20);
  const qtyRaw = qs('#manualQty').value.trim();
  let qty = null;
  if (qtyRaw) {
    const parsed = parseQty(qtyRaw, { allowDecimals: DECIMAL_UNITS.has(baseUnit.toLowerCase()) });
    if (!parsed.ok) { showManualError(parsed.message); return; }
    qty = parsed.value;
  }
  const note = qs('#manualNote').value.trim();
  const payload = {
    name, baseUnit, inputQty: qty, inputUnit: baseUnit, note,
    areaId, subWarehouseId: area?.subWarehouseId || null,
  };
  try {
    if (ctx.backend.kind === 'cloud') {
      const { opId } = ctx.backend.addFoundItem(ctx.token, session.code, payload);
      const tempId = `pending-${opId}`;
      const status = qty === null ? STATUS.PENDING : (qty === 0 ? STATUS.COUNTED : STATUS.VARIANCE);
      session.items.push({
        ...payload,
        id: tempId, sku: 'MENUNGGU…', barcode: '', sessionCode: session.code,
        subWarehouse: (wh.subWarehouses.find((s) => s.id === payload.subWarehouseId) || {}).name || '',
        area: area?.code || '', units: [], sysQty: 0, physQty: qty, inputQty: qty, inputUnit: baseUnit,
        status, isFoundItem: true, countedAt: qty === null ? null : new Date().toISOString(),
        verifiedAt: null, verifiedBy: null, verifiedNote: '', isSynced: false,
      });
      session.auditLogs.push({
        id: `pending-${opId}`, sessionId: session.code, time: new Date().toISOString(), userId: ctx.user.id,
        user: ctx.user.name, role: ctx.user.role, action: 'ADD_FOUND', itemId: tempId, itemName: name,
        detail: 'Barang temuan ditambahkan', oldQty: null, newQty: qty, unit: baseUnit,
        statusBefore: null, statusAfter: status, isSynced: false,
      });
      closeModal('addManualModal');
      showToast('Barang temuan disimpan di perangkat — menunggu sinkronisasi');
      renderAll();
      return;
    }
    const res = await ctx.backend.addFoundItem(ctx.token, session.code, payload);
    session.items.push({ ...res.item, isSynced: true });
    session.auditLogs.push({ ...res.log, isSynced: true });
    closeModal('addManualModal');
    showToast('Barang temuan ditambahkan', { tone: 'success' });
    renderAll();
  } catch (err) {
    showManualError(String(err?.message || 'Gagal menyimpan barang temuan.'));
  }
}

/* ======================================================================
 * BARCODE SCANNER
 * ==================================================================== */
function openScanModal() {
  qs('#manualBarcodeInput').value = '';
  qs('#scanError').classList.add('hidden');
  setChildren(qs('#scanResults'), []);
  openModal('scanModal', { focusEl: '#manualBarcodeInput' });
}

function stopBarcodeCamera() {
  ctx.scan.running = false;
  if (ctx.scan.raf) { cancelAnimationFrame(ctx.scan.raf); ctx.scan.raf = null; }
  if (ctx.scan.stream) {
    ctx.scan.stream.getTracks().forEach((t) => { try { t.stop(); } catch { /* ignore */ } });
    ctx.scan.stream = null;
  }
  const video = qs('#barcodeVideo');
  if (video) {
    try { video.pause(); } catch { /* ignore */ }
    video.srcObject = null;
    video.classList.add('hidden');
  }
  qs('#barcodePlaceholder').classList.remove('hidden');
}

function showScanError(msg) {
  const el = qs('#scanError');
  el.textContent = msg;
  el.classList.remove('hidden');
}

async function startBarcodeCamera() {
  stopBarcodeCamera(); // cegah kebocoran kamera bila ditekan dua kali
  showScanError('');
  if (!navigator.mediaDevices?.getUserMedia) {
    showScanError('Browser ini tidak mendukung akses kamera. Gunakan input manual di bawah.');
    return;
  }
  if (!('BarcodeDetector' in window)) {
    showScanError('Auto-scan barcode tidak didukung browser ini (mis. Safari/iOS). Ketik kode secara manual di bawah.');
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } }, audio: false,
    });
    ctx.scan.stream = stream;
    const video = qs('#barcodeVideo');
    video.srcObject = stream;
    video.muted = true;
    video.setAttribute('playsinline', '');
    await video.play();
    video.classList.remove('hidden');
    qs('#barcodePlaceholder').classList.add('hidden');

    if (!('BarcodeDetector' in window)) return;
    let detector;
    try {
      detector = new BarcodeDetector({ formats: ['code_128', 'ean_13', 'ean_8', 'code_39', 'qr_code'] });
    } catch {
      showScanError('Format barcode tidak didukung. Gunakan input manual.');
      return;
    }
    ctx.scan.detector = detector;
    ctx.scan.running = true;
    let busy = false;
    const tick = async () => {
      if (!ctx.scan.running || !ctx.scan.stream) return;
      if (!busy && video.readyState >= 2) {
        busy = true;
        try {
          const codes = await detector.detect(video);
          if (codes && codes.length > 0) {
            const value = codes[0].rawValue;
            const now = Date.now();
            if (value && (value !== ctx.scan.lastCode || now - ctx.scan.lastAt > 2500)) {
              ctx.scan.lastCode = value;
              ctx.scan.lastAt = now;
              qs('#manualBarcodeInput').value = value;
              submitBarcode();
            }
          }
        } catch { /* frame tidak terbaca: abaikan */ } finally { busy = false; }
      }
      ctx.scan.raf = requestAnimationFrame(tick);
    };
    ctx.scan.raf = requestAnimationFrame(tick);
  } catch (err) {
    const denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
    showScanError(denied
      ? 'Izin kamera ditolak. Izinkan kamera di pengaturan browser atau gunakan input manual.'
      : 'Gagal membuka kamera. Pastikan koneksi HTTPS dan gunakan input manual bila perlu.');
  }
}

function closeScanAndCamera() {
  stopBarcodeCamera();
  closeModal('scanModal');
}

function findBarcodeCandidates(query) {
  const session = currentSession();
  if (!session) return [];
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const items = session.items || [];
  const exact = items.filter((i) => (i.sku || '').toLowerCase() === q || (i.barcode || '').toLowerCase() === q);
  if (exact.length) return exact;
  const starts = items.filter((i) => (i.name || '').toLowerCase().startsWith(q) || (i.sku || '').toLowerCase().startsWith(q));
  if (starts.length) return starts;
  if (q.length < 3) return [];
  return items.filter((i) => (i.name || '').toLowerCase().includes(q));
}

function submitBarcode() {
  const raw = qs('#manualBarcodeInput').value.trim();
  if (!raw) return;
  const candidates = findBarcodeCandidates(raw);
  const box = qs('#scanResults');
  if (candidates.length === 0) {
    setChildren(box, [h('p', { class: 'text-[11px] text-rose-600 font-semibold' }, `Barang "${raw}" tidak ditemukan di sesi ini.`)]);
    return;
  }
  if (candidates.length === 1) {
    closeScanAndCamera();
    openCountModal(candidates[0].id);
    return;
  }
  setChildren(box, [
    h('p', { class: 'text-[10px] font-bold text-slate-500' }, `${candidates.length} barang cocok — pilih:`),
    ...candidates.slice(0, 8).map((c) => h('button', {
      type: 'button',
      class: 'w-full text-left text-xs font-semibold bg-slate-50 hover:bg-blue-50 border border-slate-200 rounded-lg px-3 py-2 truncate',
      onclick: () => { closeScanAndCamera(); openCountModal(c.id); },
    }, `${c.name} — ${c.area || 'Tanpa area'}`)),
  ]);
}

/* ======================================================================
 * EXPORT
 * ==================================================================== */
function doExport(format = 'csv') {
  const session = currentSession();
  if (!session) { showToast('Tidak ada sesi aktif.', { tone: 'error' }); return; }
  const p = perms();
  const includeSystemQty = Boolean(p.canExportSystemQty);
  if (!includeSystemQty) showToast('Mode blind count: kolom stok sistem tidak disertakan.');
  const args = { session, includeSystemQty, generatedBy: `${ctx.user.name} (${ctx.user.role})` };
  if (format === 'json') {
    downloadBlob(`${safeFileName(`SO_${session.code}`)}.json`, buildJson(args), 'application/json;charset=utf-8');
  } else {
    downloadBlob(`${safeFileName(`SO_${session.code}`)}.csv`, `\uFEFF${buildCsv(args)}`, 'text/csv;charset=utf-8');
  }
  showToast('Laporan diunduh');
}

function exportArg() {
  const session = currentSession();
  if (!session) { showToast('Tidak ada sesi aktif.', { tone: 'error' }); return null; }
  const p = perms();
  return {
    session,
    includeSystemQty: Boolean(p.canExportSystemQty),
    generatedBy: `${ctx.user.name} (${ctx.user.role})`,
    warehouseName: warehouse()?.name || ctx.user.warehouseCode,
  };
}

function exportSummaryCsv() {
  const args = exportArg();
  if (!args) return;
  downloadBlob(`${safeFileName(`REKAP_${args.session.code}`)}.csv`, `\uFEFF${buildSummaryCsv(args)}`, 'text/csv;charset=utf-8');
  showToast('Rekap CSV diunduh');
}

/** Cetak ringkasan lewat iframe tersembunyi (tanpa popup, tanpa document.write). */
function openSummaryPrint(session, includeSystemQty, autoPrint) {
  const html = buildSummaryHtml({
    session,
    includeSystemQty,
    generatedBy: `${ctx.user.name} (${ctx.user.role})`,
    warehouseName: warehouse()?.name || ctx.user.warehouseCode,
  });
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const frame = h('iframe', {
    title: 'Ringkasan Stock Opname untuk dicetak',
    'aria-hidden': 'true',
    class: 'fixed w-0 h-0 border-0 opacity-0 pointer-events-none',
    style: { position: 'fixed', width: '0', height: '0', border: '0', opacity: '0', pointerEvents: 'none' },
  });
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    setTimeout(() => {
      try { frame.remove(); } catch { /* ignore */ }
      try { URL.revokeObjectURL(url); } catch { /* ignore */ }
    }, 60000);
  };
  frame.addEventListener('load', () => {
    try {
      const win = frame.contentWindow;
      if (autoPrint && win && typeof win.print === 'function') {
        win.focus();
        win.print();
      }
    } catch (err) {
      console.warn('[print]', err);
    }
    cleanup();
  });
  frame.src = url;
  document.body.appendChild(frame);
}

function exportSummaryPdf() {
  const args = exportArg();
  if (!args) return;
  openSummaryPrint(args.session, args.includeSystemQty, true);
}

function openExportSheet() {
  const session = currentSession();
  if (!session) { showToast('Tidak ada sesi aktif.', { tone: 'error' }); return; }
  const sheet = qs('#exportSheet');
  if (!sheet) return;
  renderExportSheet(sheet, {
    session, perms: perms(), user: ctx.user,
    warehouseName: warehouse()?.name || ctx.user.warehouseCode,
    onExportCsv: () => { closeModal('exportSheetModal'); doExport('csv'); },
    onExportJson: () => { closeModal('exportSheetModal'); doExport('json'); },
    onExportSummaryCsv: () => { closeModal('exportSheetModal'); exportSummaryCsv(); },
    onExportSummaryPdf: () => { closeModal('exportSheetModal'); exportSummaryPdf(); },
    onClose: () => closeModal('exportSheetModal'),
  });
  openModal('exportSheetModal');
}

/* ======================================================================
 * GANTI PIN
 * ==================================================================== */
function openChangePin() {
  qs('#cpOldPin').value = '';
  qs('#cpNewPin').value = '';
  qs('#cpConfirmPin').value = '';
  qs('#cpError').classList.add('hidden');
  openModal('changePinModal', { focusEl: '#cpOldPin' });
}

function showPinError(msg) {
  const el = qs('#cpError');
  el.textContent = msg;
  el.classList.remove('hidden');
}

async function confirmChangePin() {
  const oldPin = qs('#cpOldPin').value.trim();
  const newPin = qs('#cpNewPin').value.trim();
  const confirmPin = qs('#cpConfirmPin').value.trim();
  if (!/^\d{4,6}$/.test(oldPin)) { showPinError('PIN lama harus berupa angka.'); return; }
  const v = validateNewPin(newPin);
  if (!v.ok) { showPinError(v.message); return; }
  if (newPin !== confirmPin) { showPinError('Konfirmasi PIN baru tidak sama.'); return; }
  try {
    await ctx.backend.changePin(ctx.token, oldPin, newPin);
    if (ctx.user) ctx.user.mustChangePin = false;
    closeModal('changePinModal');
    showToast('PIN berhasil diganti', { tone: 'success' });
  } catch (err) {
    showPinError(String(err?.message || 'Gagal mengganti PIN.'));
  }
}

/* ======================================================================
 * SESI
 * ==================================================================== */
async function onSessionChange(code) {
  if (!ctx.state.sessions[code]) return;
  ctx.ui.sessionCode = code;
  ctx.ui.hiddenIds = new Set();
  ctx.ui.areas = [];
  ctx.ui.subWarehouse = 'ALL';
  savePrefPrefs();
  renderAll();
}

async function createNewSession() {
  if (!ctx.user) return;
  const whCode = ctx.user.warehouseCode;
  if ([...sessionsForWarehouse(ctx.state.sessions, whCode)].length > 0 && !window.confirm('Buat sesi baru untuk gudang ini? Sesi lama tetap tersimpan.')) {
    return;
  }
  const code = nextSessionCode(ctx.state.sessions, whCode);
  try {
    const res = await ctx.backend.createSession(ctx.token, whCode, code, '');
    ctx.state.sessions[res.code] = {
      id: res.id || res.code, code: res.code, warehouseCode: res.warehouseCode, status: res.status || 'OPEN',
      note: res.note || '', createdAt: res.createdAt || new Date().toISOString(), closedAt: null, closedBy: null,
      items: [], auditLogs: [],
    };
    ctx.ui.sessionCode = res.code;
    ctx.ui.hiddenIds = new Set();
    savePrefPrefs();
    showToast(`Sesi aktif: ${res.code}`);
    renderAll();
  } catch (err) {
    showToast(String(err?.message || 'Gagal membuat sesi'), { tone: 'error' });
  }
}

async function toggleSessionStatus() {
  const session = currentSession();
  const p = perms();
  if (!session) return;
  if (!p.canManageSessions) {
    showToast('Anda tidak memiliki izin mengunci/membuka sesi.', { tone: 'error' });
    return;
  }
  const next = session.status === 'OPEN' ? 'LOCKED' : 'OPEN';
  if (next === 'LOCKED' && !window.confirm('Kunci sesi ini? Semua hitungan tidak bisa diubah sampai sesi dibuka kembali.')) return;
  try {
    const res = await ctx.backend.setSessionStatus(ctx.token, session.code, next);
    session.status = res.session?.status || next;
    session.closedAt = res.session?.closedAt || null;
    if (res.log) session.auditLogs.push(res.log);
    showToast(next === 'LOCKED' ? 'Sesi dikunci' : 'Sesi dibuka kembali', { tone: 'success' });
    renderAll();
  } catch (err) {
    showToast(String(err?.message || 'Gagal mengubah status sesi'), { tone: 'error' });
  }
}

/* ======================================================================
 * PANEL ADMIN
 * ==================================================================== */
/** Menu panel: Upload Data · Audit Log · Pengaturan (sub-menu di dalamnya). */
const ADMIN_TABS = [
  { id: 'UPLOAD', label: 'Upload Data', perm: 'uploadData' },
  { id: 'AUDIT', label: 'Audit Log', perm: 'audit' },
  { id: 'SETTINGS', label: 'Pengaturan', perm: 'settings' },
];

/** Sub-menu Pengaturan: gudang, staf & PIN, hak akses, konversi, aplikasi. */
const SETTINGS_TABS = [
  { id: 'GUDANG', label: 'List Gudang', perm: 'settings' },
  { id: 'USERS', label: 'Staf & PIN', perm: 'settings', role: ROLE.ADMIN },
  { id: 'ROLES', label: 'Role Akses', perm: 'settings', role: ROLE.ADMIN },
  { id: 'KONVERSI', label: 'Konversi', perm: 'settings' },
  { id: 'APP', label: 'Aplikasi', perm: 'settings' },
];

function availableAdminTabs() {
  const p = perms();
  return ADMIN_TABS.filter((t) => p[t.perm] && (!t.role || ctx.user?.role === t.role));
}

function openAdminPanel(tab) {
  const tabs = availableAdminTabs();
  if (tabs.length === 0) {
    showToast('Anda tidak memiliki akses ke panel ini.', { tone: 'error' });
    return;
  }
  if (tab && tabs.some((t) => t.id === tab)) ctx.ui.adminTab = tab;
  if (!tabs.some((t) => t.id === ctx.ui.adminTab)) ctx.ui.adminTab = tabs[0].id;
  renderAdminTabs();
  renderAdminContent();
  openModal('adminModal');
}

function renderAdminTabs() {
  setChildren(qs('#adminTabs'), availableAdminTabs().map((t) => h('button', {
    type: 'button',
    class: `px-3 py-1.5 rounded-lg whitespace-nowrap ${t.id === ctx.ui.adminTab ? 'bg-blue-600 text-white' : 'text-slate-600 hover:bg-slate-100'}`,
    onclick: () => { ctx.ui.adminTab = t.id; renderAdminTabs(); renderAdminContent(); },
  }, t.label)));
}

function renderAdminContent() {
  const box = qs('#adminTabContent');
  const tab = ctx.ui.adminTab;
  if (!availableAdminTabs().some((t) => t.id === tab)) {
    setChildren(box, [h('p', { class: 'text-xs text-slate-500' }, 'Anda tidak memiliki akses ke tab ini.')]);
    return;
  }
  if (tab === 'UPLOAD') return renderAdminUpload(box);
  if (tab === 'AUDIT') return renderAdminAudit(box);
  if (tab === 'SETTINGS') return renderAdminSettings(box);
  setChildren(box, []);
}

function adminCard(children, extraClass = '') {
  return h('div', { class: `bg-white border border-slate-200 rounded-xl p-3 space-y-2 ${extraClass}` }, children);
}

function renderAdminWarehouses(box) {
  const whs = ctx.state.warehouses;
  const cards = whs.map((w) => {
    const nameInput = h('input', { type: 'text', value: w.name, class: 'flex-1 border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-semibold', 'aria-label': `Nama gudang ${w.code}` });
    const subs = h('input', { type: 'text', value: w.subWarehouses.map((s) => s.name).join(', '), placeholder: 'Sub A, Sub B', class: 'w-full border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs', 'aria-label': 'Sub gudang (pisahkan koma)' });
    const areas = h('input', {
      type: 'text',
      value: w.areas.map((a) => {
        const sub = w.subWarehouses.find((s) => s.id === a.subWarehouseId);
        return sub ? `${a.code}:${sub.name}` : a.code;
      }).join(', '),
      placeholder: 'A-01:Sub A, A-02:Sub A, B-01:Sub B',
      class: 'w-full border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs',
      'aria-label': 'Area (pisahkan koma; opsional :sub gudang)',
    });
    const saveBtn = h('button', {
      type: 'button',
      class: 'bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-bold px-3 py-1.5 rounded-lg',
      onclick: async () => {
        const subList = subs.value.split(',').map((s) => s.trim()).filter(Boolean);
        const areaList = areas.value.split(',').map((s) => s.trim()).filter(Boolean).map((entry) => {
          const [code, subName] = entry.split(':').map((x) => x.trim());
          return { code, subWarehouseName: subName || '' };
        });
        try {
          await ctx.backend.adminSaveWarehouse(ctx.token, { code: w.code, name: nameInput.value.trim(), subWarehouses: subList, areas: areaList });
          await refreshLocalFromServer();
          showToast('Gudang disimpan', { tone: 'success' });
          renderAdminContent();
        } catch (err) { showToast(String(err?.message || 'Gagal menyimpan gudang'), { tone: 'error' }); }
      },
    }, 'Simpan');
    return adminCard([
      h('p', { class: 'text-xs font-extrabold text-slate-800' }, `Kode: ${w.code}`),
      h('div', { class: 'flex gap-2 items-center' }, [h('span', { class: 'text-[10px] font-bold text-slate-500 w-16' }, 'Nama'), nameInput]),
      h('div', {}, [h('span', { class: 'text-[10px] font-bold text-slate-500' }, 'Sub Gudang'), subs]),
      h('div', {}, [h('span', { class: 'text-[10px] font-bold text-slate-500' }, 'Area (kode:sub)'), areas]),
      h('div', { class: 'flex justify-end' }, [saveBtn]),
    ]);
  });

  const newCode = h('input', { type: 'text', maxlength: '16', placeholder: 'Kode baru (mis. JKT)', class: 'border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs uppercase' });
  const newName = h('input', { type: 'text', placeholder: 'Nama gudang baru', class: 'flex-1 border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs' });
  const addBtn = h('button', {
    type: 'button',
    class: 'bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold px-3 py-1.5 rounded-lg',
    onclick: async () => {
      try {
        await ctx.backend.adminSaveWarehouse(ctx.token, { code: newCode.value.trim(), name: newName.value.trim(), subWarehouses: [], areas: [] });
        await refreshLocalFromServer();
        showToast('Gudang ditambahkan', { tone: 'success' });
        renderAdminContent();
      } catch (err) { showToast(String(err?.message || 'Gagal menambah gudang'), { tone: 'error' }); }
    },
  }, '+ Tambah Gudang');

  setChildren(box, [
    ...cards,
    adminCard([h('p', { class: 'text-xs font-bold text-slate-700' }, 'Tambah Gudang Baru'), h('div', { class: 'flex gap-2' }, [newCode, newName]), addBtn]),
  ]);
}

/** Pengaturan → Konversi: satuan kemasan global per gudang + konversi per barang. */
function renderAdminConversions(box) {
  const whCode = activeWarehouseCode();

  /* --- Satuan kemasan (berlaku untuk semua barang di gudang ini) --- */
  const packList = h('div', { class: 'space-y-1 text-[11px] text-slate-700' }, 'Memuat…');
  const unitName = h('input', {
    type: 'text', placeholder: 'Satuan (mis. Box)', 'aria-label': 'Nama satuan kemasan',
    class: 'flex-1 border border-slate-300 rounded-lg px-2 py-1.5 text-xs',
  });
  const unitFactor = h('input', {
    type: 'text', inputmode: 'decimal', placeholder: 'Isi (mis. 12)', 'aria-label': 'Isi satuan kemasan',
    class: 'w-28 border border-slate-300 rounded-lg px-2 py-1.5 text-xs',
  });
  const packMsg = h('p', { class: 'hidden text-[11px] font-semibold text-rose-600' }, '');

  const loadPack = async () => {
    try {
      const res = await ctx.backend.packagingUnits(ctx.token, { warehouse: whCode });
      const units = res?.units || [];
      if (!units.length) {
        setChildren(packList, [h('p', { class: 'text-slate-400' }, 'Belum ada satuan kemasan. Tambahkan mis. Box = 12.')]);
        return;
      }
      setChildren(packList, units.map((u) => h('div', { class: 'flex items-center justify-between gap-2 border-b border-slate-100 pb-1 last:border-0' }, [
        h('span', { class: 'font-bold text-slate-700' }, `${u.unit} = ${formatQty(u.factorToBase)} satuan dasar`),
        h('button', {
          type: 'button', class: 'text-rose-600 p-1', 'aria-label': `Hapus satuan ${u.unit}`,
          onclick: async () => {
            try {
              await ctx.backend.deletePackagingUnit(ctx.token, u.unit, { warehouse: whCode });
              await loadPack();
              await syncSessionFromMaster({ silent: true });
              showToast(`Satuan ${u.unit} dihapus`, { tone: 'success' });
            } catch (err) { showToast(String(err?.message || 'Gagal menghapus satuan'), { tone: 'error' }); }
          },
        }, [icon('trash-2', 'w-4 h-4')]),
      ])));
    } catch (err) {
      setChildren(packList, [h('p', { class: 'text-slate-400' }, String(err?.message || 'Daftar satuan tidak tersedia.'))]);
    }
  };

  const savePack = h('button', {
    type: 'button', class: 'bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold px-3 py-1.5 rounded-lg',
    onclick: async () => {
      packMsg.classList.add('hidden');
      const unit = unitName.value.trim();
      const factor = Number(String(unitFactor.value).replace(',', '.'));
      if (!unit) { packMsg.textContent = 'Nama satuan wajib diisi.'; packMsg.classList.remove('hidden'); return; }
      if (!Number.isFinite(factor) || factor <= 0) { packMsg.textContent = 'Isi satuan harus angka > 0 (mis. 12).'; packMsg.classList.remove('hidden'); return; }
      try {
        await ctx.backend.savePackagingUnit(ctx.token, { unit, factorToBase: factor, warehouse: whCode });
        unitName.value = '';
        unitFactor.value = '';
        await loadPack();
        await syncSessionFromMaster({ silent: true });
        showToast(`Satuan kemasan ${unit} disimpan`, { tone: 'success' });
        renderAdminContent();
      } catch (err) { packMsg.textContent = String(err?.message || 'Gagal menyimpan satuan'); packMsg.classList.remove('hidden'); }
    },
  }, 'Simpan Satuan');

  const packCard = adminCard([
    h('p', { class: 'text-xs font-extrabold text-slate-800' }, 'Satuan Kemasan (semua barang)'),
    h('p', { class: 'text-[11px] text-slate-500' },
      `Daftar satuan kemasan untuk gudang ${whCode}. Satuan ini muncul di dropdown "Satuan Hitung" form SO, di samping satuan dasar dari kolom Satuan stok harian. `
      + 'Nilai ini menjadi default untuk semua barang; bila isi kemasan suatu barang berbeda, atur khusus di bagian "Konversi Satuan per Barang" di bawah.'),
    packList,
    h('div', { class: 'flex flex-wrap gap-2 items-center' }, [unitName, unitFactor, savePack]),
    packMsg,
  ]);

  const itemsBox = h('div', { class: 'space-y-2' });
  setChildren(box, [packCard, itemsBox]);
  loadPack();
  renderAdminItemConversions(itemsBox);
}

/** Konversi satuan per barang (bagian dari Pengaturan → Konversi). */
function renderAdminItemConversions(box) {
  const session = currentSession();
  if (!session) { setChildren(box, [adminCard([h('p', { class: 'text-xs text-slate-500' }, 'Belum ada sesi. Pilih nama barang di form SO untuk mengatur konversi per barang.')])]); return; }
  const items = session.items || [];
  if (items.length === 0) { setChildren(box, [adminCard([h('p', { class: 'text-xs text-slate-500' }, 'Belum ada barang di sesi ini. Import item terlebih dahulu.')])]); return; }
  const itemSel = h('select', { class: 'w-full border border-slate-300 rounded-xl px-3 py-2 text-xs font-semibold', 'aria-label': 'Pilih barang' },
    items.map((i) => h('option', { value: i.id }, `${i.name} — satuan dasar ${i.baseUnit}`)));
  const rowsBox = h('div', { class: 'space-y-2' });
  const errorBox = h('p', { class: 'hidden text-[11px] font-semibold text-rose-600' }, '');

  function loadRows() {
    const item = items.find((i) => i.id === itemSel.value);
    if (!item) return;
    const units = (item.units || []).map((u) => ({ ...u }));
    const render = () => {
      setChildren(rowsBox, [
        ...units.map((u, idx) => {
          const unitInput = h('input', { type: 'text', value: u.unit, placeholder: 'Satuan', class: 'flex-1 border border-slate-300 rounded-lg px-2 py-1.5 text-xs', 'aria-label': 'Nama satuan' });
          const factorInput = h('input', { type: 'text', value: String(u.factorToBase), inputmode: 'decimal', placeholder: 'Faktor', class: 'w-24 border border-slate-300 rounded-lg px-2 py-1.5 text-xs', 'aria-label': 'Faktor ke satuan dasar' });
          return h('div', { class: 'flex items-center gap-2' }, [
            unitInput, h('span', { class: 'text-[10px] text-slate-500' }, `${item.baseUnit} =`), factorInput,
            h('button', {
              type: 'button', class: 'text-rose-600 p-1', 'aria-label': 'Hapus satuan',
              onclick: () => { units.splice(idx, 1); render(); },
            }, [icon('trash-2', 'w-4 h-4')]),
          ]);
        }),
        h('button', {
          type: 'button', class: 'text-[11px] font-bold text-blue-600',
          onclick: () => { units.push({ unit: '', factorToBase: '' }); render(); },
        }, '+ Tambah satuan konversi'),
        h('button', {
          type: 'button', class: 'bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold px-3 py-2 rounded-lg',
          onclick: async () => {
            errorBox.classList.add('hidden');
            const clean = [];
            for (const raw of units) {
              const unit = String(raw.unit || '').trim();
              const factor = Number(String(raw.factorToBase).replace(',', '.'));
              if (!unit) { errorBox.textContent = 'Nama satuan wajib diisi.'; errorBox.classList.remove('hidden'); return; }
              if (!Number.isFinite(factor) || factor <= 0) { errorBox.textContent = 'Faktor konversi harus angka > 0.'; errorBox.classList.remove('hidden'); return; }
              clean.push({ unit, factorToBase: factor });
            }
            try {
              if (ctx.backend.kind === 'cloud') {
                ctx.backend.adminSetItemUnits(ctx.token, item.id, clean);
                item.units = clean;
                showToast('Konversi disimpan di perangkat — menunggu sinkronisasi');
              } else {
                const res = await ctx.backend.adminSetItemUnits(ctx.token, item.id, clean);
                item.units = res.units;
                showToast('Konversi disimpan', { tone: 'success' });
              }
              loadRows();
              renderAll();
            } catch (err) { errorBox.textContent = String(err?.message || 'Gagal menyimpan konversi.'); errorBox.classList.remove('hidden'); }
          },
        }, 'Simpan Konversi'),
      ]);
      refreshIcons(rowsBox);
    };
    // simpan referensi unit di item agar tombol simpan bisa memakai array yang sama
    render();
    itemSel.onchange = loadRowsItem;
  }
  function loadRowsItem() {
    loadRows();
  }

  setChildren(box, [
    adminCard([
      h('p', { class: 'text-xs font-extrabold text-slate-800' }, 'Konversi Satuan per Barang'),
      h('p', { class: 'text-[11px] text-slate-500' }, 'Contoh: satuan dasar Pcs, tambah "Box = 12" artinya 1 Box = 12 Pcs. Saat menghitung, user dapat memilih Box dan qty akan dikonversi ke satuan dasar.'),
      itemSel,
      rowsBox,
      errorBox,
    ]),
  ]);
  loadRows();
}

/* ======================================================================
 * UPLOAD DATA (master stok harian, sebaran area, konversi)
 * ==================================================================== */
const UPLOAD_HELP = {
  [UPLOAD_KINDS.STOCK]:
    'Acuan data sistem: Kode Barang, Nama Barang, Kategori, Satuan, Qty (stok sistem), Harga Jual. '
    + 'Unggahan berikutnya dengan kode barang sama akan memperbarui baris lama.',
  [UPLOAD_KINDS.LOCATIONS]:
    'Sebaran per sub gudang & lokasi: Kode Barang, Nama Barang, Area (opsional Sub Gudang). '
    + 'Satu barang boleh muncul di beberapa area — setiap baris menjadi satu item terpisah saat sesi diisi. '
    + 'Kolom Qty opsional bila stok per area diketahui.',
  [UPLOAD_KINDS.CONVERSIONS]:
    'Master konversi: Kode Barang, Satuan, TBA (jumlah satuan dasar per 1 satuan tersebut). '
    + 'Contoh: Box dengan TBA 12 artinya 1 Box = 12 satuan dasar.',
};

function renderAdminUpload(box) {
  const kind = ctx.ui.uploadKind || UPLOAD_KINDS.STOCK;
  const whCode = activeWarehouseCode();
  const session = currentSession();

  /* --- ringkasan master + isi sesi dari master --- */
  const summaryBox = h('div', { class: 'text-[11px] text-slate-600 space-y-0.5' }, 'Memuat ringkasan master…');
  const genBtn = h('button', {
    type: 'button',
    class: 'w-full bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-xs font-bold px-3 py-2 rounded-lg',
    onclick: async () => {
      const sess = currentSession();
      if (!sess) { showToast('Belum ada sesi untuk gudang ini.', { tone: 'error' }); return; }
      genBtn.disabled = true;
      try {
        const res = await ctx.backend.generateItemsFromMaster(ctx.token, sess.code);
        showToast(`Sesi ${sess.code}: ${res.inserted} item ditambah, ${res.updated} diperbarui, ${res.skipped} dilewati.`, { tone: 'success' });
        await refreshLocalFromServer();
        renderAll();
        renderAdminContent();
      } catch (err) {
        showToast(String(err?.message || 'Gagal mengisi sesi dari master'), { tone: 'error' });
      } finally {
        genBtn.disabled = false;
      }
    },
  }, `Isi Item Sesi ${session ? session.code : '—'} dari Master`);

  loadMasterSummary(whCode).then((sum) => {
    setChildren(summaryBox, [
      h('p', { class: 'font-bold text-slate-700' }, `Gudang: ${whCode}`),
      h('p', {}, `Stok harian: ${sum?.stock?.count ?? 0} baris${sum?.stock?.updatedAt ? ` • update ${formatDateTime(sum.stock.updatedAt)}` : ''}`),
      h('p', {}, `Sebaran area: ${sum?.locations?.count ?? 0} baris`),
      h('p', {}, `Master konversi: ${sum?.conversions?.count ?? 0} satuan`),
    ]);
  }).catch((err) => {
    setChildren(summaryBox, [h('p', { class: 'text-rose-600' }, String(err?.message || 'Gagal memuat ringkasan master'))]);
  });

  /* --- pilih jenis unggahan --- */
  const kindTabs = h('div', { class: 'flex gap-1 overflow-x-auto no-scrollbar' },
    Object.values(UPLOAD_KINDS).map((k) => h('button', {
      type: 'button',
      class: `px-2.5 py-1.5 rounded-lg whitespace-nowrap text-[11px] font-bold ${k === kind ? 'bg-blue-600 text-white' : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'}`,
      onclick: () => { ctx.ui.uploadKind = k; renderAdminContent(); },
    }, UPLOAD_LABELS[k])));

  const fileInput = h('input', {
    type: 'file', accept: '.xlsx,.xls,.csv',
    class: 'block w-full text-xs text-slate-600 file:mr-3 file:py-2 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-bold file:bg-blue-50 file:text-blue-700',
    'aria-label': `Pilih file ${UPLOAD_LABELS[kind]}`,
  });
  /** Nama file yang dipilih/diunggah harus terlihat (bukan hanya di input file). */
  const fileInfo = h('div', { id: 'uploadFileName', class: 'hidden text-[11px]' });
  const showFileName = (name, extra = '') => {
    if (!name) { fileInfo.classList.add('hidden'); fileInfo.textContent = ''; return; }
    fileInfo.classList.remove('hidden');
    fileInfo.textContent = `📄 ${name}${extra ? ` • ${extra}` : ''}`;
  };
  fileInput.addEventListener('change', () => {
    const f = fileInput.files && fileInput.files[0];
    showFileName(f ? f.name : '', f ? `${Math.max(1, Math.round((f.size || 0) / 1024))} KB` : '');
  });
  const resultBox = h('div', { class: 'text-[11px] text-slate-600 space-y-1' });

  /* Riwayat file yang sudah diunggah (disimpan di server per gudang). */
  const historyBox = h('div', { class: 'text-[11px] text-slate-600 space-y-1' }, 'Memuat riwayat…');
  const refreshUploads = async () => {
    try {
      const res = await ctx.backend.masterUploads(ctx.token, { warehouse: whCode, limit: 8 });
      const list = res?.uploads || [];
      if (!list.length) {
        setChildren(historyBox, [h('p', { class: 'text-slate-400' }, 'Belum ada file yang diunggah untuk gudang ini.')]);
        return;
      }
      setChildren(historyBox, list.map((u) => h('div', { class: 'flex items-start justify-between gap-2 border-b border-slate-100 pb-1 last:border-0' }, [
        h('div', { class: 'min-w-0' }, [
          h('p', { class: 'font-bold text-slate-700 truncate' }, `📄 ${u.fileName || '(tanpa nama file)'}`),
          h('p', { class: 'text-[10px] text-slate-500' },
            `${UPLOAD_LABELS[u.kind] || u.kind} • ${u.inserted || 0} baru, ${u.updated || 0} diperbarui, ${u.skipped || 0} dilewati`
            + `${u.uploadedBy ? ` • ${u.uploadedBy}` : ''}`),
        ]),
        h('span', { class: 'shrink-0 text-[10px] text-slate-400' }, u.uploadedAt ? formatDateTime(u.uploadedAt) : ''),
      ])));
    } catch (err) {
      setChildren(historyBox, [h('p', { class: 'text-slate-400' }, String(err?.message || 'Riwayat unggahan tidak tersedia.'))]);
    }
  };
  refreshUploads();

  const templateBtn = h('button', {
    type: 'button',
    class: 'text-[11px] font-bold text-blue-600 underline',
    onclick: () => {
      try {
        downloadBlob(safeFileName(`template-${kind}.csv`), templateCsv(kind), 'text/csv;charset=utf-8');
      } catch (err) { showToast(String(err?.message || 'Gagal mengunduh template'), { tone: 'error' }); }
    },
  }, 'Unduh template CSV');

  const uploadBtn = h('button', {
    type: 'button',
    class: 'bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold px-3 py-2 rounded-lg',
    onclick: async () => {
      clear(resultBox);
      const file = fileInput.files && fileInput.files[0];
      if (!file) { resultBox.appendChild(h('p', { class: 'text-rose-600 font-semibold' }, 'Pilih file terlebih dahulu.')); return; }
      uploadBtn.disabled = true;
      try {
        const raw = await parseSpreadsheetFile(file);
        const { rows, errors, skipped } = mapUploadRows(kind, raw);
        if (errors.length) {
          resultBox.appendChild(h('p', { class: 'text-rose-600 font-semibold' }, `${errors.length} baris bermasalah:`));
          errors.slice(0, 5).forEach((e) => resultBox.appendChild(h('p', { class: 'text-rose-600' }, `• ${e}`)));
        }
        if (rows.length === 0) {
          resultBox.appendChild(h('p', { class: 'text-rose-600 font-semibold' }, 'Tidak ada baris valid untuk diunggah.'));
          return;
        }
        const res = await ctx.backend.masterUpload(ctx.token, kind, rows, { warehouse: whCode });
        const fileName = file.name || '';
        showFileName(fileName, `${res.inserted} baru, ${res.updated} diperbarui`);
        if (fileName) {
          try {
            await ctx.backend.masterLogUpload(ctx.token, {
              kind, fileName, inserted: res.inserted, updated: res.updated,
              skipped: res.skipped + skipped, warehouse: whCode,
            });
          } catch (err) { console.warn('[upload] gagal mencatat riwayat', err); }
        }
        resultBox.appendChild(h('p', { class: 'text-emerald-700 font-bold' },
          `${UPLOAD_LABELS[kind]}: ${res.inserted} baris baru, ${res.updated} diperbarui, ${res.skipped + skipped} dilewati.`));
        // Langsung isi/perbarui daftar barang di sesi terbuka dari master yang baru diunggah.
        const sync = await syncSessionFromMaster({ silent: true });
        if (sync && (sync.inserted || sync.updated)) {
          resultBox.appendChild(h('p', { class: 'text-emerald-700 font-bold' },
            `Daftar barang sesi ${sync.sessionCode}: ${sync.inserted} item ditambah, ${sync.updated} diperbarui, ${sync.skipped} dilewati.`));
        }
        renderAdminContent();
      } catch (err) {
        resultBox.appendChild(h('p', { class: 'text-rose-600 font-semibold' }, String(err?.message || 'Unggahan gagal.')));
      } finally {
        uploadBtn.disabled = false;
      }
    },
  }, `Unggah ${UPLOAD_LABELS[kind]}`);

  setChildren(box, [
    adminCard([
      h('p', { class: 'text-xs font-extrabold text-slate-800' }, 'Ringkasan Master Data'),
      summaryBox,
      session
        ? genBtn
        : h('p', { class: 'text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg p-2' }, 'Belum ada sesi stock opname di gudang ini. Buat sesi lewat tombol "+ Sesi" di header.'),
    ]),
    kindTabs,
    adminCard([
      h('p', { class: 'text-xs font-extrabold text-slate-800' }, `Unggah ${UPLOAD_LABELS[kind]}`),
      h('p', { class: 'text-[11px] text-slate-500' }, `Kolom: ${UPLOAD_COLUMNS[kind].join(' · ')}`),
      h('p', { class: 'text-[11px] text-slate-500' }, UPLOAD_HELP[kind]),
      fileInput,
      fileInfo,
      h('div', { class: 'max-h-32 overflow-y-auto border border-slate-200 rounded-lg p-2 bg-slate-50/60' }, [resultBox]),
      h('div', { class: 'flex items-center justify-between gap-2 flex-wrap' }, [templateBtn, uploadBtn]),
    ]),
    adminCard([
      h('p', { class: 'text-xs font-extrabold text-slate-800' }, 'File yang Sudah Diunggah'),
      h('p', { class: 'text-[11px] text-slate-500' }, `Riwayat unggahan gudang ${whCode} (8 terakhir).`),
      historyBox,
    ]),
  ]);
  refreshIcons(box);
}

async function loadMasterSummary(whCode) {
  return ctx.backend.masterSummary(ctx.token, { warehouse: whCode });
}

/** Pindah gudang aktif di antara gudang yang boleh diakses user. */
async function switchWarehouse(code) {
  if (!code || code === activeWarehouseCode()) return;
  if (!accessibleWarehouseCodes().includes(code)) return;
  ctx.ui.whCode = code;
  ctx.ui.sessionCode = '';
  ctx.ui.areas = [];
  ctx.ui.subWarehouse = 'ALL';
  try {
    const payload = await ctx.backend.getState(ctx.token, { warehouse: code });
    if (payload) applyStatePayload(payload);
    await ensureSessionExists();
    renderAll();
    showToast(`Gudang aktif: ${code}`, { tone: 'success' });
  } catch (err) {
    showToast(String(err?.message || 'Gagal memuat gudang'), { tone: 'error' });
    ctx.ui.whCode = ctx.user?.warehouseCode || null;
    renderAll();
  }
}

function renderWarehouseSwitch(p, whCode) {
  const row = qs('#whSwitchRow');
  const sel = qs('#whSelect');
  if (!row || !sel) return;
  const allowed = accessibleWarehouseCodes();
  if (allowed.length < 2) { row.classList.add('hidden'); return; }
  row.classList.remove('hidden');
  setChildren(sel, ctx.state.warehouses
    .filter((w) => allowed.includes(w.code))
    .map((w) => h('option', { value: w.code, selected: w.code === whCode }, `${w.code} — ${w.name}`)));
  sel.value = whCode;
}

/** Checklist gudang (multi-pilih) — menggantikan dropdown gudang di Staf & PIN. */
function warehouseChecklist(selectedCodes, { id = '', preferred = '', ariaLabel = 'Gudang pilihan' } = {}) {
  const selected = Array.isArray(selectedCodes) ? selectedCodes : [];
  let primary = '';
  const boxes = ctx.state.warehouses.map((w) => {
    const cb = h('input', {
      type: 'checkbox', value: w.code, checked: selected.includes(w.code),
      class: 'w-4 h-4 shrink-0 rounded border-slate-300 text-blue-600',
    });
    const tag = h('span', {
      class: 'ml-auto shrink-0 text-[9px] font-extrabold uppercase tracking-wide text-emerald-700 bg-emerald-100 rounded px-1 hidden',
    }, 'utama');
    const row = h('label', {
      class: 'flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-semibold text-slate-700 cursor-pointer',
    }, [cb, h('span', { class: 'truncate' }, `${w.code} — ${w.name}`), tag]);
    cb.addEventListener('change', () => sync());
    return { code: w.code, cb, tag, row };
  });
  const checked = () => boxes.filter((b) => b.cb.checked).map((b) => b.code);
  function sync() {
    const codes = checked();
    primary = codes.includes(preferred) ? preferred : (codes[0] || '');
    for (const b of boxes) b.tag.classList.toggle('hidden', b.code !== primary);
  }
  const wrap = h('div', {
    id, class: 'grid grid-cols-1 sm:grid-cols-2 gap-1.5', role: 'group', 'aria-label': ariaLabel,
  }, boxes.map((b) => b.row));
  wrap.__codes = checked;
  wrap.__primary = () => primary;
  wrap.__sync = sync;
  sync();
  return wrap;
}

function renderAdminUsers(box) {
  const p = perms();
  const users = ctx.state.users;

  const cards = users.map((u) => {
    const ownCodes = userWarehouseCodes(u).filter((c) => ctx.state.warehouses.some((w) => w.code === c));
    const chips = [
      h('span', { class: 'text-[9px] font-extrabold uppercase tracking-wide text-blue-700 bg-blue-100 rounded px-1.5 py-0.5' }, ROLE_LABEL[u.role]),
      ...(ownCodes.length ? ownCodes : [u.warehouseCode]).map((c) => h('span', {
        class: 'text-[9px] font-bold text-slate-600 bg-slate-100 border border-slate-200 rounded px-1.5 py-0.5',
      }, c)),
      u.active === false ? h('span', { class: 'text-[9px] font-bold text-rose-700 bg-rose-100 rounded px-1.5 py-0.5' }, 'Nonaktif') : null,
      u.id === ctx.user?.id ? h('span', { class: 'text-[9px] font-bold text-emerald-700 bg-emerald-100 rounded px-1.5 py-0.5' }, 'Anda') : null,
    ].filter(Boolean);

    const nameInput = h('input', {
      type: 'text', value: u.name, 'aria-label': `Nama ${u.name}`,
      class: 'w-full border border-slate-300 rounded-lg px-2 py-1.5 text-xs font-semibold',
    });
    const roleSel = h('select', { class: 'w-full border border-slate-300 rounded-lg px-2 py-1.5 text-xs', 'aria-label': `Role ${u.name}` },
      Object.values(ROLE).map((r) => h('option', { value: r }, ROLE_LABEL[r])));
    roleSel.value = u.role;
    const activeCb = h('input', { type: 'checkbox', checked: u.active !== false, class: 'w-4 h-4 rounded border-slate-300 text-blue-600', 'aria-label': 'Aktif' });
    const checklist = warehouseChecklist(ownCodes.length ? ownCodes : [u.warehouseCode], {
      id: `staffWh-${u.id}`, preferred: u.warehouseCode, ariaLabel: `Gudang pilihan ${u.name}`,
    });

    const form = h('div', { class: 'hidden flex-col gap-2 border-t border-slate-200 pt-2 mt-1' });

    const saveBtn = h('button', {
      type: 'button', class: 'bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-bold px-3 py-1.5 rounded-lg',
      onclick: async () => {
        const codes = checklist.__codes();
        if (!codes.length) { showToast('Centang minimal satu gudang untuk staf ini.', { tone: 'error' }); return; }
        if (!nameInput.value.trim()) { showToast('Nama wajib diisi', { tone: 'error' }); return; }
        try {
          await ctx.backend.adminUpdateUser(ctx.token, {
            id: u.id, name: nameInput.value.trim(), role: roleSel.value,
            warehouseCode: checklist.__primary() || codes[0], warehouseCodes: codes,
            active: activeCb.checked,
          });
          await refreshLocalFromServer();
          showToast(`Data ${nameInput.value.trim()} diperbarui`, { tone: 'success' });
          renderAdminContent();
        } catch (err) { showToast(String(err?.message || 'Gagal memperbarui user'), { tone: 'error' }); }
      },
    }, 'Simpan Perubahan');
    const pinBtn = h('button', {
      type: 'button', class: 'bg-amber-100 hover:bg-amber-200 text-amber-800 text-[11px] font-bold px-3 py-1.5 rounded-lg',
      onclick: async () => {
        const newPin = window.prompt(`Reset PIN untuk ${u.name}. Masukkan PIN baru (6 digit):`);
        if (!newPin) return;
        const v = validateNewPin(newPin);
        if (!v.ok) { showToast(v.message, { tone: 'error' }); return; }
        try {
          await ctx.backend.adminResetPin(ctx.token, u.id, newPin);
          showToast(`PIN ${u.name} direset; wajib ganti saat login`, { tone: 'success' });
        } catch (err) { showToast(String(err?.message || 'Gagal reset PIN'), { tone: 'error' }); }
      },
    }, 'Reset PIN');
    const cancelBtn = h('button', {
      type: 'button', class: 'bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-bold px-3 py-1.5 rounded-lg',
      onclick: () => { form.classList.add('hidden'); form.classList.remove('flex'); },
    }, 'Batal');
    const editBtn = h('button', {
      type: 'button', class: 'bg-white border border-blue-200 text-blue-700 hover:bg-blue-50 text-[11px] font-bold px-3 py-1.5 rounded-lg',
      onclick: () => {
        const open = form.classList.contains('hidden');
        form.classList.toggle('hidden', !open);
        form.classList.toggle('flex', open);
        if (open) nameInput.focus?.();
      },
    }, 'Edit');

    setChildren(form, [
      h('p', { class: 'text-[10px] font-extrabold uppercase tracking-wide text-slate-500' }, 'Nama'),
      nameInput,
      h('p', { class: 'text-[10px] font-extrabold uppercase tracking-wide text-slate-500' }, 'Gudang pilihan'),
      h('p', { class: 'text-[10px] text-slate-500' }, 'Centang gudang yang boleh diakses staf ini. Gudang bertanda "utama" menjadi gudang default saat login.'),
      checklist,
      h('p', { class: 'text-[10px] font-extrabold uppercase tracking-wide text-slate-500' }, 'Role & status'),
      roleSel,
      h('label', { class: 'flex items-center gap-1.5 text-[11px] font-bold text-slate-600' }, [activeCb, 'Aktif']),
      h('div', { class: 'flex flex-wrap gap-2' }, [saveBtn, pinBtn, cancelBtn]),
    ]);

    const staffCard = adminCard([
      h('div', { class: 'flex items-start justify-between gap-2' }, [
        h('div', { class: 'min-w-0' }, [
          h('p', { class: 'text-xs font-extrabold text-slate-800 truncate' }, u.name),
          h('div', { class: 'flex flex-wrap items-center gap-1 mt-1' }, chips),
        ]),
        h('div', { class: 'shrink-0' }, editBtn),
      ]),
      h('p', { class: 'text-[10px] text-slate-500' }, `${u.mustChangePin ? 'Wajib ganti PIN' : 'PIN aktif'} • ${u.id.slice(0, 8)}…`),
      form,
    ]);
    staffCard.dataset.staffId = u.id;
    return staffCard;
  });

  const addName = h('input', { type: 'text', placeholder: 'Nama staf baru', class: 'w-full border border-slate-300 rounded-lg px-2 py-1.5 text-xs' });
  const addRole = h('select', { class: 'w-full border border-slate-300 rounded-lg px-2 py-1.5 text-xs', 'aria-label': 'Role staf baru' },
    Object.values(ROLE).map((r) => h('option', { value: r }, ROLE_LABEL[r])));
  addRole.value = ROLE.COUNTER;
  const addWh = warehouseChecklist(
    (() => { const own = userWarehouseCodes().filter((c) => ctx.state.warehouses.some((w) => w.code === c)); return own.length ? own : [activeWarehouseCode()]; })(),
    { id: 'staffAddWh', preferred: activeWarehouseCode(), ariaLabel: 'Gudang pilihan staf baru' },
  );
  const addPin = h('input', { type: 'password', inputmode: 'numeric', maxlength: '6', placeholder: 'PIN awal 6 digit', class: 'w-full sm:w-40 border border-slate-300 rounded-lg px-2 py-1.5 text-xs tracking-widest' });
  const addBtn = h('button', {
    type: 'button', class: 'bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold px-3 py-1.5 rounded-lg',
    onclick: async () => {
      const v = validateNewPin(addPin.value.trim());
      if (!addName.value.trim()) { showToast('Nama wajib diisi', { tone: 'error' }); return; }
      const codes = addWh.__codes();
      if (!codes.length) { showToast('Centang minimal satu gudang untuk staf ini.', { tone: 'error' }); return; }
      if (!v.ok) { showToast(v.message, { tone: 'error' }); return; }
      try {
        await ctx.backend.adminAddUser(ctx.token, {
          name: addName.value.trim(), role: addRole.value,
          warehouseCode: addWh.__primary() || codes[0], warehouseCodes: codes,
          pin: addPin.value.trim(),
        });
        await refreshLocalFromServer();
        showToast('User ditambahkan; PIN wajib diganti saat login pertama', { tone: 'success' });
        renderAdminContent();
      } catch (err) { showToast(String(err?.message || 'Gagal menambah user'), { tone: 'error' }); }
    },
  }, '+ Tambah Staf');

  const addCard = adminCard([
    h('p', { class: 'text-xs font-bold text-slate-700' }, 'Tambah Staf Baru'),
    h('p', { class: 'text-[10px] text-slate-500' }, 'Gudang pilihan berupa checklist — satu staf boleh ditugaskan ke beberapa gudang.'),
    h('div', { class: 'flex flex-col gap-2' }, [addName, addRole, addWh, addPin]),
    addBtn,
  ]);
  addCard.dataset.staffAdd = '1';

  setChildren(box, [...(p.settings ? cards : []), addCard]);
}

function renderAdminRoles(box) {
  const roles = Object.values(ROLE);
  const keys = ['dashboard', 'formSo', 'barcode', 'variant', 'audit', 'settings', 'uploadData',
    'canVerify', 'canSeeSystemQty', 'canExportSystemQty', 'canManageSessions'];
  const draft = {};
  for (const r of roles) draft[r] = { ...(ROLE_PERMISSIONS[r]), ...(ctx.state.rolePermissions?.[r] || {}) };

  const saveBtn = h('button', {
    type: 'button', class: 'bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold px-3 py-2 rounded-lg',
    onclick: async () => {
      try {
        await ctx.backend.adminSaveSettings(ctx.token, draft, undefined);
        ctx.state.rolePermissions = normalizeState({ ...ctx.state, rolePermissions: draft }).rolePermissions;
        showToast('Hak akses disimpan', { tone: 'success' });
        renderAll();
        renderAdminContent();
      } catch (err) { showToast(String(err?.message || 'Gagal menyimpan hak akses'), { tone: 'error' }); }
    },
  }, 'Simpan Hak Akses');

  const table = h('div', { class: 'bg-white border border-slate-200 rounded-xl p-2 overflow-x-auto' }, [
    h('table', { class: 'w-full text-[11px] border-collapse' }, [
      h('thead', {}, [h('tr', { class: 'bg-slate-100' }, [
        h('th', { class: 'text-left p-2 border border-slate-200' }, 'Role'),
        ...keys.map((k) => h('th', { class: 'p-2 border border-slate-200' }, PERMISSION_LABELS[k] || k)),
      ])]),
      h('tbody', {}, roles.map((r) => h('tr', {}, [
        h('td', { class: 'p-2 border border-slate-200 font-bold' }, ROLE_LABEL[r]),
        ...keys.map((k) => h('td', { class: 'p-2 border border-slate-200 text-center' }, [
          h('input', {
            type: 'checkbox',
            checked: draft[r][k] === true,
            'aria-label': `${ROLE_LABEL[r]} ${PERMISSION_LABELS[k] || k}`,
            onchange: (ev) => { draft[r][k] = ev.target.checked; },
          }),
        ])),
      ]))),
    ]),
  ]);

  setChildren(box, [
    adminCard([
      h('p', { class: 'text-xs font-extrabold text-slate-800' }, 'Matriks Hak Akses'),
      h('p', { class: 'text-[11px] text-slate-500' }, 'Perubahan di sini mengubah tampilan menu di klien. Di mode cloud, aturan server tetap menggunakan role & izin yang tersimpan di database (so_admin_save_settings).'),
    ]),
    table,
    saveBtn,
  ]);
}

function renderAdminAudit(box) {
  const session = currentSession();
  if (!session) { setChildren(box, [h('p', { class: 'text-xs text-slate-500' }, 'Belum ada sesi.')]); return; }
  const p = perms();
  const logs = [...(session.auditLogs || [])].reverse();
  const canSee = p.canSeeSystemQty;

  const items = logs.slice(0, 200).map((l) => {
    const lines = [
      h('div', { class: 'flex items-center justify-between gap-2 mb-1' }, [
        h('span', { class: 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-50 text-blue-700' }, l.action),
        h('span', { class: 'text-[10px] text-slate-400' }, `${formatDateTime(l.time)}${l.isSynced === false ? ' • menunggu sync' : ''}`),
      ]),
      h('p', { class: 'text-xs font-bold text-slate-800' }, l.itemName || '—'),
      h('p', { class: 'text-[11px] text-slate-500 mt-0.5 break-words' }, `${l.user || 'Sistem'} (${ROLE_LABEL[l.role] || l.role || '-'}) — ${l.detail || ''}`),
    ];
    if (canSee && (l.oldQty !== null || l.newQty !== null || l.statusBefore || l.statusAfter)) {
      lines.push(h('p', { class: 'text-[10px] text-slate-500 mt-1 font-mono' },
        `qty ${l.oldQty ?? '—'} → ${l.newQty ?? '—'} ${l.unit || ''} | status ${l.statusBefore || '—'} → ${l.statusAfter || '—'}`));
    }
    return adminCard(lines);
  });

  setChildren(box, [
    adminCard([
      h('p', { class: 'text-xs font-extrabold text-slate-800' }, `Audit Log Sesi ${session.code}`),
      h('p', { class: 'text-[10px] text-slate-500' }, `${logs.length} entri • menampilkan ${Math.min(logs.length, 200)} terbaru`),
    ]),
    ...(items.length ? items : [h('div', { class: 'bg-white border border-dashed border-slate-300 rounded-xl p-6 text-center text-xs text-slate-400' }, 'Belum ada aktivitas pada sesi ini.')]),
  ]);
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / (1024 * 1024)).toFixed(2)} MB`;
}

/** Kartu info penyimpanan perangkat (IndexedDB + cermin localStorage + perkiraan kuota). */
function renderStorageCard() {
  const card = adminCard([
    h('p', { class: 'text-xs font-extrabold text-slate-800' }, 'Penyimpanan Perangkat'),
    h('p', { id: 'storageInfoText', class: 'text-[11px] text-slate-500' }, 'Memuat informasi penyimpanan...'),
  ]);
  storageInfo().then((info) => {
    ctx.storageInfo = info;
    const el = card.querySelector('#storageInfoText');
    if (!el) return;
    clear(el);
    el.appendChild(document.createTextNode(
      `${info.idb ? `IndexedDB ${info.idbItems} data (${fmtBytes(info.idbBytes)})` : 'IndexedDB tidak tersedia — memakai localStorage'} • `
      + `localStorage ${info.localItems} key (${fmtBytes(info.localBytes)})`
      + (info.quotaEstimate ? ` • perkiraan kuota ${fmtBytes(info.quotaEstimate)}` : ''),
    ));
  }).catch(() => {});
  return card;
}

function availableSettingsTabs() {
  const p = perms();
  return SETTINGS_TABS.filter((t) => p[t.perm] && (!t.role || ctx.user?.role === t.role));
}

function renderAdminSettings(box) {
  const tabs = availableSettingsTabs();
  if (tabs.length === 0) { setChildren(box, [h('p', { class: 'text-xs text-slate-500' }, 'Tidak ada sub-menu pengaturan.')]); return; }
  if (!tabs.some((t) => t.id === ctx.ui.settingsTab)) ctx.ui.settingsTab = tabs[0].id;
  const tabBar = h('div', { id: 'settingsTabs', class: 'flex items-center gap-1 overflow-x-auto no-scrollbar pb-1' },
    tabs.map((t) => h('button', {
      type: 'button',
      class: `px-2.5 py-1.5 rounded-lg whitespace-nowrap ${t.id === ctx.ui.settingsTab ? 'bg-slate-800 text-white' : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'}`,
      onclick: () => { ctx.ui.settingsTab = t.id; renderAdminContent(); },
    }, t.label)));
  const body = h('div', { class: 'space-y-3' });
  setChildren(box, [tabBar, body]);
  const active = ctx.ui.settingsTab;
  if (active === 'GUDANG') return renderAdminWarehouses(body);
  if (active === 'USERS') return renderAdminUsers(body);
  if (active === 'ROLES') return renderAdminRoles(body);
  if (active === 'KONVERSI') return renderAdminConversions(body);
  return renderAdminAppSettings(body);
}

function renderAdminAppSettings(box) {
  const driveInput = h('input', {
    type: 'url', value: ctx.state.driveUrl || '', placeholder: 'https://drive.google.com/...',
    class: 'w-full border border-slate-300 rounded-xl px-3 py-2 text-xs',
    'aria-label': 'URL folder arsip (https)',
  });
  const saveDrive = h('button', {
    type: 'button', class: 'bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold px-3 py-2 rounded-lg',
    onclick: async () => {
      const raw = driveInput.value.trim();
      if (raw && !safeHttpUrl(raw)) { showToast('URL harus diawali https://', { tone: 'error' }); return; }
      try {
        await ctx.backend.adminSaveSettings(ctx.token, null, raw);
        ctx.state.driveUrl = raw;
        showToast('Pengaturan disimpan', { tone: 'success' });
        renderAll();
      } catch (err) { showToast(String(err?.message || 'Gagal menyimpan'), { tone: 'error' }); }
    },
  }, 'Simpan');

  const url = safeHttpUrl(ctx.state.driveUrl);
  setChildren(box, [
    adminCard([
      h('p', { class: 'text-xs font-extrabold text-slate-800' }, 'Tautan Arsip (Google Drive)'),
      h('p', { class: 'text-[11px] text-slate-500' }, 'Hanya URL http(s) yang diterima. Tautan ditampilkan sebagai link eksternal dengan rel="noopener noreferrer".'),
      driveInput,
      saveDrive,
      url ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', class: 'text-[11px] font-bold text-blue-600 underline block' }, 'Buka folder arsip') : null,
    ]),
    adminCard([
      h('p', { class: 'text-xs font-extrabold text-slate-800' }, 'Mode Aplikasi'),
      h('p', { class: 'text-[11px] text-slate-500' }, `Backend aktif: ${describeConnection({ kind: ctx.backend.kind, demo: ctx.backendInfo?.demo })}${ctx.connection?.url ? ` (${ctx.connection.url.replace(/^https?:\/\//, '')})` : ''}`),
      h('p', { class: 'text-[11px] text-slate-500' }, 'Data perangkat: pilih menu Pengaturan koneksi di layar login untuk mengubah URL/key Supabase atau kembali ke mode lokal.'),
    ]),
    renderStorageCard(),
  ]);
}

async function refreshLocalFromServer() {
  try {
    if (ctx.backend.kind === 'cloud') {
      ctx.syncing = true;
      await ctx.backend.refresh?.();
      return;
    }
    const payload = await ctx.backend.getState(ctx.token);
    applyStatePayload(payload);
    renderAll();
  } catch (err) {
    if (err?.pauseQueue) { /* sesi habis */ }
    console.warn('[refresh]', err);
  } finally {
    ctx.syncing = false;
  }
}

/* ======================================================================
 * PROMPT UPDATE SERVICE WORKER
 * ==================================================================== */
function showUpdateBanner(registration) {
  if (qs('#updateBanner')) return;
  const banner = h('div', {
    id: 'updateBanner', role: 'status', 'aria-live': 'polite',
    class: 'fixed top-0 inset-x-0 z-[70] bg-blue-700 text-white text-[11px] font-semibold px-3 py-2 flex items-center justify-center gap-2 shadow-lg',
  }, [
    icon('refresh-cw', 'w-3.5 h-3.5 shrink-0'),
    h('span', { class: 'flex-1 text-center' }, 'Versi baru Stock Opname tersedia.'),
    h('button', {
      id: 'btnReloadUpdate', type: 'button',
      class: 'bg-white text-blue-700 font-bold text-[11px] px-3 py-1 rounded-full shrink-0',
      onclick: () => {
        const waiting = registration?.waiting || registration?.installing;
        if (waiting) waiting.postMessage({ type: 'SKIP_WAITING' });
        else window.location.reload();
      },
    }, 'Muat ulang'),
  ]);
  document.body.appendChild(banner);
}

function wireServiceWorkerPrompt() {
  window.addEventListener('so:sw-update', (ev) => showUpdateBanner(ev.detail?.registration));
  window.addEventListener('so:sw-controller-change', () => {
    // Hanya reload sekali bila sebelumnya ada banner (menghindari loop saat instalasi pertama).
    if (qs('#updateBanner')) window.location.reload();
  });
}

/* ======================================================================
 * STATIC HANDLERS
 * ==================================================================== */
function wireStaticHandlers() {
  qs('#btnLogout').addEventListener('click', () => {
    if (window.confirm('Keluar dari aplikasi?')) handleLogout();
  });
  qs('#btnChangePin').addEventListener('click', openChangePin);
  qs('#btnConfirmChangePin').addEventListener('click', confirmChangePin);
  qs('#btnOpenAdmin').addEventListener('click', () => openAdminPanel());
  qs('#whSelect')?.addEventListener('change', (ev) => { switchWarehouse(ev.target.value).catch(() => {}); });
  qs('#btnOpenArea').addEventListener('click', openAreaSetup);
  qs('#btnChangeArea').addEventListener('click', openAreaSetup);
  qs('#btnToggleAllAreas').addEventListener('click', toggleAllAreas);
  qs('#btnApplyArea').addEventListener('click', applyAreaSetup);
  qs('#btnNewSession').addEventListener('click', createNewSession);
  qs('#btnSessionStatus').addEventListener('click', toggleSessionStatus);
  qs('#sessionSelect').addEventListener('change', (ev) => onSessionChange(ev.target.value));

  qs('#mview-DASHBOARD').addEventListener('click', () => switchView('DASHBOARD'));
  qs('#mview-FORM_SO').addEventListener('click', () => switchView('FORM_SO'));
  qs('#mview-VARIANT').addEventListener('click', () => switchView('VARIANT'));
  qs('#btnQuickForm').addEventListener('click', () => switchView('FORM_SO'));
  qs('#btnQuickScan').addEventListener('click', openScanModal);

  // Tab "Sudah SO": daftar bawah hanya memuat barang yang sudah dihitung.
  qs('#nav-ALL').addEventListener('click', () => setFilter('DONE'));
  qs('#nav-PENDING').addEventListener('click', () => setFilter('PENDING'));
  qs('#nav-BARCODE').addEventListener('click', openScanModal);
  qs('#nav-VARIANT').addEventListener('click', () => setFilter('VARIANT'));
  qs('#nav-EXPORT').addEventListener('click', () => openExportSheet());

  qs('#btnScanForm').addEventListener('click', openScanModal);
  qs('#mobileItemDropdown').addEventListener('change', (ev) => {
    const id = ev.target.value;
    ev.target.value = '';
    if (id) openCountModal(id);
  });
  const search = qs('#searchInput');
  const debouncedRender = debounce(() => { ctx.ui.search = search.value; renderFormControls(); renderItemList(); refreshIcons(qs('#view-FORM_SO')); }, 180);
  search.addEventListener('input', debouncedRender);
  search.addEventListener('search', debouncedRender);

  qs('#fabAddManual').addEventListener('click', openAddManual);
  qs('#btnSaveManual').addEventListener('click', saveManualItem);

  qs('#btnSaveCount').addEventListener('click', submitCount);
  qs('#btnVerifyVariant').addEventListener('click', openVerifyModal);
  qs('#btnConfirmVerify').addEventListener('click', confirmVerify);
  qs('#countPhysicalInput').addEventListener('input', () => {
    const item = findItem(ctx.ui.countItemId);
    if (item) updateConvertHint(item);
  });
  qs('#countUnitSelect').addEventListener('change', () => {
    const item = findItem(ctx.ui.countItemId);
    if (item) updateConvertHint(item);
  });
  qs('#countPhysicalInput').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') submitCount(); });

  qs('#btnStartCamera').addEventListener('click', startBarcodeCamera);
  qs('#btnSubmitBarcode').addEventListener('click', submitBarcode);
  qs('#manualBarcodeInput').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') submitBarcode(); });
  // Pastikan kamera berhenti saat modal scan ditutup dengan cara apa pun
  const scanModalEl = qs('#scanModal');
  const obs = new MutationObserver(() => { if (scanModalEl.hidden) stopBarcodeCamera(); });
  obs.observe(scanModalEl, { attributes: true, attributeFilter: ['hidden'] });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') stopBarcodeCamera();
  });

  window.addEventListener('online', () => {
    if (ctx.token && typeof ctx.backend.resumeQueue === 'function') ctx.backend.resumeQueue();
  });

  window.addEventListener('beforeunload', (ev) => {
    if (ctx.sync.pending > 0) {
      ev.preventDefault();
      ev.returnValue = '';
    }
  });

  // Tangkap error tak terduga agar tidak layar putih
  window.addEventListener('error', (ev) => {
    console.error('[window error]', ev.error || ev.message);
  });
  window.addEventListener('unhandledrejection', (ev) => {
    console.error('[unhandled rejection]', ev.reason);
    if (isBootScreenVisible()) failBoot(ev.reason);
  });
}

/* ======================================================================
 * START
 * ==================================================================== */
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}

// Diekspor untuk pengujian/inspeksi (bukan API publik)
if (typeof window !== 'undefined' && window.SO_DEBUG === true) window.__so = { ctx };
export const __internals = { ctx };
