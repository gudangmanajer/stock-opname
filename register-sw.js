// Registrasi service worker hanya di konteks aman (HTTPS / localhost)
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').then((reg) => {
      const notify = () => window.dispatchEvent(new CustomEvent('so:sw-update', { detail: { registration: reg } }));
      if (reg.waiting && navigator.serviceWorker.controller) notify();
      reg.addEventListener('updatefound', () => {
        const installing = reg.installing;
        if (!installing) return;
        installing.addEventListener('statechange', () => {
          if (installing.state === 'installed' && navigator.serviceWorker.controller) notify();
        });
      });
      // Cek pembaruan setiap kali aplikasi kembali aktif (maks 1x per 5 menit).
      let lastCheck = Date.now();
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') return;
        if (Date.now() - lastCheck < 5 * 60 * 1000) return;
        lastCheck = Date.now();
        reg.update().catch(() => {});
      });
    }).catch((err) => console.warn('[sw]', err));
  });
  // SW baru mengambil alih: muat ulang SEKALI agar aset lama (cache build sebelumnya)
  // tidak tertinggal — mis. app.js lama yang gagal di-parse. Tidak dilakukan pada
  // instalasi pertama (halaman belum punya controller) agar tidak ada reload sia-sia.
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    window.dispatchEvent(new CustomEvent('so:sw-controller-change'));
    if (!hadController) return;
    try {
      if (sessionStorage.getItem('so_sw_reloaded') === '1') return;
      sessionStorage.setItem('so_sw_reloaded', '1');
    } catch { /* storage diblokir: tetap reload sekali per muat halaman */ }
    window.location.reload();
  });
}
