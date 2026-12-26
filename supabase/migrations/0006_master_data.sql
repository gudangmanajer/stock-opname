-- 0006_master_data.sql
--
-- 1. Master data untuk menu "Upload Data":
--      stock_master     (stok harian = acuan data sistem)
--      stock_locations  (sebaran barang per sub gudang & area; satu SKU boleh banyak lokasi)
--      item_conversions (master konversi satuan; kolom "TBA" = faktor ke satuan dasar)
-- 2. Item sesi boleh lebih dari satu baris per SKU (satu per area/sub gudang).
-- 3. Admin dapat melihat data gudang mana pun (`so_get_state` menerima p_warehouse).
-- 4. RPC upload master, ringkasan master, dan pembentukan item sesi dari master.

-- ---------------------------------------------------------------------------
-- Master data
-- ---------------------------------------------------------------------------
create table if not exists public.stock_master (
  warehouse_code text not null references public.warehouses(code) on delete cascade,
  sku text not null check (length(trim(sku)) between 1 and 80),
  name text not null check (length(trim(name)) between 1 and 200),
  category text not null default '',
  base_unit text not null default 'Pcs',
  qty numeric(18, 4) not null default 0 check (qty >= 0),
  price numeric(18, 2) not null default 0 check (price >= 0),
  updated_at timestamptz not null default now(),
  primary key (warehouse_code, sku)
);

create table if not exists public.stock_locations (
  warehouse_code text not null references public.warehouses(code) on delete cascade,
  sku text not null,
  area_code text not null default '',
  sub_warehouse_name text not null default '',
  area_id uuid references public.areas(id) on delete set null,
  sub_warehouse_id uuid references public.sub_warehouses(id) on delete set null,
  qty numeric(18, 4) check (qty >= 0),
  updated_at timestamptz not null default now(),
  primary key (warehouse_code, sku, area_code, sub_warehouse_name)
);

create table if not exists public.item_conversions (
  warehouse_code text not null references public.warehouses(code) on delete cascade,
  sku text not null,
  unit text not null check (length(trim(unit)) between 1 and 40),
  factor_to_base numeric(18, 4) not null check (factor_to_base > 0),
  updated_at timestamptz not null default now(),
  primary key (warehouse_code, sku, unit)
);

alter table public.stock_master enable row level security;
alter table public.stock_locations enable row level security;
alter table public.item_conversions enable row level security;

-- ---------------------------------------------------------------------------
-- Item sesi: satu SKU boleh muncul di beberapa area / sub gudang
-- ---------------------------------------------------------------------------
alter table public.session_items drop constraint if exists session_items_session_id_sku_key;
create unique index if not exists session_items_session_sku_loc_key
  on public.session_items (session_id, sku, area_id, sub_warehouse_id) nulls not distinct;

-- ---------------------------------------------------------------------------
-- Helper: gudang efektif (Admin boleh memilih gudang lain)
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
  if p_user.role <> 'ADMIN' then
    raise exception 'Akses ditolak: hanya Admin yang dapat memilih gudang lain.' using errcode = '42501';
  end if;
  if not exists (select 1 from public.warehouses w where w.code = v_code) then
    raise exception 'Gudang % tidak ditemukan.', v_code;
  end if;
  return v_code;
end $$;

-- ---------------------------------------------------------------------------
-- so_get_state: tambah parameter gudang aktif (khusus Admin)
-- ---------------------------------------------------------------------------
drop function if exists public.so_get_state(text);

create or replace function public.so_get_state(p_token text, p_warehouse text default null)
returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v public.profiles; v_sessions jsonb; v_wh jsonb; v_users jsonb; v_perms jsonb; v_drive text;
        v_see boolean; v_scope text;
begin
  v := private.auth(p_token);
  v_scope := private.master_warehouse(v, p_warehouse);
  v_see := private.perm(v.role, 'canSeeSystemQty');

  select coalesce(jsonb_object_agg(s.code, jsonb_build_object(
    'id', s.id, 'code', s.code, 'warehouseCode', s.warehouse_code, 'status', s.status,
    'note', s.note, 'createdAt', s.created_at, 'closedAt', s.closed_at,
    'items', coalesce((
      select jsonb_agg(private.item_json_for(i, v_see) || jsonb_build_object(
        'sessionCode', s.code, 'subWarehouse', sw.name, 'area', a.code
      ) order by i.sku, a.code)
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
  where s.warehouse_code = v_scope;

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
    'activeWarehouse', v_scope,
    'warehouses', v_wh,
    'users', v_users,
    'rolePermissions', coalesce(v_perms, '{}'::jsonb),
    'driveUrl', coalesce(v_drive, ''),
    'sessions', v_sessions
  );
end $$;

-- ---------------------------------------------------------------------------
-- Upload master data
-- ---------------------------------------------------------------------------
create or replace function public.so_master_upload(
  p_token text, p_kind text, p_rows jsonb, p_warehouse text default null
) returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare
  v_user public.profiles; v_wh text; v_kind text; v_row jsonb;
  v_total int := 0; v_inserted int := 0; v_updated int := 0; v_skipped int := 0;
  v_sku text; v_name text; v_unit text; v_area text; v_sub text; v_area_id uuid; v_sub_id uuid;
  v_ins boolean;
begin
  v_user := private.auth(p_token);
  perform private.require_perm(v_user, 'settings');
  v_wh := private.master_warehouse(v_user, p_warehouse);
  v_kind := lower(trim(coalesce(p_kind, '')));
  if v_kind not in ('stock', 'locations', 'conversions') then
    raise exception 'Jenis unggahan tidak dikenal: %', v_kind;
  end if;
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'Data harus berupa array.';
  end if;
  if jsonb_array_length(p_rows) > 20000 then
    raise exception 'Maksimal 20000 baris per unggahan.';
  end if;

  if v_kind = 'stock' then
    for v_row in select * from jsonb_array_elements(p_rows) loop
      v_total := v_total + 1;
      v_sku := trim(coalesce(v_row ->> 'sku', ''));
      v_name := trim(coalesce(v_row ->> 'name', ''));
      if v_sku = '' or v_name = '' then v_skipped := v_skipped + 1; continue; end if;
      v_ins := not exists (select 1 from public.stock_master m where m.warehouse_code = v_wh and m.sku = v_sku);
      insert into public.stock_master(warehouse_code, sku, name, category, base_unit, qty, price, updated_at)
      values (v_wh, v_sku, v_name, coalesce(trim(v_row ->> 'category'), ''),
              coalesce(nullif(trim(v_row ->> 'baseUnit'), ''), 'Pcs'),
              greatest(coalesce(nullif(v_row ->> 'qty', '')::numeric, 0), 0),
              greatest(coalesce(nullif(v_row ->> 'price', '')::numeric, 0), 0), now())
      on conflict (warehouse_code, sku) do update
        set name = excluded.name, category = excluded.category, base_unit = excluded.base_unit,
            qty = excluded.qty, price = excluded.price, updated_at = now();
      if v_ins then v_inserted := v_inserted + 1; else v_updated := v_updated + 1; end if;
    end loop;

  elsif v_kind = 'locations' then
    for v_row in select * from jsonb_array_elements(p_rows) loop
      v_total := v_total + 1;
      v_sku := trim(coalesce(v_row ->> 'sku', ''));
      if v_sku = '' then v_skipped := v_skipped + 1; continue; end if;
      v_area := trim(coalesce(v_row ->> 'areaCode', ''));
      v_sub := trim(coalesce(v_row ->> 'subWarehouseName', ''));
      if v_area = '' and v_sub = '' then v_skipped := v_skipped + 1; continue; end if;

      v_sub_id := null;
      if v_sub <> '' then
        insert into public.sub_warehouses(warehouse_code, name) values (v_wh, v_sub)
        on conflict (warehouse_code, name) do nothing;
        select id into v_sub_id from public.sub_warehouses where warehouse_code = v_wh and name = v_sub;
      end if;

      v_area_id := null;
      if v_area <> '' then
        insert into public.areas(warehouse_code, code, sub_warehouse_id) values (v_wh, v_area, v_sub_id)
        on conflict (warehouse_code, code) do update set sub_warehouse_id = coalesce(excluded.sub_warehouse_id, public.areas.sub_warehouse_id);
        select id into v_area_id from public.areas where warehouse_code = v_wh and code = v_area;
      end if;

      v_ins := not exists (
        select 1 from public.stock_locations l
        where l.warehouse_code = v_wh and l.sku = v_sku and l.area_code = v_area and l.sub_warehouse_name = v_sub
      );
      insert into public.stock_locations(warehouse_code, sku, area_code, sub_warehouse_name, area_id, sub_warehouse_id, qty, updated_at)
      values (v_wh, v_sku, v_area, v_sub, v_area_id, v_sub_id,
              nullif(v_row ->> 'qty', '')::numeric, now())
      on conflict (warehouse_code, sku, area_code, sub_warehouse_name) do update
        set area_id = excluded.area_id, sub_warehouse_id = excluded.sub_warehouse_id,
            qty = coalesce(excluded.qty, public.stock_locations.qty), updated_at = now();
      if v_ins then v_inserted := v_inserted + 1; else v_updated := v_updated + 1; end if;
    end loop;

  else -- conversions
    for v_row in select * from jsonb_array_elements(p_rows) loop
      v_total := v_total + 1;
      v_sku := trim(coalesce(v_row ->> 'sku', ''));
      v_unit := trim(coalesce(v_row ->> 'unit', ''));
      if v_sku = '' or v_unit = '' then v_skipped := v_skipped + 1; continue; end if;
      if coalesce(nullif(v_row ->> 'factorToBase', '')::numeric, 0) <= 0 then
        v_skipped := v_skipped + 1; continue;
      end if;
      v_ins := not exists (
        select 1 from public.item_conversions c
        where c.warehouse_code = v_wh and c.sku = v_sku and c.unit = v_unit
      );
      insert into public.item_conversions(warehouse_code, sku, unit, factor_to_base, updated_at)
      values (v_wh, v_sku, v_unit, (v_row ->> 'factorToBase')::numeric, now())
      on conflict (warehouse_code, sku, unit) do update
        set factor_to_base = excluded.factor_to_base, updated_at = now();
      if v_ins then v_inserted := v_inserted + 1; else v_updated := v_updated + 1; end if;
    end loop;
  end if;

  return jsonb_build_object('ok', true, 'kind', v_kind, 'warehouse', v_wh,
    'total', v_total, 'inserted', v_inserted, 'updated', v_updated, 'skipped', v_skipped);
end $$;

-- ---------------------------------------------------------------------------
-- Ringkasan master data (untuk ditampilkan di menu Upload Data)
-- ---------------------------------------------------------------------------
create or replace function public.so_master_summary(p_token text, p_warehouse text default null)
returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v_user public.profiles; v_wh text; v_stock int; v_loc int; v_conv int; v_last timestamptz;
begin
  v_user := private.auth(p_token);
  perform private.require_perm(v_user, 'settings');
  v_wh := private.master_warehouse(v_user, p_warehouse);

  select count(*), max(updated_at) into v_stock, v_last from public.stock_master where warehouse_code = v_wh;
  select count(*) into v_loc from public.stock_locations where warehouse_code = v_wh;
  select count(*) into v_conv from public.item_conversions where warehouse_code = v_wh;

  return jsonb_build_object(
    'warehouse', v_wh,
    'stock', jsonb_build_object('count', v_stock, 'updatedAt', v_last),
    'locations', jsonb_build_object('count', v_loc),
    'conversions', jsonb_build_object('count', v_conv)
  );
end $$;

-- ---------------------------------------------------------------------------
-- Bentuk item sesi dari master data (stok harian + sebaran area + konversi)
-- ---------------------------------------------------------------------------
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
  if v_session.warehouse_code <> v_user.warehouse_code and v_user.role <> 'ADMIN' then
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
end $$;

-- ---------------------------------------------------------------------------
-- so_import_items: dukung item per area (kunci unik baru)
-- ---------------------------------------------------------------------------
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
  if v_session.warehouse_code <> v_user.warehouse_code and v_user.role <> 'ADMIN' then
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
end $$;

-- ---------------------------------------------------------------------------
-- Hak akses
-- ---------------------------------------------------------------------------
grant execute on function public.so_get_state(text, text) to anon, authenticated, service_role;
grant execute on function public.so_master_upload(text, text, jsonb, text) to anon, authenticated, service_role;
grant execute on function public.so_master_summary(text, text) to anon, authenticated, service_role;
grant execute on function public.so_master_generate_items(text, text) to anon, authenticated, service_role;
