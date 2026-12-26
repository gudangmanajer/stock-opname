-- 0007: staf dengan banyak gudang (checklist gudang pilihan) + fungsi edit staf
--
-- Latar belakang
--   Menu Pengaturan → Staf & PIN memakai checklist gudang, sehingga satu staf dapat
--   ditugaskan ke beberapa gudang. `profiles.warehouse_code` tetap dipertahankan
--   sebagai gudang utama (dipakai untuk pembuatan sesi harian), sedangkan
--   `profiles.warehouse_codes` menyimpan seluruh gudang pilihan.
--
-- Dampak keamanan
--   Semua pemeriksaan "barang/sesi milik gudang lain" sekarang memakai
--   private.has_warehouse(): Admin = semua gudang, role lain = gudang pilihannya.

-- ---------------------------------------------------------------------------
-- 1. Kolom gudang pilihan + backfill dari gudang utama
-- ---------------------------------------------------------------------------
alter table public.profiles add column if not exists warehouse_codes text[] not null default '{}';

update public.profiles
set warehouse_codes = array[warehouse_code]
where cardinality(warehouse_codes) = 0 and warehouse_code is not null;

create or replace function private.has_warehouse(p_user public.profiles, p_code text)
returns boolean language sql stable
set search_path = public, private, extensions, pg_temp
as $$
  select p_code is not null and (
    p_user.role = 'ADMIN'
    or p_code = p_user.warehouse_code
    or p_code = any (coalesce(p_user.warehouse_codes, '{}'::text[]))
  )
$$;

-- Validasi & normalisasi daftar gudang: unik, terdaftar, minimal satu.
-- Elemen pertama = gudang utama.
create or replace function private.normalize_warehouse_codes(p_codes text[], p_primary text)
returns text[] language plpgsql stable
set search_path = public, private, extensions, pg_temp
as $$
declare v_raw text[]; v_code text; v_out text[] := '{}';
begin
  v_raw := coalesce(p_codes, '{}'::text[]);
  if cardinality(v_raw) = 0 and p_primary is not null and trim(p_primary) <> '' then
    v_raw := array[trim(p_primary)];
  end if;
  foreach v_code in array v_raw loop
    v_code := upper(trim(v_code));
    if v_code = '' or v_code = any (v_out) then continue; end if;
    if not exists (select 1 from public.warehouses w where w.code = v_code) then
      raise exception 'Gudang % tidak ditemukan.', v_code;
    end if;
    v_out := v_out || v_code;
  end loop;
  if cardinality(v_out) = 0 then
    raise exception 'Pilih minimal satu gudang untuk staf ini.';
  end if;
  return v_out;
end $$;

-- ---------------------------------------------------------------------------
-- 2. JSON user menyertakan gudang pilihan
-- ---------------------------------------------------------------------------
create or replace function private.user_json(u public.profiles, p_with_hash boolean default false)
returns jsonb language sql stable
as $$
  select jsonb_build_object(
    'id', u.id, 'name', u.name, 'role', u.role, 'warehouseCode', u.warehouse_code,
    'warehouseCodes', case
      when cardinality(coalesce(u.warehouse_codes, '{}'::text[])) = 0 then jsonb_build_array(u.warehouse_code)
      else to_jsonb(u.warehouse_codes) end,
    'mustChangePin', u.must_change_pin, 'active', u.active
  ) || case when p_with_hash and u.pin_hash is not null
    then jsonb_build_object('pinHash', u.pin_hash) else '{}'::jsonb end
$$;

-- ---------------------------------------------------------------------------
-- 3. Gudang efektif: Admin semua gudang, role lain hanya gudang pilihannya
-- ---------------------------------------------------------------------------
create or replace function private.master_warehouse(p_user public.profiles, p_warehouse text)
returns text language plpgsql stable
set search_path = public, private, extensions, pg_temp
as $$
declare v_code text;
begin
  if p_warehouse is null or trim(p_warehouse) = '' then
    return p_user.warehouse_code;
  end if;
  v_code := upper(trim(p_warehouse));
  if v_code = p_user.warehouse_code then return v_code; end if;
  if not exists (select 1 from public.warehouses w where w.code = v_code) then
    raise exception 'Gudang % tidak ditemukan.', v_code;
  end if;
  if not private.has_warehouse(p_user, v_code) then
    raise exception 'Akses ditolak: gudang % bukan gudang pilihan Anda.', v_code using errcode = '42501';
  end if;
  return v_code;
end $$;

-- ---------------------------------------------------------------------------
-- 4. Tambah / edit staf dengan checklist gudang
-- ---------------------------------------------------------------------------
drop function if exists public.so_admin_add_user(text, text, text, text, text);
drop function if exists public.so_admin_update_user(text, uuid, text, text, text, boolean);

create or replace function public.so_admin_add_user(
  p_token text, p_name text, p_role text, p_warehouse_code text, p_pin text,
  p_warehouse_codes text[] default null
) returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v_user public.profiles; v public.profiles; v_codes text[];
begin
  v_user := private.auth(p_token);
  perform private.require_admin(v_user);
  if p_role not in ('ADMIN', 'SUPERVISOR', 'CHECKER', 'COUNTER') then raise exception 'Role tidak valid.'; end if;
  if p_pin is null or p_pin !~ '^[0-9]{6}$' then raise exception 'PIN awal harus 6 digit angka.'; end if;
  if trim(coalesce(p_name, '')) = '' then raise exception 'Nama wajib diisi.'; end if;
  v_codes := private.normalize_warehouse_codes(p_warehouse_codes, p_warehouse_code);
  insert into public.profiles(name, role, warehouse_code, warehouse_codes, pin_hash, must_change_pin)
  values (trim(p_name), p_role, v_codes[1], v_codes, crypt(p_pin, gen_salt('bf', 10)), true)
  returning * into v;
  return private.user_json(v, false);
end $$;

create or replace function public.so_admin_update_user(
  p_token text, p_user_id uuid, p_name text, p_role text, p_warehouse_code text,
  p_active boolean default true, p_warehouse_codes text[] default null
) returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v_user public.profiles; v public.profiles; v_codes text[];
begin
  v_user := private.auth(p_token);
  perform private.require_admin(v_user);
  if p_role not in ('ADMIN', 'SUPERVISOR', 'CHECKER', 'COUNTER') then raise exception 'Role tidak valid.'; end if;
  if trim(coalesce(p_name, '')) = '' then raise exception 'Nama wajib diisi.'; end if;
  if exists(select 1 from public.profiles where id = p_user_id and role = 'ADMIN' and (p_role <> 'ADMIN' or p_active = false))
     and (select count(*) from public.profiles where role = 'ADMIN' and active and id <> p_user_id) = 0 then
    raise exception 'Harus tersisa minimal satu Admin aktif.';
  end if;
  v_codes := private.normalize_warehouse_codes(p_warehouse_codes, p_warehouse_code);
  update public.profiles
     set name = trim(p_name), role = p_role,
         warehouse_code = v_codes[1], warehouse_codes = v_codes,
         active = coalesce(p_active, true)
   where id = p_user_id
  returning * into v;
  if not found then raise exception 'User tidak ditemukan.'; end if;
  if v.active = false then delete from public.pin_sessions where user_id = v.id; end if;
  return private.user_json(v, false);
end $$;

-- ---------------------------------------------------------------------------
-- 5. Pemeriksaan gudang memakai gudang pilihan (fungsi yang dipatch di /tmp/patched.sql)
-- ---------------------------------------------------------------------------
create or replace function public.so_save_count(
  p_token text, p_item_id uuid, p_input_qty numeric, p_input_unit text, p_note text,
  p_op_id uuid default null
) returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare
  v_user public.profiles; v_item public.session_items; v_session public.sessions;
  v_factor numeric; v_base numeric; v_status text; v_new public.session_items; v_log public.audit_logs;
  v_prev_result jsonb; v_result jsonb; v_detail text;
begin
  v_prev_result := private.op_lookup(p_op_id);
  if v_prev_result is not null then return v_prev_result; end if;

  v_user := private.auth(p_token);
  perform private.require_perm(v_user, 'formSo');

  select * into v_item from public.session_items where id = p_item_id for update;
  if not found then raise exception 'Barang tidak ditemukan.'; end if;
  select * into v_session from public.sessions where id = v_item.session_id;
  if not private.has_warehouse(v_user, v_session.warehouse_code) then
    raise exception 'Akses ditolak: barang milik gudang lain.' using errcode = '42501';
  end if;
  if v_session.status <> 'OPEN' then
    raise exception 'Sesi sudah % dan tidak bisa diubah.', lower(v_session.status);
  end if;
  if p_input_qty is null or p_input_qty < 0 or p_input_qty > 1000000000 then
    raise exception 'Qty harus angka ≥ 0.';
  end if;

  v_factor := null;
  if lower(coalesce(p_input_unit, v_item.base_unit)) = lower(v_item.base_unit) then
    v_factor := 1;
  else
    select factor_to_base into v_factor from public.item_units
     where item_id = v_item.id and lower(unit) = lower(coalesce(p_input_unit, ''));
  end if;
  if v_factor is null or v_factor <= 0 then
    raise exception 'Satuan "%" tidak dikenal untuk barang ini.', coalesce(p_input_unit, '');
  end if;

  v_base := round(p_input_qty * v_factor, 4);
  v_status := case when v_base = v_item.sys_qty then 'COUNTED' else 'VARIANCE' end;

  update public.session_items set
    phys_qty = v_base, input_qty = p_input_qty, input_unit = coalesce(p_input_unit, v_item.base_unit),
    status = v_status, note = coalesce(p_note, ''), counted_by = v_user.id, counted_at = now(),
    verified_by = null, verified_at = null, verified_note = '', version = version + 1, updated_at = now()
  where id = v_item.id
  returning * into v_new;

  if private.perm(v_user.role, 'canSeeSystemQty') then
    v_detail := format('%s %s = %s %s; status %s → %s', p_input_qty, coalesce(p_input_unit, v_item.base_unit), v_base, v_item.base_unit, v_item.status, v_status);
  else
    v_detail := format('%s %s tersimpan', p_input_qty, coalesce(p_input_unit, v_item.base_unit));
  end if;

  insert into public.audit_logs(session_id, item_id, user_id, user_name, user_role, action, item_name, detail, old_qty, new_qty, unit, status_before, status_after)
  values (v_session.id, v_item.id, v_user.id, v_user.name, v_user.role, 'COUNT', v_item.name, v_detail, v_item.phys_qty, v_base, v_item.base_unit, v_item.status, v_status)
  returning * into v_log;

  v_result := jsonb_build_object('item', private.item_json(v_new), 'log', private.log_json(v_log));
  perform private.op_record(p_op_id, v_user.id, v_result);
  return v_result;
end $$

create or replace function public.so_verify_item(
  p_token text, p_item_id uuid, p_reason text default '', p_op_id uuid default null
) returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare
  v_user public.profiles; v_item public.session_items; v_session public.sessions;
  v_new public.session_items; v_log public.audit_logs; v_prev_result jsonb; v_result jsonb;
begin
  v_prev_result := private.op_lookup(p_op_id);
  if v_prev_result is not null then return v_prev_result; end if;

  v_user := private.auth(p_token);
  perform private.require_perm(v_user, 'canVerify');

  select * into v_item from public.session_items where id = p_item_id for update;
  if not found then raise exception 'Barang tidak ditemukan.'; end if;
  select * into v_session from public.sessions where id = v_item.session_id;
  if not private.has_warehouse(v_user, v_session.warehouse_code) then
    raise exception 'Akses ditolak: barang milik gudang lain.' using errcode = '42501';
  end if;
  if v_session.status <> 'OPEN' then
    raise exception 'Sesi sudah % dan tidak bisa diubah.', lower(v_session.status);
  end if;
  if v_item.status <> 'VARIANCE' then
    raise exception 'Hanya barang berstatus Selisih (Varian) yang dapat diverifikasi.';
  end if;

  update public.session_items set
    status = 'VERIFIED', verified_by = v_user.id, verified_at = now(),
    verified_note = coalesce(p_reason, ''), version = version + 1, updated_at = now()
  where id = v_item.id
  returning * into v_new;

  insert into public.audit_logs(session_id, item_id, user_id, user_name, user_role, action, item_name, detail, old_qty, new_qty, unit, status_before, status_after)
  values (v_session.id, v_item.id, v_user.id, v_user.name, v_user.role, 'VERIFY', v_item.name,
          case when coalesce(trim(p_reason), '') = '' then 'Diverifikasi setelah recheck' else 'Diverifikasi: ' || trim(p_reason) end,
          v_item.phys_qty, v_item.phys_qty, v_item.base_unit, v_item.status, 'VERIFIED')
  returning * into v_log;

  v_result := jsonb_build_object('item', private.item_json(v_new), 'log', private.log_json(v_log));
  perform private.op_record(p_op_id, v_user.id, v_result);
  return v_result;
end $$

create or replace function public.so_add_found_item(
  p_token text, p_session_code text, p_payload jsonb, p_op_id uuid default null
) returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare
  v_user public.profiles; v_session public.sessions; v_item public.session_items;
  v_report text; v_qty numeric; v_status text; v_log public.audit_logs; v_result jsonb;
  v_prev_result jsonb; v_sku text; v_area_id uuid; v_sub_id uuid;
begin
  v_prev_result := private.op_lookup(p_op_id);
  if v_prev_result is not null then return v_prev_result; end if;

  v_user := private.auth(p_token);
  perform private.require_perm(v_user, 'formSo');

  select * into v_session from public.sessions where code = p_session_code;
  if not found then raise exception 'Sesi tidak ditemukan.'; end if;
  if not private.has_warehouse(v_user, v_session.warehouse_code) then
    raise exception 'Akses ditolak: sesi milik gudang lain.' using errcode = '42501';
  end if;
  if v_session.status <> 'OPEN' then raise exception 'Sesi sudah % dan tidak bisa diubah.', lower(v_session.status); end if;

  v_report := trim(coalesce(p_payload ->> 'name', ''));
  if v_report = '' or length(v_report) > 200 then raise exception 'Nama barang wajib diisi (maks 200 karakter).'; end if;

  v_sku := trim(coalesce(p_payload ->> 'sku', ''));
  if v_sku = '' then v_sku := 'FOUND-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8)); end if;

  begin v_area_id := nullif(p_payload ->> 'areaId', '')::uuid; exception when others then v_area_id := null; end;
  begin v_sub_id := nullif(p_payload ->> 'subWarehouseId', '')::uuid; exception when others then v_sub_id := null; end;

  v_qty := nullif(p_payload ->> 'inputQty', '')::numeric;
  if v_qty is not null and (v_qty < 0 or v_qty > 1000000000) then raise exception 'Qty tidak valid.'; end if;
  v_status := case when v_qty is null then 'PENDING' when v_qty = 0 then 'COUNTED' else 'VARIANCE' end;

  insert into public.session_items(session_id, sku, barcode, name, sub_warehouse_id, area_id, base_unit, sys_qty,
    phys_qty, input_qty, input_unit, status, note, is_found_item, counted_by, counted_at)
  values (v_session.id, v_sku, v_sku, v_report, v_sub_id, v_area_id, coalesce(nullif(trim(p_payload ->> 'baseUnit'), ''), 'Pcs'), 0,
    v_qty, v_qty, coalesce(nullif(trim(p_payload ->> 'baseUnit'), ''), 'Pcs'), v_status, coalesce(p_payload ->> 'note', ''), true,
    case when v_qty is null then null else v_user.id end, case when v_qty is null then null else now() end)
  returning * into v_item;

  insert into public.audit_logs(session_id, item_id, user_id, user_name, user_role, action, item_name, detail, new_qty, unit, status_after)
  values (v_session.id, v_item.id, v_user.id, v_user.name, v_user.role, 'ADD_FOUND', v_item.name,
          'Barang temuan ditambahkan', v_qty, v_item.base_unit, v_status)
  returning * into v_log;

  v_result := jsonb_build_object(
    'item', private.item_json(v_item)
      || jsonb_build_object('sessionCode', v_session.code)
      || jsonb_build_object('subWarehouse', (select sw.name from public.sub_warehouses sw where sw.id = v_sub_id))
      || jsonb_build_object('area', (select a.code from public.areas a where a.id = v_area_id)),
    'log', private.log_json(v_log)
  );
  perform private.op_record(p_op_id, v_user.id, v_result);
  return v_result;
end $$

create or replace function public.so_create_session(
  p_token text, p_warehouse_code text, p_code text, p_note text default ''
) returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v_user public.profiles; v_wh text; v_code text; v public.sessions;
begin
  v_user := private.auth(p_token);
  v_wh := coalesce(nullif(p_warehouse_code, ''), v_user.warehouse_code);
  if not private.has_warehouse(v_user, v_wh) and v_user.role not in ('ADMIN', 'SUPERVISOR') then
    raise exception 'Akses ditolak: hanya bisa membuat sesi untuk gudang sendiri.' using errcode = '42501';
  end if;
  v_code := trim(coalesce(p_code, ''));
  if v_code !~ '^[A-Za-z0-9][A-Za-z0-9_-]{2,40}$' then
    raise exception 'Kode sesi tidak valid.';
  end if;
  insert into public.sessions(code, warehouse_code, note, created_by)
  values (v_code, v_wh, coalesce(p_note, ''), v_user.id)
  on conflict (code) do nothing;
  select * into v from public.sessions where code = v_code;
  return jsonb_build_object('id', v.id, 'code', v.code, 'warehouseCode', v.warehouse_code, 'status', v.status,
    'note', v.note, 'createdAt', v.created_at, 'closedAt', v.closed_at, 'items', '[]'::jsonb, 'auditLogs', '[]'::jsonb);
end $$

create or replace function public.so_set_session_status(p_token text, p_code text, p_status text)
returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v_user public.profiles; v public.sessions; v_log public.audit_logs;
begin
  v_user := private.auth(p_token);
  perform private.require_perm(v_user, 'canManageSessions');
  if p_status not in ('OPEN', 'LOCKED', 'CLOSED') then raise exception 'Status sesi tidak valid.'; end if;
  select * into v from public.sessions where code = p_code for update;
  if not found then raise exception 'Sesi tidak ditemukan.'; end if;
  if not private.has_warehouse(v_user, v.warehouse_code) then
    raise exception 'Akses ditolak: sesi milik gudang lain.' using errcode = '42501';
  end if;
  update public.sessions set
    status = p_status,
    closed_at = case when p_status = 'OPEN' then null else now() end,
    closed_by = case when p_status = 'OPEN' then null else v_user.id end
  where id = v.id returning * into v;
  insert into public.audit_logs(session_id, user_id, user_name, user_role, action, item_name, detail, status_after)
  values (v.id, v_user.id, v_user.name, v_user.role, 'SESSION_' || p_status, v.code, 'Status sesi diubah menjadi ' || p_status, p_status)
  returning * into v_log;
  return jsonb_build_object('session', jsonb_build_object('code', v.code, 'status', v.status, 'closedAt', v.closed_at),
    'log', private.log_json(v_log));
end $$

create or replace function public.so_import_items(
  p_token text, p_session_code text, p_items jsonb
) returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare
  v_user public.profiles; v_session public.sessions; v_item jsonb; v_sku text; v_name text;
  v_sys numeric; v_unit text; v_barcode text; v_area_id uuid; v_sub_id uuid; v_units jsonb; v_u jsonb;
  v_inserted int := 0; v_updated int := 0; v_skipped int := 0; v_total int := 0; v_row_id uuid; v_existed boolean;
begin
  v_user := private.auth(p_token);
  perform private.require_perm(v_user, 'settings');
  select * into v_session from public.sessions where code = p_session_code;
  if not found then raise exception 'Sesi tidak ditemukan.'; end if;
  if not private.has_warehouse(v_user, v_session.warehouse_code) then
    raise exception 'Akses ditolak: sesi milik gudang lain.' using errcode = '42501';
  end if;
  if v_session.status <> 'OPEN' then raise exception 'Sesi sudah % dan tidak bisa diubah.', lower(v_session.status); end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' then raise exception 'Data item harus berupa array.'; end if;
  if jsonb_array_length(p_items) > 2000 then raise exception 'Maksimal 2000 item per import.'; end if;

  for v_item in select * from jsonb_array_elements(p_items) loop
    v_total := v_total + 1;
    v_sku := trim(coalesce(v_item ->> 'sku', ''));
    v_name := trim(coalesce(v_item ->> 'name', ''));
    if v_sku = '' or v_name = '' then v_skipped := v_skipped + 1; continue; end if;
    v_sys := coalesce(nullif(v_item ->> 'sysQty', '')::numeric, 0);
    if v_sys < 0 or v_sys > 1000000000 then v_skipped := v_skipped + 1; continue; end if;
    v_unit := coalesce(nullif(trim(v_item ->> 'baseUnit'), ''), 'Pcs');
    v_barcode := coalesce(nullif(trim(v_item ->> 'barcode'), ''), v_sku);
    begin v_area_id := nullif(v_item ->> 'areaId', '')::uuid; exception when others then v_area_id := null; end;
    begin v_sub_id := nullif(v_item ->> 'subWarehouseId', '')::uuid; exception when others then v_sub_id := null; end;
    if v_area_id is not null and not exists(select 1 from public.areas where id = v_area_id and warehouse_code = v_session.warehouse_code) then v_area_id := null; end if;
    if v_sub_id is not null and not exists(select 1 from public.sub_warehouses where id = v_sub_id and warehouse_code = v_session.warehouse_code) then v_sub_id := null; end if;

    v_existed := exists (
      select 1 from public.session_items
      where session_id = v_session.id and sku = v_sku
        and area_id is not distinct from v_area_id
        and sub_warehouse_id is not distinct from v_sub_id
    );

    insert into public.session_items(session_id, sku, barcode, name, sub_warehouse_id, area_id, base_unit, sys_qty)
    values (v_session.id, v_sku, v_barcode, v_name, v_sub_id, v_area_id, v_unit, v_sys)
    on conflict (session_id, sku, area_id, sub_warehouse_id) do update
      set barcode = excluded.barcode, name = excluded.name,
          base_unit = excluded.base_unit, sys_qty = excluded.sys_qty, updated_at = now()
      where public.session_items.status = 'PENDING'
    returning id into v_row_id;

    if v_row_id is null then
      v_skipped := v_skipped + 1; -- sudah dihitung, jangan timpa
      continue;
    end if;
    if v_existed then v_updated := v_updated + 1; else v_inserted := v_inserted + 1; end if;

    v_units := coalesce(v_item -> 'units', '[]'::jsonb);
    if jsonb_typeof(v_units) = 'array' then
      for v_u in select * from jsonb_array_elements(v_units) loop
        if coalesce(trim(v_u ->> 'unit'), '') = '' then continue; end if;
        if lower(trim(v_u ->> 'unit')) = lower(v_unit) then continue; end if;
        if coalesce((v_u ->> 'factorToBase')::numeric, 0) <= 0 then continue; end if;
        insert into public.item_units(item_id, unit, factor_to_base)
        values (v_row_id, lower(trim(v_u ->> 'unit')), (v_u ->> 'factorToBase')::numeric)
        on conflict (item_id, unit) do update set factor_to_base = excluded.factor_to_base;
      end loop;
    end if;
  end loop;

  return jsonb_build_object('total', v_total, 'inserted', v_inserted, 'updated', v_updated, 'skipped', v_skipped);
end $$

create or replace function public.so_admin_update_item_units(
  p_token text, p_item_id uuid, p_units jsonb, p_op_id uuid default null
) returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v_user public.profiles; v_item public.session_items; v_session public.sessions; v_unit jsonb; v_result jsonb;
        v_prev_result jsonb;
begin
  v_prev_result := private.op_lookup(p_op_id);
  if v_prev_result is not null then return v_prev_result; end if;

  v_user := private.auth(p_token);
  perform private.require_perm(v_user, 'settings');
  select * into v_item from public.session_items where id = p_item_id for update;
  if not found then raise exception 'Barang tidak ditemukan.'; end if;
  select * into v_session from public.sessions where id = v_item.session_id;
  if not private.has_warehouse(v_user, v_session.warehouse_code) then
    raise exception 'Akses ditolak: barang milik gudang lain.' using errcode = '42501';
  end if;
  if p_units is null or jsonb_typeof(p_units) <> 'array' then raise exception 'Format konversi tidak valid.'; end if;

  delete from public.item_units where item_id = v_item.id;
  for v_unit in select * from jsonb_array_elements(p_units) loop
    if coalesce(trim(v_unit ->> 'unit'), '') = '' then raise exception 'Nama satuan wajib diisi.'; end if;
    if lower(trim(v_unit ->> 'unit')) = lower(v_item.base_unit) then raise exception 'Satuan konversi tidak boleh sama dengan satuan dasar.'; end if;
    if (v_unit ->> 'factorToBase')::numeric <= 0 then raise exception 'Faktor konversi harus > 0.'; end if;
    insert into public.item_units(item_id, unit, factor_to_base)
    values (v_item.id, lower(trim(v_unit ->> 'unit')), (v_unit ->> 'factorToBase')::numeric)
    on conflict (item_id, unit) do nothing;
  end loop;

  v_result := jsonb_build_object('itemId', v_item.id, 'units', coalesce((
    select jsonb_agg(jsonb_build_object('unit', unit, 'factorToBase', factor_to_base) order by unit)
    from public.item_units where item_id = v_item.id
  ), '[]'::jsonb));
  perform private.op_record(p_op_id, v_user.id, v_result);
  return v_result;
end $$

create or replace function public.so_master_generate_items(p_token text, p_session_code text)
returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare
  v_user public.profiles; v_session public.sessions; v_row record; v_id uuid;
  v_inserted int := 0; v_updated int := 0; v_skipped int := 0; v_total int := 0;
  v_sys numeric; v_unit text; v_existed boolean;
begin
  v_user := private.auth(p_token);
  perform private.require_perm(v_user, 'settings');
  select * into v_session from public.sessions where code = p_session_code;
  if not found then raise exception 'Sesi tidak ditemukan.'; end if;
  if not private.has_warehouse(v_user, v_session.warehouse_code) then
    raise exception 'Akses ditolak: sesi milik gudang lain.' using errcode = '42501';
  end if;
  if v_session.status <> 'OPEN' then
    raise exception 'Sesi sudah % dan tidak bisa diubah.', lower(v_session.status);
  end if;

  for v_row in
    select m.sku, m.name, m.base_unit, m.qty as master_qty,
           l.area_id, l.sub_warehouse_id, coalesce(l.qty, 0) as loc_qty,
           row_number() over (
             partition by m.sku
             order by (l.area_code is null), l.area_code, l.sub_warehouse_name
           ) as rn
    from public.stock_master m
    left join public.stock_locations l
      on l.warehouse_code = m.warehouse_code and l.sku = m.sku
    where m.warehouse_code = v_session.warehouse_code
  loop
    v_total := v_total + 1;
    -- Qty sistem: pakai qty per area bila ada, selain itu qty master ditaruh di lokasi pertama.
    if v_row.loc_qty > 0 then
      v_sys := v_row.loc_qty;
    elsif v_row.rn = 1 then
      v_sys := v_row.master_qty;
    else
      v_sys := 0;
    end if;
    v_unit := coalesce(nullif(v_row.base_unit, ''), 'Pcs');

    v_existed := exists (
      select 1 from public.session_items
      where session_id = v_session.id and sku = v_row.sku
        and area_id is not distinct from v_row.area_id
        and sub_warehouse_id is not distinct from v_row.sub_warehouse_id
    );

    v_id := null;
    insert into public.session_items(session_id, sku, barcode, name, sub_warehouse_id, area_id, base_unit, sys_qty)
    values (v_session.id, v_row.sku, v_row.sku, v_row.name, v_row.sub_warehouse_id, v_row.area_id, v_unit, v_sys)
    on conflict (session_id, sku, area_id, sub_warehouse_id) do update
      set name = excluded.name, base_unit = excluded.base_unit, sys_qty = excluded.sys_qty, updated_at = now()
      where public.session_items.status = 'PENDING'
    returning id into v_id;

    if v_id is null then v_skipped := v_skipped + 1; continue; end if;

    insert into public.item_units(item_id, unit, factor_to_base)
    select v_id, c.unit, c.factor_to_base
    from public.item_conversions c
    where c.warehouse_code = v_session.warehouse_code
      and c.sku = v_row.sku
      and lower(c.unit) <> lower(v_unit)
    on conflict (item_id, unit) do update set factor_to_base = excluded.factor_to_base;

    if v_existed then v_updated := v_updated + 1; else v_inserted := v_inserted + 1; end if;
  end loop;

  return jsonb_build_object('ok', true, 'total', v_total, 'inserted', v_inserted,
    'updated', v_updated, 'skipped', v_skipped, 'sessionCode', v_session.code);
end $$
-- ---------------------------------------------------------------------------
-- 6. Hak eksekusi untuk fungsi public API
-- ---------------------------------------------------------------------------
do $$
declare r record;
begin
  for r in
    select p.oid::regprocedure as sig
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname like 'so\_%'
  loop
    execute format('revoke all on function %s from public;', r.sig);
    execute format('grant execute on function %s to anon, authenticated;', r.sig);
  end loop;
end $$;
