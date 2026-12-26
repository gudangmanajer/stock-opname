# Stock Opname — Mobile PWA

Aplikasi stock opname gudang (mobile-first, offline-first) untuk menghitung stok fisik, mengonversi satuan (mis. Dus → Rim), memverifikasi selisih, mencatat barang temuan, dan mengekspor hasil (CSV/JSON).

- **Tanpa CDN eksternal**: Tailwind di-compile, font Inter & ikon Lucide dibundel, SheetJS disajikan lokal (`vendor/xlsx.js`).
- **Dua mode**: `local` (100% di perangkat via IndexedDB dengan cermin `localStorage`, default) dan `cloud` (Supabase: Postgres + RPC SECURITY DEFINER, fallback offline + outbox).
- **Realtime & multi-tab**: polling adaptif + `BroadcastChannel`/`storage` event sinkron antar-tab; sesi divalidasi ringan lewat `so_ping_session`.
- **Blind count untuk Counter**: stok sistem (`sysQty`) tidak dikirim server ke role `COUNTER` (ditegakkan di `item_json_for`), tidak ditampilkan di UI, dan tidak muncul di file ekspor.
- **Keamanan**: PIN di-hash PBKDF2-SHA256 (100k iterasi, fallback SHA-256 JS murni untuk konteks non-HTTPS), lockout 5× salah → 5 menit per user **dan** rate-limit per perangkat (`p_client_key`), sesi wajib ganti PIN saat login pertama, semua data dirender dengan `textContent` (tanpa `innerHTML` dinamis), CSP ketat di `index.html` (hanya `script-src 'self'`, `connect-src` ke Supabase).

Mode demo bisa diaktifkan dari UI: tombol **Masuk Mode Demo** di layar login (serta toggle di layar Pengaturan koneksi), atau `window.SO_DEMO_MODE === true` sebelum `app.js` dieksekusi untuk build uji. Semua user demo ber-PIN `482913` dengan data contoh PCL/NGY. **Jangan aktifkan di build produksi.**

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
    idbStore.js          Adapter IndexedDB (KV `so-kv`) dengan fallback memori
    jsonStore.js         Penyimpanan berlapis: IndexedDB → mirror localStorage → memori
    realtime.js          Polling adaptif, backoff, BroadcastChannel lintas-tab
    report.js            Rekap per area/sub gudang (CSV & HTML cetak/PDF)
    opQueue.js           Antrean operasi offline (retry, backoff, pause, dead-letter)
    errors.js            AppError
  backends/
    localBackend.js      Backend lokal (localStorage) lengkap dgn aturan izin
    supabaseBackend.js   Backend cloud (RPC + cache baca + outbox kirim ulang)
    authOnlyBackend.js   Fallback bila DB cloud belum dimigrasi
  ui/
    view.js              Helper DOM `h()` aman, ikon Lucide subset, label
    authView.js          Layar login / klaim admin / ganti PIN / koneksi
    exportView.js        Sheet ekspor (CSV, JSON, rekap CSV, ringkasan PDF)
  utils/
    format.js, html.js   Format tanggal/angka, escape, validasi URL
scripts/
  build.mjs              Tailwind → styles.css; esbuild → app.js; vendor; fonts; manifest + sw.js
  gen-icons.mjs          Ikon PWA (PNG via sharp dari SVG)
supabase/migrations/
  0001_schema.sql        Skema ternormalisasi + RLS + helper private.*
  0002_api.sql           RPC (so_bootstrap, so_login, so_get_state, so_count_item, ...) + revoke/grant
  0003_hardening.sql     Rate-limit login per perangkat + RPC ringan so_ping_session
  0004_login_lockout.sql Perbaikan so_login: kegagalan dikembalikan sebagai JSON (lockout tersimpan)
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

**Vercel** — repo sudah menyertakan `vercel.json` (framework `null`, `buildCommand: npm run build`, `outputDirectory: "."`). Cukup hubungkan repo lalu deploy; `vercel.json` sekaligus memasang:

- Header **CSP** (sama dengan meta di `index.html`) + `X-Content-Type-Options`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy`, `Permissions-Policy` (`camera=(self)` untuk scan barcode, mikrofon/lokasi dimatikan), `Cross-Origin-Opener-Policy`.
- `Cache-Control: no-cache, must-revalidate` untuk `index.html`, `config.js`, `register-sw.js`, dan `manifest.webmanifest`; `no-store` untuk `sw.js`; `must-revalidate` untuk `app.js`/`styles.css`/aset (hash SW berubah tiap build sehingga cache lama otomatis dibuang).
- `Content-Type: application/manifest+json` untuk manifest.

Deploy via Vercel CLI (`vercel --prod`) atau GitHub integration. Bila project Vercel belum ter-link ke GitHub App (pemasangan repo belum diizinkan), gunakan skrip bootstrap:

```bash
npm run build:vercel   # dipakai sebagai buildCommand di project Vercel
```

`scripts/vercel-bootstrap.mjs` menjalankan build lokal bila source lengkap ada; jika hanya sebagian file yang diunggah, ia mengunduh tarball repo publik (`SO_DEPLOY_REPO`, `SO_DEPLOY_REF`) lalu menyalin artefak build yang di-commit (app.js, styles.css, fonts/, icons/, vendor/, sw.js) ke folder `dist/` (outputDirectory Vercel). Setelah repo ter-link ke GitHub App Vercel, `buildCommand` boleh dikembalikan ke `npm run build` dengan `outputDirectory: "."`.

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

## Produksi (Vercel)

- URL: **https://stock-opname-gamma.vercel.app/**
- Project Vercel: `stock-opname` (team `team_PKCfGaptYSw9VDQoLZX7QyVQ`), framework preset `vite` (build command kustom `npm run build:vercel`, output `dist/`).
- Env var: `SO_DEPLOY_REF=arena/f1b50ab6-stock-opname` (dipakai bootstrap hanya bila source tidak lengkap).
- Koneksi Supabase aktif lewat `config.js` (project `fizzzcpyniqxncogiedj`).
- **Auto-deploy on push belum aktif** karena Vercel GitHub App belum terpasang di akun GitHub `gudangmanajer`. Pilihan:
  1. Pasang Vercel GitHub App di GitHub → import repo → auto-deploy setiap push, atau
  2. Deploy manual dari sini: connector Vercel `create_deployment` dengan `git_source: {type: "github", repo: "gudangmanajer/stock-opname", repoId: 1502895828, ref: "<branch>"}` ke project `prj_B9LSAQTrOoswBZkAFnOXx2CmXjNV`.

## Mode cloud (Supabase)

1. Buat project Supabase.
2. Jalankan migrasi secara berurutan di SQL Editor (atau `supabase db push`):
   - `supabase/migrations/0001_schema.sql`
   - `supabase/migrations/0002_api.sql`
   - `supabase/migrations/0003_hardening.sql`
   - `supabase/migrations/0004_login_lockout.sql`
3. Isi `config.js` di root:

   ```js
   window.SO_SUPABASE_CONFIG = {
     url: 'https://<project>.supabase.co',
     anonKey: '<anon/publishable key>',
   };
   ```

   `index.html` sudah memuat `config.js` (jika URL kosong, aplikasi otomatis berjalan di mode `local`).
4. Login pertama: karena belum ada admin, aplikasi menampilkan layar **Buat Admin** (nama, gudang, PIN 6 digit). Admin bisa menambah staf di panel **Admin → Staf & PIN**; staf wajib mengganti PIN saat login pertama.
5. Migrasi ini membuat fungsi `so_*` di schema `public` dan mencabut eksekusi `anon`/`authenticated` dari helper `private.*`. Jangan buat kebijakan RLS baru tanpa memahami `item_json_for` — di sanalah `sysQty` disembunyikan dari `COUNTER`.

Pemulihan saat offline: backend cloud menyimpan cache baca (`so_cloud_v2_cache`) dan antrean operasi (`so_cloud_v2_outbox`: hitung, verifikasi, tambah temuan, ubah satuan). Saat koneksi kembali, antrean dikirim ulang berurutan dengan idempotency key (`op_id`).

## Upload data master (menu **Upload Data**)

Semua unggahan menerima `.xlsx` / `.xls` / `.csv` (sheet pertama, baris 1 = header) dan
menulis ke gudang aktif. Nama kolom tidak peka huruf besar/spasi (`Kode Barang` =
`kode_barang` = `KodeBarang`), dan tersedia tombol **Unduh template CSV** untuk tiap jenis.

| Jenis | Kolom | Keterangan |
|---|---|---|
| **Stok Harian** | Kode Barang · Nama Barang · Kategori · Satuan · Qty · Harga Jual | Acuan data sistem. Kode barang sama → baris diperbarui (upsert). Qty/harga boleh `1.250` / `2.500,50`. |
| **Stok per Area** | Kode Barang · Nama Barang · Area · (Sub Gudang) | Sebaran lokasi. **Satu barang boleh di banyak area/sub gudang** — setiap baris menjadi satu item terpisah saat sesi diisi. Kolom `Qty` opsional bila stok per area diketahui; `A-01:Sub A` juga diterima. Sub gudang & area dibuat otomatis. |
| **Master Konversi** | Kode Barang · Satuan · TBA | `TBA` (*to base amount*) = jumlah satuan dasar per 1 satuan, mis. `Box` `TBA 12` → 1 Box = 12 Pcs. Berlaku untuk semua item sesi barang tersebut. |

Daftar barang di **FORM SO** diambil dari **Stok Harian**. Isi sesi dilakukan otomatis:
- setelah unggahan Stok Harian / Sebaran Area / Master Konversi berhasil, item sesi terbuka langsung ditambah/diperbarui;
- saat sesi masih **kosong** padahal master sudah ada (mis. setelah login atau pindah gudang), aplikasi mengisi otomatis sekali;
- tombol **“Isi Item Sesi … dari Master”** (menu Upload Data) dan **“Muat daftar barang dari Stok Harian”** (di FORM SO saat kosong) tersedia untuk memaksa penyegaran.

Tombol tersebut membentuk item sesi aktif:

1. Ambil semua baris **Stok Harian** gudang aktif.
2. Buat satu item per (barang × area/sub gudang) dari **Stok per Area**; barang tanpa baris area menjadi satu item tanpa area.
3. Qty sistem per item: `Qty` area → qty master (hanya pada area pertama) → 0.
4. Satuan item = **satuan dasar dari kolom `Satuan` Stok Harian**, ditambah **Master Konversi** per barang dan **Satuan Kemasan** gudang (lihat bawah).
5. Item yang sudah dihitung (`COUNTED`/`VARIAN`/`VERIFIED`) tidak ditimpa (dihitung “dilewati”).

### Form SO: pilih barang & daftar bawah

- Dropdown **Pilih Nama Barang** hanya menampilkan **nama barang** (tanpa label area/sub gudang) dan dikelompokkan “Belum di-SO” / “Sudah di-SO”.
- Daftar di bawah form **hanya menampilkan barang yang sudah di-SO**. Bila belum ada, muncul tombol **“Lihat N barang belum di-SO”** untuk berpindah ke tab **Belum SO** (tab **Sudah SO** kembali ke daftar barang terhitung).

### Satuan Hitung (satuan dasar + satuan kemasan)

- Dropdown **Satuan Hitung** diisi dari satuan dasar kolom `Satuan` Stok Harian (mis. `PCS`, `SAK`) ditambah satuan kemasan yang dibuat Admin.
- Admin membuat satuan kemasan di **Pengaturan → Konversi Satuan → “Satuan Kemasan”** (nama satuan + isi per kemasan, mis. `Box` = `12`). Nilai ini menjadi default untuk semua barang gudang tersebut; bila isi kemasan suatu barang berbeda, atur khusus di **“Konversi Satuan per Barang”**.
- Menghapus satuan kemasan juga menghapusnya dari item yang belum dihitung.

### File yang diunggah tampil

- Setelah memilih berkas, nama + ukuran file tampil di kartu unggahan, dan setiap unggahan yang berhasil dicatat di server (tabel `master_uploads`) lalu ditampilkan pada kartu **“File yang Sudah Diunggah”** (nama file, jenis, jumlah baris baru/diperbarui/dilewati, waktu & petugas).

## Gudang aktif & akses semua gudang

- Tampilan aplikasi mengikuti **gudang utama user yang login**.
- **Admin** mendapat pemilih gudang di header (izin `allWarehouses`) sehingga dapat melihat & mengelola data gudang mana pun; pilihan ini juga menentukan gudang tujuan unggahan master.
- Role lain mendapat pemilih gudang yang berisi **gudang pilihannya** (lihat di bawah) dan tetap terkunci pada daftar itu — ditegakkan di RPC/backend lokal melalui `private.has_warehouse()`.

## Pengaturan → Staf & PIN (checklist gudang + edit)

- Gudang pilihan staf berupa **checklist** (bukan dropdown), sehingga satu staf boleh ditugaskan ke beberapa gudang. Gudang pertama yang dicentang menjadi **gudang utama** (ditandai label “utama”) dan dipakai sebagai default saat login.
- Setiap staf punya tombol **Edit** untuk mengubah nama, role, checklist gudang, dan status aktif; tombol **Reset PIN** ada di dalam panel edit.
- Kolom database: `profiles.warehouse_code` (gudang utama) + `profiles.warehouse_codes text[]` (seluruh gudang pilihan). RPC `so_admin_add_user` / `so_admin_update_user` menerima `p_warehouse_codes text[]`.
- Akses ditegakkan di server: menghitung, memverifikasi, menambah barang, dan mengisi item sesi hanya berlaku untuk gudang di checklist user (Admin: semua gudang).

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
- Lockout login: 5 percobaan salah → kunci 5 menit per user (klien & RPC), ditambah rate-limit 25 percobaan / 5 menit per ID perangkat di server (`so_login(..., p_client_key)`). `so_login` mengembalikan `{ok:false, code, message}` untuk kegagalan (bukan exception) agar penghitung lockout benar-benar tersimpan di DB.
- CSP (`index.html`): `default-src 'self'`; `script-src 'self'` (tanpa inline/eval); `connect-src` hanya `self` + `https://*.supabase.co`/`wss://`; `frame-src 'self' blob:` untuk cetak ringkasan lewat iframe tersembunyi (tanpa popup / `document.write`).
- Semua teks dinamis dirender via `document.createTextNode`/`textContent`; `index.html` tidak memuat inline script/handler (ramah CSP). Bila Anda memasang CSP header, `script-src 'self'` sudah cukup (tidak ada eval di produksi).
- Ekspor CSV memakai `sanitizeCsvCell` (menetralkan `=`, `+`, `-`, `@` sebagai formula injection) dan `\r\n` escaping.
- URL arsip di Pengaturan hanya menerima `http(s)` (menolak `javascript:`/`data:`), ditampilkan dengan `rel="noopener noreferrer"`.

## Catatan build & tes

- `tests/check-export.mjs` membangun bundle IIFE dari `src/app.js` secara on-demand (esbuild) dan menjalankannya di happy-dom — tidak ada browser/Chromium yang dibutuhkan. Uji E2E mencakup klaim admin, login + lockout, ganti PIN wajib, buat area & staf, hitung dengan konversi, blind count + ekspor tanpa stok sistem, verifikasi + audit, tambah temuan, sesi terkunci, filter area, auto-login, dan vektor XSS.
- `tests/supabase-api.test.mjs` menjalankan kedua migrasi di PGlite in-memory lalu menguji RPC: RLS/otorisasi, blind count, idempotency, lockout, sesi terkunci, dan transisi status.
- `npm run build` harus dijalankan sebelum `npm run test:e2e` karena `index.html` dan artefak build (manifest/sw/ikon) divalidasi oleh uji higiene build.
- `tests/verify-storage.test.mjs` menguji ketahanan penyimpanan: JSON korup, kuota `localStorage` penuh, normalisasi state rusak, dan pengaman agar Admin tidak bisa kehilangan izin inti lewat data lokal yang dimanipulasi.

## Ekspor & laporan

Menu **Ekspor** membuka sheet 4 opsi:

| Opsi | Isi |
| --- | --- |
| Laporan Detail — CSV | Semua item (kolom stok sistem & selisih hanya bila `canExportSystemQty`) |
| Laporan Detail — JSON | Data mentah untuk integrasi/arsip |
| Rekap per Area — CSV | Jumlah item, belum SO, dihitung, varian, terverifikasi, selisih, progres per area & sub gudang |
| Rekap Ringkasan — PDF (cetak) | Halaman HTML mandiri dicetak lewat iframe tersembunyi → "Simpan sebagai PDF" |

Blind count tetap ditegakkan di laporan: tanpa izin `canExportSystemQty`, kolom selisih tidak dihitung sama sekali (`buildSummary` tidak pernah menghasilkan angka sistem di file).

## Performa

- Daftar item > 60 baris memakai virtualisasi ringan (hanya merender baris di sekitar viewport; `content-visibility: auto` untuk baris lain) sehingga sesi ribuan item tetap responsif.
- Polling cloud adaptif: 25 dtk normal, 6 dtk selama 45 dtk setelah ada tulisan lokal, backoff 5→60 dtk saat gagal, dan langsung sinkron saat tab kembali terlihat / online.
- `prefers-reduced-motion` dihormati (animasi dinonaktifkan).
- Prompt "Versi baru tersedia" muncul saat service worker mendeteksi update (`SKIP_WAITING` → reload).

## Keterbatasan & pekerjaan lanjutan

- Mode `local`: PIN hash disimpan di perangkat (IndexedDB + cermin `localStorage`) — cocok untuk demo/1 perangkat, bukan kontrol akses multi-pengguna sejati. Gunakan mode `cloud` untuk data bersama.
- Realtime multi-perangkat di mode cloud memakai polling + `so_ping_session` (bukan Supabase Realtime websocket), interval minimum 8 dtk.
- Scan barcode memakai `BarcodeDetector` (Chromium Android); perangkat tanpa API itu bisa memasukkan kode manual.
- Uji beban (`tests/load.test.mjs`) hanya membuktikan skala logika domain (5000 item) di Node, bukan pengukuran frame-rate di perangkat nyata.
- `storageInfo()` menampilkan perkiraan pemakaian IDB/localStorage; belum ada tombol kompak/bersihkan data lama di UI.
- Rate-limit login per perangkat memakai ID acak yang disimpan di perangkat (bisa dihapus pengguna) — bukan pengganti WAF/edge rate-limit.
