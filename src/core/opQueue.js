/**
 * Outbox / antrean operasi offline-first.
 *
 * Setiap perubahan (di mode cloud) dicatat sebagai operasi dengan `id` unik.
 * - Idempotency: RPC di Supabase punya tabel `applied_ops(op_id primary key)`
 *   sehingga operasi yang dikirim ulang tidak dieksekusi dua kali.
 * - Retry dengan exponential backoff + jitter.
 * - Tahan restart: antrean disimpan di localStorage.
 * - Otomatis flush saat koneksi kembali (`online`) atau tab kembali aktif.
 */
import { readJson, writeJson } from './jsonStore.js';
import { uuid } from './id.js';

export function createOpQueue({ storageKey, sendFn, maxAttempts = 12 }) {
  let ops = readJson(storageKey, []) || [];
  let flushing = false;
  let paused = false;
  let flushTimer = null;
  let retryCount = 0;
  const listeners = new Set();

  function persist() {
    writeJson(storageKey, ops);
  }

  function emit() {
    for (const fn of listeners) {
      try {
        fn({ pending: ops.length, flushing, online: true });
      } catch (err) {
        console.warn('[queue] listener error', err);
      }
    }
  }

  function onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function enqueue(type, payload, userId = null) {
    const op = {
      id: uuid(),
      type,
      payload,
      userId,
      createdAt: new Date().toISOString(),
      attempts: 0,
    };
    ops.push(op);
    persist();
    emit();
    scheduleFlush(0);
    return op;
  }

  function scheduleFlush(delayMs = 300) {
    if (paused) return;
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flush();
    }, delayMs);
    if (typeof flushTimer?.unref === 'function') flushTimer.unref();
  }

  function backoffDelay(attempt) {
    const base = Math.min(30000, 1000 * 2 ** Math.min(attempt, 5));
    return Math.round(base + Math.random() * 400);
  }

  function resume() {
    paused = false;
    scheduleFlush(0);
  }

  function pause() {
    paused = true;
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
    emit();
  }

  async function flush() {
    if (flushing || paused) return;
    if (ops.length === 0) {
      retryCount = 0;
      emit();
      return;
    }
    flushing = true;
    emit();
    try {
      while (ops.length > 0) {
        const op = ops[0];
        try {
          await sendFn(op);
          ops.shift();
          retryCount = 0;
          persist();
          emit();
        } catch (err) {
          if (err && err.pauseQueue) {
            // Sesi login habis: tahan antrean (jangan buang operasi) sampai login ulang.
            pause();
            return;
          }
          op.attempts = (op.attempts || 0) + 1;
          op.lastError = String(err?.message || err);
          persist();
          if (op.attempts >= maxAttempts) {
            // Pindahkan ke dead-letter supaya tidak memblokir antrean selamanya.
            ops.shift();
            const dead = readJson(storageKey + '_dead', []) || [];
            dead.push({ ...op, failedAt: new Date().toISOString() });
            writeJson(storageKey + '_dead', dead.slice(-200));
            persist();
            emit();
            continue;
          }
          retryCount += 1;
          emit();
          scheduleFlush(backoffDelay(retryCount));
          return;
        }
      }
    } finally {
      flushing = false;
      emit();
    }
  }

  function pendingOps() {
    return ops.map((o) => ({ id: o.id, type: o.type, createdAt: o.createdAt, attempts: o.attempts || 0 }));
  }

  function deadLetters() {
    return readJson(storageKey + '_dead', []) || [];
  }

  function clear() {
    ops = [];
    persist();
    emit();
  }

  return {
    enqueue, flush, resume, pause, pendingOps, pendingCount: () => ops.length, deadLetters, clear,
    onChange, scheduleFlush, isPaused: () => paused,
  };
}
