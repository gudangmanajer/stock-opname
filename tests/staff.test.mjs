/**
 * Tes Pengaturan → Staf & PIN:
 *  - gudang pilihan memakai CHECKLIST (bukan dropdown)
 *  - tambah staf dengan beberapa gudang sekaligus
 *  - fungsi EDIT staf (nama, role, checklist gudang, status) + reset PIN
 *  - user non-admin boleh membuka gudang pilihannya, tapi bukan gudang lain
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadApp, qs, qsa, wait } from './check-export.mjs';

const PIN = '482913';

async function bootAdmin() {
  const app = await loadApp();
  await wait(140);
  const { document } = app;
  qs(document, '#claimName').value = 'Admin Staf';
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

/** Tambah gudang lewat UI: Pengaturan → List Gudang → Tambah Gudang. */
async function addWarehouse(app, code, name) {
  const { document } = app;
  app.click(qsa(document, '#settingsTabs button').find((b) => b.textContent === 'List Gudang'));
  await wait(60);
  const box = qs(document, '#adminTabContent');
  const newCode = qsa(box, 'input').find((i) => i.placeholder.startsWith('Kode baru'));
  const newName = qsa(box, 'input').find((i) => i.placeholder === 'Nama gudang baru');
  newCode.value = code;
  newName.value = name;
  app.click(qsa(box, 'button').find((b) => b.textContent.includes('Tambah Gudang')));
  await wait(150);
}

async function stafTab(app) {
  app.click(qsa(app.document, '#settingsTabs button').find((b) => b.textContent === 'Staf & PIN'));
  await wait(80);
  return qs(app.document, '#adminTabContent');
}

async function openStaff(app) {
  const { document } = app;
  app.click(qs(document, '#btnOpenAdmin'));
  await wait(60);
  app.click(qsa(document, '#adminTabs button').find((b) => b.textContent === 'Pengaturan'));
  await wait(60);
  app.click(qsa(document, '#settingsTabs button').find((b) => b.textContent === 'Staf & PIN'));
  await wait(80);
  return qs(document, '#adminTabContent');
}

function setCheck(box, code, checked) {
  const cb = qsa(box, 'input[type=checkbox]').find((i) => i.value === code);
  assert.ok(cb, `checkbox gudang ${code} ada`);
  cb.checked = checked;
  cb.dispatchEvent(new cb.ownerDocument.defaultView.Event('change', { bubbles: true }));
  return cb;
}

test('Staf & PIN memakai checklist gudang (bukan dropdown)', async () => {
  const app = await bootAdmin();
  await openStaff(app);
  await addWarehouse(app, 'NGY', 'Gudang Nagoya');
  const stafBox = await stafTab(app);

  const addBox = qs(stafBox, '#staffAddWh');
  assert.ok(addBox, 'checklist gudang untuk staf baru ada');
  const codes = qsa(addBox, 'input[type=checkbox]').map((i) => i.value);
  assert.deepEqual(codes.sort(), ['NGY', 'PCL'], 'semua gudang muncul sebagai checkbox');

  // Tidak ada dropdown gudang sama sekali — hanya select role.
  const selects = qsa(stafBox, 'select');
  assert.ok(selects.length >= 1, 'select role tetap ada');
  for (const sel of selects) {
    assert.ok(!Array.from(sel.options).some((o) => o.value === 'PCL'), 'select tidak berisi opsi gudang');
  }
});

test('Tambah staf dengan beberapa gudang sekaligus (checklist)', async () => {
  const app = await bootAdmin();
  const ctx = ctxOf(app);
  await openStaff(app);
  await addWarehouse(app, 'NGY', 'Gudang Nagoya');
  let box = await stafTab(app);

  qs(box, 'input[placeholder="Nama staf baru"]').value = 'Budi';
  qs(box, 'select[aria-label="Role staf baru"]').value = 'CHECKER';
  const addBox = qs(box, '#staffAddWh');
  setCheck(addBox, 'PCL', true);
  setCheck(addBox, 'NGY', true);
  qs(box, 'input[placeholder="PIN awal 6 digit"]').value = '135790';
  app.click(qsa(box, 'button').find((b) => b.textContent.includes('Tambah Staf')));
  await wait(200);

  const created = ctx.state.users.find((u) => u.name === 'Budi');
  assert.ok(created, 'staf tersimpan');
  assert.equal(created.role, 'CHECKER');
  assert.deepEqual(created.warehouseCodes.slice().sort(), ['NGY', 'PCL']);
  assert.equal(created.warehouseCode, 'PCL', 'gudang utama = gudang pertama yang dicentang');

  // Checklist kosong ditolak (form di-render ulang setelah simpan → ambil ulang node)
  box = qs(app.document, '#adminTabContent');
  qs(box, 'input[placeholder="Nama staf baru"]').value = 'Tanpa Gudang';
  qs(box, 'input[placeholder="PIN awal 6 digit"]').value = '246810';
  setCheck(qs(box, '#staffAddWh'), 'PCL', false);
  setCheck(qs(box, '#staffAddWh'), 'NGY', false);
  app.click(qsa(box, 'button').find((b) => b.textContent.includes('Tambah Staf')));
  await wait(120);
  assert.equal(ctx.state.users.some((u) => u.name === 'Tanpa Gudang'), false, 'staf tanpa gudang tidak dibuat');
});

test('Fungsi EDIT staf: ubah nama, role, dan gudang pilihan', async () => {
  const app = await bootAdmin();
  const ctx = ctxOf(app);
  const { document } = app;
  await openStaff(app);
  await addWarehouse(app, 'NGY', 'Gudang Nagoya');
  await addWarehouse(app, 'BDG', 'Gudang Bandung');
  let box = await stafTab(app);
  qs(box, 'input[placeholder="Nama staf baru"]').value = 'Sari';
  setCheck(qs(box, '#staffAddWh'), 'PCL', true);
  qs(box, 'input[placeholder="PIN awal 6 digit"]').value = '135790';
  app.click(qsa(box, 'button').find((b) => b.textContent.includes('Tambah Staf')));
  await wait(200);

  const sari = ctx.state.users.find((u) => u.name === 'Sari');
  assert.ok(sari);

  box = qs(document, '#adminTabContent');
  const card = qsa(document, '[data-staff-id]').find((el) => el.dataset.staffId === sari.id);
  assert.ok(card, 'kartu staf Sari ditemukan');
  assert.ok(card, 'kartu staf ditemukan');
  const editBtn = qsa(card, 'button').find((b) => b.textContent === 'Edit');
  assert.ok(editBtn, 'tombol Edit tersedia');
  app.click(editBtn);
  await wait(60);

  const editBox = qs(card, `#staffWh-${sari.id}`);
  assert.ok(editBox, 'form edit berisi checklist gudang');
  assert.equal(editBox.classList.contains('hidden'), false);

  qs(card, 'input[aria-label="Nama Sari"]').value = 'Sari Wulandari';
  qs(card, 'select[aria-label="Role Sari"]').value = 'SUPERVISOR';
  setCheck(editBox, 'PCL', false);
  setCheck(editBox, 'NGY', true);
  setCheck(editBox, 'BDG', true);
  app.click(qsa(card, 'button').find((b) => b.textContent === 'Simpan Perubahan'));
  await wait(250);

  const updated = ctx.state.users.find((u) => u.id === sari.id);
  assert.equal(updated.name, 'Sari Wulandari');
  assert.equal(updated.role, 'SUPERVISOR');
  assert.deepEqual(updated.warehouseCodes.slice().sort(), ['BDG', 'NGY']);
  assert.equal(updated.warehouseCode, 'NGY', 'gudang utama ikut berpindah ke pilihan pertama');
  assert.match(qs(document, '#adminTabContent').textContent, /Sari Wulandari/);
});

test('Staf multi-gudang bisa membuka gudang pilihannya, gudang lain ditolak', async () => {
  const app = await bootAdmin();
  const ctx = ctxOf(app);
  const backend = ctx.backend;

  await backend.adminSaveWarehouse(ctx.token, { code: 'NGY', name: 'Gudang Nagoya', subWarehouses: [], areas: [] });
  await backend.adminSaveWarehouse(ctx.token, { code: 'BDG', name: 'Gudang Bandung', subWarehouses: [], areas: [] });

  const created = await backend.adminAddUser(ctx.token, {
    name: 'Rina', role: 'CHECKER', warehouseCode: 'PCL', warehouseCodes: ['PCL', 'NGY'], pin: '135790',
  });
  assert.deepEqual(created.warehouseCodes.slice().sort(), ['NGY', 'PCL']);

  const login = await backend.login(created.id, '135790');
  assert.deepEqual(login.user.warehouseCodes.slice().sort(), ['NGY', 'PCL']);

  const ngy = await backend.getState(login.token, { warehouse: 'NGY' });
  assert.equal(ngy.activeWarehouse, 'NGY', 'gudang pilihan bisa dibuka');
  const own = await backend.getState(login.token);
  assert.equal(own.activeWarehouse, 'PCL', 'default tetap gudang utama');

  await assert.rejects(() => backend.getState(login.token, { warehouse: 'BDG' }), /daftar gudang/i,
    'gudang di luar checklist ditolak');
});

test('migrasi 0007 menyimpan gudang pilihan & helper akses gudang', () => {
  // sanity check statis: migrasi memuat kolom array + helper yang dipakai RPC
  const src = readFileSync('supabase/migrations/0007_staff_warehouse_checklist.sql', 'utf8');
  assert.match(src, /add column if not exists warehouse_codes text\[\]/);
  assert.match(src, /create or replace function private\.has_warehouse/);
  assert.match(src, /p_warehouse_codes text\[\] default null/);
  assert.equal(/warehouse_code <> v_user\.warehouse_code/.test(src), false,
    'pemeriksaan gudang lama sudah diganti private.has_warehouse');
});
