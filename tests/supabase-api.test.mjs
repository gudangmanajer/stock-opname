/**
 * Uji migrasi SQL (0001_schema.sql + 0002_api.sql) terhadap Postgres asli (PGlite/WASM).
 * Membuktikan: RPC berfungsi, RLS memblokir akses langsung, otorisasi role di server,
 * blind count (Counter tidak dapat sys_qty), idempotency op_id, dan konversi satuan.
 *
 * Catatan: PGlite core tidak menyertakan pgcrypto, jadi test ini menyediakan stub
 * crypt/gen_salt/digest minimal. Produksi memakai pgcrypto asli dari Supabase.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

const schema = readFileSync(new URL('../supabase/migrations/0001_schema.sql', import.meta.url), 'utf8');
const api = readFileSync(new URL('../supabase/migrations/0002_api.sql', import.meta.url), 'utf8');
const hardening = readFileSync(new URL('../supabase/migrations/0003_hardening.sql', import.meta.url), 'utf8');
const lockout = readFileSync(new URL('../supabase/migrations/0004_login_lockout.sql', import.meta.url), 'utf8');

let db; let adminToken; let adminId; let counterToken; let sessionCode; let itemId;

async function q(sql, params = []) { return (await db.query(sql, params)).rows; }
async function rpc(fn, params = {}) {
  const keys = Object.keys(params);
  const args = keys.map((k, i) => `${k} => $${i + 1}`).join(', ');
  const r = await q(`select public.${fn}(${args}) as r`, keys.map((k) => params[k]));
  return r[0].r;
}

before(async () => {
  db = new PGlite();
  await db.exec('create schema if not exists extensions;');
  await db.exec(`
    create or replace function extensions.digest(data bytea, algo text) returns bytea
      language sql as $$ select sha256(data) $$;
    create or replace function extensions.gen_random_bytes(n int) returns bytea
      language sql as $$ select decode(repeat(md5(random()::text || clock_timestamp()::text || n::text), 2), 'hex') $$;
    create or replace function extensions.gen_salt(kind text, rounds int default 4) returns text
      language sql as $$ select '$2a$' || rounds || '$' || md5(random()::text || clock_timestamp()::text) $$;
    -- Meniru perilaku pgcrypto: crypt(pw, hash_tersimpan) memakai ulang salt dari hash.
    create or replace function extensions.crypt(pw text, salt text) returns text
      language sql as $$
        select (case when position('@' in salt) > 0 then split_part(salt, '@', 1) else salt end)
               || '@' || encode(sha256(convert_to(coalesce(pw,''), 'UTF8')), 'hex')
      $$;
    create or replace function public.gen_random_bytes(n int) returns bytea language sql as $$ select extensions.gen_random_bytes(n) $$;
    create or replace function public.digest(data bytea, algo text) returns bytea language sql as $$ select extensions.digest(data, algo) $$;
    create or replace function public.gen_salt(kind text, rounds int default 4) returns text language sql as $$ select extensions.gen_salt(kind, rounds) $$;
    create or replace function public.gen_salt(kind text) returns text language sql as $$ select extensions.gen_salt(kind, 4) $$;
    create or replace function public.crypt(pw text, salt text) returns text language sql as $$ select extensions.crypt(pw, salt) $$;
  `);
  // Supabase selalu punya role anon/authenticated; PGlite tidak — buat agar migrasi bisa diuji.
  await db.exec(`
    do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
    end $$;
    grant usage on schema public to anon, authenticated;
  `);
  await db.exec(schema.replace('create extension if not exists pgcrypto with schema extensions;', ''));
  await db.exec(api);
  await db.exec(hardening);
  await db.exec(lockout);
});

after(async () => { await db.close(); });

test('claim admin awal, lalu claim kedua ditolak', async () => {
  const admin = await rpc('so_claim_admin', { p_name: 'Admin Satu', p_warehouse_code: 'PCL', p_warehouse_name: 'Gudang Poncol', p_pin: '482913' });
  assert.equal(admin.role, 'ADMIN');
  assert.equal(admin.mustChangePin, false);
  adminId = admin.id;
  await assert.rejects(
    () => rpc('so_claim_admin', { p_name: 'Admin Dua', p_warehouse_code: 'PCL', p_warehouse_name: 'X', p_pin: '482913' }),
    /Admin sudah ada/,
  );
  const login = await rpc('so_login', { p_user_id: adminId, p_pin: '482913' });
  adminToken = login.token;
  assert.ok(adminToken.length >= 64);
});

test('login PIN salah gagal & tercatat; user baru wajib ganti PIN', async () => {
  // so_login mengembalikan {ok:false, code:'BAD_PIN'} (bukan exception) agar penghitung gagal tersimpan.
  const bad = await rpc('so_login', { p_user_id: adminId, p_pin: '000000' });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'BAD_PIN');
  assert.match(String(bad.message), /PIN salah/);
  // Penghitung gagal benar-benar tersimpan (tidak ter-rollback).
  const prof = await q('select failed_attempts from public.profiles where id = $1', [adminId]);
  assert.equal(prof[0].failed_attempts, 1, 'failed_attempts harus bertambah di DB');
  // Login sukses mereset penghitung.
  const okLogin = await rpc('so_login', { p_user_id: adminId, p_pin: '482913' });
  assert.equal(okLogin.ok, true);
  assert.equal((await q('select failed_attempts from public.profiles where id = $1', [adminId]))[0].failed_attempts, 0);

  const counter = await rpc('so_admin_add_user', { p_token: adminToken, p_name: 'Andi Counter', p_role: 'COUNTER', p_warehouse_code: 'PCL', p_pin: '735129' });
  assert.equal(counter.mustChangePin, true);
  const login = await rpc('so_login', { p_user_id: counter.id, p_pin: '735129' });
  counterToken = login.token;
  await rpc('so_change_pin', { p_token: counterToken, p_old_pin: '735129', p_new_pin: '864207' });
  const badChange = await rpc('so_change_pin', { p_token: counterToken, p_old_pin: '735129', p_new_pin: '111111' }).catch((e) => e.message);
  assert.match(String(badChange), /PIN lama salah/);
});

test('buat gudang, sesi, import item + konversi satuan', async () => {
  await rpc('so_admin_save_warehouse', {
    p_token: adminToken, p_code: 'PCL', p_name: 'Gudang Poncol',
    p_sub_warehouses: ['Sub A', 'Sub B'],
    p_areas: [{ code: 'A-01', subWarehouseName: 'Sub A' }, { code: 'A-02', subWarehouseName: 'Sub A' }, { code: 'B-01', subWarehouseName: 'Sub B' }],
  });
  const sess = await rpc('so_create_session', { p_token: adminToken, p_code: 'PCL-2026-12-19', p_warehouse_code: 'PCL', p_note: 'test' });
  assert.equal(sess.code, 'PCL-2026-12-19');
  sessionCode = sess.code;

  const areaId = (await q("select id from public.areas where code = 'A-01'"))[0].id;
  const subId = (await q("select id from public.sub_warehouses where name = 'Sub A'"))[0].id;
  const res = await rpc('so_import_items', {
    p_token: adminToken, p_session_code: sessionCode, p_items: [
      { sku: 'BRG-001', name: 'Kertas HVS A4', sysQty: 120, baseUnit: 'Rim', areaId, subWarehouseId: subId, units: [{ unit: 'Dus', factorToBase: 5 }] },
      { sku: 'BRG-002', name: 'Pulpen Hitam', sysQty: 240, baseUnit: 'Pcs', areaId, subWarehouseId: subId },
      { sku: '', name: 'Tanpa SKU', sysQty: 1 },
    ],
  });
  assert.equal(res.inserted, 2);
  assert.equal(res.skipped, 1);
  const items = await q("select * from public.session_items where sku = 'BRG-001'");
  itemId = items[0].id;
  const units = await q('select unit, factor_to_base from public.item_units where item_id = $1', [itemId]);
  assert.equal(units.length, 1);
});

test('RLS memblokir akses langsung; hanya RPC yang bisa', async () => {
  const r = await q("select relrowsecurity from pg_class where relname = 'session_items'");
  assert.equal(r[0].relrowsecurity, true);
  await db.exec('create role anon_t nologin; grant usage on schema public to anon_t;');
  await assert.rejects(
    async () => {
      await db.exec('set role anon_t');
      try { await db.query('select * from public.session_items'); } finally { await db.exec('reset role'); }
    },
    /permission denied|row-level security/i,
  );
});

test('blind count: Counter menghitung dalam Dus (konversi), server menyamarkan status & tidak membocorkan sysQty', async () => {
  const res = await rpc('so_save_count', {
    p_token: counterToken, p_item_id: itemId, p_input_qty: 24, p_input_unit: 'dus', p_note: 'rak atas',
  });
  assert.equal(Number(res.item.physQty), 120); // 24 Dus x 5 = 120 Rim == sysQty
  assert.equal(res.item.status, 'COUNTED');
  assert.equal(res.log.detail, '24 dus tersimpan');
  assert.ok(!/120/.test(res.log.detail));

  const state = await rpc('so_get_state', { p_token: counterToken });
  assert.ok(state.sessions[sessionCode]);
  const it = state.sessions[sessionCode].items.find((i) => i.id === itemId);
  assert.equal(it.sysQty, null, 'Counter tidak boleh melihat stok sistem');
});

test('idempotency op_id: operasi ganda hanya dihitung sekali', async () => {
  const opId = '11111111-1111-4111-8111-111111111111';
  const a = await rpc('so_save_count', { p_token: counterToken, p_item_id: itemId, p_input_qty: 23, p_input_unit: 'Dus', p_note: 'x', p_op_id: opId });
  const b = await rpc('so_save_count', { p_token: counterToken, p_item_id: itemId, p_input_qty: 23, p_input_unit: 'Dus', p_note: 'x', p_op_id: opId });
  assert.deepEqual(a, b);
  const logs = await q("select count(*)::int as c from public.audit_logs where action = 'COUNT' and item_id = $1", [itemId]);
  assert.equal(logs[0].c, 2); // 1 dari test sebelumnya + 1 ini (bukan 3)
});

test('otorisasi server: Counter tidak boleh verifikasi / buka pengaturan', async () => {
  const err1 = await rpc('so_verify_item', { p_token: counterToken, p_item_id: itemId, p_reason: 'ok' }).catch((e) => e.message);
  assert.match(String(err1), /Akses ditolak/);
  const err2 = await rpc('so_admin_save_settings', { p_token: counterToken, p_role_permissions: {} }).catch((e) => e.message);
  assert.match(String(err2), /Akses ditolak/);
});

test('verifikasi hanya untuk item VARIANCE dan oleh role canVerify', async () => {
  const res = await rpc('so_verify_item', { p_token: adminToken, p_item_id: itemId, p_reason: 'recheck selesai' });
  assert.equal(res.item.status, 'VERIFIED');
  assert.equal(res.log.statusAfter, 'VERIFIED');
  const err = await rpc('so_verify_item', { p_token: adminToken, p_item_id: itemId, p_reason: 'lagi' }).catch((e) => e.message);
  assert.match(String(err), /Hanya barang berstatus Selisih/);
});

test('re-count menimpa status VERIFIED (dengan log status_before/after) & sesi terkunci menolak perubahan', async () => {
  const res = await rpc('so_save_count', { p_token: adminToken, p_item_id: itemId, p_input_qty: 120, p_input_unit: 'Rim', p_note: '' });
  assert.equal(res.item.status, 'COUNTED');
  assert.equal(res.log.statusBefore, 'VERIFIED');
  assert.equal(res.log.statusAfter, 'COUNTED');

  const locked = await rpc('so_set_session_status', { p_token: adminToken, p_code: sessionCode, p_status: 'CLOSED' });
  assert.equal(locked.session.status, 'CLOSED');
  const err = await rpc('so_save_count', { p_token: adminToken, p_item_id: itemId, p_input_qty: 1, p_input_unit: 'Rim', p_note: '' }).catch((e) => e.message);
  assert.match(String(err), /Sesi sudah closed/);
});

test('tambah barang temuan manual (UUID, anti-bentrok)', async () => {
  await rpc('so_set_session_status', { p_token: adminToken, p_code: sessionCode, p_status: 'OPEN' });
  const a = await rpc('so_add_found_item', { p_token: counterToken, p_session_code: sessionCode, p_payload: { name: 'Barang Temuan A', inputQty: 3, baseUnit: 'Pcs' } });
  const b = await rpc('so_add_found_item', { p_token: counterToken, p_session_code: sessionCode, p_payload: { name: 'Barang Temuan B', inputQty: 1, baseUnit: 'Pcs' } });
  assert.notEqual(a.item.sku, b.item.sku);
  assert.equal(a.item.isFoundItem, true);
  assert.equal(a.item.status, 'VARIANCE');
});

test('audit log menyimpan old_qty/new_qty/status_before/status_after + user', async () => {
  const rows = await q("select * from public.audit_logs where item_id = $1 order by created_at", [itemId]);
  const verify = rows.find((r) => r.action === 'VERIFY');
  assert.ok(verify);
  assert.equal(verify.status_before, 'VARIANCE');
  assert.equal(verify.status_after, 'VERIFIED');
  assert.equal(Number(verify.new_qty), 115);
  assert.ok(verify.user_name.length > 0);
});

test('so_get_state hanya mengirim sesi gudang user & hash PIN hanya milik user sendiri', async () => {
  const state = await rpc('so_get_state', { p_token: adminToken });
  assert.ok(state.sessions[sessionCode]);
  assert.ok(state.user.pinHash, 'user yang login menerima hash PIN-nya sendiri untuk login offline');
  for (const u of state.users) assert.equal(u.pinHash, undefined, 'hash PIN user lain tidak pernah dikirim');

  await rpc('so_admin_save_warehouse', { p_token: adminToken, p_code: 'NGY', p_name: 'Gudang Nogoyoso', p_sub_warehouses: ['Sub Utama'], p_areas: [{ code: 'N-01', subWarehouseName: 'Sub Utama' }] });
  const ngy = await rpc('so_admin_add_user', { p_token: adminToken, p_name: 'Rizky', p_role: 'COUNTER', p_warehouse_code: 'NGY', p_pin: '552211' });
  const ngyLogin = await rpc('so_login', { p_user_id: ngy.id, p_pin: '552211' });
  const ngyState = await rpc('so_get_state', { p_token: ngyLogin.token });
  assert.equal(Object.keys(ngyState.sessions).length, 0);
  const err = await rpc('so_save_count', { p_token: ngyLogin.token, p_item_id: itemId, p_input_qty: 1, p_input_unit: 'Rim', p_note: '' }).catch((e) => e.message);
  assert.match(String(err), /gudang lain/);
});

test('hardening 0003: lockout per-user 5x, rate-limit per perangkat, so_ping_session', async () => {
  // 1) Lockout per-user: 5 salah → akun terkunci 5 menit (penghitung tersimpan di DB).
  for (let i = 0; i < 5; i += 1) {
    const r = await rpc('so_login', { p_user_id: adminId, p_pin: '000000', p_client_key: `dev-lock-${i}` });
    assert.equal(r.ok, false);
  }
  const locked = await rpc('so_login', { p_user_id: adminId, p_pin: '482913', p_client_key: 'dev-lock-x' });
  assert.equal(locked.ok, false);
  assert.equal(locked.code, 'LOCKED');
  const lockRow = await q('select failed_attempts, locked_until from public.profiles where id = $1', [adminId]);
  assert.ok(lockRow[0].locked_until, 'locked_until harus tersimpan');
  await db.query('update public.profiles set failed_attempts = 0, locked_until = null where id = $1', [adminId]);

  // 2) Rate-limit per perangkat: 25 percobaan gagal dari satu perangkat → perangkat diblokir,
  //    tetapi perangkat lain tetap bisa login.
  const users = await rpc('so_list_users', {});
  for (let i = 0; i < 25; i += 1) {
    const target = users[i % users.length];
    const r = await rpc('so_login', { p_user_id: target.id, p_pin: '999999', p_client_key: 'dev-rate' });
    if (r.ok === false) await db.query('update public.profiles set failed_attempts = 0, locked_until = null where failed_attempts > 0');
  }
  const blocked = await rpc('so_login', { p_user_id: adminId, p_pin: '482913', p_client_key: 'dev-rate' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'DEVICE_LIMIT');
  assert.match(String(blocked.message), /perangkat ini/i);

  const ok = await rpc('so_login', { p_user_id: adminId, p_pin: '482913', p_client_key: 'dev-other' });
  assert.equal(ok.ok, true);
  assert.ok(ok.token, 'perangkat lain bisa login');

  // 3) so_ping_session memvalidasi token.
  const ping = await rpc('so_ping_session', { p_token: ok.token });
  assert.equal(ping.valid, true);
  assert.equal(ping.userId, adminId);
  await assert.rejects(() => rpc('so_ping_session', { p_token: 'tidak-valid' }), /Sesi tidak valid/i);
});
