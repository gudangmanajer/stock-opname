-- 0005_claim_admin_session.sql
--
-- Masalah: `so_claim_admin` membuat profil admin tetapi TIDAK membuat sesi/token —
-- ia hanya mengembalikan objek user (`private.user_json`). Klien memakai `res.token`
-- (undefined) lalu memanggil `so_state(undefined)` → gagal → pengguna tertahan di layar
-- "Setup Admin Pertama" padahal admin sudah terbuat (percobaan berikutnya gagal dengan
-- "Admin sudah ada").
--
-- Perbaikan: setelah profil admin dibuat, langsung buat sesi lewat `so_login` sehingga
-- respons berbentuk `{ok, token, expiresAt, user}` sama seperti login biasa.
--
-- Catatan: parameter `p_client_key` ditambahkan (default null) agar pembatasan percobaan
-- per perangkat tetap berlaku. Fungsi 4-parameter lama dihapus agar tidak ambigu.

drop function if exists public.so_claim_admin(text, text, text, text);

create or replace function public.so_claim_admin(
  p_name text,
  p_warehouse_code text,
  p_warehouse_name text,
  p_pin text,
  p_client_key text default null
) returns jsonb
language plpgsql
security definer
set search_path to 'public', 'private', 'extensions', 'pg_temp'
as $function$
declare
  v public.profiles;
  v_code text;
begin
  if exists (select 1 from public.profiles) then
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

  -- Langsung buat sesi (token) agar klien bisa masuk tanpa langkah login tambahan.
  return public.so_login(v.id, p_pin, coalesce(nullif(trim(p_client_key), ''), 'claim-admin'));
end $function$;

grant execute on function public.so_claim_admin(text, text, text, text, text)
  to anon, authenticated, service_role;
