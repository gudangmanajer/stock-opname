/**
 * Backend CLOUD (Supabase, skema v2).
 *
 * - Semua akses data lewat RPC `so_*` (SECURITY DEFINER) dengan token sesi.
 *   Tabel tidak bisa dibaca/ditulis langsung (RLS tanpa policy) → tidak ada lagi
 *   "satu baris JSON publik".
 * - Semua operasi tulis (count, verify, add found item, units) masuk outbox
 *   (opQueue) dengan `op_id` unik → idempotent & retry otomatis saat offline.
 * - Perubahan dari perangkat lain disegarkan lewat polling ringan `so_get_state`
 *   (bukan lagi mengganti seluruh state secara paksa setiap event realtime).
 */
import { createClient } from '@supabase/supabase-js';
import { createOpQueue } from '../core/opQueue.js';
import { readJson, writeJson } from '../core/jsonStore.js';
import { AppError } from '../core/errors.js';
import {
  stateFromServer, sessionFromServer, itemFromServer, logFromServer,
} from '../core/mappers.js';

const POLL_MS = 25000;
const CACHE_KEY = 'so_cloud_v2_cache';
const DEVICE_KEY = 'so_device_v2';
const REALTIME_RPC = 'so_ping_session';

/** ID perangkat acak (dibuat sekali) untuk rate-limit login per perangkat di server. */
function deviceKey() {
  let k = readJson(DEVICE_KEY, null);
  if (!k || typeof k !== 'string' || k.length < 16) {
    k = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
    writeJson(DEVICE_KEY, k);
  }
  return k;
}

export function createSupabaseBackend({ url, anonKey, storageKey = 'so_cloud_v2' }) {
  const supabase = createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  let token = null;
  let lastState = null;
  let pollTimer = null;
  let pollBusy = false;
  let currentUser = null;
  const stateListeners = new Set();
  const sessionListeners = new Set();
  const statusListeners = new Set();

  function emitState(patch) {
    for (const fn of stateListeners) {
      try { fn(patch); } catch (err) { console.warn('[cloud] state listener', err); }
    }
  }
  function emitSession(user) {
    for (const fn of sessionListeners) {
      try { fn(user); } catch (err) { console.warn('[cloud] session listener', err); }
    }
  }
  function emitStatus(status) {
    for (const fn of statusListeners) {
      try { fn(status); } catch (err) { console.warn('[cloud] status listener', err); }
    }
  }

  function saveCache() {
    if (!lastState) return;
    try { writeJson(CACHE_KEY, { state: lastState, savedAt: Date.now() }); } catch { /* quota */ }
  }
  function loadCache() {
    const c = readJson(CACHE_KEY, null);
    if (!c || !c.state) return null;
    if (Date.now() - (c.savedAt || 0) > 7 * 24 * 60 * 60 * 1000) return null; // cache > 7 hari diabaikan
    return c.state;
  }
  function clearCache() { writeJson(CACHE_KEY, null); }

  async function rpc(name, args = {}) {
    const { data, error } = await supabase.rpc(name, args);
    if (error) {
      const err = new AppError(error.message || `Gagal memanggil ${name}`, { code: error.code || '' });
      if (error.code === '28000' || /Sesi tidak valid|Sesi kedaluwarsa/i.test(error.message || '')) {
        err.pauseQueue = true;
      }
      throw err;
    }
    return data;
  }

  function authToken() {
    if (!token) throw new AppError('Belum login.', { code: 'AUTH' });
    return token;
  }

  async function refreshState({ notify = true, warehouse = null } = {}) {
    if (!token) return null;
    const payload = await rpc('so_get_state', { p_token: token, p_warehouse: warehouse });
    const parsed = stateFromServer(payload);
    const prev = lastState;
    lastState = parsed;
    saveCache();
    if (prev && notify) {
      // Kirim patch per bagian agar UI bisa update tanpa menutup modal.
      const changedSessions = {};
      for (const [code, sess] of Object.entries(parsed.sessions)) {
        if (!prev.sessions[code] || JSON.stringify(prev.sessions[code]) !== JSON.stringify(sess)) {
          changedSessions[code] = sess;
        }
      }
      const removedSessions = Object.keys(prev.sessions).filter((c) => !parsed.sessions[c]);
      emitState({
        user: parsed.user,
        warehouses: parsed.warehouses,
        users: parsed.users,
        rolePermissions: parsed.rolePermissions,
        driveUrl: parsed.driveUrl,
        sessions: parsed.sessions,
        changedSessions,
        removedSessions,
        full: true,
      });
    }
    return parsed;
  }

  let pollIntervalMs = POLL_MS;

  /** Setel interval polling realtime (ms). Mengembalikan nilai sebelumnya. */
  function setPollInterval(ms) {
    const prev = pollIntervalMs;
    const clamped = Math.max(8000, Math.min(120000, Number(ms) || POLL_MS));
    pollIntervalMs = clamped;
    if (pollTimer) startPolling();
    return prev;
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(async () => {
      if (!token || pollBusy || document.visibilityState !== 'visible') return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      pollBusy = true;
      try {
        await refreshState({ notify: true });
        emitStatus({ online: true });
      } catch (err) {
        if (err?.pauseQueue) await handleSessionExpired();
        else emitStatus({ online: false, message: err?.message || 'Gagal sinkronisasi' });
      } finally {
        pollBusy = false;
      }
    }, pollIntervalMs);
  }

  /** Validasi token secara ringan (so_ping_session) — dipakai untuk cek sebelum sinkron. */
  async function pingSession(t = token) {
    if (!t) return { valid: false };
    try {
      return await rpc(REALTIME_RPC, { p_token: t });
    } catch (err) {
      if (err?.pauseQueue) return { valid: false };
      throw err;
    }
  }
  function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  async function handleSessionExpired() {
    token = null;
    currentUser = null;
    stopPolling();
    queue.pause();
    emitSession(null);
  }

  const queue = createOpQueue({
    storageKey: `${storageKey}_outbox`,
    sendFn: async (op) => {
      const p = { p_token: authToken(), p_op_id: op.id, ...op.payload };
      let result;
      if (op.type === 'count') result = await rpc('so_save_count', p);
      else if (op.type === 'verify') result = await rpc('so_verify_item', p);
      else if (op.type === 'add-found') result = await rpc('so_add_found_item', p);
      else if (op.type === 'item-units') result = await rpc('so_admin_update_item_units', p);
      else throw new AppError(`Operasi tidak dikenal: ${op.type}`);
      const changedCode = applyResultToShadow(op.type, result);
      if (changedCode && lastState?.sessions?.[changedCode]) {
        emitState({ changedSessions: { [changedCode]: lastState.sessions[changedCode] }, full: false });
      }
      return result;
    },
  });

  /** Terapkan state hasil RPC ke shadow state (tanpa menunggu polling). */
  function applyResultToShadow(type, result) {
    if (!result || !lastState) return null;
    if (type === 'count' || type === 'verify') {
      const item = result.item;
      if (!item) return null;
      for (const sess of Object.values(lastState.sessions)) {
        const idx = sess.items.findIndex((i) => i.id === item.id);
        if (idx >= 0) {
          const old = sess.items[idx];
          sess.items[idx] = { ...old, ...itemFromServer(item), subWarehouse: old.subWarehouse, area: old.area };
          if (result.log) sess.auditLogs.push(logFromServer(result.log));
          saveCache();
          return sess.code;
        }
      }
    } else if (type === 'add-found' && result.item) {
      const code = result.item.sessionCode || result.sessionCode || null;
      const sess = code ? lastState.sessions[code] : Object.values(lastState.sessions)[0];
      if (!sess) return null;
      sess.items.push(itemFromServer(result.item, { sessionCode: sess.code, warehouseCode: sess.warehouseCode }));
      if (result.log) sess.auditLogs.push(logFromServer(result.log));
      saveCache();
      return sess.code;
    } else if (type === 'item-units' && result.itemId) {
      for (const sess of Object.values(lastState.sessions)) {
        const item = sess.items.find((i) => i.id === result.itemId);
        if (item) {
          item.units = result.units || [];
          saveCache();
          return sess.code;
        }
      }
    }
    return null;
  }

  return {
    kind: 'cloud',
    identity: { key: 'cloud' },

    async bootstrap() {
      // Cek apakah schema v2 sudah terpasang dengan memanggil so_has_admin (tanpa token).
      const { data, error } = await supabase.rpc('so_has_admin');
      if (error) {
        const notMigrated = error.code === 'PGRST202' || /Could not find the function|does not exist/i.test(error.message || '');
        if (notMigrated) return { notMigrated: true };
        throw new AppError(error.message || 'Database tidak dapat dijangkau.');
      }
      const users = await rpc('so_list_users');
      return {
        hasAdmin: data === true,
        demo: false,
        users: Array.isArray(users) ? users : [],
        notMigrated: false,
      };
    },

    async claimAdmin({ name, warehouseCode, warehouseName, pin }) {
      // Migrasi 0005: so_claim_admin juga membuat sesi, jadi respons memuat token.
      // (Versi lama hanya mengembalikan objek user; app.js punya fallback login.)
      const res = await rpc('so_claim_admin', {
        p_name: name, p_warehouse_code: warehouseCode, p_warehouse_name: warehouseName, p_pin: pin,
        p_client_key: deviceKey(),
      });
      if (res && res.ok === false) throw new AppError(res.message || 'Gagal membuat admin.');
      return res;
    },

    async listUsers() {
      const users = await rpc('so_list_users');
      return Array.isArray(users) ? users : [];
    },

    async login(userId, pin) {
      const res = await rpc('so_login', { p_user_id: userId, p_pin: pin, p_client_key: deviceKey() });
      if (res && res.ok === false) throw new AppError(res.message || 'Login gagal.');
      if (!res || !res.token) throw new AppError('Login gagal.');
      token = res.token;
      currentUser = res.user;
      queue.resume();
      lastState = null;
      queue.flush();
      return res;
    },

    async logout() {
      const old = token;
      token = null;
      currentUser = null;
      stopPolling();
      queue.pause();
      clearCache();
      if (old) {
        try { await rpc('so_logout', { p_token: old }); } catch { /* best effort */ }
      }
      return true;
    },

    async getState(t, opts) {
      token = t || token;
      try {
        const parsed = await refreshState({ notify: false, warehouse: opts?.warehouse || null });
        startPolling();
        return parsed;
      } catch (err) {
        if (err?.pauseQueue) throw err;
        const cached = loadCache();
        if (cached) {
          lastState = cached;
          startPolling();
          emitStatus({ online: false, message: 'Offline — memakai data tersimpan' });
          return { ...cached, offline: true };
        }
        throw err;
      }
    },

    async changePin(_t, oldPin, newPin) {
      await rpc('so_change_pin', { p_token: authToken(), p_old_pin: oldPin, p_new_pin: newPin });
      return true;
    },

    // ---- Operasi tulis via outbox (optimistic update dilakukan app.js) ----
    saveCount(_t, itemId, inputQty, inputUnit, note) {
      authToken();
      const op = queue.enqueue('count', { p_item_id: itemId, p_input_qty: inputQty, p_input_unit: inputUnit, p_note: note || '' }, currentUser?.id);
      return { opId: op.id, queued: true };
    },
    verifyItem(_t, itemId, reason) {
      authToken();
      const op = queue.enqueue('verify', { p_item_id: itemId, p_reason: reason || '' }, currentUser?.id);
      return { opId: op.id, queued: true };
    },
    addFoundItem(_t, sessionCode, payload) {
      authToken();
      const op = queue.enqueue('add-found', { p_session_code: sessionCode, p_payload: payload || {} }, currentUser?.id);
      return { opId: op.id, queued: true };
    },
    adminSetItemUnits(_t, itemId, units) {
      authToken();
      const op = queue.enqueue('item-units', { p_item_id: itemId, p_units: units }, currentUser?.id);
      return { opId: op.id, queued: true };
    },

    async createSession(_t, warehouseCode, code, note = '') {
      const res = await rpc('so_create_session', {
        p_token: authToken(), p_warehouse_code: warehouseCode, p_code: code, p_note: note,
      });
      const parsed = sessionFromServer(res, res.warehouseCode);
      lastState = lastState || { sessions: {} };
      if (!lastState.sessions) lastState.sessions = {};
      lastState.sessions[parsed.code] = parsed;
      emitState({ changedSessions: { [parsed.code]: parsed }, full: false });
      return res;
    },
    async setSessionStatus(_t, code, status) {
      const res = await rpc('so_set_session_status', { p_token: authToken(), p_code: code, p_status: status });
      const sess = lastState?.sessions?.[code];
      if (sess && res?.session) {
        sess.status = res.session.status;
        sess.closedAt = res.session.closedAt;
        if (res.log) sess.auditLogs.push(logFromServer(res.log));
        emitState({ changedSessions: { [code]: sess }, full: false });
      }
      return res;
    },
    async adminAddUser(_t, { name, role, warehouseCode, warehouseCodes, pin }) {
      const list = (Array.isArray(warehouseCodes) && warehouseCodes.length ? warehouseCodes : [warehouseCode])
        .map((c) => String(c || '').trim().toUpperCase()).filter(Boolean);
      const res = await rpc('so_admin_add_user', {
        p_token: authToken(), p_name: name, p_role: role,
        p_warehouse_code: list[0] || warehouseCode, p_pin: pin, p_warehouse_codes: list,
      });
      if (lastState) {
        lastState.users = [...(lastState.users || []).filter((u) => u.id !== res.id), res];
        emitState({ users: lastState.users, full: false });
      }
      return res;
    },
    async adminUpdateUser(_t, { id, name, role, warehouseCode, warehouseCodes, active }) {
      const list = (Array.isArray(warehouseCodes) && warehouseCodes.length ? warehouseCodes : [warehouseCode])
        .map((c) => String(c || '').trim().toUpperCase()).filter(Boolean);
      const res = await rpc('so_admin_update_user', {
        p_token: authToken(), p_user_id: id, p_name: name, p_role: role,
        p_warehouse_code: list[0] || warehouseCode, p_active: active !== false, p_warehouse_codes: list,
      });
      if (lastState) {
        lastState.users = (lastState.users || []).map((u) => (u.id === res.id ? { ...u, ...res } : u));
        emitState({ users: lastState.users, full: false });
      }
      return res;
    },
    async adminResetPin(_t, userId, newPin) {
      return rpc('so_admin_reset_pin', { p_token: authToken(), p_user_id: userId, p_new_pin: newPin });
    },
    async adminSaveWarehouse(_t, { code, name, subWarehouses = [], areas = [] }) {
      const res = await rpc('so_admin_save_warehouse', {
        p_token: authToken(), p_code: code, p_name: name,
        p_sub_warehouses: subWarehouses, p_areas: areas,
      });
      await refreshState({ notify: true });
      return res;
    },
    async adminSaveSettings(_t, rolePermissions, driveUrl) {
      await rpc('so_admin_save_settings', {
        p_token: authToken(), p_role_permissions: rolePermissions, p_drive_url: driveUrl ?? null,
      });
      await refreshState({ notify: true });
      return true;
    },
    /* ---------------- Master data (Upload Data) ---------------- */

    /** Catat unggahan (nama file) ke riwayat master. */
    async masterLogUpload(_t, { kind, fileName, inserted = 0, updated = 0, skipped = 0, warehouse = null }) {
      return rpc('so_master_log_upload', {
        p_token: authToken(), p_kind: kind, p_file_name: fileName,
        p_inserted: inserted, p_updated: updated, p_skipped: skipped, p_warehouse: warehouse,
      });
    },

    async masterUploads(_t, opts) {
      return rpc('so_master_uploads', {
        p_token: authToken(), p_warehouse: opts?.warehouse || null, p_limit: opts?.limit || 10,
      });
    },

    /* ---------------- Satuan kemasan (Pengaturan → Konversi) ---------------- */

    async packagingUnits(_t, opts) {
      return rpc('so_packaging_units', { p_token: authToken(), p_warehouse: opts?.warehouse || null });
    },

    async savePackagingUnit(_t, { unit, factorToBase, warehouse = null }) {
      return rpc('so_admin_save_packaging_unit', {
        p_token: authToken(), p_unit: unit, p_factor: factorToBase, p_warehouse: warehouse,
      });
    },

    async deletePackagingUnit(_t, unit, opts) {
      return rpc('so_admin_delete_packaging_unit', {
        p_token: authToken(), p_unit: unit, p_warehouse: opts?.warehouse || null,
      });
    },

    async masterUpload(_t, kind, rows, opts) {
      const res = await rpc('so_master_upload', {
        p_token: authToken(), p_kind: kind, p_rows: rows, p_warehouse: opts?.warehouse || null,
      });
      return res;
    },

    async masterSummary(_t, opts) {
      return rpc('so_master_summary', { p_token: authToken(), p_warehouse: opts?.warehouse || null });
    },

    async generateItemsFromMaster(_t, sessionCode) {
      const res = await rpc('so_master_generate_items', { p_token: authToken(), p_session_code: sessionCode });
      await refreshState({ notify: true });
      return res;
    },

    async importItems(_t, sessionCode, rows) {
      const res = await rpc('so_import_items', {
        p_token: authToken(), p_session_code: sessionCode, p_items: rows,
      });
      await refreshState({ notify: true });
      return res;
    },

    subscribeState(fn) {
      stateListeners.add(fn);
      return () => stateListeners.delete(fn);
    },
    subscribeSession(fn) {
      sessionListeners.add(fn);
      return () => sessionListeners.delete(fn);
    },
    subscribeStatus(fn) {
      statusListeners.add(fn);
      return () => statusListeners.delete(fn);
    },
    queue,
    pingSession,
    setPollInterval,
    pauseQueue: () => queue.pause(),
    resumeQueue: () => queue.resume(),
    pendingCount: () => queue.pendingCount(),
    pendingOps: () => queue.pendingOps(),
    flushQueue: () => queue.flush(),
    async refresh(opts) {
      try {
        return await refreshState({ notify: true, warehouse: opts?.warehouse || null });
      } catch (err) {
        if (err?.pauseQueue) await handleSessionExpired();
        throw err;
      }
    },
    onOpResult() { return () => {}; },
  };
}
