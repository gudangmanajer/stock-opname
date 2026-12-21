/**
 * Adapter IndexedDB minimal untuk penyimpanan key-value (database `so-kv`, store `kv`).
 * Dipakai jsonStore sebagai penyimpanan utama bila tersedia (kuota ratusan MB),
 * dengan localStorage sebagai mirror sinkron untuk data kecil (sesi, preferensi).
 *
 * Kontrak adapter (mudah di-stub saat pengujian):
 *   available(): boolean
 *   getAll(): Promise<Array<[key, value]>>
 *   set(key, value): Promise<void>
 *   del(key): Promise<void>
 *   clear(): Promise<void>
 */

const DB_NAME = 'so-kv';
const DB_VERSION = 1;
const STORE = 'kv';

let adapterOverride = null;

/** Ganti adapter (khusus pengujian). Panggil tanpa argumen untuk kembali ke IndexedDB asli. */
export function setIdbAdapter(adapter) {
  adapterOverride = adapter || null;
}

function hasIndexedDb() {
  try {
    return typeof globalThis !== 'undefined' && Boolean(globalThis.indexedDB);
  } catch {
    return false;
  }
}

function promisify(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB error'));
  });
}

let dbPromise = null;
function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      let req;
      try {
        req = globalThis.indexedDB.open(DB_NAME, DB_VERSION);
      } catch (err) {
        reject(err);
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Gagal membuka IndexedDB'));
      req.onblocked = () => reject(new Error('IndexedDB terblokir'));
    });
    dbPromise.catch(() => { dbPromise = null; });
  }
  return dbPromise;
}

async function withStore(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(STORE, mode);
    } catch (err) {
      reject(err);
      return;
    }
    const store = tx.objectStore(STORE);
    let result;
    try {
      result = fn(store);
    } catch (err) {
      reject(err);
      return;
    }
    tx.oncomplete = () => resolve(result && typeof result === 'object' && 'result' in result ? result.result : result);
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaksi gagal'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaksi dibatalkan'));
  });
}

export function createIndexedDbAdapter() {
  return {
    available: hasIndexedDb,
    async getAll() {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        let tx;
        try { tx = db.transaction(STORE, 'readonly'); } catch (err) { reject(err); return; }
        const store = tx.objectStore(STORE);
        const out = [];
        const req = store.openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          out.push([cursor.key, cursor.value]);
          cursor.continue();
        };
        req.onerror = () => reject(req.error || new Error('Gagal membaca IndexedDB'));
        tx.oncomplete = () => resolve(out);
        tx.onabort = () => reject(tx.error || new Error('Transaksi dibatalkan'));
      });
    },
    async set(key, value) {
      await withStore('readwrite', (store) => store.put(value, key));
    },
    async del(key) {
      await withStore('readwrite', (store) => store.delete(key));
    },
    async clear() {
      await withStore('readwrite', (store) => store.clear());
    },
  };
}

function currentAdapter() {
  if (adapterOverride) return adapterOverride;
  const real = createIndexedDbAdapter();
  return {
    available: () => real.available(),
    getAll: () => real.getAll(),
    set: (k, v) => real.set(k, v),
    del: (k) => real.del(k),
    clear: () => real.clear(),
  };
}

/** Apakah IndexedDB siap dipakai (false di lingkungan tanpa IndexedDB / mode privat ketat). */
export function idbAvailable() {
  const a = currentAdapter();
  try {
    return Boolean(a.available());
  } catch {
    return false;
  }
}

export function idbGetAll() {
  return currentAdapter().getAll();
}
export function idbSet(key, value) {
  return currentAdapter().set(key, value);
}
export function idbDel(key) {
  return currentAdapter().del(key);
}
export function idbClear() {
  return currentAdapter().clear();
}

// Dipakai uji untuk memastikan helper promisify tidak dianggap mati.
export const __test__ = { promisify };
