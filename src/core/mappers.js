/** Mapping antara bentuk data server (snake/camel dari RPC) dan bentuk state klien. */
import { STATUS } from './constants.js';

export function itemFromServer(si, { sessionCode = '', warehouseCode = '' } = {}) {
  const status = [STATUS.PENDING, STATUS.COUNTED, STATUS.VARIANCE, STATUS.VERIFIED].includes(si.status)
    ? si.status
    : STATUS.PENDING;
  return {
    id: si.id,
    sku: si.sku || '',
    barcode: si.barcode || si.sku || '',
    name: si.name || '',
    sessionId: si.sessionId || '',
    sessionCode: si.sessionCode || sessionCode,
    warehouseCode: si.warehouseCode || warehouseCode,
    subWarehouseId: si.subWarehouseId || null,
    subWarehouse: si.subWarehouse || '',
    areaId: si.areaId || null,
    area: si.area || '',
    baseUnit: si.baseUnit || 'Pcs',
    units: Array.isArray(si.units) ? si.units : [],
    sysQty: si.sysQty === null || si.sysQty === undefined ? null : Number(si.sysQty),
    physQty: si.physQty === null || si.physQty === undefined ? null : Number(si.physQty),
    inputQty: si.inputQty === null || si.inputQty === undefined ? null : Number(si.inputQty),
    inputUnit: si.inputUnit || '',
    status,
    note: si.note || '',
    isFoundItem: si.isFoundItem === true,
    countedAt: si.countedAt || null,
    verifiedAt: si.verifiedAt || null,
    verifiedBy: si.verifiedBy || null,
    verifiedNote: si.verifiedNote || '',
    isSynced: true,
  };
}

export function logFromServer(l) {
  return {
    id: l.id,
    sessionId: l.sessionId || '',
    time: l.time || new Date().toISOString(),
    userId: l.userId || null,
    user: l.user || 'Sistem',
    role: l.userRole || l.role || '',
    action: l.action || 'INFO',
    itemId: l.itemId || null,
    itemName: l.itemName || '',
    detail: l.detail || '',
    oldQty: l.oldQty === null || l.oldQty === undefined ? null : Number(l.oldQty),
    newQty: l.newQty === null || l.newQty === undefined ? null : Number(l.newQty),
    unit: l.unit || '',
    statusBefore: l.statusBefore || null,
    statusAfter: l.statusAfter || null,
    isSynced: true,
  };
}

export function sessionFromServer(s, warehouseCode = '') {
  const code = s.code || s.id;
  const items = (s.items || []).map((it) => itemFromServer(it, { sessionCode: code, warehouseCode: s.warehouseCode || warehouseCode }));
  const logs = (s.auditLogs || []).map(logFromServer);
  return {
    id: s.id || code,
    code,
    warehouseCode: s.warehouseCode || warehouseCode,
    status: s.status || 'OPEN',
    note: s.note || '',
    createdAt: s.createdAt || new Date().toISOString(),
    closedAt: s.closedAt || null,
    closedBy: s.closedBy || null,
    items,
    auditLogs: logs,
  };
}

export function stateFromServer(payload) {
  const sessions = {};
  const rawSessions = payload.sessions && typeof payload.sessions === 'object' ? payload.sessions : {};
  for (const [key, s] of Object.entries(rawSessions)) {
    if (!s || typeof s !== 'object') continue;
    const sess = sessionFromServer({ ...s, code: s.code || key }, s.warehouseCode || '');
    sessions[sess.code] = sess;
  }
  return {
    user: payload.user || null,
    warehouses: Array.isArray(payload.warehouses) ? payload.warehouses.map((w) => ({
      code: w.code,
      name: w.name || w.code,
      subWarehouses: Array.isArray(w.subWarehouses) ? w.subWarehouses : [],
      areas: Array.isArray(w.areas) ? w.areas : [],
    })) : [],
    users: Array.isArray(payload.users) ? payload.users.map((u) => ({
      id: u.id,
      name: u.name || 'User',
      role: u.role || 'COUNTER',
      warehouseCode: u.warehouseCode || '',
      pinHash: u.pinHash || null,
      mustChangePin: u.mustChangePin === true,
      active: u.active !== false,
    })) : [],
    rolePermissions: payload.rolePermissions && typeof payload.rolePermissions === 'object' ? payload.rolePermissions : {},
    driveUrl: payload.driveUrl || '',
    sessions,
  };
}
