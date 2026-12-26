/**
 * Normalisasi state & seed default.
 *
 * State TIDAK pernah berisi PIN plaintext. Setiap user hanya punya `pinHash`.
 * Semua field divalidasi agar payload rusak/aneh dari server/lokal tidak membuat app crash.
 */
import { ROLE, ROLE_PERMISSIONS, STATUS } from './constants.js';
import { safeClone } from './jsonStore.js';
import { uuid } from './id.js';

const ROLES = Object.values(ROLE);

function str(v, fallback = '') {
  return typeof v === 'string' ? v : fallback;
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeArea(a, idx) {
  if (typeof a === 'string') return { code: a, subWarehouseId: null, id: `area-${idx}-${a}` };
  if (!a || typeof a !== 'object') return null;
  const code = str(a.code || a.name || a.label).trim();
  if (!code) return null;
  return {
    id: str(a.id) || `area-${idx}`,
    code,
    subWarehouseId: str(a.subWarehouseId) || null,
  };
}

function normalizeWarehouse(w, idx) {
  const code = str(w.code || w.id || `WH${idx + 1}`).trim();
  const subWarehouses = (Array.isArray(w.subWarehouses) ? w.subWarehouses : [])
    .map((s, i) => {
      if (typeof s === 'string') return { id: `sub-${i}-${s}`, name: s };
      if (!s || typeof s !== 'object') return null;
      const name = str(s.name || s.code || s.label).trim();
      if (!name) return null;
      return { id: str(s.id) || `sub-${i}`, name };
    })
    .filter(Boolean);
  const areas = (Array.isArray(w.areas) ? w.areas : []).map(normalizeArea).filter(Boolean);
  return {
    code,
    name: str(w.name || w.nama || code).trim() || code,
    subWarehouses,
    areas,
  };
}

function normalizeUser(u, warehouseCodes) {
  const role = ROLES.includes(str(u.role).toUpperCase()) ? str(u.role).toUpperCase() : ROLE.COUNTER;
  const picked = Array.isArray(u.warehouseCodes)
    ? u.warehouseCodes.map((c) => str(c).toUpperCase()).filter((c) => warehouseCodes.includes(c))
    : [];
  const wh = str(u.warehouseCode || u.warehouse || picked[0] || warehouseCodes[0] || 'PCL');
  const primary = warehouseCodes.includes(wh) ? wh : (picked[0] || warehouseCodes[0] || wh);
  const codes = [primary, ...picked.filter((c) => c !== primary)];
  return {
    id: str(u.id) || uuid(),
    name: str(u.name || 'User').trim() || 'User',
    role,
    warehouseCode: primary,
    /** Gudang pilihan (checklist di Pengaturan → Staf & PIN); elemen pertama = gudang utama. */
    warehouseCodes: codes,
    pinHash: str(u.pinHash) || null,
    mustChangePin: typeof u.mustChangePin === 'boolean' ? u.mustChangePin : true,
    active: u.active !== false,
  };
}

function normalizeUnitConv(c) {
  if (!c || typeof c !== 'object') return null;
  const unit = str(c.unit).trim();
  const factorToBase = num(c.factorToBase, Number.NaN);
  if (!unit || !Number.isFinite(factorToBase) || factorToBase <= 0) return null;
  return { unit, factorToBase };
}

function normalizeItem(it, idx, sessionId, warehouseCode) {
  if (!it || typeof it !== 'object') return null;
  const status = [STATUS.PENDING, STATUS.COUNTED, STATUS.VARIANCE, STATUS.VERIFIED].includes(it.status)
    ? it.status
    : (it.physQty === null || it.physQty === undefined ? STATUS.PENDING : (Number(it.physQty) === num(it.sysQty) ? STATUS.COUNTED : STATUS.VARIANCE));
  return {
    id: str(it.id) || `it-${idx}-${uuid().slice(0, 8)}`,
    sku: str(it.sku || it.kode || `SKU-${idx + 1}`).trim(),
    barcode: str(it.barcode || it.sku || it.kode || '').trim(),
    name: str(it.name || it.nama || it.namaBarang || 'Barang').trim() || 'Barang',
    sessionId: str(it.sessionId) || sessionId,
    warehouseCode: str(it.warehouseCode || it.warehouse) || warehouseCode,
    subWarehouseId: str(it.subWarehouseId) || null,
    subWarehouse: str(it.subWarehouse) || '',
    areaId: str(it.areaId) || null,
    area: str(it.area) || '',
    baseUnit: str(it.baseUnit || it.unit || it.satuan || 'Pcs').trim() || 'Pcs',
    units: (Array.isArray(it.units) ? it.units : []).map(normalizeUnitConv).filter(Boolean),
    sysQty: num(it.sysQty ?? it.systemQty ?? it.qty, 0),
    physQty: (it.physQty !== undefined && it.physQty !== null && it.physQty !== '') ? num(it.physQty, null) : null,
    inputQty: (it.inputQty !== undefined && it.inputQty !== null) ? num(it.inputQty, null) : null,
    inputUnit: str(it.inputUnit) || '',
    status,
    note: str(it.note),
    isFoundItem: it.isFoundItem === true,
    countedAt: str(it.countedAt) || null,
    verifiedAt: str(it.verifiedAt) || null,
    verifiedBy: str(it.verifiedBy) || null,
    verifiedNote: str(it.verifiedNote) || '',
    isSynced: it.isSynced !== false,
  };
}

function normalizeLog(l, idx, sessionId) {
  if (!l || typeof l !== 'object') return null;
  return {
    id: str(l.id) || `log-${idx}-${uuid().slice(0, 8)}`,
    sessionId: str(l.sessionId) || sessionId,
    time: str(l.time) || new Date().toISOString(),
    userId: str(l.userId) || null,
    user: str(l.user) || 'Sistem',
    role: str(l.role) || '',
    action: str(l.action) || 'INFO',
    itemId: str(l.itemId) || null,
    itemName: str(l.itemName) || '',
    detail: str(l.detail) || '',
    oldQty: (l.oldQty !== undefined && l.oldQty !== null) ? num(l.oldQty, null) : null,
    newQty: (l.newQty !== undefined && l.newQty !== null) ? num(l.newQty, null) : null,
    unit: str(l.unit) || '',
    statusBefore: str(l.statusBefore) || null,
    statusAfter: str(l.statusAfter) || null,
    isSynced: l.isSynced !== false,
  };
}

function normalizeSession(s, id, warehousesByCode) {
  if (!s || typeof s !== 'object') return null;
  const whCode = str(s.warehouseCode) || String(id).split('-')[0];
  const items = (Array.isArray(s.items) ? s.items : [])
    .map((it, i) => normalizeItem(it, i, id, whCode))
    .filter(Boolean);
  const logs = (Array.isArray(s.auditLogs) ? s.auditLogs : [])
    .map((l, i) => normalizeLog(l, i, id))
    .filter(Boolean);
  return {
    id: str(s.id) || id,
    warehouseCode: whCode,
    code: str(s.code) || str(s.id) || id,
    status: ['OPEN', 'LOCKED', 'CLOSED'].includes(s.status) ? s.status : 'OPEN',
    createdAt: str(s.createdAt) || new Date().toISOString(),
    closedAt: str(s.closedAt) || null,
    closedBy: str(s.closedBy) || null,
    note: str(s.note) || '',
    items,
    auditLogs: logs,
  };
}

/** State kosong yang valid — tidak ada user/PIN demo. */
export function emptyState() {
  return {
    schemaVersion: 2,
    warehouses: [],
    users: [],
    rolePermissions: safeClone(ROLE_PERMISSIONS),
    masterStock: [],
    conversions: [],
    driveUrl: '',
    sessions: {},
    seeded: false,
  };
}

/**
 * Migrasi dari format lama (v1: `sessions` keyed by id, user.pin plaintext, warehouse.areas string[])
 * ke format v2 (items menyimpan id sesi, user.pinHash, area punya id).
 * Fungsi ini menerima juga state lokal v2 (idempoten).
 */
export function normalizeState(raw, { empty = emptyState } = {}) {
  if (!raw || typeof raw !== 'object') return typeof empty === 'function' ? empty() : empty;

  const warehouses = (Array.isArray(raw.warehouses) ? raw.warehouses : [])
    .filter((w) => w && typeof w === 'object')
    .map(normalizeWarehouse)
    .filter((w) => w && w.code);
  const warehouseCodes = warehouses.map((w) => w.code);

  const users = (Array.isArray(raw.users) ? raw.users : [])
    .map((u) => normalizeUser(u || {}, warehouseCodes))
    .filter((u) => u.id);
  // Pastikan id user unik
  const seenUserIds = new Set();
  for (const u of users) {
    if (seenUserIds.has(u.id)) u.id = uuid();
    seenUserIds.add(u.id);
  }

  const rolePermissions = safeClone(ROLE_PERMISSIONS);
  const HARD_ADMIN_PERMS = ['settings', 'audit', 'canManageSessions'];
  if (raw.rolePermissions && typeof raw.rolePermissions === 'object') {
    for (const role of ROLES) {
      const src = raw.rolePermissions[role];
      if (!src || typeof src !== 'object') continue;
      const merged = { ...rolePermissions[role] };
      for (const key of Object.keys(rolePermissions[role])) {
        if (typeof src[key] === 'boolean') merged[key] = src[key];
      }
      // Pengaman: ADMIN tidak boleh kehilangan kemampuan mengelola pengaturan/audit/sesi
      // lewat data lokal yang rusak/dimanipulasi (bisa mengunci diri sendiri dari aplikasi).
      if (role === ROLE.ADMIN) for (const key of HARD_ADMIN_PERMS) merged[key] = true;
      rolePermissions[role] = merged;
    }
  }

  const sessions = {};
  const rawSessions = raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {};
  const warehousesByCode = Object.fromEntries(warehouses.map((w) => [w.code, w]));
  for (const [id, s] of Object.entries(rawSessions)) {
    const sess = normalizeSession(s, id, warehousesByCode);
    if (sess) sessions[id] = sess;
  }

  return {
    schemaVersion: 2,
    warehouses,
    users,
    rolePermissions,
    /** Master data hasil menu Upload Data: { [gudang]: { stock, locations, conversions } } */
    master: raw.master && typeof raw.master === 'object' && !Array.isArray(raw.master) ? raw.master : {},
    /** Satuan kemasan per gudang: { [wh]: { [unitLower]: { unit, factorToBase } } } */
    packagingUnits: raw.packagingUnits && typeof raw.packagingUnits === 'object' && !Array.isArray(raw.packagingUnits) ? raw.packagingUnits : {},
    masterStock: Array.isArray(raw.masterStock) ? raw.masterStock : [],
    conversions: Array.isArray(raw.conversions) ? raw.conversions : [],
    driveUrl: str(raw.driveUrl),
    sessions,
    seeded: raw.seeded === true,
  };
}

/** PIN bersama untuk semua user demo (hanya mode demo, tidak pernah dipakai di mode produksi/cloud). */
export const DEMO_PIN = '482913';

/** Seed mode demo — HANYA dipakai jika `window.SO_DEMO_MODE` aktif secara eksplisit. */
export function buildDemoState(now = new Date()) {
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const state = {
    schemaVersion: 2,
    warehouses: [
      {
        code: 'PCL', name: 'Gudang Poncol',
        subWarehouses: [{ id: 'pcl-sa', name: 'Sub A' }, { id: 'pcl-sb', name: 'Sub B' }],
        areas: [
          { id: 'pcl-a01', code: 'A-01', subWarehouseId: 'pcl-sa' },
          { id: 'pcl-a02', code: 'A-02', subWarehouseId: 'pcl-sa' },
          { id: 'pcl-b01', code: 'B-01', subWarehouseId: 'pcl-sb' },
        ],
      },
      {
        code: 'NGY', name: 'Gudang Nogoyoso',
        subWarehouses: [{ id: 'ngy-su', name: 'Sub Utama' }],
        areas: [
          { id: 'ngy-n01', code: 'N-01', subWarehouseId: 'ngy-su' },
          { id: 'ngy-n02', code: 'N-02', subWarehouseId: 'ngy-su' },
          { id: 'ngy-r01', code: 'R-01', subWarehouseId: 'ngy-su' },
        ],
      },
    ],
    users: [
      { id: 'demo-admin', name: 'Admin Demo', role: 'ADMIN', warehouseCode: 'PCL', mustChangePin: false },
      { id: 'demo-sup', name: 'Budi Supervisor', role: 'SUPERVISOR', warehouseCode: 'PCL', mustChangePin: false },
      { id: 'demo-checker', name: 'Siti Checker', role: 'CHECKER', warehouseCode: 'PCL', mustChangePin: false },
      { id: 'demo-counter', name: 'Andi Counter', role: 'COUNTER', warehouseCode: 'PCL', mustChangePin: false },
      { id: 'demo-counter2', name: 'Rizky Counter NGY', role: 'COUNTER', warehouseCode: 'NGY', mustChangePin: false },
    ],
    rolePermissions: safeClone(ROLE_PERMISSIONS),
    masterStock: [],
    conversions: [],
    driveUrl: '',
    seeded: true,
    sessions: {
      [`PCL-${day}`]: {
        id: `PCL-${day}`, warehouseCode: 'PCL', code: `PCL-${day}`, status: 'OPEN',
        createdAt: now.toISOString(), closedAt: null, closedBy: null, note: 'Sesi demo',
        items: [
          { id: 'demo-i1', sku: 'BRG-001', barcode: 'BRG-001', name: 'Kertas HVS A4 80gsm', subWarehouseId: 'pcl-sa', subWarehouse: 'Sub A', areaId: 'pcl-a01', area: 'A-01', baseUnit: 'Rim', units: [{ unit: 'Dus', factorToBase: 5 }], sysQty: 120, physQty: null, status: 'PENDING', note: '' },
          { id: 'demo-i2', sku: 'BRG-002', barcode: 'BRG-002', name: 'Pulpen Hitam Standard AE7', subWarehouseId: 'pcl-sa', subWarehouse: 'Sub A', areaId: 'pcl-a02', area: 'A-02', baseUnit: 'Pcs', units: [{ unit: 'Box', factorToBase: 12 }], sysQty: 240, physQty: 238, inputQty: 238, inputUnit: 'Pcs', status: 'VARIANCE', note: 'Kurang 2 pcs', countedAt: now.toISOString() },
          { id: 'demo-i3', sku: 'BRG-003', barcode: 'BRG-003', name: 'Tinta Printer Epson 003', subWarehouseId: 'pcl-sb', subWarehouse: 'Sub B', areaId: 'pcl-b01', area: 'B-01', baseUnit: 'Botol', units: [], sysQty: 45, physQty: 45, inputQty: 45, inputUnit: 'Botol', status: 'VERIFIED', note: 'Sesuai', countedAt: now.toISOString(), verifiedAt: now.toISOString(), verifiedBy: 'Siti Checker' },
          { id: 'demo-i4', sku: 'BRG-004', barcode: 'BRG-004', name: 'Lakban Bening 2 Inch', subWarehouseId: 'pcl-sa', subWarehouse: 'Sub A', areaId: 'pcl-a01', area: 'A-01', baseUnit: 'Roll', units: [], sysQty: 80, physQty: null, status: 'PENDING', note: '' },
        ],
        auditLogs: [
          { id: 'demo-l1', sessionId: `PCL-${day}`, time: now.toISOString(), user: 'Andi Counter', role: 'COUNTER', action: 'COUNT', itemId: 'demo-i2', itemName: 'Pulpen Hitam Standard AE7', detail: '238 Pcs = 238 Pcs; status PENDING → VARIANCE', oldQty: null, newQty: 238, unit: 'Pcs', statusBefore: 'PENDING', statusAfter: 'VARIANCE' },
        ],
      },
      [`NGY-${day}`]: {
        id: `NGY-${day}`, warehouseCode: 'NGY', code: `NGY-${day}`, status: 'OPEN',
        createdAt: now.toISOString(), closedAt: null, closedBy: null, note: '',
        items: [
          { id: 'demo-n1', sku: 'NGY-001', barcode: 'NGY-001', name: 'Kardus Packing Besar', subWarehouseId: 'ngy-su', subWarehouse: 'Sub Utama', areaId: 'ngy-n01', area: 'N-01', baseUnit: 'Pcs', units: [], sysQty: 150, physQty: null, status: 'PENDING', note: '' },
          { id: 'demo-n2', sku: 'NGY-002', barcode: 'NGY-002', name: 'Stretch Film 50cm', subWarehouseId: 'ngy-su', subWarehouse: 'Sub Utama', areaId: 'ngy-n02', area: 'N-02', baseUnit: 'Roll', units: [], sysQty: 30, physQty: null, status: 'PENDING', note: '' },
        ],
        auditLogs: [],
      },
    },
  };
  return normalizeState(state);
}
