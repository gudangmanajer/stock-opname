/**
 * Tes 4 perbaikan terbaru:
 * 1) File yang diunggah tampil di menu Upload Data (nama file + riwayat unggahan).
 * 2) Dropdown nama barang FORM SO tanpa area; daftar bawah hanya barang yang sudah di-SO.
 * 3) Satuan Hitung = satuan dasar stok harian + satuan kemasan buatan Admin.
 * 4) Menu Login tidak tampil lagi setelah login (tanpa perlu reload).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp, qs, qsa, wait } from './check-export.mjs';

const PIN = '482913';

async function bootAdmin() {
  const app = await loadApp();
  await wait(140);
  const { document } = app;
  qs(document, '#claimName').value = 'Admin Fix';
  qs(document, '#claimWhCode').value = 'PCL';
  qs(document, '#claimWhName').value = 'Gudang Poncol';
  qs(document, '#claimPin').value = PIN;
  qs(document, '#claimPin2').value = PIN;
  app.click(qsa(document, 'button').find((b) => b.textContent.includes('Buat Admin')));
  await wait(160);
  return app;
}

function ctxOf(app) {
  return app.window.__so.ctx;
}

async function openAdminTab(app, tab) {
  app.click(qs(app.document, '#btnOpenAdmin'));
  await wait(60);
  app.click(qsa(app.document, '#adminTabs button').find((b) => b.textContent === tab));
  await wait(60);
}

function change(app, el, value) {
  el.value = value;
  el.dispatchEvent(new app.window.Event('change', { bubbles: true }));
}

/** Muat daftar barang dari Stok Harian lewat tombol di form SO (alur yang dipakai user). */
async function loadMasterItems(app) {
  app.click(qs(app.document, '#mview-FORM_SO'));
  await wait(120);
  const btn = qsa(qs(app.document, '#itemListContainer'), 'button')
    .find((b) => /Muat daftar barang dari Stok Harian/i.test(b.textContent));
  if (btn) {
    app.click(btn);
    await wait(300);
  }
}

function pickItem(app, name) {
  const sel = qs(app.document, '#mobileItemDropdown');
  const opt = Array.from(sel.options).find((o) => o.textContent.includes(name));
  assert.ok(opt, `opsi ${name} ada di dropdown`);
  change(app, sel, opt.value);
}

test('4) setelah login menu Login tidak lagi tampil (tanpa reload)', async () => {
  const app = await bootAdmin();
  const { document } = app;
  assert.equal(qs(document, '#mainApp').classList.contains('hidden'), false, 'aplikasi utama tampil');
  const auth = qs(document, '#authScreen');
  assert.equal(auth.classList.contains('hidden'), true, 'layar login ber-hidden');
  assert.equal(auth.style.display, 'none', 'layar login tidak dirender (bukan hanya class)');
  assert.equal(auth.getAttribute('aria-hidden'), 'true');
  // Logout mengembalikan layar login
  app.click(qs(document, '#btnLogout'));
  await wait(120);
  assert.equal(qs(document, '#authScreen').classList.contains('hidden'), false, 'layar login kembali setelah logout');
  assert.equal(qs(document, '#authScreen').style.display, '', 'display inline dibersihkan saat logout');
});

test('1) file yang diunggah tampil: nama file & riwayat unggahan di menu Upload Data', async () => {
  const app = await bootAdmin();
  const ctx = ctxOf(app);
  const res = await ctx.backend.masterUpload(
    ctx.token,
    'stock',
    [{ sku: 'F-1', name: 'Baut 8 mm', category: 'Fastener', baseUnit: 'Pcs', qty: 12, price: 500 }],
    { warehouse: 'PCL' },
  );
  await ctx.backend.masterLogUpload(
    ctx.token,
    { kind: 'stock', fileName: 'stok-harian-desember.xlsx', inserted: 1, updated: 0, skipped: 0 },
    { warehouse: 'PCL' },
  );
  assert.ok(res, 'unggahan stok berhasil');

  await openAdminTab(app, 'Upload Data');
  const content = qs(app.document, '#adminTabContent');
  assert.match(content.textContent, /File yang Sudah Diunggah/, 'kartu riwayat unggahan ada');
  assert.match(content.textContent, /stok-harian-desember\.xlsx/, 'nama file unggahan tampil');

  // Nama file yang baru dipilih pada input unggah juga ditampilkan.
  const input = qs(app.document, '#fileInput') || qsa(app.document, 'input[type="file"]')[0];
  assert.ok(input, 'input file tersedia');
  const file = new app.window.File(['Kode Barang,Nama Barang\nF-2,Baut 9 mm'], 'stok-baru.xlsx', {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new app.window.Event('change', { bubbles: true }));
  await wait(200);
  assert.match(qs(app.document, '#adminTabContent').textContent, /stok-baru\.xlsx/, 'nama file terpilih tampil');
});

test('3) Satuan Hitung = satuan dasar stok harian + satuan kemasan dari Pengaturan', async () => {
  const app = await bootAdmin();
  const ctx = ctxOf(app);
  await ctx.backend.masterUpload(
    ctx.token,
    'stock',
    [{ sku: 'PK-1', name: 'Semen 40 kg', category: 'Material', baseUnit: 'SAK', qty: 100, price: 60000 }],
    { warehouse: 'PCL' },
  );
  await loadMasterItems(app);

  // Admin menambah satuan kemasan "Box" = 12 SAK lewat Pengaturan.
  await openAdminTab(app, 'Pengaturan');
  const settingsBtn = qsa(app.document, '#settingsTabs button').find((b) => /Konversi/.test(b.textContent));
  assert.ok(settingsBtn, 'tab Konversi Satuan ada');
  app.click(settingsBtn);
  await wait(80);
  const box = qs(app.document, '#adminTabContent');
  assert.match(box.textContent, /Satuan Kemasan/, 'kartu satuan kemasan ada');
  const unitInput = qsa(box, 'input').find((i) => /Box/i.test(i.placeholder || ''));
  assert.ok(unitInput, 'input nama satuan kemasan ada');
  unitInput.value = 'Box';
  const factorInput = qsa(box, 'input').find((i) => /12|isi/i.test(i.placeholder || ''));
  assert.ok(factorInput, 'input isi per kemasan ada');
  factorInput.value = '12';
  app.click(qsa(box, 'button').find((b) => /Tambah Satuan|Simpan/i.test(b.textContent)));
  await wait(250);
  assert.match(qs(app.document, '#adminTabContent').textContent, /Box/, 'satuan Box tampil di daftar');
  app.click(qs(app.document, '[data-close-modal="adminModal"]'));
  await wait(80);

  // Dropdown Satuan Hitung di form SO: satuan dasar (SAK) + kemasan (Box).
  app.click(qs(app.document, '#mview-FORM_SO'));
  await wait(150);
  pickItem(app, 'Semen 40 kg');
  await wait(120);
  assert.equal(qs(app.document, '#countModal').hidden, false, 'modal hitung terbuka');
  const unitSel = qs(app.document, '#countUnitSelect');
  const units = Array.from(unitSel.options).map((o) => o.value);
  assert.deepEqual(units, ['SAK', 'Box'], 'satuan dasar + kemasan tersedia');
  change(app, unitSel, 'Box');
  qs(app.document, '#countPhysicalInput').value = '2';
  qs(app.document, '#countPhysicalInput').dispatchEvent(new app.window.Event('input', { bubbles: true }));
  assert.match(qs(app.document, '#countConvertHint').textContent, /2 Box = 24 SAK/, 'konversi kemasan benar');

  // Hapus satuan → hilang dari Pengaturan & dari dropdown item yang belum dihitung.
  await ctx.backend.deletePackagingUnit(ctx.token, 'Box', { warehouse: 'PCL' });
  const left = await ctx.backend.packagingUnits(ctx.token, { warehouse: 'PCL' });
  assert.equal(left.units.length, 0, 'satuan kemasan terhapus');
});

test('2) dropdown nama barang tanpa area & daftar bawah hanya barang yang sudah di-SO', async () => {
  const app = await bootAdmin();
  const ctx = ctxOf(app);
  await ctx.backend.masterUpload(
    ctx.token,
    'stock',
    [
      { sku: 'AR-1', name: 'Cat Tembok', category: 'Material', baseUnit: 'Pcs', qty: 5, price: 90000 },
      { sku: 'AR-2', name: 'Kuasku', category: 'Material', baseUnit: 'Pcs', qty: 7, price: 15000 },
    ],
    { warehouse: 'PCL' },
  );
  await ctx.backend.masterUpload(
    ctx.token,
    'locations',
    [
      { sku: 'AR-1', name: 'Cat Tembok', area: 'A-01', subWarehouse: 'Sub A' },
      { sku: 'AR-2', name: 'Kuasku', area: 'B-02', subWarehouse: 'Sub B' },
    ],
    { warehouse: 'PCL' },
  );
  await loadMasterItems(app);

  app.click(qs(app.document, '#mview-FORM_SO'));
  await wait(150);
  const sel = qs(app.document, '#mobileItemDropdown');
  const opts = Array.from(sel.options).map((o) => o.textContent.trim());
  assert.ok(opts.some((t) => t === 'Cat Tembok'), 'nama barang tanpa label area');
  assert.ok(!opts.some((t) => /A-01|Sub A|B-02|Sub B/.test(t)), `opsi tidak memuat area: ${opts.join(' | ')}`);

  // Belum ada yang dihitung → daftar kosong + tawaran melihat barang belum di-SO.
  const list = qs(app.document, '#itemListContainer');
  assert.ok(!/Cat Tembok/.test(list.textContent), 'barang belum SO tidak tampil di daftar');
  const pendingBtn = qsa(list, 'button').find((b) => /belum di-SO/i.test(b.textContent));
  assert.ok(pendingBtn, 'tombol lihat barang belum di-SO tersedia');
  app.click(pendingBtn);
  await wait(80);
  assert.match(qs(app.document, '#itemListContainer').textContent, /Cat Tembok/, 'filter Belum SO menampilkannya');

  // Setelah dihitung, barang muncul di daftar "Sudah SO".
  app.click(qs(app.document, '#nav-ALL'));
  await wait(80);
  pickItem(app, 'Cat Tembok');
  await wait(120);
  qs(app.document, '#countPhysicalInput').value = '5';
  qs(app.document, '#countPhysicalInput').dispatchEvent(new app.window.Event('input', { bubbles: true }));
  app.click(qs(app.document, '#btnSaveCount'));
  await wait(200);
  const doneList = qs(app.document, '#itemListContainer');
  assert.match(doneList.textContent, /Cat Tembok/, 'barang yang sudah SO tampil');
  assert.ok(!/Kuasku/.test(doneList.textContent), 'barang belum SO tetap tersembunyi');
});
