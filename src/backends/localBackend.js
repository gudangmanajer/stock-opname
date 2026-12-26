/**
 * Backend LOKAL (tanpa server).
 * - Data disimpan di localStorage perangkat ini; tidak ada data yang dikirim ke internet.
 * - PIN di-hash PBKDF2 (tidak pernah disimpan plaintext) dan diverifikasi di sini.
 * - Semantik operasi (status, konversi satuan, blind count, otorisasi role, audit log)
 *   dibuat sama dengan RPC Supabase agar aplikasi konsisten di kedua mode.
 */
import { readJson, writeJson, removeKey } from '../core/jsonStore.js';
import { uuid } from '../core/id.js';
import { hashPin, verifyPin } from '../core/auth.js';
import { ROLE, ROLE_PERMISSIONS, STATUS, SESSION_STATUS } from '../core/constants.js';
import { normalizeState, emptyState } from '../core/state.js';
import { statusFromQty } from '../core/items.js';
import { AppError } from '../core/errors.js';

const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

function permsFor(state, role) {
  const defaults = ROLE_PERMISSIONS[role] || ROLE_PERMISSIONS.COUNTER;
  const stored = state.rolePermissions?.[role] || {};
  return { ...defaults, ...stored };
}

export function createLocalBackend({ stateKey = 'so_local_state_v2', tokenKey = 'so_local_session', demoMode = false, allowExternalAuth = false } = {}) {
  let state = normalizeState(readJson(stateKey, null) || emptyState());
  let session = readJson(tokenKey, null); // { token, userId, expiresAt }

  function persist() {
    writeJson(stateKey, state);
  }
  function persistSession() {
    if (session) writeJson(tokenKey, session); else removeKey(tokenKey);
  }

  function getUserById(id) {
    return state.users.find((u) => u.id === id) || null;
  }

  /** Daftar user aktif tanpa hash PIN — untuk dropdown login (tidak bocor kredensial). */
  function publicUserList() {
    return state.users.filter((u) => u.active).map((u) => ({
      id: u.id, name: u.name, role: u.role, warehouseCode: u.warehouseCode,
      warehouseCodes: userWarehouses(u).slice(), mustChangePin: u.mustChangePin, active: u.active,
    }));
  }

  function auth(token) {
    if (allowExternalAuth && typeof token === 'string' && token.startsWith('ext:')) {
      const uid = decodeURIComponent(token.slice(4));
      const extUser = getUserById(uid);
      if (extUser && extUser.active) return extUser;
      throw new AppError('Sesi berakhir. Silakan login ulang.', { code: 'AUTH' });
    }
    if (!session || !token || token !== session.token || session.expiresAt < Date.now()) {
      throw new AppError('Sesi berakhir. Silakan login ulang.', { code: 'AUTH' });
    }
    const user = getUserById(session.userId);
    if (!user || !user.active) throw new AppError('Sesi berakhir. Silakan login ulang.', { code: 'AUTH' });
    return user;
  }

  function requirePerm(user, key) {
    if (!permsFor(state, user.role)[key]) {
      throw new AppError(`Akses ditolak: role ${user.role} tidak memiliki izin "${key}".`);
    }
  }

  function requireAdmin(user) {
    if (user.role !== ROLE.ADMIN) {
      throw new AppError('Akses ditolak: hanya Admin yang dapat mengelola staf dan hak akses.');
    }
  }

  function warehouseByCode(code) {
    return state.warehouses.find((w) => w.code === code) || null;
  }

  /** Validasi checklist gudang user: minimal satu, unik, harus terdaftar; [0] = gudang utama. */
  function normalizeWarehouseList(codes, fallback) {
    const raw = Array.isArray(codes) && codes.length ? codes : [fallback];
    const list = raw.map((c) => String(c || '').trim().toUpperCase()).filter(Boolean);
    const unique = [...new Set(list)];
    for (const code of unique) {
      if (!warehouseByCode(code)) throw new AppError(`Gudang ${code} tidak ditemukan.`);
    }
    if (!unique.length) throw new AppError('Pilih minimal satu gudang untuk staf ini.');
    return unique;
  }

  function subName(id) {
    for (const w of state.warehouses) for (const s of w.subWarehouses) if (s.id === id) return s.name;
    return '';
  }
  function areaCode(id) {
    for (const w of state.warehouses) for (const a of w.areas) if (a.id === id) return a.code;
    return '';
  }

  function publicItem(item, { session, canSee }) {
    const base = {
      id: item.id, sku: item.sku, barcode: item.barcode, name: item.name,
      sessionCode: session.code, warehouseCode: session.warehouseCode,
      subWarehouseId: item.subWarehouseId, areaId: item.areaId,
      subWarehouse: item.subWarehouse || subName(item.subWarehouseId),
      area: item.area || areaCode(item.areaId),
      baseUnit: item.baseUnit, units: item.units || [],
      physQty: item.physQty, inputQty: item.inputQty, inputUnit: item.inputUnit,
      note: item.note, isFoundItem: item.isFoundItem,
      countedAt: item.countedAt, verifiedBy: item.verifiedBy, version: item.version || 1,
    };
    if (canSee) {
      return { ...base, sysQty: item.sysQty, status: item.status, verifiedAt: item.verifiedAt, verifiedNote: item.verifiedNote || '' };
    }
    return {
      ...base,
      sysQty: null,
      status: item.status === STATUS.PENDING ? STATUS.PENDING : STATUS.COUNTED,
      verifiedAt: null,
      verifiedNote: '',
    };
  }

  function publicLog(log, canSee) {
    if (canSee) return log;
    return { ...log, oldQty: null, newQty: null, unit: '', statusBefore: null, statusAfter: null };
  }

  /** Daftar gudang milik user; elemen pertama = gudang utama. */
  function userWarehouses(user) {
    const list = Array.isArray(user?.warehouseCodes) ? user.warehouseCodes.filter(Boolean) : [];
    if (user?.warehouseCode && !list.includes(user.warehouseCode)) list.unshift(user.warehouseCode);
    return list.length ? list : (user?.warehouseCode ? [user.warehouseCode] : []);
  }

  /** Admin boleh semua gudang; role lain hanya gudang pilihannya (checklist Staf & PIN). */
  function canAccessWarehouse(user, code) {
    return Boolean(code) && (user?.role === ROLE.ADMIN || userWarehouses(user).includes(code));
  }

  /** Gudang efektif: Admin boleh memilih gudang mana pun, role lain gudang pilihannya. */
  function scopedWarehouse(user, warehouseCode) {
    const wanted = String(warehouseCode || '').trim().toUpperCase();
    if (!wanted || wanted === user.warehouseCode) return user.warehouseCode;
    if (!canAccessWarehouse(user, wanted)) {
      throw new AppError('Akses ditolak: gudang ini tidak ada di daftar gudang Anda.');
    }
    if (!warehouseByCode(wanted)) throw new AppError(`Gudang ${wanted} tidak ditemukan.`);
    return wanted;
  }

  /** Master data per gudang: { [wh]: { stock:{sku:row}, locations:{key:row}, conversions:{key:row} } } */
  function masterFor(wh) {
    if (!state.master || typeof state.master !== 'object') state.master = {};
    if (!state.master[wh]) state.master[wh] = { stock: {}, locations: {}, conversions: {} };
    const m = state.master[wh];
    if (!m.stock) m.stock = {};
    if (!m.locations) m.locations = {};
    if (!m.conversions) m.conversions = {};
    if (!Array.isArray(m.uploads)) m.uploads = [];
    return m;
  }

  /** Satuan kemasan per gudang: { [wh]: { [unitLower]: { unit, factorToBase, updatedAt } } } */
  function packagingFor(wh) {
    if (!state.packagingUnits || typeof state.packagingUnits !== 'object') state.packagingUnits = {};
    if (!state.packagingUnits[wh]) state.packagingUnits[wh] = {};
    return state.packagingUnits[wh];
  }

  /** Daftar semua satuan untuk item: satuan dasar + konversi per barang + satuan kemasan gudang. */
  function unitsForItem(wh, sku, baseUnit, conversions) {
    const out = [];
    const seen = new Set([String(baseUnit || '').toLowerCase()]);
    for (const c of conversions.filter((x) => x.sku === sku)) {
      const key = c.unit.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ unit: c.unit, factorToBase: c.factorToBase });
    }
    for (const p of Object.values(packagingFor(wh))) {
      const key = p.unit.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ unit: p.unit, factorToBase: p.factorToBase });
    }
    return out;
  }

  function maskedState(user, warehouseCode) {
    const wh = warehouseCode || user.warehouseCode;
    const canSee = !!permsFor(state, user.role).canSeeSystemQty;
    const sessions = {};
    for (const s of Object.values(state.sessions)) {
      if (s.warehouseCode !== wh) continue;
      sessions[s.code] = {
        ...s,
        items: s.items.map((i) => publicItem(i, { session: s, canSee })),
        auditLogs: s.auditLogs.map((l) => publicLog(l, canSee)),
      };
    }
    const users = state.users.map((u) => ({
      id: u.id, name: u.name, role: u.role, warehouseCode: u.warehouseCode,
      warehouseCodes: userWarehouses(u).slice(), mustChangePin: u.mustChangePin, active: u.active,
      ...(u.id === user.id ? { pinHash: u.pinHash } : {}),
    }));
    return {
      user: { id: user.id, name: user.name, role: user.role, warehouseCode: user.warehouseCode, warehouseCodes: userWarehouses(user).slice(), mustChangePin: user.mustChangePin, active: user.active, pinHash: user.pinHash },
      activeWarehouse: wh,
      warehouses: state.warehouses,
      users,
      rolePermissions: state.rolePermissions,
      driveUrl: state.driveUrl || '',
      sessions,
    };
  }

  function findItem(itemId) {
    for (const s of Object.values(state.sessions)) {
      const idx = s.items.findIndex((i) => i.id === itemId);
      if (idx >= 0) return { session: s, item: s.items[idx], idx };
    }
    return null;
  }

  function ensureTodaySession(user, warehouseCode) {
    const wh = warehouseCode || user.warehouseCode;
    const d = new Date();
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const code = `${wh}-${day}`;
    const existing = Object.values(state.sessions).find((s) => s.warehouseCode === wh);
    if (existing) return existing;
    const sess = {
      id: code, code, warehouseCode: wh, status: SESSION_STATUS.OPEN,
      createdAt: new Date().toISOString(), closedAt: null, closedBy: null, note: '',
      items: [], auditLogs: [],
    };
    state.sessions[code] = sess;
    persist();
    return sess;
  }

  async function seedDemoIfNeeded() {
    if (!demoMode || state.users.length > 0) return;
    const { buildDemoState, DEMO_PIN } = await import('../core/state.js');
    const demo = buildDemoState();
    const pinHash = await hashPin(DEMO_PIN);
    demo.users = demo.users.map((u) => ({ ...u, pinHash, mustChangePin: false }));
    state = normalizeState(demo);
    persist();
  }

  return {
    kind: 'local',
    demoPin: demoMode ? '482913' : null,
    identity: { key: stateKey, tokenKey },

    /** Pulihkan sesi lokal yang masih berlaku (untuk auto-login setelah refresh). */
    restoreSession() {
      if (session && session.expiresAt > Date.now() && getUserById(session.userId)) return session.token;
      return null;
    },

    /** Dipakai backend auth-only untuk menyinkronkan daftar user ke store lokal. */
    syncUsers(list) {
      state.users = normalizeState({ ...state, users: list }).users;
      persist();
    },
    getRawState() { return state; },

    async bootstrap() {
      await seedDemoIfNeeded();
      return {
        hasAdmin: state.users.length > 0,
        demo: demoMode && state.seeded === true,
        users: publicUserList(),
      };
    },

    async claimAdmin({ name, warehouseCode, warehouseName, pin }) {
      if (state.users.length > 0) throw new AppError('Admin sudah ada. Minta admin menambah user.');
      const code = String(warehouseCode || 'PCL').toUpperCase().replace(/[^A-Z0-9_-]/g, '') || 'PCL';
      if (!state.warehouses.some((w) => w.code === code)) {
        state.warehouses.push({ code, name: (warehouseName || code).trim(), subWarehouses: [], areas: [] });
      }
      const user = {
        id: uuid(), name: String(name || '').trim() || 'Admin', role: ROLE.ADMIN, warehouseCode: code,
        pinHash: await hashPin(pin), mustChangePin: false, active: true,
      };
      state.users.push(user);
      persist();
      session = { token: uuid(), userId: user.id, expiresAt: Date.now() + TOKEN_TTL_MS };
      persistSession();
      return { token: session.token, user: { ...user, pinHash: user.pinHash } };
    },

    async listUsers() {
      return publicUserList();
    },

    async login(userId, pin) {
      const user = getUserById(userId);
      if (!user || !user.active) throw new AppError('User tidak ditemukan atau nonaktif.');
      const ok = await verifyPin(pin, user.pinHash);
      if (!ok) throw new AppError('PIN salah.');
      session = { token: uuid(), userId: user.id, expiresAt: Date.now() + TOKEN_TTL_MS };
      persistSession();
      return {
        token: session.token,
        user: { id: user.id, name: user.name, role: user.role, warehouseCode: user.warehouseCode, warehouseCodes: userWarehouses(user).slice(), mustChangePin: user.mustChangePin, active: user.active, pinHash: user.pinHash },
      };
    },

    async logout() {
      session = null;
      persistSession();
      return true;
    },

    async getState(token, opts) {
      const user = auth(token);
      const wh = scopedWarehouse(user, opts?.warehouse);
      ensureTodaySession(user, wh);
      session.expiresAt = Date.now() + TOKEN_TTL_MS;
      persistSession();
      return maskedState(user, wh);
    },

    /* ---------------- Master data (Upload Data) ---------------- */

    async masterSummary(token, opts) {
      const user = auth(token);
      requirePerm(user, 'settings');
      const wh = scopedWarehouse(user, opts?.warehouse);
      const m = masterFor(wh);
      const stockRows = Object.values(m.stock);
      const last = stockRows.reduce((acc, r) => (r.updatedAt > acc ? r.updatedAt : acc), '');
      return {
        warehouse: wh,
        stock: { count: stockRows.length, updatedAt: last || null },
        locations: { count: Object.keys(m.locations).length },
        conversions: { count: Object.keys(m.conversions).length },
      };
    },

    async masterUpload(token, kind, rows, opts) {
      const user = auth(token);
      requirePerm(user, 'settings');
      const wh = scopedWarehouse(user, opts?.warehouse);
      const m = masterFor(wh);
      const list = Array.isArray(rows) ? rows : [];
      let inserted = 0; let updated = 0; let skipped = 0;
      const now = new Date().toISOString();

      if (kind === 'stock') {
        for (const row of list) {
          const sku = String(row.sku || '').trim();
          const name = String(row.name || '').trim();
          if (!sku || !name) { skipped += 1; continue; }
          if (m.stock[sku]) updated += 1; else inserted += 1;
          m.stock[sku] = {
            sku, name,
            category: String(row.category || '').trim(),
            baseUnit: String(row.baseUnit || 'Pcs').trim() || 'Pcs',
            qty: Math.max(0, Number(row.qty) || 0),
            price: Math.max(0, Number(row.price) || 0),
            updatedAt: now,
          };
        }
      } else if (kind === 'locations') {
        const whObj = warehouseByCode(wh);
        for (const row of list) {
          const sku = String(row.sku || '').trim();
          const areaCode = String(row.areaCode || '').trim();
          const subName = String(row.subWarehouseName || '').trim();
          if (!sku || (!areaCode && !subName)) { skipped += 1; continue; }
          // Sub gudang & area dibuat otomatis bila belum ada.
          let sub = whObj.subWarehouses.find((x) => x.name.toLowerCase() === subName.toLowerCase());
          if (subName && !sub) {
            sub = { id: uuid(), name: subName };
            whObj.subWarehouses.push(sub);
          }
          let area = areaCode ? whObj.areas.find((a) => a.code.toLowerCase() === areaCode.toLowerCase()) : null;
          if (areaCode && !area) {
            area = { id: uuid(), code: areaCode, subWarehouseId: sub ? sub.id : null };
            whObj.areas.push(area);
          }
          if (area && sub && !area.subWarehouseId) area.subWarehouseId = sub.id;
          const key = `${sku}|${areaCode.toLowerCase()}|${subName.toLowerCase()}`;
          if (m.locations[key]) updated += 1; else inserted += 1;
          m.locations[key] = {
            sku, areaCode, subWarehouseName: subName,
            areaId: area ? area.id : null,
            subWarehouseId: sub ? sub.id : null,
            qty: row.qty === undefined || row.qty === null || row.qty === '' ? null : Math.max(0, Number(row.qty) || 0),
            updatedAt: now,
          };
        }
        persist();
      } else if (kind === 'conversions') {
        for (const row of list) {
          const sku = String(row.sku || '').trim();
          const unit = String(row.unit || '').trim();
          const factor = Number(row.factorToBase);
          if (!sku || !unit || !Number.isFinite(factor) || factor <= 0) { skipped += 1; continue; }
          const key = `${sku}|${unit.toLowerCase()}`;
          if (m.conversions[key]) updated += 1; else inserted += 1;
          m.conversions[key] = { sku, unit, factorToBase: factor, updatedAt: now };
        }
      } else {
        throw new AppError(`Jenis unggahan tidak dikenal: ${kind}`);
      }

      persist();
      return { ok: true, kind, warehouse: wh, total: list.length, inserted, updated, skipped };
    },

    /** Catat unggahan (nama file) agar riwayat file yang diunggah terlihat di menu Upload Data. */
    async masterLogUpload(token, payload) {
      const user = auth(token);
      requirePerm(user, 'settings');
      const wh = scopedWarehouse(user, payload?.warehouse);
      const m = masterFor(wh);
      const entry = {
        id: uuid(),
        kind: String(payload?.kind || 'stock'),
        fileName: String(payload?.fileName || '').trim() || '(tanpa nama file)',
        inserted: Math.max(0, Number(payload?.inserted) || 0),
        updated: Math.max(0, Number(payload?.updated) || 0),
        skipped: Math.max(0, Number(payload?.skipped) || 0),
        uploadedAt: new Date().toISOString(),
        uploadedBy: user.name,
      };
      m.uploads.unshift(entry);
      m.uploads = m.uploads.slice(0, 30);
      persist();
      return entry;
    },

    async masterUploads(token, opts) {
      const user = auth(token);
      requirePerm(user, 'settings');
      const wh = scopedWarehouse(user, opts?.warehouse);
      const limit = Math.min(50, Math.max(1, Number(opts?.limit) || 10));
      return { warehouse: wh, uploads: masterFor(wh).uploads.slice(0, limit) };
    },

    async packagingUnits(token, opts) {
      const user = auth(token);
      requirePerm(user, 'settings');
      const wh = scopedWarehouse(user, opts?.warehouse);
      return { warehouse: wh, units: Object.values(packagingFor(wh)).sort((a, b) => a.unit.localeCompare(b.unit)) };
    },

    async savePackagingUnit(token, payload) {
      const user = auth(token);
      requirePerm(user, 'settings');
      const wh = scopedWarehouse(user, payload?.warehouse);
      const unit = String(payload?.unit || '').trim();
      const factor = Number(payload?.factorToBase);
      if (!unit) throw new AppError('Nama satuan kemasan wajib diisi.');
      if (!Number.isFinite(factor) || factor <= 0) throw new AppError('Isi satuan (mis. 1 Box = 12) harus lebih dari 0.');
      const p = packagingFor(wh);
      p[unit.toLowerCase()] = { unit, factorToBase: factor, updatedAt: new Date().toISOString() };
      persist();
      return { ok: true, warehouse: wh, units: Object.values(p).sort((a, b) => a.unit.localeCompare(b.unit)) };
    },

    async deletePackagingUnit(token, unit, opts) {
      const user = auth(token);
      requirePerm(user, 'settings');
      const wh = scopedWarehouse(user, opts?.warehouse);
      const p = packagingFor(wh);
      const key = String(unit || '').trim().toLowerCase();
      delete p[key];
      // Bersihkan satuan tersebut dari item yang belum dihitung di gudang ini.
      for (const sess of Object.values(state.sessions)) {
        if (sess.warehouseCode !== wh) continue;
        for (const item of sess.items) {
          if (item.status !== STATUS.PENDING) continue;
          item.units = (item.units || []).filter((u) => String(u.unit).toLowerCase() !== key);
        }
      }
      persist();
      return { ok: true, warehouse: wh, units: Object.values(p).sort((a, b) => a.unit.localeCompare(b.unit)) };
    },

    async generateItemsFromMaster(token, sessionCode) {
      const user = auth(token);
      requirePerm(user, 'settings');
      const sess = state.sessions[sessionCode] || Object.values(state.sessions).find((s) => s.code === sessionCode);
      if (!sess) throw new AppError('Sesi tidak ditemukan.');
      if (!canAccessWarehouse(user, sess.warehouseCode)) {
        throw new AppError('Akses ditolak: sesi milik gudang lain.');
      }
      if (sess.status !== SESSION_STATUS.OPEN) throw new AppError(`Sesi sudah ${String(sess.status).toLowerCase()} dan tidak bisa diubah.`);
      const m = masterFor(sess.warehouseCode);
      const stocks = Object.values(m.stock);
      if (stocks.length === 0) throw new AppError('Master stok harian masih kosong. Unggah dulu di menu Upload Data.');
      const locations = Object.values(m.locations);
      const conversions = Object.values(m.conversions);
      let inserted = 0; let updated = 0; let skipped = 0;
      let total = 0;
      for (const st of stocks) {
        const locs = locations.filter((l) => l.sku === st.sku);
        const targets = locs.length ? locs : [{ areaId: null, subWarehouseId: null, areaCode: '', subWarehouseName: '', qty: null }];
        targets.forEach((loc, idx) => {
          total += 1;
          const sysQty = loc.qty !== null && loc.qty !== undefined
            ? loc.qty
            : (idx === 0 ? st.qty : 0);
          const existing = sess.items.find((i) => i.sku === st.sku
            && (i.areaId || null) === (loc.areaId || null)
            && (i.subWarehouseId || null) === (loc.subWarehouseId || null));
          let target = existing;
          if (existing) {
            if (existing.status !== STATUS.PENDING) { skipped += 1; return; }
            existing.name = st.name;
            existing.baseUnit = st.baseUnit;
            existing.sysQty = sysQty;
            existing.category = st.category || existing.category || '';
            existing.price = st.price || 0;
            updated += 1;
          } else {
            target = {
              id: uuid(), sku: st.sku, barcode: st.sku, name: st.name,
              category: st.category || '', price: st.price || 0,
              sessionId: sess.id, warehouseCode: sess.warehouseCode,
              subWarehouseId: loc.subWarehouseId || null, subWarehouse: loc.subWarehouseName || '',
              areaId: loc.areaId || null, area: loc.areaCode || '',
              baseUnit: st.baseUnit, units: [],
              sysQty, physQty: null, inputQty: null, inputUnit: '',
              status: STATUS.PENDING, note: '', isFoundItem: false,
              countedAt: null, verifiedAt: null, verifiedBy: null, verifiedNote: '', version: 1,
            };
            sess.items.push(target);
            inserted += 1;
          }
          target.units = unitsForItem(sess.warehouseCode, st.sku, st.baseUnit, conversions);
        });
      }
      persist();
      return { ok: true, total, inserted, updated, skipped, sessionCode: sess.code };
    },

    async changePin(token, oldPin, newPin) {
      const user = auth(token);
      const ok = await verifyPin(oldPin, user.pinHash);
      if (!ok) throw new AppError('PIN lama salah.');
      user.pinHash = await hashPin(newPin);
      user.mustChangePin = false;
      persist();
      return true;
    },

    async saveCount(token, itemId, inputQty, inputUnit, note, opId) {
      void opId; // mode lokal idempoten secara alami (tidak ada retry jaringan)
      const user = auth(token);
      requirePerm(user, 'formSo');
      const found = findItem(itemId);
      if (!found) throw new AppError('Barang tidak ditemukan.');
      const { session: sess, item } = found;
      if (!canAccessWarehouse(user, sess.warehouseCode)) throw new AppError('Akses ditolak: barang milik gudang lain.');
      if (sess.status !== SESSION_STATUS.OPEN) throw new AppError(`Sesi sudah ${sess.status.toLowerCase()} dan tidak bisa diubah.`);
      const qty = Number(inputQty);
      if (!Number.isFinite(qty) || qty < 0) throw new AppError('Qty harus angka ≥ 0.');

      const unit = String(inputUnit || item.baseUnit);
      let factor = null;
      if (unit.toLowerCase() === item.baseUnit.toLowerCase()) factor = 1;
      else {
        const conv = (item.units || []).find((u) => u.unit.toLowerCase() === unit.toLowerCase());
        if (conv) factor = Number(conv.factorToBase);
      }
      if (!factor || factor <= 0) throw new AppError(`Satuan "${unit}" tidak dikenal untuk barang ini.`);
      const baseQty = Math.round(qty * factor * 10000) / 10000;

      const prevStatus = item.status;
      const prevPhys = item.physQty;
      const nextStatus = statusFromQty(baseQty, item.sysQty);
      item.physQty = baseQty;
      item.inputQty = qty;
      item.inputUnit = unit;
      item.status = nextStatus;
      item.note = String(note || '').trim();
      item.countedAt = new Date().toISOString();
      item.verifiedAt = null;
      item.verifiedBy = null;
      item.verifiedNote = '';
      item.version = (item.version || 1) + 1;

      const canSee = !!permsFor(state, user.role).canSeeSystemQty;
      const detail = canSee
        ? `${qty} ${unit} = ${baseQty} ${item.baseUnit}; status ${prevStatus} → ${nextStatus}`
        : `${qty} ${unit} tersimpan`;
      const log = {
        id: uuid(), sessionId: sess.code, time: new Date().toISOString(), userId: user.id, user: user.name, role: user.role,
        action: 'COUNT', itemId: item.id, itemName: item.name, detail,
        oldQty: prevPhys, newQty: baseQty, unit: item.baseUnit, statusBefore: prevStatus, statusAfter: nextStatus, isSynced: true,
      };
      sess.auditLogs.push(log);
      persist();
      return { item: publicItem(item, { session: sess, canSee }), log: publicLog(log, canSee) };
    },

    async verifyItem(token, itemId, reason) {
      const user = auth(token);
      requirePerm(user, 'canVerify');
      const found = findItem(itemId);
      if (!found) throw new AppError('Barang tidak ditemukan.');
      const { session: sess, item } = found;
      if (!canAccessWarehouse(user, sess.warehouseCode)) throw new AppError('Akses ditolak: barang milik gudang lain.');
      if (sess.status !== SESSION_STATUS.OPEN) throw new AppError(`Sesi sudah ${sess.status.toLowerCase()} dan tidak bisa diubah.`);
      if (item.status !== STATUS.VARIANCE) throw new AppError('Hanya barang berstatus Selisih (Varian) yang dapat diverifikasi.');

      item.status = STATUS.VERIFIED;
      item.verifiedAt = new Date().toISOString();
      item.verifiedBy = user.name;
      item.verifiedNote = String(reason || '').trim();
      item.version = (item.version || 1) + 1;
      const log = {
        id: uuid(), sessionId: sess.code, time: new Date().toISOString(), userId: user.id, user: user.name, role: user.role,
        action: 'VERIFY', itemId: item.id, itemName: item.name,
        detail: item.verifiedNote ? `Diverifikasi: ${item.verifiedNote}` : 'Diverifikasi setelah recheck',
        oldQty: item.physQty, newQty: item.physQty, unit: item.baseUnit,
        statusBefore: STATUS.VARIANCE, statusAfter: STATUS.VERIFIED, isSynced: true,
      };
      sess.auditLogs.push(log);
      persist();
      return { item: publicItem(item, { session: sess, canSee: true }), log };
    },

    async addFoundItem(token, sessionCode, payload) {
      const user = auth(token);
      requirePerm(user, 'formSo');
      const sess = state.sessions[sessionCode] || Object.values(state.sessions).find((s) => s.code === sessionCode);
      if (!sess) throw new AppError('Sesi tidak ditemukan.');
      if (!canAccessWarehouse(user, sess.warehouseCode)) throw new AppError('Akses ditolak: sesi milik gudang lain.');
      if (sess.status !== SESSION_STATUS.OPEN) throw new AppError(`Sesi sudah ${sess.status.toLowerCase()} dan tidak bisa diubah.`);
      const name = String(payload?.name || '').trim();
      if (!name || name.length > 200) throw new AppError('Nama barang wajib diisi (maks 200 karakter).');
      if (sess.items.some((i) => i.name.toLowerCase() === name.toLowerCase() && (i.areaId || '') === (payload.areaId || ''))) {
        throw new AppError('Barang dengan nama sama di area tersebut sudah ada.');
      }
      const baseUnit = String(payload.baseUnit || 'Pcs').trim() || 'Pcs';
      const qty = payload.inputQty === undefined || payload.inputQty === null || payload.inputQty === ''
        ? null : Number(payload.inputQty);
      if (qty !== null && (!Number.isFinite(qty) || qty < 0)) throw new AppError('Qty tidak valid.');
      const status = qty === null ? STATUS.PENDING : statusFromQty(qty, 0);
      const item = {
        id: uuid(),
        sku: payload.sku || `FOUND-${uuid().slice(0, 8).toUpperCase()}`,
        barcode: payload.sku || '',
        name,
        sessionId: sess.id,
        warehouseCode: sess.warehouseCode,
        subWarehouseId: payload.subWarehouseId || null,
        subWarehouse: subName(payload.subWarehouseId) || '',
        areaId: payload.areaId || null,
        area: areaCode(payload.areaId) || '',
        baseUnit,
        units: [],
        sysQty: 0,
        physQty: qty,
        inputQty: qty,
        inputUnit: baseUnit,
        status,
        note: String(payload.note || '').trim(),
        isFoundItem: true,
        countedAt: qty === null ? null : new Date().toISOString(),
        verifiedAt: null, verifiedBy: null, verifiedNote: '',
        version: 1,
      };
      sess.items.push(item);
      const log = {
        id: uuid(), sessionId: sess.code, time: new Date().toISOString(), userId: user.id, user: user.name, role: user.role,
        action: 'ADD_FOUND', itemId: item.id, itemName: item.name, detail: 'Barang temuan ditambahkan',
        oldQty: null, newQty: qty, unit: baseUnit, statusBefore: null, statusAfter: status, isSynced: true,
      };
      sess.auditLogs.push(log);
      persist();
      return { item: publicItem(item, { session: sess, canSee: true }), log };
    },

    async createSession(token, warehouseCode, code, note = '') {
      const user = auth(token);
      const wh = warehouseCode || user.warehouseCode;
      if (!canAccessWarehouse(user, wh) && !['ADMIN', 'SUPERVISOR'].includes(user.role)) {
        throw new AppError('Akses ditolak: hanya bisa membuat sesi untuk gudang sendiri.');
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{2,40}$/.test(code || '')) throw new AppError('Kode sesi tidak valid.');
      const existing = state.sessions[code] || Object.values(state.sessions).find((s) => s.code === code);
      if (existing) {
        return { id: existing.id, code: existing.code, warehouseCode: existing.warehouseCode, status: existing.status, note: existing.note, createdAt: existing.createdAt, closedAt: existing.closedAt, items: [], auditLogs: [] };
      }
      const sess = { id: code, code, warehouseCode: wh, status: SESSION_STATUS.OPEN, note: note || '', createdAt: new Date().toISOString(), closedAt: null, closedBy: null, items: [], auditLogs: [] };
      state.sessions[code] = sess;
      persist();
      return { id: sess.id, code: sess.code, warehouseCode: sess.warehouseCode, status: sess.status, note: sess.note, createdAt: sess.createdAt, closedAt: sess.closedAt, items: [], auditLogs: [] };
    },

    async setSessionStatus(token, code, status) {
      const user = auth(token);
      requirePerm(user, 'canManageSessions');
      if (!['OPEN', 'LOCKED', 'CLOSED'].includes(status)) throw new AppError('Status sesi tidak valid.');
      const sess = state.sessions[code] || Object.values(state.sessions).find((s) => s.code === code);
      if (!sess) throw new AppError('Sesi tidak ditemukan.');
      if (!canAccessWarehouse(user, sess.warehouseCode)) throw new AppError('Akses ditolak: sesi milik gudang lain.');
      sess.status = status;
      sess.closedAt = status === 'OPEN' ? null : new Date().toISOString();
      sess.closedBy = status === 'OPEN' ? null : user.id;
      const log = {
        id: uuid(), sessionId: sess.code, time: new Date().toISOString(), userId: user.id, user: user.name, role: user.role,
        action: `SESSION_${status}`, itemId: null, itemName: sess.code, detail: `Status sesi diubah menjadi ${status}`,
        oldQty: null, newQty: null, unit: '', statusBefore: null, statusAfter: status, isSynced: true,
      };
      sess.auditLogs.push(log);
      persist();
      return { session: { code: sess.code, status: sess.status, closedAt: sess.closedAt }, log };
    },

    async adminAddUser(token, { name, role, warehouseCode, warehouseCodes, pin }) {
      const user = auth(token);
      requireAdmin(user);
      if (![ROLE.ADMIN, ROLE.SUPERVISOR, ROLE.CHECKER, ROLE.COUNTER].includes(role)) throw new AppError('Role tidak valid.');
      if (!String(name || '').trim()) throw new AppError('Nama wajib diisi.');
      if (!/^\d{6}$/.test(pin || '')) throw new AppError('PIN awal harus 6 digit angka.');
      const whs = normalizeWarehouseList(warehouseCodes, warehouseCode);
      const created = {
        id: uuid(), name: String(name).trim(), role, warehouseCode: whs[0], warehouseCodes: whs,
        pinHash: await hashPin(pin), mustChangePin: true, active: true,
      };
      state.users.push(created);
      persist();
      const { pinHash: _omit, ...safe } = created;
      return safe;
    },

    async adminUpdateUser(token, { id, name, role, warehouseCode, warehouseCodes, active }) {
      const user = auth(token);
      requireAdmin(user);
      const target = getUserById(id);
      if (!target) throw new AppError('User tidak ditemukan.');
      const selfEscalation = user.role !== ROLE.ADMIN && (role === ROLE.ADMIN || target.id === user.id && role !== target.role);
      if (selfEscalation) throw new AppError('Hanya Admin yang dapat mengubah role Admin.');
      if (![ROLE.ADMIN, ROLE.SUPERVISOR, ROLE.CHECKER, ROLE.COUNTER].includes(role)) throw new AppError('Role tidak valid.');
      const adminsLeft = state.users.filter((u) => u.role === ROLE.ADMIN && u.active && u.id !== id).length;
      if (target.role === ROLE.ADMIN && (role !== ROLE.ADMIN || active === false) && adminsLeft === 0) {
        throw new AppError('Harus tersisa minimal satu Admin aktif.');
      }
      const whs = normalizeWarehouseList(warehouseCodes, warehouseCode || target.warehouseCode);
      target.name = String(name || target.name).trim();
      target.role = role;
      target.warehouseCode = whs[0];
      target.warehouseCodes = whs;
      target.active = active !== false;
      persist();
      return {
        id: target.id, name: target.name, role: target.role,
        warehouseCode: target.warehouseCode, warehouseCodes: whs.slice(), active: target.active,
      };
    },

    async adminResetPin(token, userId, newPin) {
      const user = auth(token);
      requireAdmin(user);
      if (!/^\d{6}$/.test(newPin || '')) throw new AppError('PIN baru harus 6 digit angka.');
      const target = getUserById(userId);
      if (!target) throw new AppError('User tidak ditemukan.');
      target.pinHash = await hashPin(newPin);
      target.mustChangePin = true;
      persist();
      return true;
    },

    async adminSaveWarehouse(token, { code, name, subWarehouses = [], areas = [] }) {
      const user = auth(token);
      requirePerm(user, 'settings');
      const normCode = String(code || '').toUpperCase().replace(/[^A-Z0-9_-]/g, '');
      if (!normCode) throw new AppError('Kode gudang wajib diisi (huruf/angka/-/_).');
      let wh = warehouseByCode(normCode);
      if (!wh) {
        wh = { code: normCode, name: (name || normCode).trim(), subWarehouses: [], areas: [] };
        state.warehouses.push(wh);
      } else if (name) wh.name = name.trim();

      const keepSubs = new Set();
      for (const sub of subWarehouses) {
        const nm = String(sub).trim();
        if (!nm) continue;
        let found = wh.subWarehouses.find((s) => s.name === nm);
        if (!found) {
          found = { id: `${normCode.toLowerCase()}-${uuid().slice(0, 6)}`, name: nm };
          wh.subWarehouses.push(found);
        }
        keepSubs.add(nm);
      }
      wh.subWarehouses = wh.subWarehouses.filter((s) => keepSubs.has(s.name));

      const keepAreas = new Set();
      for (const area of areas) {
        const ac = String(area.code || '').trim();
        if (!ac) continue;
        let found = wh.areas.find((a) => a.code === ac);
        const subId = area.subWarehouseName
          ? (wh.subWarehouses.find((s) => s.name === area.subWarehouseName) || {}).id || null
          : null;
        if (!found) {
          found = { id: `${normCode.toLowerCase()}-${uuid().slice(0, 6)}`, code: ac, subWarehouseId: subId };
          wh.areas.push(found);
        } else {
          found.subWarehouseId = subId;
        }
        keepAreas.add(ac);
      }
      wh.areas = wh.areas.filter((a) => keepAreas.has(a.code));
      persist();
      return { code: wh.code, name: wh.name };
    },

    async adminSaveSettings(token, rolePermissions, driveUrl) {
      const user = auth(token);
      requireAdmin(user);
      if (rolePermissions && typeof rolePermissions === 'object') {
        for (const role of Object.keys(state.rolePermissions)) {
          if (rolePermissions[role]) state.rolePermissions[role] = { ...state.rolePermissions[role], ...rolePermissions[role] };
        }
      }
      if (typeof driveUrl === 'string') state.driveUrl = driveUrl;
      persist();
      return true;
    },

    async importItems(token, sessionCode, rows) {
      const user = auth(token);
      requirePerm(user, 'settings');
      const sess = state.sessions[sessionCode] || Object.values(state.sessions).find((s) => s.code === sessionCode);
      if (!sess) throw new AppError('Sesi tidak ditemukan.');
      if (!canAccessWarehouse(user, sess.warehouseCode)) throw new AppError('Akses ditolak: sesi milik gudang lain.');
      const wh = warehouseByCode(sess.warehouseCode);
      let inserted = 0; let updated = 0; let skipped = 0;
      for (const row of rows) {
        const area = wh?.areas.find((a) => a.code.toLowerCase() === String(row.areaCode || '').toLowerCase());
        const sub = wh?.subWarehouses.find((s) => s.name.toLowerCase() === String(row.subWarehouseName || '').toLowerCase());
        const existing = sess.items.find((i) => i.sku === row.sku
          && (i.areaId || null) === (area?.id || null)
          && (i.subWarehouseId || null) === (sub?.id || null));
        if (existing) {
          if (existing.status !== STATUS.PENDING) { skipped += 1; continue; }
          existing.barcode = row.barcode || existing.barcode;
          existing.name = row.name;
          existing.sysQty = row.sysQty;
          existing.baseUnit = row.baseUnit;
          existing.areaId = area?.id || null;
          existing.area = area?.code || '';
          existing.subWarehouseId = sub?.id || null;
          existing.subWarehouse = sub?.name || '';
          existing.units = row.units || [];
          updated += 1;
        } else {
          sess.items.push({
            id: uuid(), sku: row.sku, barcode: row.barcode || row.sku, name: row.name,
            sessionId: sess.id, warehouseCode: sess.warehouseCode,
            subWarehouseId: sub?.id || null, subWarehouse: sub?.name || '',
            areaId: area?.id || null, area: area?.code || '',
            baseUnit: row.baseUnit || 'Pcs', units: row.units || [],
            sysQty: row.sysQty, physQty: null, inputQty: null, inputUnit: '',
            status: STATUS.PENDING, note: '', isFoundItem: false,
            countedAt: null, verifiedAt: null, verifiedBy: null, verifiedNote: '', version: 1,
          });
          inserted += 1;
        }
      }
      persist();
      return { total: rows.length, inserted, updated, skipped };
    },

    async adminSetItemUnits(token, itemId, units) {
      const user = auth(token);
      requirePerm(user, 'settings');
      const found = findItem(itemId);
      if (!found) throw new AppError('Barang tidak ditemukan.');
      const { session: sess, item } = found;
      if (!canAccessWarehouse(user, sess.warehouseCode)) throw new AppError('Akses ditolak: barang milik gudang lain.');
      const clean = [];
      for (const u of units || []) {
        const unit = String(u.unit || '').trim();
        const factor = Number(u.factorToBase);
        if (!unit) throw new AppError('Nama satuan wajib diisi.');
        if (unit.toLowerCase() === item.baseUnit.toLowerCase()) throw new AppError('Satuan konversi tidak boleh sama dengan satuan dasar.');
        if (!Number.isFinite(factor) || factor <= 0) throw new AppError('Faktor konversi harus > 0.');
        if (clean.some((c) => c.unit.toLowerCase() === unit.toLowerCase())) continue;
        clean.push({ unit, factorToBase: factor });
      }
      item.units = clean;
      persist();
      return { itemId: item.id, units: clean };
    },
  };
}
