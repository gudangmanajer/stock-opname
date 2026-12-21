-- ============================================================================
-- Stock Opname v2 — Hardening 0003
-- 1. Rate-limit login per PERANGKAT (p_client_key) di samping lockout per-user.
--    PostgREST tidak meneruskan IP klien ke fungsi SQL, jadi klien mengirim
--    id perangkat acak yang dibuat sekali (localStorage `so_device_v2`).
--    Lockout per-user (5x → 5 menit) tetap otoritatif di server; rate-limit
--    perangkat mencegah satu perangkat mencoba bergiliran ke banyak user.
-- 2. RPC ringan `so_ping_session(p_token)` untuk memvalidasi sesi tanpa
--    menarik seluruh state (dipakai polling / realtime).
-- Jalankan setelah 0002_api.sql.
-- ============================================================================

create table if not exists public.login_attempts (
  client_key text primary key,
  window_start timestamptz not null default now(),
  attempts int not null default 0
);
alter table public.login_attempts enable row level security;
revoke all on public.login_attempts from anon, authenticated;

create or replace function private.login_key_allowed(p_key text)
returns boolean language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare r public.login_attempts;
begin
  if p_key is null or p_key = '' then return true; end if;
  select * into r from public.login_attempts where client_key = p_key;
  if not found then return true; end if;
  if r.window_start < now() - interval '5 minutes' then return true; end if;
  return r.attempts < 25;
end $$;

create or replace function private.login_key_record(p_key text)
returns void language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
begin
  if p_key is null or p_key = '' then return; end if;
  insert into public.login_attempts(client_key, window_start, attempts)
  values (p_key, now(), 1)
  on conflict (client_key) do update set
    attempts = case when public.login_attempts.window_start < now() - interval '5 minutes' then 1 else public.login_attempts.attempts + 1 end,
    window_start = case when public.login_attempts.window_start < now() - interval '5 minutes' then now() else public.login_attempts.window_start end;
  delete from public.login_attempts where window_start < now() - interval '1 hour';
end $$;

create or replace function private.login_key_clear(p_key text)
returns void language sql security definer
set search_path = public, private, extensions, pg_temp
as $$ delete from public.login_attempts where client_key = p_key $$;

-- Ganti so_login: tambah p_client_key opsional (kompatibel dengan pemanggilan lama 2 argumen).
drop function if exists public.so_login(uuid, text);
create or replace function public.so_login(p_user_id uuid, p_pin text, p_client_key text default null)
returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v public.profiles; v_token text; v_exp timestamptz := now() + interval '12 hours';
begin
  if not private.login_key_allowed(p_client_key) then
    raise exception 'Terlalu banyak percobaan dari perangkat ini. Coba lagi beberapa menit lagi.';
  end if;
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
    perform private.login_key_record(p_client_key);
    raise exception 'PIN salah.';
  end if;
  update public.profiles set failed_attempts = 0, locked_until = null where id = v.id;
  perform private.login_key_clear(p_client_key);
  v_token := encode(gen_random_bytes(32), 'hex');
  delete from public.pin_sessions where expires_at < now();
  insert into public.pin_sessions(token_hash, user_id, expires_at)
  values (private.hash_token(v_token), v.id, v_exp);
  return jsonb_build_object('token', v_token, 'expiresAt', v_exp, 'user', private.user_json(v, true));
end $$;

-- RPC ringan: cek token tanpa menarik state (untuk polling / realtime).
create or replace function public.so_ping_session(p_token text)
returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare v public.profiles;
begin
  v := private.auth(p_token);
  return jsonb_build_object('valid', true, 'userId', v.id, 'role', v.role, 'warehouseCode', v.warehouse_code);
end $$;

-- Hak akses eksekusi (sama seperti 0002: hanya fungsi public so_* yang bisa dipanggil).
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
