-- ============================================================================
-- Stock Opname v2 — API RPC (SECURITY DEFINER)
-- Semua akses data lewat fungsi di bawah ini. Tabel tidak bisa diakses langsung.
-- Autentikasi: token acak dari so_login() (disimpan sebagai hash SHA-256).
-- Otorisasi: role + app_settings.role_permissions, dicek di server.
-- Idempotency: p_op_id (outbox offline) dicatat di applied_ops.
-- Jalankan setelah 0001_schema.sql.
-- ============================================================================

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Helper internal
-- ---------------------------------------------------------------------------
create or replace function private.hash_token(p_token text)
returns text language sql immutable
as $$ select encode(digest(convert_to(coalesce(p_token, ''), 'UTF8'), 'sha256'), 'hex') $$;

create or replace function private.perm(p_role text, p_key text)
returns boolean language sql stable
as $$
  select coalesce(
    (select (value -> p_role ->> p_key)::boolean from public.app_settings where key = 'role_permissions'),
    false
  )
$$;

create or replace function private.user_json(u public.profiles, p_with_hash boolean default false)
returns jsonb language sql stable
as $$
  select jsonb_build_object(
    'id', u.id, 'name', u.name, 'role', u.role, 'warehouseCode', u.warehouse_code,
    'mustChangePin', u.must_change_pin, 'active', u.active
  ) || case when p_with_hash and u.pin_hash is not null
    then jsonb_build_object('pinHash', u.pin_hash) else '{}'::jsonb end
$$;

create or replace function private.item_json(i public.session_items)
returns jsonb language sql stable
as $$
  select jsonb_build_object(
    'id', i.id, 'sku', i.sku, 'barcode', i.barcode, 'name', i.name,
    'subWarehouseId', i.sub_warehouse_id, 'areaId', i.area_id,
    'baseUnit', i.base_unit, 'sysQty', i.sys_qty, 'physQty', i.phys_qty,
    'inputQty', i.input_qty, 'inputUnit', i.input_unit, 'status', i.status,
    'note', i.note, 'isFoundItem', i.is_found_item,
    'countedAt', i.counted_at, 'verifiedAt', i.verified_at, 'verifiedNote', i.verified_note,
    'version', i.version, 'updatedAt', i.updated_at,
    'units', coalesce((
      select jsonb_agg(jsonb_build_object('unit', u.unit, 'factorToBase', u.factor_to_base) order by u.unit)
      from public.item_units u where u.item_id = i.id
    ), '[]'::jsonb)
  )
$$;

create or replace function private.log_json(l public.audit_logs)
returns jsonb language sql stable
as $$
  select jsonb_build_object(
    'id', l.id, 'sessionId', l.session_id, 'itemId', l.item_id,
    'user', l.user_name, 'userRole', l.user_role, 'action', l.action,
    'itemName', l.item_name, 'detail', l.detail,
    'oldQty', l.old_qty, 'newQty', l.new_qty, 'unit', l.unit,
    'statusBefore', l.status_before, 'statusAfter', l.status_after,
    'time', l.created_at
  )
$$;

-- Blind count: Counter (tanpa canSeeSystemQty) tidak boleh menerima angka stok sistem,
-- status selisih/verifikasi, maupun nilai lama/baru di audit log.
create or replace function private.item_json_for(i public.session_items, p_can_see boolean)
returns jsonb language sql stable
as $$
  select case when p_can_see then private.item_json(i)
    else jsonb_build_object(
      'id', i.id, 'sku', i.sku, 'barcode', i.barcode, 'name', i.name,
      'subWarehouseId', i.sub_warehouse_id, 'areaId', i.area_id,
      'baseUnit', i.base_unit, 'sysQty', null, 'physQty', i.phys_qty,
      'inputQty', i.input_qty, 'inputUnit', i.input_unit,
      'status', case when i.status = 'PENDING' then 'PENDING' else 'COUNTED' end,
      'note', i.note, 'isFoundItem', i.is_found_item,
      'countedAt', i.counted_at, 'verifiedAt', null, 'verifiedNote', '',
      'version', i.version, 'updatedAt', i.updated_at,
      'units', coalesce((
        select jsonb_agg(jsonb_build_object('unit', u.unit, 'factorToBase', u.factor_to_base) order by u.unit)
        from public.item_units u where u.item_id = i.id
      ), '[]'::jsonb)
    )
  end
$$;

create or replace function private.log_json_for(l public.audit_logs, p_can_see boolean)
returns jsonb language sql stable
as $$
  select case when p_can_see then private.log_json(l)
    else jsonb_build_object(
      'id', l.id, 'sessionId', l.session_id, 'itemId', l.item_id,
      'user', l.user_name, 'userRole', l.user_role, 'action', l.action,
      'itemName', l.item_name, 'detail', l.detail,
      'oldQty', null, 'newQty', null, 'unit', '',
      'statusBefore', null, 'statusAfter', null,
      'time', l.created_at
    )
  end
$$;

-- Autentikasi token -> profile. Raise '28000' bila token tidak valid.
create or replace function private.auth(p_token text)
returns public.profiles language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v public.profiles;
begin
  if p_token is null or length(p_token) < 32 then
    raise exception 'Sesi tidak valid. Silakan login ulang.' using errcode = '28000';
  end if;
  select pr.* into v
  from public.pin_sessions ps
  join public.profiles pr on pr.id = ps.user_id
  where ps.token_hash = private.hash_token(p_token)
    and ps.expires_at > now()
    and pr.active;
  if not found then
    raise exception 'Sesi kedaluwarsa. Silakan login ulang.' using errcode = '28000';
  end if;
  update public.pin_sessions set last_seen_at = now() where token_hash = private.hash_token(p_token);
  return v;
end $$;

create or replace function private.require_perm(p_user public.profiles, p_key text)
returns void language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
begin
  if not private.perm(p_user.role, p_key) then
    raise exception 'Akses ditolak: role % tidak memiliki izin "%".', p_user.role, p_key using errcode = '42501';
  end if;
end $$;

create or replace function private.require_admin(p_user public.profiles)
returns void language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
begin
  if p_user.role <> 'ADMIN' then
    raise exception 'Akses ditolak: hanya Admin yang dapat mengelola staf dan hak akses.' using errcode = '42501';
  end if;
end $$;

-- Idempotency helper: mengembalikan hasil sebelumnya (atau NULL) bila op_id sudah pernah diproses.
create or replace function private.op_lookup(p_op_id uuid)
returns jsonb language sql security definer
set search_path = public, private, extensions, pg_temp
as $$
  select a.result from public.applied_ops a where a.op_id = p_op_id
$$;

create or replace function private.op_record(p_op_id uuid, p_user uuid, p_result jsonb)
returns void language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
begin
  if p_op_id is null then return; end if;
  insert into public.applied_ops(op_id, user_id, result)
  values (p_op_id, p_user, p_result)
  on conflict (op_id) do nothing;
end $$;

-- ---------------------------------------------------------------------------
-- Bootstrap & daftar user (tanpa token)
-- ---------------------------------------------------------------------------
create or replace function public.so_has_admin()
returns boolean language sql security definer
set search_path = public, private, extensions, pg_temp
as $$ select exists(select 1 from public.profiles) $$;

create or replace function public.so_list_users()
returns jsonb language sql security definer
set search_path = public, private, extensions, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', u.id, 'name', u.name, 'role', u.role, 'warehouseCode', u.warehouse_code,
    'mustChangePin', u.must_change_pin, 'active', u.active
  ) order by u.name), '[]'::jsonb)
  from public.profiles u
  where u.active
$$;

-- Hanya boleh dipanggil sekali saat belum ada user sama sekali (menggantikan PIN default 1234).
create or replace function public.so_claim_admin(
  p_name text, p_warehouse_code text, p_warehouse_name text, p_pin text
) returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v public.profiles; v_code text;
begin
  if exists(select 1 from public.profiles) then
    raise exception 'Admin sudah ada. Minta admin menambah user.';
  end if;
  if p_pin is null or p_pin !~ '^[0-9]{6}$' then
    raise exception 'PIN harus 6 digit angka.';
  end if;
  v_code := upper(regexp_replace(coalesce(p_warehouse_code, 'PCL'), '[^A-Za-z0-9_-]', '', 'g'));
  if v_code = '' then v_code := 'PCL'; end if;
  insert into public.warehouses(code, name)
  values (v_code, coalesce(nullif(trim(p_warehouse_name), ''), v_code))
  on conflict (code) do nothing;
  insert into public.profiles(name, role, warehouse_code, pin_hash, must_change_pin)
  values (trim(p_name), 'ADMIN', v_code, crypt(p_pin, gen_salt('bf', 10)), false)
  returning * into v;
  return private.user_json(v, true);
end $$;

-- ---------------------------------------------------------------------------
-- Login / logout / ganti PIN
-- ---------------------------------------------------------------------------
create or replace function public.so_login(p_user_id uuid, p_pin text)
returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v public.profiles; v_token text; v_exp timestamptz := now() + interval '12 hours';
begin
  select * into v from public.profiles where id = p_user_id and active for update;
  if not found then
    raise exception 'User tidak ditemukan atau nonaktif.';
  end if;
  if v.locked_until is not null and v.locked_until > now() then
    raise exception 'Terlalu banyak percobaan. Coba lagi dalam beberapa menit.';
  end if;
  if v.pin_hash is null or v.pin_hash <> crypt(coalesce(p_pin, ''), v.pin_hash) then
    update public.profiles
       set failed_attempts = failed_attempts + 1,
           locked_until = case when failed_attempts + 1 >= 5 then now() + interval '5 minutes' else locked_until end
     where id = v.id;
    raise exception 'PIN salah.';
  end if;
  update public.profiles set failed_attempts = 0, locked_until = null where id = v.id;
  v_token := encode(gen_random_bytes(32), 'hex');
  delete from public.pin_sessions where expires_at < now();
  insert into public.pin_sessions(token_hash, user_id, expires_at)
  values (private.hash_token(v_token), v.id, v_exp);
  return jsonb_build_object('token', v_token, 'expiresAt', v_exp, 'user', private.user_json(v, true));
end $$;

create or replace function public.so_logout(p_token text)
returns boolean language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
begin
  delete from public.pin_sessions where token_hash = private.hash_token(p_token);
  return true;
end $$;

create or replace function public.so_change_pin(p_token text, p_old_pin text, p_new_pin text)
returns boolean language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v public.profiles;
begin
  v := private.auth(p_token);
  if p_new_pin is null or p_new_pin !~ '^[0-9]{6}$' then
    raise exception 'PIN baru harus 6 digit angka.';
  end if;
  if v.pin_hash is not null and v.pin_hash <> crypt(coalesce(p_old_pin, ''), v.pin_hash) then
    raise exception 'PIN lama salah.';
  end if;
  update public.profiles
     set pin_hash = crypt(p_new_pin, gen_salt('bf', 10)), must_change_pin = false, failed_attempts = 0, locked_until = null
   where id = v.id;
  delete from public.pin_sessions where user_id = v.id and token_hash <> private.hash_token(p_token);
  return true;
end $$;

-- ---------------------------------------------------------------------------
-- State snapshot (per gudang user)
-- ---------------------------------------------------------------------------
create or replace function public.so_get_state(p_token text)
returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v public.profiles; v_sessions jsonb; v_wh jsonb; v_users jsonb; v_perms jsonb; v_drive text;
        v_see boolean;
begin
  v := private.auth(p_token);
  v_see := private.perm(v.role, 'canSeeSystemQty');

  select coalesce(jsonb_object_agg(s.code, jsonb_build_object(
    'id', s.id, 'code', s.code, 'warehouseCode', s.warehouse_code, 'status', s.status,
    'note', s.note, 'createdAt', s.created_at, 'closedAt', s.closed_at,
    'items', coalesce((
      select jsonb_agg(private.item_json_for(i, v_see) || jsonb_build_object(
        'sessionCode', s.code, 'subWarehouse', sw.name, 'area', a.code
      ) order by i.sku)
      from public.session_items i
      left join public.sub_warehouses sw on sw.id = i.sub_warehouse_id
      left join public.areas a on a.id = i.area_id
      where i.session_id = s.id
    ), '[]'::jsonb),
    'auditLogs', coalesce((
      select jsonb_agg(x.log_json order by x.created_at)
      from (
        select l.created_at, private.log_json_for(l, v_see) as log_json
        from public.audit_logs l
        where l.session_id = s.id
        order by l.created_at desc
        limit 500
      ) x
    ), '[]'::jsonb)
  )), '{}'::jsonb)
  into v_sessions
  from public.sessions s
  where s.warehouse_code = v.warehouse_code;

  select coalesce(jsonb_agg(jsonb_build_object(
    'code', w.code, 'name', w.name,
    'subWarehouses', coalesce((select jsonb_agg(jsonb_build_object('id', sw.id, 'name', sw.name) order by sw.name)
                               from public.sub_warehouses sw where sw.warehouse_code = w.code), '[]'::jsonb),
    'areas', coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'code', a.code, 'subWarehouseId', a.sub_warehouse_id) order by a.code)
                       from public.areas a where a.warehouse_code = w.code), '[]'::jsonb)
  ) order by w.code), '[]'::jsonb)
  into v_wh from public.warehouses w;

  -- Hash PIN user lain TIDAK pernah dikirim ke klien; hanya user yang sedang login
  -- yang menerima pinHash-nya sendiri (untuk login online/offline di perangkat itu).
  select coalesce(jsonb_agg(private.user_json(u, false) order by u.name), '[]'::jsonb)
  into v_users from public.profiles u;

  select value into v_perms from public.app_settings where key = 'role_permissions';
  select value ->> 'url' into v_drive from public.app_settings where key = 'drive';

  return jsonb_build_object(
    'user', private.user_json(v, true),
    'warehouses', v_wh,
    'users', v_users,
    'rolePermissions', coalesce(v_perms, '{}'::jsonb),
    'driveUrl', coalesce(v_drive, ''),
    'sessions', v_sessions
  );
end $$;

-- ---------------------------------------------------------------------------
-- Operasi harian (Counter / Checker / Supervisor / Admin)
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
  if v_session.warehouse_code <> v_user.warehouse_code then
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
end $$;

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
  if v_session.warehouse_code <> v_user.warehouse_code then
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
end $$;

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
  if v_session.warehouse_code <> v_user.warehouse_code then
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
end $$;

-- ---------------------------------------------------------------------------
-- Sesi stock opname
-- ---------------------------------------------------------------------------
create or replace function public.so_create_session(
  p_token text, p_warehouse_code text, p_code text, p_note text default ''
) returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v_user public.profiles; v_wh text; v_code text; v public.sessions;
begin
  v_user := private.auth(p_token);
  v_wh := coalesce(nullif(p_warehouse_code, ''), v_user.warehouse_code);
  if v_wh <> v_user.warehouse_code and v_user.role not in ('ADMIN', 'SUPERVISOR') then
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
end $$;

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
  if v.warehouse_code <> v_user.warehouse_code then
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
end $$;

-- ---------------------------------------------------------------------------
-- Admin: user, PIN, konversi satuan, pengaturan
-- ---------------------------------------------------------------------------
create or replace function public.so_admin_add_user(
  p_token text, p_name text, p_role text, p_warehouse_code text, p_pin text
) returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v_user public.profiles; v public.profiles;
begin
  v_user := private.auth(p_token);
  perform private.require_admin(v_user);
  if p_role not in ('ADMIN', 'SUPERVISOR', 'CHECKER', 'COUNTER') then raise exception 'Role tidak valid.'; end if;
  if p_pin is null or p_pin !~ '^[0-9]{6}$' then raise exception 'PIN awal harus 6 digit angka.'; end if;
  if not exists(select 1 from public.warehouses where code = p_warehouse_code) then raise exception 'Gudang tidak ditemukan.'; end if;
  insert into public.profiles(name, role, warehouse_code, pin_hash, must_change_pin)
  values (trim(p_name), p_role, p_warehouse_code, crypt(p_pin, gen_salt('bf', 10)), true)
  returning * into v;
  return private.user_json(v, false);
end $$;

create or replace function public.so_admin_update_user(
  p_token text, p_user_id uuid, p_name text, p_role text, p_warehouse_code text, p_active boolean
) returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v_user public.profiles; v public.profiles;
begin
  v_user := private.auth(p_token);
  perform private.require_admin(v_user);
  if p_role not in ('ADMIN', 'SUPERVISOR', 'CHECKER', 'COUNTER') then raise exception 'Role tidak valid.'; end if;
  if exists(select 1 from public.profiles where id = p_user_id and role = 'ADMIN' and (p_role <> 'ADMIN' or p_active = false))
     and (select count(*) from public.profiles where role = 'ADMIN' and active and id <> p_user_id) = 0 then
    raise exception 'Harus tersisa minimal satu Admin aktif.';
  end if;
  update public.profiles set name = trim(p_name), role = p_role, warehouse_code = p_warehouse_code, active = coalesce(p_active, true)
  where id = p_user_id returning * into v;
  if not found then raise exception 'User tidak ditemukan.'; end if;
  if v.active = false then delete from public.pin_sessions where user_id = v.id; end if;
  return private.user_json(v, false);
end $$;

create or replace function public.so_admin_save_warehouse(
  p_token text, p_code text, p_name text, p_sub_warehouses jsonb, p_areas jsonb
) returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare
  v_user public.profiles; v_code text; v_sub text; v_area jsonb; v_sub_id uuid; v_keep_subs text[] := '{}'; v_keep_areas text[] := '{}';
begin
  v_user := private.auth(p_token);
  perform private.require_perm(v_user, 'settings');
  v_code := upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9_-]', '', 'g'));
  if v_code = '' then raise exception 'Kode gudang wajib diisi (huruf/angka/-/_).'; end if;
  insert into public.warehouses(code, name) values (v_code, coalesce(nullif(trim(p_name), ''), v_code))
  on conflict (code) do update set name = excluded.name;

  for v_sub in select trim(x) from jsonb_array_elements_text(coalesce(p_sub_warehouses, '[]'::jsonb)) x where trim(x) <> '' loop
    insert into public.sub_warehouses(warehouse_code, name) values (v_code, v_sub)
    on conflict (warehouse_code, name) do nothing;
    v_keep_subs := array_append(v_keep_subs, v_sub);
  end loop;
  delete from public.sub_warehouses where warehouse_code = v_code and not (name = any(v_keep_subs));

  for v_area in select * from jsonb_array_elements(coalesce(p_areas, '[]'::jsonb)) loop
    if coalesce(trim(v_area ->> 'code'), '') = '' then continue; end if;
    v_sub_id := null;
    if coalesce(trim(v_area ->> 'subWarehouseName'), '') <> '' then
      select id into v_sub_id from public.sub_warehouses
       where warehouse_code = v_code and name = trim(v_area ->> 'subWarehouseName');
    end if;
    insert into public.areas(warehouse_code, sub_warehouse_id, code)
    values (v_code, v_sub_id, trim(v_area ->> 'code'))
    on conflict (warehouse_code, code) do update set sub_warehouse_id = excluded.sub_warehouse_id;
    v_keep_areas := array_append(v_keep_areas, trim(v_area ->> 'code'));
  end loop;
  delete from public.areas where warehouse_code = v_code and not (code = any(v_keep_areas));

  return jsonb_build_object('code', v_code, 'name', (select name from public.warehouses where code = v_code));
end $$;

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
  if v_session.warehouse_code <> v_user.warehouse_code then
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

    v_existed := exists(select 1 from public.session_items where session_id = v_session.id and sku = v_sku);

    insert into public.session_items(session_id, sku, barcode, name, sub_warehouse_id, area_id, base_unit, sys_qty)
    values (v_session.id, v_sku, v_barcode, v_name, v_sub_id, v_area_id, v_unit, v_sys)
    on conflict (session_id, sku) do update
      set barcode = excluded.barcode, name = excluded.name, sub_warehouse_id = excluded.sub_warehouse_id,
          area_id = excluded.area_id, base_unit = excluded.base_unit, sys_qty = excluded.sys_qty, updated_at = now()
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
end $$;

create or replace function public.so_admin_reset_pin(
  p_token text, p_user_id uuid, p_new_pin text
) returns boolean language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v_user public.profiles;
begin
  v_user := private.auth(p_token);
  perform private.require_admin(v_user);
  if p_new_pin is null or p_new_pin !~ '^[0-9]{6}$' then raise exception 'PIN baru harus 6 digit angka.'; end if;
  update public.profiles set pin_hash = crypt(p_new_pin, gen_salt('bf', 10)), must_change_pin = true,
         failed_attempts = 0, locked_until = null where id = p_user_id;
  if not found then raise exception 'User tidak ditemukan.'; end if;
  delete from public.pin_sessions where user_id = p_user_id;
  return true;
end $$;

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
  if v_session.warehouse_code <> v_user.warehouse_code then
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
end $$;

create or replace function public.so_admin_save_settings(
  p_token text, p_role_permissions jsonb, p_drive_url text default null
) returns boolean language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v_user public.profiles;
begin
  v_user := private.auth(p_token);
  perform private.require_admin(v_user);
  if p_role_permissions is not null then
    if jsonb_typeof(p_role_permissions) <> 'object' then raise exception 'Format permission tidak valid.'; end if;
    insert into public.app_settings(key, value, updated_at) values ('role_permissions', p_role_permissions, now())
    on conflict (key) do update set value = excluded.value, updated_at = now();
  end if;
  if p_drive_url is not null then
    insert into public.app_settings(key, value, updated_at) values ('drive', jsonb_build_object('url', p_drive_url), now())
    on conflict (key) do update set value = excluded.value, updated_at = now();
  end if;
  return true;
end $$;

-- ---------------------------------------------------------------------------
-- Hak akses eksekusi: hanya fungsi public API yang boleh dipanggil anon/authenticated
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
