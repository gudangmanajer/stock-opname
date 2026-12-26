/**
 * Tes menu "Upload Data" (master stok harian, sebaran area, konversi) +
 * pemilih gudang untuk Admin (akses semua gudang) & label "Recheck".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp, qs, qsa, wait } from './check-export.mjs';
import { normalizeState } from '../src/core/state.js';

const PIN = '482913';

async function bootAdmin() {
  const app = await loadApp();
  await wait(140);
  const { document } = app;
  qs(document, '#claimName').value = 'Admin Upload';
  qs(document, '#claimWhCode').value = 'PCL';
  qs(document, '#claimWhName').value = 'Gudang Poncol';
  qs(document, '#claimPin').value = PIN;
  qs(document, '#claimPin2').value = PIN;
  app.click(qsa(document, 'button').find((b) => b.textContent.includes('Buat Admin')));
  await wait(140);
  return app;
}

function ctxOf(app) {
  return app.window.__so.ctx;
}

test('menu Upload Data tampil dengan 3 jenis unggahan', async () => {
  const app = await bootAdmin();
  const { document } = app;
  app.click(qs(document, '#btnOpenAdmin'));
  await wait(80);
  const tabs = qsa(document, '#adminTabs button').map((b) => b.textContent);
  assert.deepEqual(tabs, ['Upload Data', 'Audit Log', 'Pengaturan']);
  const content = qs(document, '#adminTabContent');
  assert.match(content.textContent, /Ringkasan Master Data/);
  const kinds = qsa(content, 'button').map((b) => b.textContent);
  assert.ok(kinds.includes('Stok Harian'));
  assert.ok(kinds.includes('Stok per Area'));
  assert.ok(kinds.includes('Master Konversi'));
  assert.match(content.textContent, /Unduh template CSV/);
});

test('upload master (stok, area, konversi) → isi sesi: satu SKU bisa di beberapa area', async () => {
  const app = await bootAdmin();
  const ctx = ctxOf(app);

  const upStock = await ctx.backend.masterUpload(ctx.token, 'stock', [
    { sku: 'BRG-1', name: 'Baut 10 mm', category: 'Fastener', baseUnit: 'Pcs', qty: 60, price: 2500 },
    { sku: 'BRG-2', name: 'Mur 10 mm', category: 'Fastener', baseUnit: 'Pcs', qty: 40, price: 1500 },
  ], { warehouse: 'PCL' });
  assert.equal(upStock.inserted, 2);

  const upLoc = await ctx.backend.masterUpload(ctx.token, 'locations', [
    { sku: 'BRG-1', areaCode: 'A-01', subWarehouseName: 'Sub A' },
    { sku: 'BRG-1', areaCode: 'B-01', subWarehouseName: 'Sub B' },
  ], { warehouse: 'PCL' });
  assert.equal(upLoc.inserted, 2);

  const upConv = await ctx.backend.masterUpload(ctx.token, 'conversions', [
    { sku: 'BRG-1', unit: 'Box', factorToBase: 12 },
  ], { warehouse: 'PCL' });
  assert.equal(upConv.inserted, 1);

  const sum = await ctx.backend.masterSummary(ctx.token, { warehouse: 'PCL' });
  assert.equal(sum.stock.count, 2);
  assert.equal(sum.locations.count, 2);
  assert.equal(sum.conversions.count, 1);

  const session = Object.values(ctx.state.sessions)[0];
  assert.ok(session, 'sesi harian otomatis dibuat');
  const gen = await ctx.backend.generateItemsFromMaster(ctx.token, session.code);
  assert.equal(gen.inserted, 3, 'BRG-1 di 2 area + BRG-2 tanpa area');

  const payload = await ctx.backend.getState(ctx.token, { warehouse: 'PCL' });
  const items = Object.values(payload.sessions)[0].items;
  const brg1 = items.filter((i) => i.sku === 'BRG-1');
  assert.equal(brg1.length, 2, 'satu SKU boleh muncul di dua area');
  assert.deepEqual(brg1.map((i) => i.area).sort(), ['A-01', 'B-01']);
  assert.equal(brg1.find((i) => i.area === 'A-01').sysQty, 60, 'qty master ditaruh di area pertama');
  assert.equal(brg1.find((i) => i.area === 'B-01').sysQty, 0);
  const units = brg1[0].units || [];
  assert.ok(units.some((u) => u.unit === 'Box' && u.factorToBase === 12), 'master konversi jadi satuan item');
});

test('tombol "Isi Item Sesi dari Master" mengisi sesi lewat UI', async () => {
  const app = await bootAdmin();
  const ctx = ctxOf(app);
  await ctx.backend.masterUpload(ctx.token, 'stock', [
    { sku: 'UI-1', name: 'Item UI', category: 'Uji', baseUnit: 'Pcs', qty: 5, price: 1000 },
  ], { warehouse: 'PCL' });

  app.click(qs(app.document, '#btnOpenAdmin'));
  await wait(80);
  const content = qs(app.document, '#adminTabContent');
  const btn = qsa(content, 'button').find((b) => b.textContent.startsWith('Isi Item Sesi'));
  assert.ok(btn, 'tombol isi sesi tersedia');
  app.click(btn);
  await wait(200);

  const session = Object.values(ctx.state.sessions)[0];
  assert.equal(session.items.length, 1);
  assert.equal(session.items[0].sku, 'UI-1');
  assert.equal(session.items[0].sysQty, 5);
  // dashboard ikut ter-render ulang
  assert.equal(qs(app.document, '#statTotal').textContent, '1');
});

test('Admin dapat berpindah gudang (akses semua gudang) & tampilan ikut gudang aktif', async () => {
  const app = await bootAdmin();
  const ctx = ctxOf(app);

  // Tambah gudang kedua lewat UI: Pengaturan → List Gudang → Tambah Gudang
  app.click(qs(app.document, '#btnOpenAdmin'));
  await wait(60);
  app.click(qsa(app.document, '#adminTabs button').find((b) => b.textContent === 'Pengaturan'));
  await wait(50);
  app.click(qsa(app.document, '#settingsTabs button').find((b) => b.textContent === 'List Gudang'));
  await wait(50);
  const box = qs(app.document, '#adminTabContent');
  const newCode = qsa(box, 'input').find((i) => i.placeholder.startsWith('Kode baru'));
  const newName = qsa(box, 'input').find((i) => i.placeholder === 'Nama gudang baru');
  newCode.value = 'NGY';
  newName.value = 'Gudang Nagoya';
  app.click(qsa(box, 'button').find((b) => b.textContent.includes('Tambah Gudang')));
  await wait(150);
  app.click(qs(app.document, '[data-close-modal="adminModal"]'));
  await wait(80);

  const row = qs(app.document, '#whSwitchRow');
  assert.equal(row.classList.contains('hidden'), false, 'selector gudang tampil untuk Admin');
  const sel = qs(app.document, '#whSelect');
  assert.ok(Array.from(sel.options).some((o) => o.value === 'NGY'), 'gudang baru ada di daftar');

  sel.value = 'NGY';
  sel.dispatchEvent(new app.window.Event('change', { bubbles: true }));
  await wait(250);

  assert.equal(ctx.ui.whCode, 'NGY', 'gudang aktif berpindah');
  assert.match(qs(app.document, '#headerUserInfo').textContent, /NGY/);
});

test('menu Role Akses memakai label "Recheck" (bukan Varian/Recheck)', async () => {
  const app = await bootAdmin();
  const { document } = app;
  app.click(qs(document, '#btnOpenAdmin'));
  await wait(60);
  app.click(qsa(document, '#adminTabs button').find((b) => b.textContent === 'Pengaturan'));
  await wait(50);
  app.click(qsa(document, '#settingsTabs button').find((b) => b.textContent === 'Role Akses'));
  await wait(50);
  const text = qs(document, '#adminTabContent').textContent;
  assert.match(text, /Recheck/);
  assert.equal(/Varian\/Recheck/.test(text), false);
  assert.match(text, /Upload Data/);
});

test('master data lokal dipertahankan oleh normalizeState (tidak hilang saat reload)', () => {
  const raw = { warehouses: [{ code: 'PCL', name: 'Poncol' }], master: { PCL: { stock: { 'X1': { sku: 'X1', name: 'X', qty: 3 } }, locations: {}, conversions: {} } } };
  const st = normalizeState(raw);
  assert.equal(st.master.PCL.stock.X1.qty, 3);
});

test('FORM SO menampilkan nama barang dari Stok Harian (tombol muat daftar barang)', async () => {
  const app = await bootAdmin();
  const ctx = ctxOf(app);

  await ctx.backend.masterUpload(ctx.token, 'stock', [
    { sku: 'AUTO-1', name: 'Baut 10 mm', category: 'Fastener', baseUnit: 'Pcs', qty: 60, price: 2500 },
    { sku: 'AUTO-2', name: 'Mur 10 mm', category: 'Fastener', baseUnit: 'Pcs', qty: 40, price: 1500 },
  ], { warehouse: 'PCL' });

  app.click(qs(app.document, '#mview-FORM_SO'));
  await wait(80);

  const box = qs(app.document, '#itemListContainer');
  assert.match(box.textContent, /Belum ada barang di sesi ini/);
  const loadBtn = qsa(box, 'button').find((b) => b.textContent.includes('Muat daftar barang dari Stok Harian'));
  assert.ok(loadBtn, 'tombol muat daftar barang tersedia saat sesi kosong');
  app.click(loadBtn);
  await wait(300);

  const session = Object.values(ctx.state.sessions).find((s) => s.warehouseCode === 'PCL');
  assert.equal(session.items.length, 2, 'item sesi terisi dari stok harian');
  // Daftar bawah hanya memuat barang yang sudah di-SO → nama barang muncul di dropdown.
  const opts = Array.from(qs(app.document, '#mobileItemDropdown').options).map((o) => o.textContent);
  assert.ok(opts.some((t) => t.includes('Baut 10 mm')), 'Baut 10 mm ada di dropdown');
  assert.ok(opts.some((t) => t.includes('Mur 10 mm')), 'Mur 10 mm ada di dropdown');
  assert.match(qs(app.document, '#itemListContainer').textContent, /belum di-SO/i, 'empty-state menawarkan lihat barang belum SO');
});

test('Pindah gudang lalu kembali: item sesi PCL otomatis terisi dari master', async () => {
  const app = await bootAdmin();
  const ctx = ctxOf(app);
  await ctx.backend.masterUpload(ctx.token, 'stock', [
    { sku: 'AUTO-9', name: 'Ring 12 mm', category: 'Fastener', baseUnit: 'Pcs', qty: 15, price: 800 },
  ], { warehouse: 'PCL' });

  // Gudang kedua lewat UI agar daftar gudang di klien ikut diperbarui.
  app.click(qs(app.document, '#btnOpenAdmin'));
  await wait(60);
  app.click(qsa(app.document, '#adminTabs button').find((b) => b.textContent === 'Pengaturan'));
  await wait(50);
  app.click(qsa(app.document, '#settingsTabs button').find((b) => b.textContent === 'List Gudang'));
  await wait(50);
  const adminBox = qs(app.document, '#adminTabContent');
  qsa(adminBox, 'input').find((i) => i.placeholder.startsWith('Kode baru')).value = 'NGY';
  qsa(adminBox, 'input').find((i) => i.placeholder === 'Nama gudang baru').value = 'Gudang Nagoya';
  app.click(qsa(adminBox, 'button').find((b) => b.textContent.includes('Tambah Gudang')));
  await wait(150);
  app.click(qs(app.document, '[data-close-modal="adminModal"]'));
  await wait(80);

  const sel = qs(app.document, '#whSelect');
  sel.value = 'NGY';
  sel.dispatchEvent(new app.window.Event('change', { bubbles: true }));
  await wait(250);
  sel.value = 'PCL';
  sel.dispatchEvent(new app.window.Event('change', { bubbles: true }));
  await wait(350);

  const pcl = Object.values(ctx.state.sessions).find((s) => s.warehouseCode === 'PCL');
  assert.equal(pcl.items.length, 1, 'sesi PCL terisi otomatis saat gudang dibuka kembali');
  const pclOpts = Array.from(qs(app.document, '#mobileItemDropdown').options).map((o) => o.textContent);
  assert.ok(pclOpts.some((t) => t.includes('Ring 12 mm')), 'Ring 12 mm ada di dropdown');
});
