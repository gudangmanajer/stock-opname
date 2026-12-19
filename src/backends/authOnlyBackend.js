/**
 * Backend "auth-only": dipakai jika `config.js` berisi URL+key Supabase,
 * TETAPI database belum dimigrasi ke skema v2 (RPC `so_*` belum ada).
 *
 * Tujuan:
 * - Aplikasi TIDAK lagi membaca/menulis tabel JSON publik `so_state`.
 * - Login tetap berfungsi: daftar user dari server (tanpa PIN), PIN di-hash
 *   PBKDF2 di perangkat, token sesi acak.
 * - Data operasional (sesi, item, audit) disimpan lokal di perangkat dengan
 *   semantik yang sama seperti mode lokal penuh.
 *
 * Setelah migrasi SQL dijalankan, aplikasi otomatis memakai mode "cloud".
 */
import { readJson, writeJson } from '../core/jsonStore.js';
import { uuid } from '../core/id.js';
import { hashPin, verifyPin } from '../core/auth.js';
import { createLocalBackend } from './localBackend.js';
import { AppError } from '../core/errors.js';

const USERS_KEY = 'so_authonly_users_v1';
const SESSION_KEY = 'so_authonly_session_v1';
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

export function createAuthOnlyBackend({ url, anonKey, demoMode = false } = {}) {
  void demoMode;
  const local = createLocalBackend({
    stateKey: 'so_authonly_data_v1',
    tokenKey: 'so_authonly_local_session',
    allowExternalAuth: true,
  });

  let users = readJson(USERS_KEY, []) || [];
  let session = readJson(SESSION_KEY, null);

  function persistUsers() { writeJson(USERS_KEY, users); }
  function persistSession() {
    if (session) writeJson(SESSION_KEY, session);
    else writeJson(SESSION_KEY, null);
  }
  function publicUser(u, includeHash = false) {
    return {
      id: u.id, name: u.name, role: u.role, warehouseCode: u.warehouseCode,
      mustChangePin: u.mustChangePin === true, active: u.active !== false,
      ...(includeHash && u.pinHash ? { pinHash: u.pinHash } : {}),
    };
  }
  function syncLocalUsers() {
    local.syncUsers(users.map((u) => ({ ...u })));
  }
  function extToken(userId) {
    return `ext:${encodeURIComponent(userId)}`;
  }
  function authUser(token) {
    if (!session || token !== session.token || session.expiresAt < Date.now()) {
      throw new AppError('Sesi berakhir. Silakan login ulang.', { code: 'AUTH' });
    }
    const u = users.find((x) => x.id === session.userId);
    if (!u || !u.active) throw new AppError('Sesi berakhir. Silakan login ulang.', { code: 'AUTH' });
    return u;
  }

  async function rpc(name, body) {
    const res = await fetch(`${url}/rest/v1/rpc/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: anonKey, Authorization: `Bearer ${anonKey}` },
      body: JSON.stringify(body || {}),
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const j = await res.json();
        msg = j.message || j.hint || msg;
      } catch { /* ignore */ }
      throw new AppError(msg);
    }
    return res.json().catch(() => null);
  }

  async function refreshUsersFromServer() {
    try {
      const remote = await rpc('so_list_users');
      if (!Array.isArray(remote)) return false;
      users = remote.map((u) => {
        const existing = users.find((x) => x.id === u.id);
        return {
          id: u.id, name: u.name, role: u.role, warehouseCode: u.warehouseCode,
          mustChangePin: u.mustChangePin === true, active: u.active !== false,
          pinHash: existing?.pinHash || null,
        };
      });
      persistUsers();
      syncLocalUsers();
      return true;
    } catch {
      return false;
    }
  }

  return {
    kind: 'authonly',
    identity: { key: 'authonly', tokenKey: SESSION_KEY },

    async bootstrap() {
      const synced = await refreshUsersFromServer();
      syncLocalUsers();
      return {
        hasAdmin: users.length > 0,
        demo: false,
        users: users.filter((u) => u.active).map((u) => publicUser(u)),
        authOnly: true,
        synced,
      };
    },

    async claimAdmin({ name, warehouseCode, warehouseName, pin }) {
      if (users.length > 0) throw new AppError('Admin sudah ada.');
      let remoteId = null;
      try {
        const res = await rpc('so_claim_admin', {
          p_name: name, p_warehouse_code: warehouseCode, p_warehouse_name: warehouseName, p_pin: pin,
        });
        if (res?.id) remoteId = res.id;
      } catch { /* server belum siap → klaim lokal */ }
      const user = {
        id: remoteId || uuid(),
        name: String(name || '').trim() || 'Admin',
        role: 'ADMIN',
        warehouseCode: String(warehouseCode || 'PCL').toUpperCase().replace(/[^A-Z0-9_-]/g, '') || 'PCL',
        pinHash: await hashPin(pin),
        mustChangePin: false,
        active: true,
      };
      users = [user];
      persistUsers();
      syncLocalUsers();
      session = { token: uuid(), userId: user.id, expiresAt: Date.now() + TOKEN_TTL_MS };
      persistSession();
      return { token: session.token, user: publicUser(user, true) };
    },

    async listUsers() {
      return users.filter((u) => u.active).map((u) => publicUser(u));
    },

    async login(userId, pin) {
      let target = users.find((u) => u.id === userId);
      if (!target || !target.pinHash) {
        await refreshUsersFromServer();
        target = users.find((u) => u.id === userId);
      }
      if (!target || !target.active) throw new AppError('User tidak ditemukan atau nonaktif.');
      const ok = await verifyPin(pin, target.pinHash);
      if (!ok) throw new AppError('PIN salah.');
      session = { token: uuid(), userId: target.id, expiresAt: Date.now() + TOKEN_TTL_MS };
      persistSession();
      return { token: session.token, user: publicUser(target, true) };
    },

    async logout() {
      session = null;
      persistSession();
      return true;
    },

    async getState(token) {
      const u = authUser(token);
      session.expiresAt = Date.now() + TOKEN_TTL_MS;
      persistSession();
      syncLocalUsers();
      const localState = await local.getState(extToken(u.id));
      return {
        ...localState,
        user: publicUser(u, true),
        users: users.map((x) => publicUser(x, x.id === u.id)),
      };
    },

    async changePin(token, oldPin, newPin) {
      const u = authUser(token);
      const ok = await verifyPin(oldPin, u.pinHash);
      if (!ok) throw new AppError('PIN lama salah.');
      u.pinHash = await hashPin(newPin);
      u.mustChangePin = false;
      persistUsers();
      syncLocalUsers();
      return true;
    },

    saveCount(token, ...args) { authUser(token); return local.saveCount(extToken(session.userId), ...args); },
    verifyItem(token, ...args) { authUser(token); return local.verifyItem(extToken(session.userId), ...args); },
    addFoundItem(token, ...args) { authUser(token); return local.addFoundItem(extToken(session.userId), ...args); },
    createSession(token, ...args) { authUser(token); return local.createSession(extToken(session.userId), ...args); },
    setSessionStatus(token, ...args) { authUser(token); return local.setSessionStatus(extToken(session.userId), ...args); },
    adminAddUser(token, payload) {
      const u = authUser(token);
      return local.adminAddUser(extToken(u.id), payload).then((created) => {
        users.push({ ...created, pinHash: null });
        persistUsers();
        syncLocalUsers();
        return publicUser(created);
      });
    },
    adminUpdateUser(token, ...args) { authUser(token); return local.adminUpdateUser(extToken(session.userId), ...args); },
    adminResetPin(token, ...args) { authUser(token); return local.adminResetPin(extToken(session.userId), ...args); },
    adminSaveWarehouse(token, ...args) { authUser(token); return local.adminSaveWarehouse(extToken(session.userId), ...args); },
    adminSaveSettings(token, ...args) { authUser(token); return local.adminSaveSettings(extToken(session.userId), ...args); },
    importItems(token, ...args) { authUser(token); return local.importItems(extToken(session.userId), ...args); },
    adminSetItemUnits(token, ...args) { authUser(token); return local.adminSetItemUnits(extToken(session.userId), ...args); },
    subscribeRealtime() { return () => {}; },
    onOpResult() { return () => {}; },
  };
}
