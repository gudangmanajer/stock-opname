-- 0008: riwayat file unggahan + satuan kemasan (Pengaturan → Konversi)
--
-- 1. master_uploads: menyimpan nama file yang diunggah (stok harian / sebaran area /
--    master konversi) supaya daftar file tampil di menu Upload Data.
-- 2. packaging_units: satuan kemasan default per gudang (mis. Box = 12) yang dapat
--    dibuat/dihapus Admin di Pengaturan → Konversi. Satuan ini otomatis ditambahkan
--    ke setiap item sesi (di samping satuan dasar dari kolom Satuan stok harian).
-- 3. so_master_log_upload / so_master_uploads / so_packaging_units /
--    so_admin_save_packaging_unit / so_admin_delete_packaging_unit.

-- ---------------------------------------------------------------------------
-- 1. Tabel riwayat unggahan
-- ---------------------------------------------------------------------------
create table if not exists public.master_uploads (
  id uuid primary key default gen_random_uuid(),
  warehouse_code text not null references public.warehouses(code) on delete cascade,
  kind text not null,
  file_name text not null,
  inserted int not null default 0,
  updated int not null default 0,
  skipped int not null default 0,
  uploaded_by uuid references public.profiles(id) on delete set null,
  uploaded_by_name text not null default '',
  uploaded_at timestamptz not null default now()
);

create index if not exists master_uploads_wh_idx on public.master_uploads (warehouse_code, uploaded_at desc);
alter table public.master_uploads enable row level security;

-- ---------------------------------------------------------------------------
-- 2. Tabel satuan kemasan per gudang
-- ---------------------------------------------------------------------------
create table if not exists public.packaging_units (
  warehouse_code text not null references public.warehouses(code) on delete cascade,
  unit text not null,
  factor_to_base numeric(18, 4) not null check (factor_to_base > 0),
  updated_at timestamptz not null default now(),
  primary key (warehouse_code, unit)
);

alter table public.packaging_units enable row level security;

-- ---------------------------------------------------------------------------
-- 3. RPC riwayat unggahan
-- ---------------------------------------------------------------------------
create or replace function public.so_master_log_upload(
  p_token text, p_kind text, p_file_name text,
  p_inserted int default 0, p_updated int default 0, p_skipped int default 0,
  p_warehouse text default null
) returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v_user public.profiles; v_wh text; v_row public.master_uploads;
begin
  v_user := private.auth(p_token);
  perform private.require_perm(v_user, 'settings');
  v_wh := private.master_warehouse(v_user, p_warehouse);
  if coalesce(p_kind, '') not in ('stock', 'locations', 'conversions') then
    raise exception 'Jenis unggahan tidak dikenal.';
  end if;
  insert into public.master_uploads(warehouse_code, kind, file_name, inserted, updated, skipped, uploaded_by, uploaded_by_name)
  values (v_wh, p_kind, coalesce(nullif(trim(p_file_name), ''), '(tanpa nama file)'),
          greatest(coalesce(p_inserted, 0), 0), greatest(coalesce(p_updated, 0), 0), greatest(coalesce(p_skipped, 0), 0),
          v_user.id, v_user.name)
  returning * into v_row;
  return jsonb_build_object(
    'id', v_row.id, 'warehouse', v_row.warehouse_code, 'kind', v_row.kind, 'fileName', v_row.file_name,
    'inserted', v_row.inserted, 'updated', v_row.updated, 'skipped', v_row.skipped,
    'uploadedAt', v_row.uploaded_at, 'uploadedBy', v_row.uploaded_by_name);
end $$;

create or replace function public.so_master_uploads(p_token text, p_warehouse text default null, p_limit int default 10)
returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v_user public.profiles; v_wh text; v_rows jsonb;
begin
  v_user := private.auth(p_token);
  perform private.require_perm(v_user, 'settings');
  v_wh := private.master_warehouse(v_user, p_warehouse);
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', u.id, 'kind', u.kind, 'fileName', u.file_name,
           'inserted', u.inserted, 'updated', u.updated, 'skipped', u.skipped,
           'uploadedAt', u.uploaded_at, 'uploadedBy', u.uploaded_by_name) order by u.uploaded_at desc), '[]'::jsonb)
    into v_rows
    from (
      select * from public.master_uploads
      where warehouse_code = v_wh
      order by uploaded_at desc
      limit least(greatest(coalesce(p_limit, 10), 1), 50)
    ) u;
  return jsonb_build_object('warehouse', v_wh, 'uploads', v_rows);
end $$;

-- ---------------------------------------------------------------------------
-- 4. RPC satuan kemasan
-- ---------------------------------------------------------------------------
create or replace function public.so_packaging_units(p_token text, p_warehouse text default null)
returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v_user public.profiles; v_wh text; v_rows jsonb;
begin
  v_user := private.auth(p_token);
  perform private.require_perm(v_user, 'settings');
  v_wh := private.master_warehouse(v_user, p_warehouse);
  select coalesce(jsonb_agg(jsonb_build_object('unit', p.unit, 'factorToBase', p.factor_to_base) order by p.unit), '[]'::jsonb)
    into v_rows
    from public.packaging_units p
   where p.warehouse_code = v_wh;
  return jsonb_build_object('warehouse', v_wh, 'units', v_rows);
end $$;

create or replace function public.so_admin_save_packaging_unit(
  p_token text, p_unit text, p_factor numeric, p_warehouse text default null
) returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v_user public.profiles; v_wh text; v_unit text := trim(coalesce(p_unit, ''));
begin
  v_user := private.auth(p_token);
  perform private.require_perm(v_user, 'settings');
  v_wh := private.master_warehouse(v_user, p_warehouse);
  if v_unit = '' then raise exception 'Nama satuan kemasan wajib diisi.'; end if;
  if p_factor is null or p_factor <= 0 then
    raise exception 'Isi satuan (mis. 1 Box = 12) harus lebih dari 0.';
  end if;
  insert into public.packaging_units(warehouse_code, unit, factor_to_base, updated_at)
  values (v_wh, v_unit, p_factor, now())
  on conflict (warehouse_code, unit) do update
    set factor_to_base = excluded.factor_to_base, updated_at = now();
  return public.so_packaging_units(p_token, v_wh);
end $$;

create or replace function public.so_admin_delete_packaging_unit(
  p_token text, p_unit text, p_warehouse text default null
) returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v_user public.profiles; v_wh text; v_unit text := trim(coalesce(p_unit, '')); v_factor numeric;
begin
  v_user := private.auth(p_token);
  perform private.require_perm(v_user, 'settings');
  v_wh := private.master_warehouse(v_user, p_warehouse);
  select factor_to_base into v_factor from public.packaging_units
   where warehouse_code = v_wh and unit = v_unit;
  delete from public.packaging_units where warehouse_code = v_wh and unit = v_unit;
  -- Hapus satuan tersebut dari item yang belum dihitung pada gudang ini.
  delete from public.item_units u
   using public.session_items i, public.sessions s
   where u.item_id = i.id and s.id = i.session_id
     and s.warehouse_code = v_wh and i.status = 'PENDING'
     and lower(u.unit) = lower(v_unit)
     and (v_factor is null or u.factor_to_base = v_factor);
  return public.so_packaging_units(p_token, v_wh);
end $$;

-- ---------------------------------------------------------------------------
-- 5. Isi item sesi dari master: sertakan satuan kemasan gudang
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

    -- Konversi per barang (menang bila bentrok dengan satuan kemasan)
    insert into public.item_units(item_id, unit, factor_to_base)
    select v_id, c.unit, c.factor_to_base
    from public.item_conversions c
    where c.warehouse_code = v_session.warehouse_code
      and c.sku = v_row.sku
      and lower(c.unit) <> lower(v_unit)
    on conflict (item_id, unit) do update set factor_to_base = excluded.factor_to_base;

    -- Satuan kemasan default gudang (diatur Admin di Pengaturan → Konversi)
    insert into public.item_units(item_id, unit, factor_to_base)
    select v_id, p.unit, p.factor_to_base
    from public.packaging_units p
    where p.warehouse_code = v_session.warehouse_code
      and lower(p.unit) <> lower(v_unit)
    on conflict (item_id, unit) do nothing;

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

-- ---------------------------------------------------------------------------
-- 6. Hak eksekusi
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
