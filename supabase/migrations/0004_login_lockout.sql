-- ============================================================================
-- Stock Opname v2 — Hardening 0004: login lockout tracking
--
-- Memperbaiki so_login dari 0003: kegagalan kredensial dikembalikan sebagai JSON
-- {ok:false, code, message} alih-alih RAISE EXCEPTION. Bila memakai RAISE EXCEPTION,
-- Postgres me-rollback seluruh transaksi fungsi sehingga update failed_attempts /
-- locked_until / login_attempts tidak pernah tersimpan (lockout per-user tidak bekerja).
-- ============================================================================

drop function if exists public.so_login(uuid, text);
create or replace function public.so_login(p_user_id uuid, p_pin text, p_client_key text default null)
returns jsonb language plpgsql security definer
set search_path = public, private, extensions, pg_temp
as $$
declare
  v public.profiles;
  v_token text;
  v_exp timestamptz := now() + interval '12 hours';
  v_failed int;
begin
  if not private.login_key_allowed(p_client_key) then
    return jsonb_build_object('ok', false, 'code', 'DEVICE_LIMIT',
      'message', 'Terlalu banyak percobaan dari perangkat ini. Coba lagi beberapa menit lagi.');
  end if;

  select * into v from public.profiles where id = p_user_id and active for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'NOT_FOUND', 'message', 'User tidak ditemukan atau nonaktif.');
  end if;

  if v.locked_until is not null and v.locked_until > now() then
    return jsonb_build_object('ok', false, 'code', 'LOCKED',
      'message', 'Terlalu banyak percobaan. Coba lagi dalam beberapa menit.');
  end if;

  if v.pin_hash is null or v.pin_hash <> crypt(coalesce(p_pin, ''), v.pin_hash) then
    update public.profiles
       set failed_attempts = failed_attempts + 1,
           locked_until = case when failed_attempts + 1 >= 5 then now() + interval '5 minutes' else locked_until end
     where id = v.id;
    select failed_attempts into v_failed from public.profiles where id = v.id;
    perform private.login_key_record(p_client_key);
    if v_failed >= 5 then
      return jsonb_build_object('ok', false, 'code', 'LOCKED',
        'message', 'Terlalu banyak percobaan salah. Coba lagi dalam 5 menit.');
    end if;
    return jsonb_build_object('ok', false, 'code', 'BAD_PIN', 'message', 'PIN salah.');
  end if;

  update public.profiles set failed_attempts = 0, locked_until = null where id = v.id;
  perform private.login_key_clear(p_client_key);
  v_token := encode(gen_random_bytes(32), 'hex');
  delete from public.pin_sessions where expires_at < now();
  insert into public.pin_sessions(token_hash, user_id, expires_at)
  values (private.hash_token(v_token), v.id, v_exp);
  return jsonb_build_object('ok', true, 'token', v_token, 'expiresAt', v_exp, 'user', private.user_json(v, true));
end $$;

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
