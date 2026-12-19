/** Deteksi online/offline + event agar UI bisa menampilkan status sinkronisasi. */
export function createConnectivity() {
  const listeners = new Set();
  let online = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
  let everSynced = false;

  function emit() {
    for (const fn of listeners) {
      try {
        fn({ online, everSynced });
      } catch (err) {
        console.warn('[connectivity] listener error', err);
      }
    }
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => {
      online = true;
      emit();
    });
    window.addEventListener('offline', () => {
      online = false;
      emit();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') emit();
    });
  }

  return {
    isOnline: () => online,
    markSynced() {
      everSynced = true;
      emit();
    },
    markUnsynced() {
      everSynced = false;
      emit();
    },
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit,
  };
}
