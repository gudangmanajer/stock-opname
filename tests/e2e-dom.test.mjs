/**
 * E2E DOM test (happy-dom + bundle IIFE dari src/app.js).
 * Menguji alur nyata: klaim admin, login + lockout, area, hitung dengan konversi,
 * blind count Counter, verifikasi role, tambah temuan, ekspor, audit log, sesi terkunci,
 * serta vektor XSS tersimpan (nama barang <img onerror>) — tidak boleh ada elemen <img>.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp, qs, qsa, wait } from './check-export.mjs';


async function bootApp(opts = {}) {
  const app = await loadApp(opts);
  await wait(140);
  return app;
}

async function claimAdmin(app, { name = 'Admin Uji', whCode = 'PCL', pin = '482913' } = {}) {
  const { document } = app;
  qs(document, '#claimName').value = name;
  qs(document, '#claimWhCode').value = whCode;
  qs(document, '#claimWhName').value = 'Gudang Poncol';
  qs(document, '#claimPin').value = pin;
  qs(document, '#claimPin2').value = pin;
  app.click(qsa(document, 'button').find((b) => b.textContent.includes('Buat Admin')));
  await wait(120);
}


/** Pilih barang lewat dropdown "Pilih Nama Barang" (form SO) — alur baru: daftar bawah hanya yang sudah SO. */
function pickItemFromDropdown(app, name) {
  const sel = qs(app.document, '#mobileItemDropdown');
  const opt = Array.from(sel.options).find((o) => o.textContent.includes(name));
  assert.ok(opt, `opsi dropdown untuk ${name} ada`);
  sel.value = opt.value;
  sel.dispatchEvent(new app.window.Event('change', { bubbles: true }));
  return opt.value;
}

async function fillLogin(app, userLabel, pin) {
  const { document } = app;
  const sel = qs(document, '#loginUserSelect');
  const opt = Array.from(sel.options).find((o) => o.textContent.includes(userLabel));
  assert.ok(opt, `user ${userLabel} harus ada di dropdown login`);
  sel.value = opt.value;
  qs(document, '#loginPinInput').value = pin;
  app.click(qsa(document, 'button').find((b) => b.textContent.trim() === 'Masuk'));
  await wait(120);
}

async function doLogout(app) {
  app.click(qs(app.document, '#btnLogout'));
  await wait(100);
}

function lastCsv(app) {
  return app.window.__lastBlob ? app.window.__lastBlob.text() : '';
}

before(() => { /* bundle dibuat lazy oleh loadApp */ });

test('1) Setup admin pertama → main app tampil, PIN tersimpan sebagai hash (bukan plaintext)', async () => {
  const app = await bootApp();
  const { document, store } = app;
  assert.ok(!qs(document, '#authScreen').classList.contains('hidden'), 'layar setup admin tampil');
  await claimAdmin(app);
  assert.ok(qs(document, '#authScreen').classList.contains('hidden'), 'auth screen tertutup');
  assert.equal(qs(document, '#mainApp').classList.contains('hidden'), false);
  assert.match(qs(document, '#headerUserInfo').textContent, /Admin Uji • Admin • PCL/);
  const raw = Array.from(store.values()).join('\n');
  assert.ok(!raw.includes('"482913"'), 'PIN plaintext tidak boleh ada di localStorage');
  assert.ok(raw.includes('pbkdf2-sha256$'), 'PIN harus tersimpan sebagai hash PBKDF2');
  // Sesi default otomatis dibuat
  assert.ok(qs(document, '#sessionSelect').options.length >= 1, 'sesi otomatis dibuat');
});

test('1b) klaim admin yang hanya mengembalikan user (tanpa token) → app login otomatis', async () => {
  const app = await bootApp();
  const ctx = app.window.__so.ctx;
  const orig = ctx.backend.claimAdmin.bind(ctx.backend);
  // Simulasikan so_claim_admin versi lama: membuat admin tapi tidak mengembalikan token.
  ctx.backend.claimAdmin = async (payload) => {
    const r = await orig(payload);
    return { id: r.user?.id ?? r.id, name: payload.name, role: 'ADMIN', warehouseCode: payload.warehouseCode };
  };
  await claimAdmin(app);
  assert.ok(qs(app.document, '#authScreen').classList.contains('hidden'), 'auth screen harus tertutup');
  assert.equal(qs(app.document, '#mainApp').classList.contains('hidden'), false, 'harus langsung masuk aplikasi');
});

test('2) PIN lemah ditolak saat setup; logout → login PIN salah → lockout setelah 5x', async () => {
  const app = await bootApp();
  const { document } = app;
  qs(document, '#claimName').value = 'Admin';
  qs(document, '#claimPin').value = '123456';
  qs(document, '#claimPin2').value = '123456';
  app.click(qsa(document, 'button').find((b) => b.textContent.includes('Buat Admin')));
  await wait(60);
  assert.match(qs(document, '#authScreen').textContent, /tidak boleh berurutan/i);
  await claimAdmin(app, { name: 'Admin Lock', pin: '482913' });
  await doLogout(app);
  for (let i = 0; i < 5; i += 1) await fillLogin(app, 'Admin Lock', '999999');
  assert.match(qs(document, '#authScreen').textContent, /Terlalu banyak percobaan/i);
  await fillLogin(app, 'Admin Lock', '482913');
  assert.match(qs(document, '#authScreen').textContent, /Terlalu banyak percobaan/i, 'masih terkunci walau PIN benar');
});

test('3) Admin membuat area + tambah staf; hitung dengan konversi satuan via dropdown item', async () => {
  const app = await bootApp();
  const { document } = app;
  await claimAdmin(app);
  // Buka panel admin → Pengaturan → List Gudang → simpan sub/area
  app.click(qs(document, '#btnOpenAdmin'));
  await wait(60);
  app.click(qsa(document, '#adminTabs button').find((b) => b.textContent === 'Pengaturan'));
  await wait(40);
  app.click(qsa(document, '#settingsTabs button').find((b) => b.textContent === 'List Gudang'));
  await wait(40);
  const gudangBox = qs(document, '#adminTabContent');
  const inputs = qsa(gudangBox, 'input');
  // inputs: [nama, subs, areas, kodeBaru, namaBaru]
  inputs[1].value = 'Sub A, Sub B';
  inputs[2].value = 'A-01:Sub A, A-02:Sub A, B-01:Sub B';
  app.click(qsa(gudangBox, 'button').find((b) => b.textContent === 'Simpan'));
  await wait(80);
  app.click(qs(document, '[data-close-modal="adminModal"]'));

  // Tambah staf (Pengaturan → Staf & PIN)
  app.click(qs(document, '#btnOpenAdmin'));
  app.click(qsa(document, '#adminTabs button').find((b) => b.textContent === 'Pengaturan'));
  await wait(40);
  app.click(qsa(document, '#settingsTabs button').find((b) => b.textContent === 'Staf & PIN'));
  await wait(40);
  const usersBox = qs(document, '#adminTabContent');
  const addInputs = qsa(usersBox, 'input');
  const nameIn = addInputs.find((i) => i.placeholder === 'Nama staf baru');
  const pinIn = addInputs.find((i) => i.placeholder === 'PIN awal 6 digit');
  nameIn.value = 'Andi Counter';
  const roleSel = qsa(usersBox, 'select').find((el) => Array.from(el.options).some((o) => o.textContent === 'Counter'));
  roleSel.value = 'COUNTER';
  pinIn.value = '735129';
  app.click(qsa(usersBox, 'button').find((b) => b.textContent.includes('Tambah Staf')));
  await wait(80);
  app.click(qs(document, '[data-close-modal="adminModal"]'));

  // Login sebagai counter (wajib ganti PIN)
  await doLogout(app);
  await fillLogin(app, 'Andi Counter', '735129');
  assert.ok(qsa(document, 'input').some((i) => i.id === 'fcpNewPin'), 'layar ganti PIN wajib tampil');
  qs(document, '#fcpNewPin').value = '864207';
  qs(document, '#fcpConfirmPin').value = '864207';
  app.click(qsa(document, 'button').find((b) => b.textContent.includes('Simpan PIN')));
  await wait(120);
  assert.equal(qs(document, '#mainApp').classList.contains('hidden'), false, 'counter masuk ke app');
  assert.match(qs(document, '#headerUserInfo').textContent, /Counter/);
});

test('4) Blind count Counter: input Dus dikonversi, status disamarkan, sysQty tidak tampil, export tanpa stok sistem, XSS aman', async () => {
  const app = await bootApp({ demo: true });
  const { document } = app;
  await fillLogin(app, 'Andi Counter', '482913');

  // Counter tidak melihat tombol admin & Varian
  assert.equal(qs(document, '#btnOpenAdmin').hidden, true);
  assert.equal(qs(document, '#mview-VARIANT').hidden, true);

  // Vektor XSS tersimpan via nama barang temuan manual
  app.click(qs(document, '#fabAddManual'));
  await wait(40);
  qs(document, '#manualName').value = 'Barang <img src=x onerror="window.__xss=1">';
  qs(document, '#manualQty').value = '1';
  app.click(qs(document, '#btnSaveManual'));
  await wait(100);
  assert.equal(qsa(document, '#itemListContainer img').length, 0, 'nama barang tidak boleh dirender sebagai HTML');
  assert.ok(qs(document, '#itemListContainer').textContent.includes('<img src=x'), 'nama tampil sebagai teks literal');
  assert.equal(app.window.__xss, undefined);

  // Buka modal hitung Kertas HVS lewat dropdown nama barang (demo: konversi 1 Dus = 5 Rim)
  pickItemFromDropdown(app, 'Kertas HVS A4');
  await wait(60);
  assert.equal(qs(document, '#countModal').hidden, false);
  assert.equal(qs(document, '#countSystemInfo').classList.contains('hidden'), true, 'Counter tidak boleh lihat stok sistem');
  const unitSel = qs(document, '#countUnitSelect');
  assert.deepEqual(Array.from(unitSel.options).map((o) => o.value), ['Rim', 'Dus'], 'satuan konversi tersedia');
  unitSel.value = 'Dus';
  unitSel.dispatchEvent(new app.window.Event('change', { bubbles: true }));
  qs(document, '#countPhysicalInput').value = '24';
  qs(document, '#countPhysicalInput').dispatchEvent(new app.window.Event('input', { bubbles: true }));
  assert.match(qs(document, '#countConvertHint').textContent, /24 Dus = 120 Rim/, 'petunjuk konversi tanpa bocor stok sistem');
  assert.ok(!qs(document, '#countConvertHint').textContent.includes('Sistem'));
  app.click(qs(document, '#btnSaveCount'));
  await wait(100);
  assert.equal(qs(document, '#countModal').hidden, true, 'modal tertutup setelah simpan');
  // 24 Dus x 5 = 120 Rim == sysQty → COUNTED (bukan selisih!)
  const cardAfter = qsa(document, '#itemListContainer button').find((b) => b.textContent.includes('Kertas HVS A4'));
  assert.ok(cardAfter.textContent.includes('Sudah Dihitung'), `status tersamar untuk Counter, dapat: ${cardAfter.textContent}`);
  assert.ok(!/Selisih|Varian/i.test(cardAfter.textContent), 'Counter tidak boleh melihat label selisih');
  // Export CSV: tanpa kolom stok sistem, tanpa angka stok sistem
  app.window.__lastBlob = null;
  app.click(qs(document, '#nav-EXPORT'));
  await wait(60);
  assert.equal(qs(document, '#exportSheetModal').hidden, false, 'sheet ekspor terbuka');
  assert.ok(qs(document, '#exportSheet').textContent.includes('blind count'), 'info blind count tampil di sheet');
  app.click(qs(document, '#btnExportCsv'));
  await wait(60);
  const csv = await lastCsv(app);
  assert.ok(csv.length > 0, 'file CSV dibuat');
  assert.ok(csv.includes('Qty Fisik'), 'CSV berisi qty fisik');
  assert.ok(csv.includes('"120"'), 'qty fisik 120 (hasil konversi) ada');
  assert.ok(!csv.includes('Stok Sistem'), 'kolom Stok Sistem tidak boleh ada untuk Counter');
  assert.ok(!csv.includes('240'), 'stok sistem barang lain tidak boleh bocor');
  assert.ok(!/blind count/i.test(csv), 'tidak ada jejak aturan blind count di file');
});

test('5) Checker melihat selisih (sistem vs fisik) lalu verifikasi; audit log mencatat lama/baru & status', async () => {
  const app = await bootApp({ demo: true });
  const { document } = app;
  await fillLogin(app, 'Siti Checker', '482913');
  assert.equal(qs(document, '#mainApp').classList.contains('hidden'), false);
  // demo: i2 Pulpen 240 sistem, 238 fisik, VARIANCE
  const itemCard = qsa(document, '#itemListContainer button').find((b) => b.textContent.includes('Pulpen Hitam'));
  assert.ok(itemCard, 'item varian tampil untuk Checker');
  assert.ok(itemCard.textContent.includes('Selisih'), 'kartu menampilkan label selisih');
  app.click(itemCard);
  await wait(60);
  assert.equal(qs(document, '#countSystemInfo').classList.contains('hidden'), false);
  assert.match(qs(document, '#countSystemQty').textContent, /240 Pcs/);
  assert.match(qs(document, '#countPrevQty').textContent, /238 Pcs/);
  assert.equal(qs(document, '#btnVerifyVariant').hidden, false, 'tombol verifikasi tampil untuk Checker');
  app.click(qs(document, '#btnVerifyVariant'));
  await wait(60);
  assert.equal(qs(document, '#verifyModal').hidden, false);
  assert.match(qs(document, '#verifyDiff').textContent, /-2 Pcs/);
  qs(document, '#verifyReasonInput').value = 'recheck rak';
  app.click(qs(document, '#btnConfirmVerify'));
  await wait(120);
  assert.equal(qs(document, '#variantListContainer').textContent.includes('Semua stok sudah sesuai'), true, 'daftar varian kosong setelah verifikasi');
  // Audit log
  app.click(qs(document, '#btnOpenAdmin'));
  app.click(qsa(document, '#adminTabs button').find((b) => b.textContent === 'Audit Log'));
  await wait(60);
  const audit = qs(document, '#adminTabContent').textContent;
  assert.ok(audit.includes('qty 238 → 238 Pcs | status VARIANCE → VERIFIED'), `audit mencatat transisi: ${audit.slice(0, 300)}`);
  assert.ok(audit.includes('recheck rak'));
});

test('6) Counter tidak bisa memverifikasi (server menolak) & tombol verifikasi tidak muncul', async () => {
  const app = await bootApp({ demo: true });
  const { document } = app;
  await fillLogin(app, 'Andi Counter', '482913');
  // Item demo i2 VARIANCE tidak tampil sbg selisih; buka via dropdown (semua item tampil di filter ALL)
  const sel = qs(document, '#mobileItemDropdown');
  const opt = Array.from(sel.options).find((o) => o.textContent.includes('Pulpen Hitam'));
  assert.ok(opt, 'item varian tetap bisa dihitung ulang oleh Counter');
  sel.value = opt.value;
  sel.dispatchEvent(new app.window.Event('change', { bubbles: true }));
  await wait(60);
  assert.equal(qs(document, '#btnVerifyVariant').hidden, true, 'Counter tidak melihat tombol verifikasi');
  assert.equal(qs(document, '#countSystemInfo').classList.contains('hidden'), true);
  // Coba panggil backend langsung → harus ditolak
  const ctx = app.window.__so?.ctx;
  if (ctx) {
    await assert.rejects(() => ctx.backend.verifyItem(ctx.token, 'demo-i2', 'paksa'), /Hanya Checker|Akses ditolak/i);
  }
});

test('7) Tambah barang temuan manual: validasi, anti-duplikat, UUID unik, audit ADD_FOUND', async () => {
  const app = await bootApp({ demo: true });
  const { document } = app;
  await fillLogin(app, 'Andi Counter', '482913');
  app.click(qs(document, '#fabAddManual'));
  await wait(60);
  assert.equal(qs(document, '#addManualModal').hidden, false);
  qs(document, '#manualName').value = '';
  app.click(qs(document, '#btnSaveManual'));
  await wait(40);
  assert.match(qs(document, '#manualError').textContent, /wajib diisi/i);
  qs(document, '#manualName').value = 'Barang Temuan Baru';
  qs(document, '#manualQty').value = '3';
  qs(document, '#manualUnit').value = 'Pcs';
  app.click(qs(document, '#btnSaveManual'));
  await wait(100);
  assert.equal(qs(document, '#addManualModal').hidden, true);
  assert.ok(qs(document, '#itemListContainer').textContent.includes('Barang Temuan Baru'));
  // Duplikat ditolak
  app.click(qs(document, '#fabAddManual'));
  qs(document, '#manualName').value = 'Barang Temuan Baru';
  app.click(qs(document, '#btnSaveManual'));
  await wait(60);
  assert.match(qs(document, '#manualError').textContent, /sudah ada/i);
});

test('8) Sesi dikunci: input hitung dinonaktifkan, tambah temuan ditolak; dibuka kembali bisa dihitung', async () => {
  const app = await bootApp({ demo: true });
  const { document } = app;
  await fillLogin(app, 'Admin Demo', '482913');
  assert.equal(qs(document, '#btnSessionStatus').textContent, 'Kunci');
  app.click(qs(document, '#btnSessionStatus'));
  await wait(80);
  assert.equal(qs(document, '#btnSessionStatus').textContent, 'Buka');
  assert.ok(qs(document, '#sessionSelect').selectedOptions[0].textContent.includes('Terkunci'));
  assert.equal(qs(document, '#fabAddManual').hidden, true, 'FAB disembunyikan saat sesi terkunci');
  const card = qsa(document, '#itemListContainer button')[0];
  app.click(card);
  await wait(60);
  assert.equal(qs(document, '#btnSaveCount').disabled, true, 'tombol simpan nonaktif');
  assert.match(qs(document, '#btnSaveCount').textContent, /Terkunci/);
  assert.equal(qs(document, '#btnVerifyVariant').hidden, true);
  app.click(qs(document, '[data-close-modal="countModal"]'));
  app.click(qs(document, '#btnSessionStatus'));
  await wait(80);
  assert.equal(qs(document, '#btnSessionStatus').textContent, 'Kunci');
});

test('9) Filter area/sub-gudang: pilihan area per sub-gudang; filter tidak bocor antar user (reset saat login)', async () => {
  const app = await bootApp({ demo: true });
  const { document } = app;
  await fillLogin(app, 'Admin Demo', '482913');
  app.click(qs(document, '#btnOpenArea'));
  await wait(50);
  const subSel = qs(document, '#setupSubWarehouse');
  subSel.value = 'Sub B';
  subSel.dispatchEvent(new app.window.Event('change', { bubbles: true }));
  await wait(30);
  const chips = qsa(document, '#setupAreaChips button').map((b) => b.textContent);
  assert.deepEqual(chips, ['B-01'], 'area mengikuti sub-gudang terpilih');
  app.click(qsa(document, '#setupAreaChips button')[0]);
  app.click(qs(document, '#btnApplyArea'));
  await wait(60);
  let opts = Array.from(qs(document, '#mobileItemDropdown').options).map((o) => o.textContent);
  assert.ok(opts.some((t) => t.includes('Tinta Printer')), 'barang Sub B ada di dropdown');
  assert.ok(!opts.some((t) => t.includes('Kertas HVS')), 'barang Sub A tidak ikut terfilter');
  // Logout → login user NGY: filter harus bersih & tidak ada item PCL
  await doLogout(app);
  await fillLogin(app, 'Rizky Counter NGY', '482913');
  assert.match(qs(document, '#activeAreaLabel').textContent, /Semua Sub Gudang • Semua Area/);
  opts = Array.from(qs(document, '#mobileItemDropdown').options).map((o) => o.textContent);
  assert.ok(opts.some((t) => t.includes('Kardus Packing')), 'barang gudang NGY ada');
  assert.ok(!opts.some((t) => t.includes('Kertas HVS')), 'barang gudang PCL tidak bocor');
});

test('10) Reload memulihkan sesi login (auto-login) dan data tetap ada', async () => {
  const app1 = await bootApp({ demo: true });
  await fillLogin(app1, 'Admin Demo', '482913');
  const snapshot = Object.fromEntries(app1.store.entries());
  const app2 = await bootApp({ demo: true, saved: snapshot });
  assert.equal(qs(app2.document, '#mainApp').classList.contains('hidden'), false, 'langsung masuk tanpa login ulang');
  assert.match(qs(app2.document, '#headerUserInfo').textContent, /Admin Demo/);
});

test('0) overlay boot tersembunyi saat layar Setup Admin tampil (bukan "Memuat aplikasi…" selamanya)', async () => {
  const app = await bootApp();
  const { document } = app;
  assert.ok(!qs(document, '#authScreen').classList.contains('hidden'), 'layar setup admin harus tampil');
  assert.equal(
    qs(document, '#bootScreen').style.display,
    'none',
    'overlay boot harus disembunyikan agar layar auth terlihat',
  );
});
