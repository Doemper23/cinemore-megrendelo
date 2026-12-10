-- A Supabase-környezet minimális utánzata a helyi tesztadatbázishoz (szerepek, pgcrypto,
-- az app_gates tábla és a domapp.link jelszókapu függvényei, az éles definíciók másolata).
create role anon nologin; create role authenticated nologin;
create schema extensions; create extension pgcrypto schema extensions;
alter default privileges in schema public grant all on tables to anon, authenticated;
alter default privileges in schema public grant all on functions to anon, authenticated;
create table public.app_gates (app text primary key, label text not null, pw_hash text, version integer not null default 1,
 failed_count integer not null default 0, window_start timestamptz, locked_until timestamptz, updated_at timestamptz not null default now(),
 host text, can_disable boolean not null default true);
CREATE OR REPLACE FUNCTION public.app_gate_check(p_app text, p_password text)
 RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
declare r public.app_gates%rowtype;
begin
  select * into r from public.app_gates where app = p_app for update;
  if not found then return null; end if;
  if r.pw_hash is null then return 0; end if;
  if r.locked_until is not null and r.locked_until > now() then return -1; end if;
  if r.pw_hash = extensions.crypt(coalesce(p_password, ''), r.pw_hash) then
    update public.app_gates set failed_count = 0, window_start = null, locked_until = null where app = p_app;
    return r.version;
  end if;
  if r.window_start is null or r.window_start < now() - interval '15 minutes' then
    update public.app_gates set failed_count = 1, window_start = now(), locked_until = null where app = p_app;
  else
    update public.app_gates
       set failed_count = r.failed_count + 1,
           locked_until = case when r.failed_count + 1 >= 10 then now() + interval '15 minutes' else null end
     where app = p_app;
  end if;
  return null;
end $function$;
CREATE OR REPLACE FUNCTION public.app_gate_version(p_app text)
 RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $function$
  select case when pw_hash is null then 0 else version end from public.app_gates where app = p_app
$function$;
-- Az Etelka két táblájának minimális mása (a cm_info az Onscreen díjat, a migráció az induló partnerlistát olvassa belőlük).
create table public.et_terms (id uuid primary key default gen_random_uuid(), year integer not null, key text not null,
 value numeric, source text, note text, updated_at timestamptz not null default now());
insert into public.et_terms (year, key, value, source, note) values
 (2026, 'rate', 0.2, 'Keretszerződés 3. sz. melléklet 2. pont', '0,2 Ft / kontaktus / mp (6 Ft / 30 mp)'),
 (2026, 'mg_h1', 9660000, 'Keretszerződés 5.3.', 'I. félév minimum ellenérték, nettó'),
 (2027, 'rate', 0.2, 'Keretszerződés 4. sz. melléklet 4. pont', 'A 3. sz. melléklet díjai 2027-ben változatlanok');
create table public.et_partners (id uuid primary key default gen_random_uuid(), name text not null, roles text[] not null default '{}');
insert into public.et_partners (name, roles) values ('ONE', '{hirdeto}'), ('ERSTE', '{hirdeto}'), ('K&H', '{hirdeto}'),
 ('Mapei', '{rendezveny}'), ('one', '{hirdeto}');
alter table public.et_terms enable row level security;
alter table public.et_partners enable row level security;
revoke all on public.et_terms, public.et_partners from anon, authenticated;
