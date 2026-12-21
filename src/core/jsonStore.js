/**
 * Penyimpanan lokal berlapis (offline-first):
 *   1. IndexedDB (`so-kv`, kuota ratusan MB) → penyimpanan utama untuk semua key.
 *   2. localStorage → mirror sinkron untuk key kecil (≤ MIRROR_MAX_BYTES) dan sumber data lama
 *      (migrasi otomatis ke IndexedDB saat hydrate pertama).
 *   3. Memori → cache sinkron proses + fallback terakhir bila storage tidak tersedia / penuh.
 *
 * API baca/tulis tetap sinkron (readJson/writeJson) supaya seluruh backend tidak perlu async.
 * Panggil `await hydrate()` sekali saat boot sebelum backend dibuat; tulisan ke IndexedDB
 * bersifat fire-and-forget namun terpantau lewat `flushIdb()`.
 */
import { idbAvailable, idbGetAll, idbSet, idbDel } from './idbStore.js';

/** Key kecil yang selalu dicerminkan ke localStorage (sesi, preferensi, koneksi). */
export const MIRROR_MAX_BYTES = 256 * 1024;
/** Key kecil & penting: wajib ada di localStorage agar boot tetap jalan tanpa IndexedDB. */
const SMALL_KEY_PREFIXES = ['so_prefs', 'so_session', 'so_connection', 'so_local_session'];

const memory = new Map();
let available = null;
let hydrated = false;
let hydrating = null;
/** @type {Set<Promise<any>>} */
const pendingWrites = new Set();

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
  if (available !== true) available = probeLocalStorage();
  return available === true;
}

function isSmallKey(key, raw) {
  if (SMALL_KEY_PREFIXES.some((p) => String(key).startsWith(p))) return true;
  return typeof raw === 'string' && raw.length <= MIRROR_MAX_BYTES;
}

function track(promise) {
  pendingWrites.add(promise);
  promise.finally(() => pendingWrites.delete(promise)).catch(() => {});
  return promise;
}

/**
 * Muat semua isi IndexedDB ke cache memori. Data lama di localStorage (belum ada di IDB)
 * dimigrasikan otomatis. Aman dipanggil berulang / bersamaan.
 */
export function hydrate() {
  if (hydrating) return hydrating;
  hydrating = (async () => {
    // 1) localStorage → memori (migrasi format lama & sumber utama di browser tanpa IDB)
    if (hasLocalStorage()) {
      try {
        const ls = window.localStorage;
        for (let i = 0; i < ls.length; i += 1) {
          const key = ls.key(i);
          if (!key || key.startsWith('__so_')) continue;
          if (memory.has(key)) continue;
          const raw = ls.getItem(key);
          try {
            memory.set(key, JSON.parse(raw));
          } catch {
            memory.set(key, raw);
          }
        }
      } catch (err) {
        console.warn('[storage] gagal membaca localStorage', err);
      }
    }
    // 2) IndexedDB → memori (menang atas localStorage karena lebih mutakhir & berkapasitas besar)
    if (idbAvailable()) {
      try {
        const entries = await idbGetAll();
        for (const [key, value] of entries) memory.set(key, value);
        // 3) Key kecil di localStorage yang belum ada di IDB → salin ke IDB.
        await Promise.all(Array.from(memory.entries())
          .filter(([key, value]) => isSmallKey(key, JSON.stringify(value)))
          .map(([key, value]) => track(idbSet(key, value).catch(() => {}))));
      } catch (err) {
        console.warn('[storage] IndexedDB tidak dapat dibaca, memakai localStorage', err);
      }
    }
    hydrated = true;
    return true;
  })();
  return hydrating;
}

export function isHydrated() {
  return hydrated;
}

/** Tunggu semua tulisan IndexedDB yang masih berjalan (dipakai sebelum unload / di uji). */
export async function flushIdb() {
  while (pendingWrites.size > 0) {
    await Promise.allSettled(Array.from(pendingWrites));
  }
  return true;
}

export function readJson(key, fallback = null) {
  if (memory.has(key)) return memory.get(key);
  try {
    if (hasLocalStorage()) {
      const raw = window.localStorage.getItem(key);
      if (raw !== null && raw !== undefined) {
        const parsed = JSON.parse(raw);
        memory.set(key, parsed);
        return parsed;
      }
    }
  } catch (err) {
    console.warn('[storage] gagal membaca', key, err);
  }
  return fallback;
}

export function writeJson(key, value) {
  memory.set(key, value);
  let raw;
  try {
    raw = JSON.stringify(value);
  } catch (err) {
    console.warn('[storage] nilai tidak dapat diserialisasi', key, err);
    return false;
  }
  let ok = true;
  if (hasLocalStorage() && isSmallKey(key, raw)) {
    try {
      window.localStorage.setItem(key, raw);
    } catch (err) {
      // Kuota penuh → tetap tersimpan di memori + IndexedDB; coba bersihkan mirror lama.
      console.warn('[storage] localStorage penuh, beralih ke IndexedDB', key, err);
      available = null;
      ok = false;
    }
  }
  if (idbAvailable()) {
    track(idbSet(key, value).catch((err) => {
      console.warn('[storage] gagal menulis IndexedDB', key, err);
    }));
  }
  return ok;
}

export function removeKey(key) {
  memory.delete(key);
  try {
    if (hasLocalStorage()) window.localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
  if (idbAvailable()) {
    track(idbDel(key).catch(() => {}));
  }
}

/** Informasi lokasi penyimpanan untuk ditampilkan di UI. */
export async function storageInfo() {
  let idb = false;
  let idbItems = 0;
  let idbBytes = 0;
  if (idbAvailable()) {
    try {
      const entries = await idbGetAll();
      idb = true;
      idbItems = entries.length;
      idbBytes = entries.reduce((acc, [k, v]) => acc + String(k).length + JSON.stringify(v).length, 0);
    } catch {
      idb = false;
    }
  }
  let localBytes = 0;
  let localItems = 0;
  if (hasLocalStorage()) {
    try {
      const ls = window.localStorage;
      localItems = ls.length;
      for (let i = 0; i < ls.length; i += 1) {
        const k = ls.key(i);
        localBytes += (k ? k.length : 0) + (ls.getItem(k) || '').length;
      }
    } catch {
      /* ignore */
    }
  }
  return {
    idb, idbItems, idbBytes,
    localItems, localBytes,
    quotaEstimate: idb ? 'ratusan MB (IndexedDB)' : '±5 MB (localStorage)',
  };
}

/** Untuk pengujian: akses/kosongkan cache memori. */
export const __test__ = {
  memory,
  reset() {
    memory.clear();
    available = null;
    hydrated = false;
    hydrating = null;
  },
};

export function safeClone(value) {
  try {
    if (typeof structuredClone === 'function') return structuredClone(value);
  } catch {
    /* fallback */
  }
  return JSON.parse(JSON.stringify(value));
}
