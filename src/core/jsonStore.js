/**
 * Penyimpanan lokal (localStorage) yang aman:
 * - Tahan terhadap localStorage tidak tersedia / quota penuh (mode privat).
 * - JSON.parse dibungkus try/catch supaya data korup tidak membuat app crash.
 */

const memory = new Map();
let available = null;

function probeLocalStorage() {
  try {
    const ls = window.localStorage;
    if (!ls) return false;
    const k = '__so_probe__';
    ls.setItem(k, '1');
    ls.removeItem(k);
    return true;
  } catch {
    return false;
  }
}

function hasLocalStorage() {
  if (available === false) available = probeLocalStorage();
  else if (available === null) available = probeLocalStorage();
  return available === true;
}

export function readJson(key, fallback = null) {
  try {
    if (hasLocalStorage()) {
      const raw = window.localStorage.getItem(key);
      if (raw === null || raw === undefined) return fallback;
      return JSON.parse(raw);
    }
  } catch (err) {
    console.warn('[storage] gagal membaca', key, err);
  }
  return memory.has(key) ? memory.get(key) : fallback;
}

export function writeJson(key, value) {
  try {
    const raw = JSON.stringify(value);
    if (hasLocalStorage()) {
      window.localStorage.setItem(key, raw);
    } else {
      memory.set(key, value);
    }
    return true;
  } catch (err) {
    console.warn('[storage] gagal menulis', key, err);
    memory.set(key, value);
    return false;
  }
}

export function removeKey(key) {
  try {
    if (hasLocalStorage()) window.localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
  memory.delete(key);
}

export function safeClone(value) {
  try {
    if (typeof structuredClone === 'function') return structuredClone(value);
  } catch {
    /* fallback */
  }
  return JSON.parse(JSON.stringify(value));
}
