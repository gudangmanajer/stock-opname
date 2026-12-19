-- ============================================================================
-- Stock Opname v2 — Skema ternormalisasi
-- Mengganti 1 baris JSON publik (`so_state`) dengan tabel relasional + RLS.
-- Jalankan di Supabase SQL Editor (atau `supabase db push`) SEBELUM 0002_api.sql.
-- ============================================================================

create extension if not exists pgcrypto with schema extensions;

-- ---------- Master gudang ----------
create table if not exists public.warehouses (
  code text primary key check (code ~ '^[A-Za-z0-9_-]{1,16}$'),
  name text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.sub_warehouses (
  id uuid primary key default gen_random_uuid(),
  warehouse_code text not null references public.warehouses(code) on delete cascade,
  name text not null,
  unique (warehouse_code, name)
);

create table if not exists public.areas (
  id uuid primary key default gen_random_uuid(),
  warehouse_code text not null references public.warehouses(code) on delete cascade,
  sub_warehouse_id uuid references public.sub_warehouses(id) on delete set null,
  code text not null,
  unique (warehouse_code, code)
);

-- ---------- Pengguna (tanpa hash PIN yang bisa dibaca klien) ----------
create table if not exists public.profiles (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) between 1 and 80),
  role text not null check (role in ('ADMIN', 'SUPERVISOR', 'CHECKER', 'COUNTER')),
  warehouse_code text not null references public.warehouses(code),
  pin_hash text,
  must_change_pin boolean not null default true,
  active boolean not null default true,
  failed_attempts int not null default 0,
  locked_until timestamptz,
  created_at timestamptz not null default now()
);

-- Sesi login berbasis token acak (244-bit); hanya hash token yang disimpan.
create table if not exists public.pin_sessions (
  token_hash text primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  last_seen_at timestamptz not null default now()
);
create index if not exists pin_sessions_user_idx on public.pin_sessions(user_id);

-- ---------- Sesi stock opname ----------
create table if not exists public.sessions (
  id uuid primary key default gen_random_uuid(),
  code text unique not null,
  warehouse_code text not null references public.warehouses(code),
  status text not null default 'OPEN' check (status in ('OPEN', 'LOCKED', 'CLOSED')),
  note text not null default '',
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  closed_by uuid references public.profiles(id),
  closed_at timestamptz
);
create index if not exists sessions_warehouse_idx on public.sessions(warehouse_code);

-- ---------- Item per sesi ----------
create table if not exists public.session_items (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  sku text not null,
  barcode text not null default '',
  name text not null check (length(trim(name)) between 1 and 200),
  sub_warehouse_id uuid references public.sub_warehouses(id) on delete set null,
  area_id uuid references public.areas(id) on delete set null,
  base_unit text not null default 'Pcs',
  sys_qty numeric(18, 4) not null default 0 check (sys_qty >= 0),
  phys_qty numeric(18, 4) check (phys_qty >= 0),
  input_qty numeric(18, 4) check (input_qty >= 0),
  input_unit text not null default '',
  status text not null default 'PENDING' check (status in ('PENDING', 'COUNTED', 'VARIANCE', 'VERIFIED')),
  note text not null default '',
  is_found_item boolean not null default false,
  counted_by uuid references public.profiles(id),
  counted_at timestamptz,
  verified_by uuid references public.profiles(id),
  verified_at timestamptz,
  verified_note text not null default '',
  version int not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (session_id, sku)
);
create index if not exists session_items_session_idx on public.session_items(session_id);
create index if not exists session_items_updated_idx on public.session_items(updated_at);
create index if not exists session_items_barcode_idx on public.session_items(barcode);

create table if not exists public.item_units (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references public.session_items(id) on delete cascade,
  unit text not null,
  factor_to_base numeric(18, 4) not null check (factor_to_base > 0),
  unique (item_id, unit)
);

-- ---------- Audit log append-only terstruktur ----------
create table if not exists public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  item_id uuid references public.session_items(id) on delete set null,
  user_id uuid references public.profiles(id) on delete set null,
  user_name text not null default '',
  user_role text not null default '',
  action text not null,
  item_name text not null default '',
  detail text not null default '',
  old_qty numeric(18, 4),
  new_qty numeric(18, 4),
  unit text not null default '',
  status_before text,
  status_after text,
  created_at timestamptz not null default now()
);
create index if not exists audit_logs_session_idx on public.audit_logs(session_id, created_at desc);

-- ---------- Idempotency untuk operasi offline (outbox) ----------
create table if not exists public.applied_ops (
  op_id uuid primary key,
  user_id uuid references public.profiles(id) on delete set null,
  result jsonb,
  applied_at timestamptz not null default now()
);

-- ---------- Pengaturan aplikasi ----------
create table if not exists public.app_settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);

insert into public.app_settings (key, value)
values (
  'role_permissions',
  '{
    "ADMIN":      {"dashboard": true, "formSo": true, "barcode": true, "variant": true, "audit": true, "settings": true,  "canVerify": true,  "canSeeSystemQty": true,  "canExportSystemQty": true,  "canManageSessions": true},
    "SUPERVISOR": {"dashboard": true, "formSo": true, "barcode": true, "variant": true, "audit": true, "settings": true,  "canVerify": true,  "canSeeSystemQty": true,  "canExportSystemQty": true,  "canManageSessions": true},
    "CHECKER":    {"dashboard": true, "formSo": true, "barcode": true, "variant": true, "audit": true, "settings": false, "canVerify": true,  "canSeeSystemQty": true,  "canExportSystemQty": true,  "canManageSessions": false},
    "COUNTER":    {"dashboard": true, "formSo": true, "barcode": true, "variant": false, "audit": true, "settings": false, "canVerify": false, "canSeeSystemQty": false, "canExportSystemQty": false, "canManageSessions": false}
  }'::jsonb
)
on conflict (key) do nothing;

-- ============================================================================
-- Keamanan: RLS aktif di semua tabel + TIDAK ADA policy untuk anon/authenticated.
-- Artinya tabel hanya bisa diakses lewat fungsi RPC SECURITY DEFINER di 0002_api.sql
-- yang memvalidasi token sesi. Tidak ada akses langsung dari klien.
-- ============================================================================
alter table public.warehouses enable row level security;
alter table public.sub_warehouses enable row level security;
alter table public.areas enable row level security;
alter table public.profiles enable row level security;
alter table public.pin_sessions enable row level security;
alter table public.sessions enable row level security;
alter table public.session_items enable row level security;
alter table public.item_units enable row level security;
alter table public.audit_logs enable row level security;
alter table public.applied_ops enable row level security;
alter table public.app_settings enable row level security;

revoke all on public.warehouses, public.sub_warehouses, public.areas, public.profiles,
  public.pin_sessions, public.sessions, public.session_items, public.item_units,
  public.audit_logs, public.applied_ops, public.app_settings from anon, authenticated;

do $$
begin
  -- Jika tabel lama `so_state` masih ada: kunci total supaya payload lama
  -- (yang berisi PIN plaintext) tidak lagi bisa dibaca/ditimpa publik.
  if to_regclass('public.so_state') is not null then
    execute 'alter table public.so_state enable row level security';
    execute 'revoke all on public.so_state from anon, authenticated';
    execute 'revoke all on public.so_state from public';
    raise notice 'Tabel lama public.so_state dikunci (RLS aktif, tanpa policy).';
  end if;
end $$;
