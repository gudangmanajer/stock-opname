# Stock Opname — Mobile PWA

Aplikasi stock opname gudang (mobile-first, offline-first) untuk menghitung stok fisik, mengonversi satuan (mis. Dus → Rim), memverifikasi selisih, mencatat barang temuan, dan mengekspor hasil (CSV/JSON).

- **Tanpa CDN eksternal**: Tailwind di-compile, font Inter & ikon Lucide dibundel, SheetJS disajikan lokal (`vendor/xlsx.js`).
- **Dua mode**: `local` (100% di perangkat lewat `localStorage`, default) dan `cloud` (Supabase: Auth + Postgres dengan RLS & RPC, fallback offline + outbox).
- **Blind count untuk Counter**: stok sistem (`sysQty`) tidak dikirim server ke role `COUNTER` (ditegakkan di `item_json_for`), tidak ditampilkan di UI, dan tidak muncul di file ekspor.
- **Keamanan**: PIN di-hash PBKDF2-SHA256 (100k iterasi, fallback SHA-256 JS murni untuk konteks non-HTTPS), lockout 5× salah → 5 menit, sesi wajib ganti PIN saat login pertama, semua data dirender dengan `textContent` (tanpa `innerHTML` dinamis).

Mode demo hanya aktif jika `window.SO_DEMO_MODE === true` di-set sebelum `app.js` dieksekusi (mis. di konsol: set flag sebelum reload, atau di salinan `index.html` khusus uji). Semua user demo ber-PIN `482913` dengan data contoh PCL/NGY. **Jangan aktifkan di build produksi.**

## Struktur

```
src/
  app.js                 Orkestrator UI + state klien (bundle entry)
  core/                  Logika domain murni (tanpa DOM)
    constants.js         Role, izin, status, label, aturan PIN
    qty.js / units.js    Parsing angka (format ID) & konversi satuan
    items.js             Transisi status hitung & verifikasi
    sessions.js          Kode & pemilihan sesi per gudang
    auth.js              SHA-256/HMAC/PBKDF2 (WebCrypto + fallback JS murni)
    export.js            CSV (aman formula injection) & JSON; redaksi blind count
    importer.js          Import .xlsx/.xls/.csv via xlsx lazy (script lokal)
    state.js             Bentuk state v2, validasi/normalisasi, seed demo
    mappers.js           DTO Supabase → model klien
    jsonStore.js         Baca/tulis localStorage aman
    opQueue.js           Antrean operasi offline (retry, backoff, pause, dead-letter)
    errors.js            AppError
  backends/
    localBackend.js      Backend lokal (localStorage) lengkap dgn aturan izin
    supabaseBackend.js   Backend cloud (RPC + cache baca + outbox kirim ulang)
    authOnlyBackend.js   Fallback bila DB cloud belum dimigrasi
  ui/
    view.js              Helper DOM `h()` aman, ikon Lucide subset, label
    authView.js          Layar login / klaim admin / ganti PIN / koneksi
  utils/
    format.js, html.js   Format tanggal/angka, escape, validasi URL
scripts/
  build.mjs              Tailwind → styles.css; esbuild → app.js; vendor; fonts; manifest + sw.js
  gen-icons.mjs          Ikon PWA (PNG via sharp dari SVG)
supabase/migrations/
  0001_schema.sql        Skema ternormalisasi + RLS + helper private.*
  0002_api.sql           RPC (so_bootstrap, so_login, so_get_state, so_count_item, ...) + revoke/grant
tests/                   Uji unit, E2E DOM (happy-dom), dan uji SQL (PGlite)
```

Artefak build di root: `app.js`, `styles.css`, `fonts.css`, `fonts/`, `icons/`, `vendor/xlsx.js`, `manifest.webmanifest`, `sw.js`, `register-sw.js`.

## Mulai

```bash
npm install
npm run build       # build semua artefak (wajib sebelum deploy)
npm run dev         # build ulang otomatis saat src berubah (esbuild watch)
npm run lint        # ESLint (src, tests, scripts)
npm test            # semua uji (unit + E2E DOM + DB PGlite)
npm run test:unit   # domain, auth, infra (cepat)
npm run test:e2e    # alur UI di happy-dom (butuh artefak build)
npm run test:db     # migrasi SQL + RPC di PGlite in-memory
```

Pratinjau lokal: sajikan folder root dengan server statis apa pun, mis. `npx serve .`, lalu buka `http://localhost:3000`. Service worker hanya mendaftar di `https:` / `localhost`.

## Deploy

Build menghasilkan situs statis; tidak butuh server runtime. Jalankan `npm run build` lalu deploy root folder (tanpa `node_modules/`, `src/`, `tests/`).

**Vercel** — `vercel.json` minimal:

```json
{
  "buildCommand": "npm run build",
  "outputDirectory": ".",
  "installCommand": "npm install",
  "framework": null
}
```

Arahkan Core Framework Preset ke "Other" dan aktifkan SPA rewrite hanya bila perlu (aplikasi ini single page tanpa router path). `sw.js`, `manifest.webmanifest`, dan `app.js` disajikan apa adanya; pastikan header cache `sw.js` tidak agresif (Vercel default sudah `no-cache` untuk SW pada paket standar, atau tambahkan `headers`:
`{ "source": "/sw.js", "headers": [{ "key": "Cache-Control", "value": "no-cache" }] }`). Karena SW membungkus aset dengan cache bernama `so-cache-<hash>` (hash berubah tiap build), deploy pertama akan mengganti cache lama otomatis.

**Netlify** — `netlify.toml`:

```toml
[build]
  command = "npm run build"
  publish = "."

[[headers]]
  for = "/sw.js"
  [headers.values]
    Cache-Control = "no-cache"
```

**GitHub Pages / sub-path** — semua referensi aset memakai path relatif (`./app.js`, `./vendor/xlsx.js`), jadi aplikasi bisa dideploy di sub-path (mis. `https://user.github.io/stock-opname/`) tanpa perubahan.

**HTTPS wajib** untuk service worker, kamera (scan barcode), dan WebCrypto.

## Mode cloud (Supabase)

1. Buat project Supabase.
2. Jalankan migrasi secara berurutan di SQL Editor (atau `supabase db push`):
   - `supabase/migrations/0001_schema.sql`
   - `supabase/migrations/0002_api.sql`
3. Isi `config.js` di root:

   ```js
   window.SO_SUPABASE_CONFIG = {
     url: 'https://<project>.supabase.co',
     anonKey: '<anon/publishable key>',
   };
   ```

   Lalu hapus komentar `<script src="./config.js"></script>` di `index.html`. Bila `config.js` tidak diisi/URL kosong, aplikasi berjalan di mode `local`.
4. Login pertama: karena belum ada admin, aplikasi menampilkan layar **Buat Admin** (nama, gudang, PIN 6 digit). Admin bisa menambah staf di panel **Admin → Staf & PIN**; staf wajib mengganti PIN saat login pertama.
5. Migrasi ini membuat fungsi `so_*` di schema `public` dan mencabut eksekusi `anon`/`authenticated` dari helper `private.*`. Jangan buat kebijakan RLS baru tanpa memahami `item_json_for` — di sanalah `sysQty` disembunyikan dari `COUNTER`.

Pemulihan saat offline: backend cloud menyimpan cache baca (`so_cloud_v2_cache`) dan antrean operasi (`so_cloud_v2_outbox`: hitung, verifikasi, tambah temuan, ubah satuan). Saat koneksi kembali, antrean dikirim ulang berurutan dengan idempotency key (`op_id`).

## Alur peran

| Role | Bisa | Tidak bisa |
| --- | --- | --- |
| ADMIN | Semua menu, kelola gudang/area/sesi, import, konversi, staf & PIN, role akses, audit, pengaturan, verifikasi | — |
| SUPERVISOR | Panel admin (gudang, import, konversi, audit, pengaturan), buat/kunci sesi, lihat varian, verifikasi | Kelola staf & hak akses (hanya Admin) |
| CHECKER | Lihat stok sistem & selisih, verifikasi varian, tambah temuan, ekspor (termasuk kolom sistem) | Panel admin |
| COUNTER | Hitung fisik (blind count), tambah temuan, ekspor blind (tanpa angka sistem) | Lihat varian/selisih, verifikasi, kelola sesi |

Sesi berstatus `LOCKED`/`CLOSED` menolak semua perubahan (ditegakkan di klien dan server).

## Keamanan & privasi

- PIN tidak pernah disimpan/dikirim dalam bentuk plaintext. Hash memakai `pbkdf2-sha256$<iterasi>$<salt>$<hash>`; di cloud, `so_get_state` hanya mengirim `pinHash` milik user yang sedang login.
- Lockout login: 5 percobaan salah → kunci 5 menit per user (klien & RPC).
- Semua teks dinamis dirender via `document.createTextNode`/`textContent`; `index.html` tidak memuat inline script/handler (ramah CSP). Bila Anda memasang CSP header, `script-src 'self'` sudah cukup (tidak ada eval di produksi).
- Ekspor CSV memakai `sanitizeCsvCell` (menetralkan `=`, `+`, `-`, `@` sebagai formula injection) dan `\r\n` escaping.
- URL arsip di Pengaturan hanya menerima `http(s)` (menolak `javascript:`/`data:`), ditampilkan dengan `rel="noopener noreferrer"`.

## Catatan build & tes

- `tests/check-export.mjs` membangun bundle IIFE dari `src/app.js` secara on-demand (esbuild) dan menjalankannya di happy-dom — tidak ada browser/Chromium yang dibutuhkan. Uji E2E mencakup klaim admin, login + lockout, ganti PIN wajib, buat area & staf, hitung dengan konversi, blind count + ekspor tanpa stok sistem, verifikasi + audit, tambah temuan, sesi terkunci, filter area, auto-login, dan vektor XSS.
- `tests/supabase-api.test.mjs` menjalankan kedua migrasi di PGlite in-memory lalu menguji RPC: RLS/otorisasi, blind count, idempotency, lockout, sesi terkunci, dan transisi status.
- `npm run build` harus dijalankan sebelum `npm run test:e2e` karena `index.html` dan artefak build (manifest/sw/ikon) divalidasi oleh uji higiene build.
- `tests/verify-storage.test.mjs` menguji ketahanan penyimpanan: JSON korup, kuota `localStorage` penuh, normalisasi state rusak, dan pengaman agar Admin tidak bisa kehilangan izin inti lewat data lokal yang dimanipulasi.

## Keterbatasan & pekerjaan lanjutan

- Mode `local`: PIN hash disimpan di `localStorage` perangkat — cocok untuk demo/1 perangkat, bukan kontrol akses multi-pengguna sejati. Gunakan mode `cloud` untuk data bersama.
- Realtime multi-perangkat belum memakai Supabase Realtime; sinkronisasi terjadi saat refresh/login/online event.
- Scan barcode memakai `BarcodeDetector` (Chromium Android); perangkat tanpa API itu bisa memasukkan kode manual.
- Belum ada uji beban/kinerja untuk sesi > 5000 item.
- Mode `local` tidak memakai IndexedDB (state disimpan di `localStorage`, kapasitas ±5 MB per origin). Untuk sesi sangat besar atau multi-tab intensif, gunakan mode `cloud`.
- Belum ada laporan selisih per area/ekspor PDF ringkasan (ekspor saat ini CSV & JSON).
