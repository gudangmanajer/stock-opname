# Code Review & Analisa: Stock Opname Mobile App

| | |
|---|---|
| **Repo** | `gudangmanajer/stock-opname` |
| **Branch** | `arena/f1b50ab6-stock-opname` |
| **Tanggal review** | 2026-12-19 |
| **Cakupan** | `index.html` (1.325 baris; ±790 baris JS klasik + ±95 baris ES module), `config.js` |
| **Metode** | Static review menyeluruh + verifikasi grep. **Tidak** menjalankan aplikasi terhadap database Supabase produksi dan **tidak** mengubah kode/DB. |
| **Keterbatasan** | Skema tabel Supabase, kebijakan RLS, dan isi data produksi tidak ada di repo, sehingga keamanan sisi server hanya bisa disimpulkan dari cara klien mengaksesnya. |

---

## 1. Ringkasan Eksekutif

Aplikasi ini adalah **prototipe mobile-first yang rapi secara UI/UX** dan sudah memiliki alur bisnis inti stock opname (sesi, gudang/area, counter, checker, audit log, barcode, export). Namun pada kondisi sekarang **belum layak dipakai untuk data stok produksi/nyata**.

Penilaian kasar:

| Aspek | Nilai | Catatan |
|---|---|---|
| Keamanan | 🔴 1.5 / 10 | Tanpa autentikasi nyata, PIN plaintext di payload publik, seluruh state satu baris JSON, XSS tersimpan, otorisasi hanya di UI |
| Keandalan / integritas data | 🔴 2 / 10 | Synced via 1 row JSON (last-write-wins), tidak ada local persistence/outbox, gagal init = tidak pernah sync |
| Kebenaran fungsi bisnis | 🟠 5 / 10 | Satuan hitung diabaikan, progress menghitung Variant sebagai selesai, filter area bisa membuat data "hilang" |
| UX / UI | 🟢 7 / 10 | Mobile-first jelas, badge status, role-aware UI; minus aksesibilitas & error handling |
| Maintainability | 🔴 3 / 10 | Monolit HTML, global state, inline `onclick` + `innerHTML`, tanpa modul/test/lint/README |
| Kesiapan produksi | 🔴 **Belum siap** | Perlu perbaikan P0 sebelum dipakai menyimpan hasil opname real |

**Kekuatan yang perlu dipertahankan:**
- Struktur sesi per gudang/tanggal (`WH-YYYY-MM-DD`) sudah selaras dengan praktik stock opname.
- Konsep peran (Admin / Supervisor / Checker / Counter), area multi-pilih, sub-gudang, dan audit log sudah tepat secara domain.
- UI mobile-first dengan `phone-frame`, sticky header/nav, badge status, dan modal besar cukup nyaman.
- Ada fungsi migrasi payload lama (`migrateLegacyPayload`) dan penjagaan config (`SO_SUPABASE_CONFIG`) — fondasi yang baik.
- Pemisahan `config.js` dari `index.html` memudahkan update aplikasi.

---

## 2. Temuan Kritis (P0 — wajib diperbaiki sebelum produksi)

### P0-1. Tidak ada autentikasi/gate login — aplikasi langsung masuk sebagai Admin
**Lokasi:** `index.html:481`, `index.html:995-1045`, `index.html:234-282`

```js
let currentUser = appState.users[0]; // Admin Utama
```
- `loginModal` bersifat `hidden` dan tidak pernah dibuka saat aplikasi dimuat. Aplikasi langsung berjalan sebagai **Admin Utama** (`u1`, `role: 'Admin'`, `pin: '1234'`, `mustChangePin: false`).
- Tombol ikon `log-out` hanya membuka modal untuk *mengganti user*, bukan logout; tidak ada sesi auth atau pembersihan state user.
- Semua user default memakai PIN `1234`; PIN Admin tidak wajib diganti.
- Form login menampilkan daftar semua user (nama, role, gudang) dan hint "default: 1234", serta tidak ada lockout/rate-limit.
- Verifikasi PIN dilakukan di klien (`index.html:1018`).

**Dampak:** siapa pun yang membuka URL adalah Admin. "Keamanan" hanya menyembunyikan tombol.

**Rekomendasi:**
1. Tampilkan login gate sebelum UI aplikasi; jangan pernah menetapkan `currentUser = users[0]` saat boot.
2. Ganti PIN lokal dengan **Supabase Auth** (atau minimal RPC `verify_pin` dengan PIN di-hash bcrypt/pgcrypto + rate-limit di server). Jangan pernah mengirim/menyimpan `pin` dalam payload state.
3. Wajibkan ganti PIN untuk **semua** user default, termasuk Admin; hapus PETUNJUK `1234` dari UI produksi; PIN minimal 6 digit numerik, tolak `1234`/berurutan.
4. Tambahkan logout sesungguhnya + timeout idle.

---

### P0-2. PIN semua user tersimpan plaintext dan dibagikan ke setiap klien (termasuk publik)
**Lokasi:** `index.html:437-441` (data user + `pin`), `index.html:534-536` (`getCloudStatePayload`), `index.html:1254-1261`, `config.js`

```js
window.getCloudStatePayload = function () { return appState; };
```
- `appState.users` berisi `pin` plaintext, ikut di-upsert ke `so_state.payload` (satu baris `id='main'`) setiap kali `notifyCloudChange()` dipanggil.
- `initSupabaseSync()` membaca `select('payload')` dengan publishable key yang ada di `config.js` (publik).
- Agar aplikasi bisa sync, tabel `so_state` harus dapat dibaca/ditulis oleh anon/authenticated. Artinya **siapa pun yang memiliki URL + key dapat membaca semua PIN, role, dan seluruh data stok, serta menimpa payload**.

**Dampak:** kebocoran kredensial massal + siapa pun bisa mengubah data opname, mengangkat dirinya jadi Admin, menghapus data, atau menyisipkan XSS (lihat P0-3).

**Rekomendasi:**
- Keluarkan `pin` (dan data sensitif lain) dari `payload`/state klien. Simpan hash PIN di kolom terpisah yang tidak pernah di-select klien; verifikasi lewat RPC `SECURITY DEFINER`.
- Aktifkan **RLS** di semua tabel. Jangan izinkan `anon` menulis `so_state`. Gunakan Supabase Auth + policy per user/gudang/role.
- Jika tetap memakai publishable key untuk klien, key tersebut memang publik — **satu-satunya lapisan keamanan adalah RLS + RPC**. Tidak boleh ada otorisasi yang hanya bergantung pada JS klien.
- Jangan menempatkan `DEFAULT_STATE` berisi user demo/PIN demo sebagai fallback di produksi (lihat P1-4).

---

### P0-3. Stored XSS di hampir semua render data — bisa dieksekusi di semua perangkat
**Lokasi:** `index.html:738, 754-760, 772-777, 820-825, 829-838, 850-853, 855-862, 867-888, 893-912, 997, 1051, 1060`

Semua data dari state (nama barang, nama gudang/user/area, catatan audit, `driveUrl`, dll.) dimasukkan ke `innerHTML`/template literal tanpa escaping, termasuk ke atribut `onclick`:

```js
container.innerHTML = items.map(item => `
  <button onclick="openCountModal('${item.id}')" ...>
    <p ...>${item.name}</p>
```
Contoh vektor nyata:
- **Nama barang temuan manual** (`saveManualItem`, `index.html:1160`) diketik user lalu dirender via `innerHTML` di daftar barang, dropdown, audit log, dashboard admin → `<img src=x onerror=...>` langsung tereksekusi di semua perangkat yang membuka sesi itu.
- **Payload Supabase** bisa ditulis siapa pun (P0-2) → XSS tersimpan massal; bisa mencuri/mengubah state, memanggil fungsi global, atau mengelabui user.
- `index.html:852`: `JSON.stringify(c)` untuk tab Konversi dimasukkan ke `innerHTML` (bisa memutus markup).
- `index.html:843`: `driveUrl` dimasukkan ke `href` tanpa validasi skema → `javascript:...` dapat dieksekusi saat diklik.
- `item.id`/session id dari cloud masuk ke dalam string handler `onclick="...('${id}')"` → injeksi handler.

**Dampak:** XSS tersimpan (stored XSS) yang menyebar ke semua pengguna; dengan P0-2, dampaknya setara kompromi penuh aplikasi + data.

**Rekomendasi:**
1. Buat util `escapeHtml(str)` (escape `& < > " '`) dan pakai di **setiap** interpolasi HTML, atau lebih baik gunakan `document.createElement` + `textContent` dan `addEventListener`/event delegation (`data-id`) alih-alih inline `onclick`.
2. Validasi `driveUrl` hanya `https://`; tambahkan `rel="noopener noreferrer"`.
3. Tambahkan **Content-Security-Policy** ketat (tanpa `unsafe-inline`; pindahkan handler ke addEventListener). Ini juga memitigasi bila ada celah escaping.
4. Untuk nilai di atribut, escape juga `"`/`'`; jangan pakai string interpolation untuk ID.

---

### P0-4. Seluruh database = 1 baris JSON → race condition, kehilangan data, tidak scalable
**Lokasi:** `index.html:1254-1299`, `1302-1318`, `606-612`

- Semua gudang, sesi, item, user, role, dan audit log disimpan di satu baris `so_state(id='main', payload=jsonb)`.
- Setiap perubahan (simpan hitungan, reset PIN, ganti permission, login) memanggil `notifyCloudChange()` → `pushToSupabase()` → **upsert seluruh payload** berisi snapshot terakhir klien tersebut.
- Realtime: setiap event `postgres_changes` **mengganti seluruh `appState` lokal** lewat `applyCloudState()` (`index.html:1283-1288`).
- Tidak ada versi/optimistic locking; tidak ada merge/diff.

**Skenario rusak yang sangat mungkin terjadi di lapangan:**
1. Counter A & B menghitung barang berbeda bersamaan. A push payload→DB. B (belum menerima realtime A) push payload versi B→ **hitungan A hilang** (last-write-wins).
2. Push A dan B berbalapan di jaringan; respons datang tidak berurutan; yang terakhir menang bisa versi yang lebih lama.
3. `activeSessionId` ikut di payload global. Ketika A pindah sesi dan push, semua perangkat lain ikut terlempar ke sesi A saat menerima realtime.
4. Payload terus membesar (semua sesi + seluruh audit log ikut dikirim setiap simpan). Di 5.000–10.000 SKU, setiap ketukan "Simpan Hitungan" mengirim ulang seluruh riwayat ke server dan ke semua klien → lambat, boros kuota, dan memperbesar jendela race.

**Rekomendasi:**
- Normalisasi tabel: `warehouses`, `sub_warehouses`, `areas`, `users/profiles`, `sessions`, `session_items`, `audit_logs` (lihat §5).
- Update per item (`update ... where id = ... and session_id = ...`) atau RPC `submit_count(session_item_id, qty, note)` yang juga menulis audit log secara atomik.
- Simpan `activeSessionId`, filter area/sub-gudang, `currentView` sebagai state **lokal per user** (localStorage), bukan di payload global.
- Realtime cukup mengirim baris item yang berubah (atau `session_items` filter per sesi), bukan seluruh dunia.
- Jika untuk sementara tetap JSON: minimal tambahkan `version`/`updated_at` + conditional update (`eq('version', x)`), debounce push, dan pecah payload per sesi. Namun ini hanya tambal sulam.

---

### P0-5. Tidak ada local persistence / antrean offline / retry — data hilang saat sinyal buruk atau refresh
**Lokasi:** `index.html:526-532`, `1223-1225`, `1240-1299`, `1302-1318`

- Tidak ada `localStorage`, `IndexedDB`, service worker, maupun cache (terverifikasi: tidak ada kemunculan sama sekali di file).
- `notifyCloudChange()` hanya memanggil `window.pushCloudState` **jika sudah terdefinisi**. `window.pushCloudState` baru di-assign di akhir `initSupabaseSync()` yang sukses (`index.html:1295`). Jika inisialisasi gagal (offline saat membuka app, `.single()` error karena baris belum ada, CDN `esm.sh` gagal, dsb), `pushCloudState` **tidak pernah terpasang** — semua perubahan setelahnya tidak pernah tersimpan ke cloud, tanpa peringatan berarti.
- `pushToSupabase()` yang gagal hanya `console.error` + badge "Lokal"; **tidak ada retry/antrean**. Saat user menutup/refresh tab, perubahan di memori hilang permanen.
- Saat app dibuka, `appState` berisi `DEFAULT_STATE` (data demo!) dan langsung dirender. Realtime/init cloud kemudian menimpa state; jika user sempat menginput sebelum fetch selesai, input itu hilang. Tidak ada loading gate.
- Tidak ada listener `online`/`offline`, tidak ada indikator "belum tersinkron".

**Dampak:** di gudang (sinyal sering buruk), counter bisa kehilangan puluhan/ratusan hitungan tanpa sadar. Ini risiko operasional terbesar setelah keamanan.

**Rekomendasi:**
1. **Local-first**: simpan state ke IndexedDB (atau minimal `localStorage` per sesi) setiap perubahan; muat dari lokal saat boot lalu rekonsiliasi dengan server.
2. **Outbox queue**: catat operasi (item_id, qty, note, timestamp, user) ke antrean lokal; kirim saat online, retry dengan exponential backoff, idempotency key per operasi; tampilkan jumlah pending di badge ("Live / Offline • 3 pending / Tersinkron").
3. Pasang `window.pushCloudState` segera (sebelum fetch), jangan menunggu init sukses; bedakan status "menghubungkan", "live", "offline", "gagal sync".
4. Tampilkan loading/skeleton atau gate sampai inisialisasi selesai sebelum mengizinkan edit.
5. Tambahkan `navigator.onLine`, listener `online/offline`, dan flush antrean saat `online`/`visibilitychange`.

---

### P0-6. Otorisasi hanya kosmetik (UI) — semua fungsi global dapat dipanggil dari console
**Lokasi:** `index.html:650-653, 665-669, 793-797, 1198-1202`, seluruh script klasik

- Semua fungsi dideklarasikan di top-level classic script → menjadi properti `window` (`openAdminPanel`, `toggleRolePerm`, `resetUserPin`, `verifyCurrentItem`, `applyCloudState`, `saveCount`, dll.). `appState`, `currentUser`, `selectedAreas` juga binding global.
- Pengecekan permission hanya menyembunyikan tombol (`btnOpenAdmin`, `mview-VARIANT`, `nav-VARIANT`) dan satu guard di `switchMobileView('VARIANT')`. `openAdminPanel()` sendiri tidak memeriksa `perms.settings`.
- `verifyCurrentItem()` tidak memeriksa role; `saveCount()` tidak memeriksa apakah item boleh dihitung oleh role tsb.
- Matriks Role Akses (`ROLES` tab) hanya berefek untuk `settings` dan `variant`; toggle `dashboard`, `formSo`, `barcode`, `audit` **tidak dipakai sama sekali** (verifikasi grep: `getPerms()` hanya dipakai di `renderHeader` dan `switchMobileView`).
- `currentUser.role === 'Counter'` di-hardcode untuk blind count (`index.html:708, 952`) sehingga bertentangan dengan matriks permission (memberi `variant: true` ke Counter tetap tidak membuka daftar Variant).
- Login/PIN check, permission check, dan semua aturan data berada di klien.

**Rekomendasi:** anggap semua klien tidak tepercaya. Terapkan otorisasi di server (RLS + RPC `security definer` yang memeriksa `auth.uid()`/role), lalu klien hanya mencerminkan izin untuk UX. Tambahkan guard di fungsi UI juga (`if (!getPerms().settings) return;`) sebagai lapisan kedua, dan satukan model role/permission (hapus hardcode `'Counter'`, gunakan perm `canSeeSystemQty`, `canVerify`, `canCount`, dsb.).

---

## 3. Temuan Tinggi (P1 — bug fungsional & risiko data)

### P1-1. Satuan hitung diabaikan saat menyimpan → perbandingan stok salah
**Lokasi:** `index.html:344, 950, 965-981`

```js
document.getElementById('countUnitSelect').innerHTML = ...;
// saveCount():
item.physQty = Number(raw);
item.status = item.physQty === item.sysQty ? 'Balance' : 'Variant';
```
`saveCount()` tidak pernah membaca `countUnitSelect`. Jika user memilih **Dus** lalu mengetik `2` untuk barang dengan stok sistem `120 Pcs`, aplikasi membandingkan `2 === 120` → ditandai "Variant" padahal benar (2 Dus = 120 Pcs). Fitur konversi (`conversions`, tab KONVERSI) tidak pernah diimplementasikan. Selain itu, opsi unit bisa duplikat jika `item.unit === 'Dus'`.

**Rekomendasi:** implementasikan tabel konversi per item/unit (mis. `item_units(item_id, unit, factor_to_base)`) dan simpan `qty_input`, `unit_input`, `qty_base = qty_input * factor`; bandingkan `qty_base` dengan `sysQty`. Sebelum itu ada, **hapus/disable dropdown unit** agar tidak menyesatkan.

### P1-2. Validasi input hitungan lemah (negatif, Infinity, desimal tanpa aturan)
**Lokasi:** `index.html:968-975`

```js
if (raw === '' || isNaN(Number(raw))) { ... }
item.physQty = Number(raw);
```
- `min="0"` pada input tidak mencegah nilai negatif yang diketik/di-paste karena tidak ada form submit/validasi constraint.
- `Number('1e309')` = `Infinity`, lolos `isNaN`; `-5`, `12.345678` lolos. `physQty` bisa negatif/NaN-aneh di data.
- Tidak ada toleransi pembulatan; tidak ada aturan desimal per satuan.

**Rekomendasi:**
```js
const n = Number(raw.replace(',', '.')); // dukung koma desimal lokal
if (!Number.isFinite(n) || n < 0) { showToast('Qty harus angka ≥ 0'); return; }
// bulatkan / validasi desimal sesuai satuan (mis. Pcs integer)
```
Tambahkan `inputmode="decimal"`, `step` sesuai satuan, dan batas atas wajar.

### P1-3. Blind count bocor ke Counter lewat Export CSV & status hasil simpan
**Lokasi:** `index.html:250` (nav Export tersedia untuk semua), `1204-1221` (`exportCSV`), `965-981` (`saveCount`), `708`, `952`

- `exportCSV()` tidak memeriksa role dan menyertakan kolom **Stok Sistem** untuk semua item. Counter cukup menekan tombol Export di bottom nav untuk melihat `sysQty` semua barang — menghancurkan konsep *blind count*.
- Setelah Counter menyimpan, toast menampilkan `Tersimpan (Balance/Variant)` dan badge status menunjukkan apakah `physQty === sysQty`; Counter bisa menebak stok sistem (binary search) dari umpan balik ini.
- Daftar Counter juga menyembunyikan item Variant, sehingga status mismatch tetap terlihat secara tidak langsung.

**Rekomendasi:** untuk Counter, export tanpa kolom `sysQty` (dan tanpa status selisih), atau batasi export ke Checker/Supervisor/Admin. Saat Counter menyimpan, tampilkan "Tersimpan — menunggu verifikasi" tanpa mengungkap status; lebih baik status selisih dihitung/disembunyikan sampai checker membuka. Tambahkan permission `exportSystemQty`/`blindCount` yang eksplisit.

### P1-4. Inisialisasi Supabase rapuh + potensi menulis data demo ke database produksi
**Lokasi:** `index.html:1250-1299`, `431-465`, `437-441`

- `.single()` (`index.html:1260`) mengembalikan error (PGRST116) bila baris `id='main'` belum ada → masuk `catch` → badge "Lokal", channel realtime tidak dibuat, `pushCloudState` tidak terpasang. Seharusnya `.maybeSingle()`, lalu buat baris awal bila belum ada.
- Jika baris ada tetapi `payload` kosong/`{}`, kode memanggil `pushToSupabase()` yang mengirim `DEFAULT_STATE` — berisi **user demo + PIN 1234 + item contoh** — ke database. Database baru bisa tercemar data demo.
- Tidak ada retry/backoff; tidak ada penanganan gagal muat CDN `esm.sh` (script module berhenti total, tidak ada fallback).
- `migrateLegacyPayload` memakai `{ ...DEFAULT_STATE, ...raw }`; bila `raw.users` tidak ada, user Admin demo `1234` disuntikkan kembali; bila `raw.users = []` atau `raw.warehouses = null`, nilai rusak menimpa default dan `renderHeader` (`appState.warehouses.find`) bisa crash. Payload dari luar tidak divalidasi skema.
- `initSupabaseSync()` dan `renderAll()` didaftarkan pada dua listener `load` terpisah (`1223` dan `1321`); urutannya bergantung implementasi, dan `renderAll()` merender data demo dulu sebelum data cloud tiba.

**Rekomendasi:**
- Gunakan `.maybeSingle()`, buat baris/seed secara eksplisit (tanpa user/PIN demo), tampilkan status loading.
- Validasi payload dengan skema (mis. `zod`/validator manual) + `normalizeState()` yang aman terhadap field hilang/`null`.
- Hilangkan `DEFAULT_STATE` demo dari build produksi (pisahkan `seedDemo.js` untuk mode demo).
- Pasang listener setelah DOM siap dalam satu fungsi `bootstrap()`, jangan dua listener `load`.

### P1-5. `saveCount` menimpa status `Verified` dan tidak menyimpan riwayat nilai
**Lokasi:** `index.html:918-932`, `965-993`

- Item yang sudah `Verified` lalu dihitung ulang akan berubah menjadi `Balance`/`Variant` tanpa konfirmasi (verifikasi hilang).
- `addAuditLog` hanya menyimpan `Status menjadi ${item.status}` — **tidak mencatat nilai lama/baru** (`physQty` sebelumnya → baru, `sysQty`, unit), padahal jejak audit stock opname wajib mencatat siapa menghitung apa, kapan, dari berapa ke berapa.
- Waktu log berupa string lokal `YYYY-MM-DD HH:mm` tanpa timezone/ISO; ID `'log-' + Date.now()` bisa bentrok bila dua log dalam milidetik yang sama.
- `verifyCurrentItem` tidak mencatat `verifiedBy`/`verifiedAt`/qty yang diverifikasi; fungsi bisa dipanggil tanpa item berstatus Variant dan tanpa cek role.

**Rekomendasi:** audit log terstruktur (`old_qty`, `new_qty`, `unit`, `status_before`, `status_after`, `reason`, `user_id`, `created_at timestamptz default now()`, `id uuid`), append-only di server; simpan `counted_by/counted_at` dan `verified_by/verified_at` di item; wajibkan alasan/catatan untuk selisih; putuskan aturan re-count item terverifikasi (mis. butuh izin Supervisor dan tercatat di audit).

### P1-6. Filter area/sub-gudang menyimpan state lintas gudang & tidak konsisten
**Lokasi:** `index.html:703-715`, `1047-1083`, `478-487`, `640-645`

- `selectedSubWarehouse` dan `selectedAreas` adalah variabel global yang **tidak direset saat ganti user/gudang**. Login dari `PCL` (area `A-01`, sub `Sub A`) lalu ganti ke user `NGY`: filter tetap `Sub A`/`A-01` → daftar barang NGY kosong (terlihat seperti data hilang).
- `renderSetupAreaChips()` (`1057-1064`) menampilkan **semua area gudang** tanpa memfilter berdasarkan sub-gudang yang dipilih, sehingga kombinasi sub+area bisa menghasilkan daftar kosong.
- `getFilteredItems()` (`703-715`) hanya memfilter daftar barang & dropdown. Dashboard, daftar Variant, dan Export memakai **seluruh** item sesi — angka dashboard tidak cocok dengan yang terlihat di form (membingungkan).
- Pencarian hanya nama & area, tidak mencakup SKU/barcode/sub-gudang (padahal scanner mencari SKU).
- `renderItemDropdown` tidak di-refresh saat `searchInput` berubah (`211` hanya memanggil `renderItemList()`), jadi isi dropdown tidak sinkron dengan daftar.

**Rekomendasi:** reset filter saat ganti user/sesi; validasi `selectedAreas = selectedAreas.filter(a => wh.areas.includes(a))`; filter chips berdasarkan sub-gudang (`areasBySub`); putuskan apakah dashboard/export mengikuti filter (tampilkan label filter secara eksplisit); sertakan SKU/nama/lokasi di pencarian; panggil `renderAll()` atau update dropdown saat search.

### P1-7. Sesi tidak dibatasi per gudang & dapat saling menimpa antar gudang/user
**Lokasi:** `index.html:640-645`, `656-660`, `452-463`, `1254-1299`

- `sessionSelect` menampilkan **semua** key `appState.sessions` (PCL & NGY), dan `changeSession()` mengizinkan pindah ke sesi gudang lain. User PCL bisa mengedit/menghapus nilai item gudang NGY.
- `activeSessionId` disimpan di payload global; pindah sesi di satu perangkat mengubah sesi aktif semua perangkat saat sinkronisasi.
- Tidak ada status "sesi ditutup/dikunci"; sesi lama tetap bisa diedit; tidak ada konfirmasi saat membuat sesi baru (`createNewSessionForCurrentWarehouse` langsung membuat `-02`, `-03`).

**Rekomendasi:** `sessionSelect` hanya sesi milik gudang user; `activeSessionId` per-user (lokal); tambahkan status sesi (`OPEN`/`LOCKED`/`CLOSED`) dengan aturan server: hanya Admin/Supervisor yang bisa reopen, tercatat di audit. Beri konfirmasi saat membuat sesi baru.

### P1-8. Progress dashboard menghitung `Variant` sebagai selesai
**Lokasi:** `index.html:717-733`

```js
const done = total - pending; // Variant ikut dihitung selesai
```
`done` = semua item yang bukan `Belum SO`, sehingga barang `Variant` (masih perlu recheck/verifikasi) dihitung selesai. Progress bisa menunjukkan 100% padahal masih ada selisih belum diverifikasi. Label "Verified / Balance" juga menggabungkan dua makna berbeda: `Balance` = hitungan sama dengan sistem tapi belum diverifikasi checker; `Verified` = sudah diverifikasi.

**Rekomendasi:** definisikan KPI eksplisit: `Belum SO`, `Sudah dihitung`, `Selisih`, `Sudah diverifikasi`; progress utama = verified/total (atau tampilkan dua bar: progres hitung & progres verifikasi); jangan mencampur `Balance` dan `Verified` dalam satu angka. Pertimbangkan rename status: `Belum SO` → `Sudah Dihitung` → `Selisih` → `Terverifikasi` (hindari istilah "Variant" yang ambigu untuk pengguna).

### P1-9. Scanner barcode: kebocoran kamera & kompatibilitas browser
**Lokasi:** `index.html:1095-1148`

- `startBarcodeCamera()` tidak memanggil `stopBarcodeCamera()` terlebih dahulu. Menekan tombol dua kali membuat dua `MediaStream` dan dua `setInterval`; `barcodeStream` lama tertimpa sehingga `stopBarcodeCamera()` hanya mematikan stream/timer terakhir → **kamera tetap menyala** setelah modal ditutup (privasi + baterai).
- `setInterval(async () => detector.detect(...), 500)` tanpa penjagaan reentrancy — panggilan deteksi bisa tumpang tindih; error ditelan `catch(e){}`.
- `BarcodeDetector` tidak tersedia di banyak browser (Safari/iOS, Firefox); fallback hanya toast "ketik manual", padahal ini "Mobile App".
- `submitManualBarcode()` (`1137-1148`) mencocokkan `sku` persis **atau** nama `includes(q)`; mengetik kode pendek seperti `"1"` bisa membuka barang yang salah. Tidak ada penanganan multi-kandidat.
- `video` tidak di-set `muted`/`playsinline` (`playsinline` ada, `muted` tidak) — autoplay di iOS lebih andal dengan `muted`; `srcObject` tidak di-null-kan saat stop.

**Rekomendasi:** panggil `stopBarcodeCamera()` di awal `startBarcodeCamera()`; set flag `isDetecting` atau gunakan `requestAnimationFrame` + `await`; set `video.muted = true`; set `video.srcObject = null` saat stop; gunakan library lintas-browser (mis. `@zxing/browser` / html5-qrcode) atau minimal sediakan input manual yang jelas. Untuk pencarian: prioritas exact SKU → exact name → prefix → includes, dan tampilkan pilihan bila >1 kandidat. Tambahkan `visibilitychange` untuk mematikan kamera saat app di-background.

### P1-10. Export CSV: formula injection, tanpa BOM, revoke terlalu cepat, tidak lengkap
**Lokasi:** `index.html:1204-1221`

- **CSV injection**: nilai sel yang dimulai `=`, `+`, `-`, `@` (mis. catatan `=HYPERLINK(...)`) akan dieksekusi Excel saat file dibuka. Prefix dengan `'` atau sanitasi.
- Tidak ada BOM `\uFEFF` → karakter non-ASCII bisa rusak di Excel Windows.
- `URL.revokeObjectURL(url)` langsung setelah `a.click()`; di Safari/iOS unduhan bisa gagal. Juga `a` tidak di-append ke DOM (Firefox lama).
- Tidak ada kolom **Selisih** (`physQty - sysQty`), waktu hitung/verifikasi, user penghitung/verifier, atau info gudang; hanya ekspor sesi aktif (bukan sesi terpilih di dashboard).
- SheetJS (`xlsx.full.min.js`) dimuat (`index.html:16`) tetapi **tidak pernah digunakan** — tab admin "Data Stock (.xlsx)" tidak punya fitur upload; versi 0.18.5 juga sudah usang dan memiliki advisory keamanan (prototype pollution/ReDoS); `lucide@latest` tidak di-pin.

**Rekomendasi:** sanitasi sel formula, tambahkan BOM, `document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);`. Tambahkan kolom selisih + audit kolom. Hapus SheetJS jika tidak dipakai, atau implementasikan import/export `.xlsx` dengan versi terbaru (≥0.20.x) dan pin versi + SRI/self-host.

### P1-11. Item manual: duplikasi, ID/SKU rawan bentrok, sub-gudang liar
**Lokasi:** `index.html:1160-1187`

- Tidak ada cek duplikat nama; ID `'m-' + Date.now()` dan SKU `'MANUAL-' + Date.now().toString().slice(-4)` dapat bentrok bila dibuat cepat/bersamaan (4 digit terakhir timestamp berulang tiap 10 detik!).
- `subWarehouse: selectedSubWarehouse === 'ALL' ? 'Temuan' : selectedSubWarehouse` membuat sub-gudang `'Temuan'` yang tidak terdaftar di master gudang; filter sub-gudang jadi tidak konsisten.
- Area bebas teks, tidak divalidasi terhadap daftar area; `sysQty: 0`, `physQty: null` → item baru harus dihitung ulang (masuk akal, tapi perlu penanda "temuan" yang jelas).
- Tidak ada edit/hapus/void item temuan; jika salah ketik, data buruk menetap.

**Rekomendasi:** gunakan `crypto.randomUUID()`; cegah duplikat (nama+area) dengan konfirmasi; masukkan temuan ke sub-gudang terpilih atau tandai flag `isFoundItem: true` tanpa membuat sub-gudang baru; sediakan edit/void dengan audit log (bukan hapus fisik).

---

## 4. Temuan Menengah (P2 — UX, performa, maintainability)

### P2-1. Performa: render ulang seluruh DOM & payload di setiap perubahan
- `renderAll()` memanggil `renderHeader`, `renderDashboard`, `renderItemDropdown`, `renderItemList`, `renderVariantList`, lalu `lucide.createIcons()` (scan seluruh DOM) di setiap simpan/pencarian/perubahan permission.
- Tidak ada pagination/virtualisasi/debounce pencarian; untuk ribuan item, `innerHTML` besar + `createIcons` berulang akan terasa lag di HP kelas menengah.
- `renderHeader()` menulis ulang `<select id="sessionSelect">` setiap render; fokus/posisi scroll area bisa terganggu saat update realtime.
- `renderItemList` memakai inline `onclick` untuk setiap item → tidak scalable dan menghalangi CSP.
- **Saran:** pecah render per bagian, update hanya bagian yang berubah (targeted DOM update), event delegation di container, debounce `searchInput` (~200–300ms), virtual list/pagination (mis. 50 item per halaman), panggil `lucide.createIcons({ nodes: [...] })` terbatas pada subtree yang berubah.

### P2-2. Sinkronisasi realtime menimpa UI yang sedang dipakai
- `applyCloudState()` mengganti seluruh `appState` lalu `renderAll()`. Jika user sedang membuka `countModal`/`addManualModal`, `activeCountItemId` bisa menunjuk item yang sudah berubah/terhapus di state baru; nilai input modal tetap tampilan lama, dan `saveCount` menulis ke state baru — berpotensi menimpa perubahan orang lain tanpa konfirmasi.
- `applyCloudState` juga me-remap `currentUser` berdasarkan id; jika user dihapus dari payload, fallback ke `users[0]` (Admin!) — eskalasi hak akses tak terduga.
- `isApplyingRemote` mengabaikan push selama apply, tetapi tidak ada mekanisme merge untuk update lokal yang belum terkirim saat realtime datang.
- **Saran:** setelah normalisasi, terapkan update per item dan jangan menutup modal aktif; pertahankan `currentUser` lokal (validasi terhadap daftar user; jika tidak ada → logout paksa, jangan fallback Admin); tampilkan notifikasi "data diperbarui" bila item yang sedang dikerjakan berubah.

### P2-3. Tidak ada penanganan error/edge state & validasi skema
- `renderHeader` (`appState.warehouses.find`) dan `openAreaSetupModal` (`wh.code`) akan crash jika `warehouses` kosong/null dari cloud; `getPerms` bisa undefined bila `rolePermissions` rusak; `toggleRolePerm` bisa TypeError bila role/menu tidak ada.
- Tidak ada error boundary/`window.onerror`/toast untuk kegagalan render.
- **Saran:** normalisasi state dengan default aman (`Array.isArray` dsb.), validasi payload masuk, tangkap error render, dan tampilkan layar "Data tidak valid — hubungi admin" alih-alih blank/crash.

### P2-4. Aksesibilitas & UX mobile
- `index.html:5`: `maximum-scale=1.0, user-scalable=no` mematikan pinch-zoom → masalah aksesibilitas (WCAG); hapus.
- Modal tidak memiliki `role="dialog"`, `aria-modal`, focus trap, atau tombol tutup via `Escape`/klik backdrop; fokus tidak dipindah ke input utama saat modal dibuka (tidak ada `autofocus`/`.focus()` pada `countPhysicalInput`), sehingga user harus tap manual setiap kali.
- Form bukan `<form>`; tombol Enter di input PIN / qty tidak men-submit; `newPinInput`/`confirmPinInput` tidak punya `inputmode="numeric"`.
- `toastBox` `whitespace-nowrap` dapat overflow di layar sempit untuk pesan panjang.
- Tombol ikon header memiliki `title` tetapi tanpa `aria-label`; label input kebanyakan hanya placeholder.
- Navigasi bawah: `nav-VARIANT` dan `mview-VARIANT` disembunyikan dengan class `hidden` tetapi grid tetap 3/5 kolom → layout bergeser untuk Counter. Active state nav tidak konsisten (`setMobileFilter` menghitung `active` saat `currentView` belum `FORM_SO`, lalu `switchMobileView` tidak memperbarui class nav; `nav-VARIANT` tidak pernah di-highlight).
- Pilihan dropdown barang tetap menampilkan item terakhir setelah modal ditutup; memilih item yang sama tidak memicu `onchange` lagi → user merasa tombol tidak bekerja. Reset `select.value = ''` setelah membuka modal.
- **Saran:** terapkan perbaikan di atas; tambahkan `enterkeyhint`, auto-focus input, inline validation error di modal (bukan hanya toast), dan tangani tombol Back/Escape.

### P2-5. Kesiapan offline/PWA & ketergantungan CDN
- Aplikasi bergantung pada CDN eksternal: Tailwind Play CDN (`cdn.tailwindcss.com` — resmi ditandai *not for production*), `unpkg.com/lucide@latest` (tanpa pin versi), `cdn.jsdelivr.net` SheetJS, Google Fonts, dan `esm.sh` untuk Supabase.
- Di gudang dengan sinyal lemah, CSS/JS bisa gagal dimuat → tampilan rusak atau modul sync tidak jalan. Tidak ada service worker, manifest, `theme-color`, atau ikon aplikasi (tidak bisa di-install sebagai PWA).
- Tidak ada SRI (`integrity`) pada script CDN; `lucide@latest` bisa berubah sewaktu-waktu (risiko breaking/supply-chain).
- **Saran:** build Tailwind menjadi CSS statis (Tailwind CLI) dan self-host aset; pin versi semua library (`lucide@0.x.y`) atau self-host; tambahkan SRI/CSP; tambahkan manifest + service worker untuk app shell offline (terutama karena ada mode lokal/offline); jadikan `@supabase/supabase-js` buat lokal atau vendor agar tidak bergantung `esm.sh`.

### P2-6. Kode & arsitektur
- Satu file 1.325 baris; tidak ada pemisahan CSS/JS/modul, tidak ada `README`, skema SQL Supabase/migrasi, `.env.example`, test, lint, CI, atau dokumentasi alur.
- State global mutable (`appState`, `currentUser`, `selectedAreas`, ...) diubah dari mana saja; banyak magic string status/role/permission; `let appState = structuredClone(DEFAULT_STATE)` dan `structuredClone` di migrasi bisa gagal di WebView lama (Chrome < 98) → sediakan fallback `JSON.parse(JSON.stringify(...))`.
- Bug kecil: `setMobileFilter` active state; `notifyCloudChange` tidak debounce; `addAuditLog` ID bisa kolisi; `getActiveSession` membuat sesi baru saat id tidak ada tetapi tidak persist sampai ada perubahan; `createNewSession...` penamaan `-02` bisa ambigu; `exportCSV` nama file memakai session id tanpa sanitasi.
- **Saran:** pecah menjadi modul (`src/store.js`, `src/supabase.js`, `src/ui/*.js`, `src/utils/html.js`, `src/constants.js`), atau migrasi bertahap ke Vite + TypeScript (opsional framework ringan). Tambahkan Vitest untuk `migrateLegacyPayload`, filter, saveCount/konversi; Playwright untuk flow login → pilih area → hitung → verifikasi → export. Tambahkan `schema.sql`/migrasi + README cara deploy & setup Supabase.

---

## 5. Rekomendasi Arsitektur Target (Supabase)

Ganti satu baris JSON dengan tabel ternormalisasi. Contoh minimal:

```sql
-- Profiles terhubung ke auth.users; role & gudang disimpan di sini
create table profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  name text not null,
  role text not null check (role in ('ADMIN','SUPERVISOR','CHECKER','COUNTER')),
  warehouse_id uuid not null references warehouses(id),
  must_change_pin boolean default true,
  pin_hash text, -- bcrypt/pgcrypto, TIDAK pernah dikirim ke klien
  created_at timestamptz default now()
);

create table warehouses (
  id uuid primary key default gen_random_uuid(),
  code text unique not null,
  name text not null
);
create table sub_warehouses (
  id uuid primary key default gen_random_uuid(),
  warehouse_id uuid not null references warehouses(id) on delete cascade,
  name text not null
);
create table areas (
  id uuid primary key default gen_random_uuid(),
  sub_warehouse_id uuid not null references sub_warehouses(id) on delete cascade,
  code text not null
);

create table sessions (
  id uuid primary key default gen_random_uuid(),
  warehouse_id uuid not null references warehouses(id),
  code text unique not null,              -- PCL-2026-12-19
  status text not null default 'OPEN' check (status in ('OPEN','LOCKED','CLOSED')),
  created_by uuid references profiles(id),
  created_at timestamptz default now(),
  closed_by uuid references profiles(id),
  closed_at timestamptz
);

create table items (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references sessions(id) on delete cascade,
  sku text not null,
  barcode text,
  name text not null,
  sub_warehouse_id uuid references sub_warehouses(id),
  area_id uuid references areas(id),
  base_unit text not null,                -- satuan dasar, mis. Pcs
  sys_qty numeric not null check (sys_qty >= 0),
  phys_qty numeric check (phys_qty >= 0), -- dalam base_unit
  status text not null default 'PENDING'
    check (status in ('PENDING','COUNTED','VARIANCE','VERIFIED')),
  counted_by uuid references profiles(id),
  counted_at timestamptz,
  verified_by uuid references profiles(id),
  verified_at timestamptz,
  note text,
  version int not null default 1,         -- optimistic locking
  unique (session_id, sku)
);

create table item_units (                  -- konversi satuan
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references items(id) on delete cascade,
  unit text not null,
  factor_to_base numeric not null check (factor_to_base > 0),
  unique (item_id, unit)
);

create table audit_logs (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references sessions(id) on delete cascade,
  item_id uuid references items(id) on delete set null,
  user_id uuid not null references profiles(id),
  action text not null,
  old_qty numeric,
  new_qty numeric,
  unit text,
  status_before text,
  status_after text,
  detail text,
  created_at timestamptz not null default now()
);
```

RLS & RPC prinsipnya:
- `alter table ... enable row level security;` untuk semua tabel; tidak ada policy tulis untuk `anon`.
- Policy `select` dibatasi `warehouse_id = (select warehouse_id from profiles where id = auth.uid())` (atau sesi yang di-assign).
- Counter hanya boleh memanggil RPC `submit_count(p_item_id uuid, p_qty numeric, p_unit text, p_note text)` yang:
  - memeriksa sesi `OPEN`, user berhak atas gudang tsb,
  - mengonversi ke `base_unit`, menghitung status tanpa mengekspos `sys_qty` ke Counter,
  - menulis `audit_logs` secara atomik,
  - memakai `version` untuk optimistic locking.
- Verifikasi via RPC `verify_item(p_item_id uuid, p_decision text, p_reason text)` hanya untuk role Checker/Supervisor/Admin; catat `verified_by/verified_at` + audit.
- Export dilakukan dari query terfilter role (Counter tanpa `sys_qty`).

Catatan: solusi Supabase Auth dengan PIN bisa memakai email internal + PIN sebagai password, atau tetap login PIN via RPC dengan session/token buatan server (Edge Function) + rate limiting; jangan pernah memverifikasi PIN hanya di klien.

---

## 6. Rencana Perbaikan (Roadmap Prioritas)

### Sprint 0 — Darurat (sebelum data nyata dimasukkan)
1. **P0-1/P0-2/P0-6:** login gate, hapus fallback Admin, keluarkan PIN dari payload, hash PIN/RPC + rate-limit, aktifkan RLS di Supabase, verifikasi permission di server.
2. **P0-3:** escape semua output / ganti ke DOM API + `addEventListener`, validasi `driveUrl`, tambah CSP.
3. **P1-3:** blokir kebocoran `sysQty` ke Counter (export & status simpan).
4. **P1-1:** nonaktifkan dropdown unit sampai konversi benar-benar diimplementasikan (atau implementasikan sekarang).
5. **P1-2:** validasi angka ketat (`Number.isFinite`, `>= 0`, aturan desimal).

### Sprint 1 — Integritas data & keandalan
6. **P0-4:** normalisasi skema + migrasi data dari `so_state`; update per item/RPC atomik; `activeSessionId` per user.
7. **P0-5:** IndexedDB/localStorage + outbox + retry/backoff + indikator pending + `online/offline`; loading gate; `.maybeSingle()` + assignment `pushCloudState` segera.
8. **P1-4/P1-5:** bootstrap tunggal, seed aman tanpa demo, validasi payload, audit log old/new + timestamp timezone, aturan re-count item verified, sesi lock/close.
9. **P1-6/P1-7/P1-8:** reset/validasi filter lintas gudang, area per sub-gudang, batasi sesi per gudang, KPI dashboard yang benar.

### Sprint 2 — UX, performa, kualitas
10. **P1-9:** scanner aman (stop sebelum start, anti-reentrancy, library lintas browser, pencarian exact-first).
11. **P1-10/P1-11:** export aman (formula injection/BOM/revoke), kolom selisih, hapus/implementasikan SheetJS, item manual dengan UUID & anti-duplikat.
12. **P2-1/P2-2:** targeted rendering, debounce, event delegation, pagination/virtual list, realtime per item tanpa menutup modal.
13. **P2-4/P2-5:** aksesibilitas modal/form, hapus `user-scalable=no`, build Tailwind statis, pin/self-host library, PWA manifest + service worker.
14. **P2-6:** pecah modul, tambah README + skema SQL/migrasi + test + lint + CI.

---

## 7. Checklist Verifikasi di Supabase Dashboard (wajib dicek manual)
- [ ] RLS aktif pada tabel `so_state`? Siapa yang boleh `SELECT`/`INSERT`/`UPDATE`?
- [ ] Apakah `anon` bisa membaca/menulis `so_state` dengan key di `config.js`? (Uji dengan curl/PostgREST dari akun lain.)
- [ ] Apakah payload `so_state` saat ini berisi PIN plaintext? → rotasi semua PIN setelah perbaikan.
- [ ] Apakah `so_state` punya data demo (`Admin Utama`, `Kartu HVS`, dll.) yang terlanjur tersimpan? → bersihkan sebelum go-live.
- [ ] Realtime publication untuk `so_state` — apakah mengirim payload penuh ke semua subscriber?
- [ ] Backup / point-in-time recovery Supabase aktif?
- [ ] HTTPS di hosting (Vercel) + header CSP/HSTS/X-Frame-Options; kamera hanya berjalan di HTTPS/localhost.

---

## 8. Catatan Penutup

Fondasi UI dan alur domain aplikasi ini bagus untuk prototipe cepat, dan beberapa keputusan (sesi per tanggal, role checker/counter, audit log, migrasi payload) sudah tepat arah. Namun arsitektur "satu baris JSON publik + PIN plaintext + otorisasi di klien + tanpa penyimpanan lokal" membuat aplikasi **tidak aman dan tidak andal untuk data stock opname nyata**. Perbaikan P0 sebaiknya dikerjakan sebelum satu pun data opname produksi dimasukkan; setelahnya, normalisasi data dan local-first sync akan menyelesaikan sebagian besar risiko kehilangan data.

*Review ini bersifat statis berdasarkan kode di branch `arena/f1b50ab6-stock-opname`; skema dan kebijakan Supabase perlu diverifikasi langsung di dashboard proyek.*
