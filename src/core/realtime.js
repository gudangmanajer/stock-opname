/**
 * Sinkronisasi realtime antar-perangkat/tab (mode cloud & lokal):
 *
 * 1. Cloud: polling adaptif `so_get_state` saat tab terlihat & online, dipercepat sementara
 *    setelah aktivitas tulis lokal (supaya perubahan dari perangkat lain cepat masuk), dan
 *    `so_ping_session` ringan untuk memastikan sesi masih valid sebelum sinkron.
 * 2. Lintas-tab (semua mode): BroadcastChannel `so-sync` + event `storage` sebagai fallback
 *    memberi tahu tab lain bahwa ada perubahan state → tab lain memanggil `onNotify`.
 * 3. Backoff otomatis saat gagal jaringan (mulai 5s → maksimal 60s), reset saat sukses.
 *
 * Modul ini tidak menyentuh DOM; semua efek diberikan lewat callback.
 */

const CHANNEL_NAME = 'so-sync';
const BASE_POLL_MS = 25000;
const FAST_POLL_MS = 6000;
const FAST_WINDOW_MS = 45000;
const MAX_BACKOFF_MS = 60000;

export function createRealtime({
  backend,
  isVisible = () => true,
  isOnline = () => true,
  isAuthenticated = () => true,
  onSync,
  onStatus,
  onRemoteChange,
  onSessionExpired,
} = {}) {
  const canPoll = Boolean(backend && typeof backend.refresh === 'function' && backend.kind === 'cloud');
  let timer = null;
  let running = false;
  let busy = false;
  let failures = 0;
  let fastUntil = 0;
  let channel = null;
  let started = false;
  let lastSyncAt = null;

  function backoffDelay() {
    if (failures === 0) return 0;
    return Math.min(MAX_BACKOFF_MS, 5000 * 2 ** Math.min(failures - 1, 4));
  }

  function nextDelay() {
    if (Date.now() < fastUntil) return FAST_POLL_MS;
    const base = currentBase();
    const backoff = backoffDelay();
    return backoff > base ? backoff : base;
  }

  let baseOverride = null;
  function currentBase() {
    return baseOverride || BASE_POLL_MS;
  }

  function schedule() {
    if (!running) return;
    clearTimer();
    timer = setTimeout(() => { timer = null; tick(); }, nextDelay());
    // Di Node (uji/happy-dom) timer tidak boleh menahan proses tetap hidup.
    if (timer && typeof timer.unref === 'function') timer.unref();
  }
  function clearTimer() {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  async function tick() {
    if (!running) return;
    if (busy || !isAuthenticated() || !isVisible() || !isOnline()) {
      schedule();
      return;
    }
    busy = true;
    try {
      if (typeof backend.pingSession === 'function') {
        const ping = await backend.pingSession();
        if (ping && ping.valid === false) {
          busy = false;
          if (typeof onSessionExpired === 'function') onSessionExpired();
          return;
        }
      }
      await backend.refresh();
      failures = 0;
      lastSyncAt = Date.now();
      if (typeof onSync === 'function') onSync({ at: lastSyncAt });
      if (typeof onStatus === 'function') onStatus({ online: true });
    } catch (err) {
      if (err && err.pauseQueue) {
        busy = false;
        if (typeof onSessionExpired === 'function') onSessionExpired();
        return;
      }
      failures += 1;
      if (typeof onStatus === 'function') onStatus({ online: false, message: String(err?.message || 'Gagal sinkronisasi') });
    } finally {
      busy = false;
      schedule();
    }
  }

  /** Tandai ada aktivitas tulis lokal → percepat polling sementara agar balasan server cepat tersinkron. */
  function notifyLocalActivity() {
    fastUntil = Date.now() + FAST_WINDOW_MS;
    if (!running) return;
    schedule();
  }

  /** Siarkan ke tab lain bahwa state berubah (BroadcastChannel + storage event fallback). */
  function broadcastChange(detail = {}) {
    const msg = { type: 'so-change', at: Date.now(), ...detail };
    try {
      if (channel) channel.postMessage(msg);
    } catch (err) {
      console.warn('[realtime] broadcast gagal', err);
    }
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem('so_sync_ping', JSON.stringify(msg));
      }
    } catch {
      /* storage penuh / tidak tersedia → abaikan, tab tetap sinkron saat polling */
    }
  }

  function wireChannel() {
    try {
      if (typeof BroadcastChannel === 'function') {
        channel = new BroadcastChannel(CHANNEL_NAME);
        if (typeof channel.unref === 'function') channel.unref();
        channel.onmessage = (ev) => {
          if (ev && ev.data && ev.data.type === 'so-change' && typeof onRemoteChange === 'function') onRemoteChange(ev.data);
        };
      }
    } catch (err) {
      console.warn('[realtime] BroadcastChannel tidak tersedia', err);
    }
    try {
      if (typeof window !== 'undefined' && window.addEventListener) {
        window.addEventListener('storage', (ev) => {
          if (ev && ev.key === 'so_sync_ping' && ev.newValue && typeof onRemoteChange === 'function') {
            try { onRemoteChange(JSON.parse(ev.newValue)); } catch { /* ignore */ }
          }
        });
      }
    } catch {
      /* ignore */
    }
  }
  function unwireChannel() {
    try { if (channel) channel.close(); } catch { /* ignore */ }
    channel = null;
  }

  function start() {
    if (running) return;
    running = true;
    if (!started) {
      started = true;
      wireChannel();
      try {
        if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('pagehide', stop);
      } catch { /* ignore */ }
    }
    if (canPoll) schedule();
  }

  function stop() {
    running = false;
    clearTimer();
  }

  /** Dipanggil saat tab kembali terlihat / online: langsung sinkron tanpa menunggu timer. */
  function wake() {
    if (!running || !canPoll) return;
    clearTimer();
    fastUntil = Math.max(fastUntil, Date.now() + FAST_WINDOW_MS);
    tick();
  }

  /** Untuk pengujian: paksa satu siklus sinkron sekarang. */
  function syncNow() {
    return tick();
  }

  return {
    start, stop, wake, syncNow, notifyLocalActivity, broadcastChange, schedule,
    setBaseInterval(ms) {
      const prev = baseOverride;
      baseOverride = Math.max(8000, Math.min(120000, Number(ms) || BASE_POLL_MS));
      if (backend && typeof backend.setPollInterval === 'function') backend.setPollInterval(baseOverride);
      if (running) schedule();
      return prev || BASE_POLL_MS;
    },
    isRunning: () => running,
    stats: () => ({ running, busy, failures, lastSyncAt, canPoll }),
    destroy() {
      stop();
      unwireChannel();
      if (typeof window !== 'undefined' && window.removeEventListener) {
        window.removeEventListener('pagehide', stop);
      }
    },
  };
}
