-- CINEMORE megrendelőlap (cm_ előtag)
--
-- Garanciák:
--   * Egyedi azonosító: cm_orders.order_no PRIMARY KEY, order_code UNIQUE.
--   * Hézagmentes, folyamatos sorszám: az új sorszámot a cm_counters egyetlen
--     sorának UPDATE-je adja (sorzár), ugyanabban a tranzakcióban, mint az INSERT.
--     Ha a mentés bármiért elbukik, a számláló is visszagörgetődik; párhuzamos
--     mentések sorba állnak a soron, így két mentés nem kaphatja ugyanazt a számot.
--   * Törlés nincs: hibás megrendelés sztornózható, a sorszáma megmarad.
--   * A táblák RLS-sel zártak, nincs policy: a böngésző csak a lenti
--     SECURITY DEFINER függvényeken át ér el adatot, és mindegyik ellenőrzi
--     az app_gates 'cinemore' jelszavát (domapp.link admin felületén állítható).

create table if not exists public.cm_counters (
  key   text primary key,
  value integer not null check (value >= 0)
);
comment on table public.cm_counters is
  'CINEMORE megrendelőlap: sorszám-számláló (key = ''order''). Csak a cm_* függvények írják.';

insert into public.cm_counters (key, value) values ('order', 0)
on conflict (key) do nothing;

create table if not exists public.cm_orders (
  order_no        integer primary key check (order_no > 0),
  order_code      text generated always as ('CINE' || lpad(order_no::text, 3, '0')) stored unique,
  surface         text not null check (length(surface) between 1 and 120),
  campaign_name   text not null check (length(campaign_name) between 1 and 200),
  campaign_spec   text not null default '' check (length(campaign_spec) <= 300),
  spot_length_sec integer check (spot_length_sec is null or spot_length_sec between 1 and 600),
  period_start    date not null,
  period_end      date not null,
  period_weeks    integer check (period_weeks is null or period_weeks between 1 and 104),
  price_text      text not null check (length(price_text) between 1 and 200),
  order_date      date not null,
  status          text not null default 'active' check (status in ('active', 'cancelled')),
  cancel_reason   text check (cancel_reason is null or length(cancel_reason) <= 300),
  created_by      text check (created_by is null or length(created_by) <= 80),
  updated_by      text check (updated_by is null or length(updated_by) <= 80),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  cancelled_at    timestamptz,
  constraint cm_orders_period_ok check (period_end >= period_start)
);
comment on table public.cm_orders is
  'CINEMORE megrendelőlapok (CINE001, CINE002, ...). Csak a cm_* függvényeken át érhető el; törlés nincs, csak sztornó.';

alter table public.cm_counters enable row level security;
alter table public.cm_orders   enable row level security;
revoke all on public.cm_counters from anon, authenticated;
revoke all on public.cm_orders   from anon, authenticated;

-- A domapp.link jelszókapu bejegyzése. Jelszót az admin felületen kell beállítani
-- (app_gate_admin_set); amíg nincs jelszó, az app nyitott.
insert into public.app_gates (app, label, host, can_disable)
values ('cinemore', 'CINEMORE megrendelőlap', 'cinemore.domapp.link', true)
on conflict (app) do nothing;

-- ---------------------------------------------------------------------------
-- Belső segédfüggvények (kívülről nem hívhatók)
-- ---------------------------------------------------------------------------

-- Jelszó-ellenőrzés. NEM dob kivételt: hibás jelszónál üzenetet ad vissza, a hívó
-- RPC pedig {auth_error: ...} objektummal tér vissza, így a tranzakció lefut, és az
-- app_gate_check sikertelen-próbálkozás számlálója (10 hiba / 15 perc zárolás) megmarad.
create or replace function public.cm_gate(p_password text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare v integer;
begin
  v := public.app_gate_check('cinemore', p_password);
  if v is null then
    return 'Hibás jelszó.';
  elsif v = -1 then
    return 'Túl sok sikertelen próbálkozás. Próbáld újra 15 perc múlva.';
  end if;
  return null;
end $$;

create or replace function public.cm_txt(p_data jsonb, p_key text, p_label text, p_max integer, p_required boolean)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare v text := nullif(btrim(coalesce(p_data ->> p_key, '')), '');
begin
  if v is null and p_required then
    raise exception 'Kötelező mező: %', p_label using errcode = '22023';
  end if;
  if v is not null and length(v) > p_max then
    raise exception '% legfeljebb % karakter lehet.', p_label, p_max using errcode = '22023';
  end if;
  return v;
end $$;

create or replace function public.cm_date(p_data jsonb, p_key text, p_label text)
returns date
language plpgsql
immutable
set search_path = ''
as $$
declare v text := nullif(btrim(coalesce(p_data ->> p_key, '')), '');
begin
  if v is null then
    raise exception 'Kötelező mező: %', p_label using errcode = '22023';
  end if;
  if v !~ '^\d{4}-\d{2}-\d{2}$' then
    raise exception 'Érvénytelen dátum: %', p_label using errcode = '22023';
  end if;
  return v::date;
exception when datetime_field_overflow or invalid_datetime_format then
  raise exception 'Érvénytelen dátum: %', p_label using errcode = '22023';
end $$;

create or replace function public.cm_int(p_data jsonb, p_key text, p_label text, p_min integer, p_max integer)
returns integer
language plpgsql
immutable
set search_path = ''
as $$
declare v text := nullif(btrim(coalesce(p_data ->> p_key, '')), '');
begin
  if v is null then return null; end if;
  if v !~ '^\d{1,6}$' or v::integer < p_min or v::integer > p_max then
    raise exception '% értéke % és % közötti egész szám lehet.', p_label, p_min, p_max using errcode = '22023';
  end if;
  return v::integer;
end $$;

create or replace function public.cm_row(o public.cm_orders)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'order_no', o.order_no, 'order_code', o.order_code,
    'surface', o.surface, 'campaign_name', o.campaign_name, 'campaign_spec', o.campaign_spec,
    'spot_length_sec', o.spot_length_sec,
    'period_start', o.period_start, 'period_end', o.period_end, 'period_weeks', o.period_weeks,
    'price_text', o.price_text, 'order_date', o.order_date,
    'status', o.status, 'cancel_reason', o.cancel_reason, 'cancelled_at', o.cancelled_at,
    'created_by', o.created_by, 'updated_by', o.updated_by,
    'created_at', o.created_at, 'updated_at', o.updated_at)
$$;

-- ---------------------------------------------------------------------------
-- Nyilvános RPC-k (anon kulccsal hívhatók, mind jelszó-ellenőrzéssel)
-- ---------------------------------------------------------------------------

-- Állapot: következő azonosító, darabszám, beállítható-e még a kezdő sorszám.
create or replace function public.cm_info(p_password text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare v_auth text; v_last integer; v_count integer;
begin
  v_auth := public.cm_gate(p_password);
  if v_auth is not null then return jsonb_build_object('auth_error', v_auth); end if;
  select value into v_last from public.cm_counters where key = 'order';
  select count(*) into v_count from public.cm_orders;
  return jsonb_build_object(
    'last_no', v_last,
    'next_no', v_last + 1,
    'next_code', 'CINE' || lpad((v_last + 1)::text, 3, '0'),
    'order_count', v_count,
    'can_set_start', v_count = 0);
end $$;

-- Kezdő sorszám igazítása a korábban kézzel kiadott azonosítókhoz.
-- Csak addig engedélyezett, amíg egyetlen megrendelés sincs mentve.
create or replace function public.cm_set_last_issued(p_password text, p_last integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare v_auth text;
begin
  v_auth := public.cm_gate(p_password);
  if v_auth is not null then return jsonb_build_object('auth_error', v_auth); end if;
  if p_last is null or p_last < 0 or p_last > 99999 then
    raise exception 'Az utolsó kiadott sorszám 0 és 99999 közötti egész szám lehet.' using errcode = '22023';
  end if;
  -- a számláló sorát zároljuk, hogy egy közben induló mentéssel ne fusson össze
  perform 1 from public.cm_counters where key = 'order' for update;
  if exists (select 1 from public.cm_orders) then
    raise exception 'Már van mentett megrendelés, a kezdő sorszám nem módosítható.' using errcode = '55000';
  end if;
  update public.cm_counters set value = p_last where key = 'order';
  return jsonb_build_object(
    'last_no', p_last,
    'next_no', p_last + 1,
    'next_code', 'CINE' || lpad((p_last + 1)::text, 3, '0'),
    'order_count', 0,
    'can_set_start', true);
end $$;

create or replace function public.cm_list(p_password text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare v_auth text;
begin
  v_auth := public.cm_gate(p_password);
  if v_auth is not null then return jsonb_build_object('auth_error', v_auth); end if;
  return coalesce(
    (select jsonb_agg(public.cm_row(o) order by o.order_no desc) from public.cm_orders o),
    '[]'::jsonb);
end $$;

create or replace function public.cm_get(p_password text, p_order_no integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare v_auth text; o public.cm_orders;
begin
  v_auth := public.cm_gate(p_password);
  if v_auth is not null then return jsonb_build_object('auth_error', v_auth); end if;
  select * into o from public.cm_orders where order_no = p_order_no;
  if not found then
    raise exception 'Nincs ilyen megrendelés.' using errcode = 'P0002';
  end if;
  return public.cm_row(o);
end $$;

-- Új megrendelés: itt és csak itt születik sorszám.
create or replace function public.cm_create(p_password text, p_data jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_auth text;
  v_no integer;
  o public.cm_orders;
  v_start date; v_end date;
begin
  v_auth := public.cm_gate(p_password);
  if v_auth is not null then return jsonb_build_object('auth_error', v_auth); end if;
  if p_data is null or jsonb_typeof(p_data) <> 'object' then
    raise exception 'Hiányzó adatok.' using errcode = '22023';
  end if;
  v_start := public.cm_date(p_data, 'period_start', 'Hirdetési időszak kezdete');
  v_end   := public.cm_date(p_data, 'period_end', 'Hirdetési időszak vége');
  if v_end < v_start then
    raise exception 'A hirdetési időszak vége nem lehet korábbi a kezdeténél.' using errcode = '22023';
  end if;

  -- Sorzár a számlálón: a párhuzamos mentések itt sorba állnak.
  update public.cm_counters set value = value + 1 where key = 'order' returning value into v_no;
  if v_no is null then
    raise exception 'A sorszám-számláló hiányzik.' using errcode = '55000';
  end if;

  insert into public.cm_orders (
    order_no, surface, campaign_name, campaign_spec, spot_length_sec,
    period_start, period_end, period_weeks, price_text, order_date, created_by, updated_by)
  values (
    v_no,
    public.cm_txt(p_data, 'surface', 'Felület/típus', 120, true),
    public.cm_txt(p_data, 'campaign_name', 'Kampány neve', 200, true),
    coalesce(public.cm_txt(p_data, 'campaign_spec', 'Kampány specifikáció', 300, false), ''),
    public.cm_int(p_data, 'spot_length_sec', 'Szpot hossza', 1, 600),
    v_start, v_end,
    public.cm_int(p_data, 'period_weeks', 'Hetek száma', 1, 104),
    public.cm_txt(p_data, 'price_text', 'Nettónettó ár', 200, true),
    public.cm_date(p_data, 'order_date', 'Dátum'),
    public.cm_txt(p_data, 'user_name', 'Kitöltő neve', 80, false),
    public.cm_txt(p_data, 'user_name', 'Kitöltő neve', 80, false))
  returning * into o;

  return public.cm_row(o);
end $$;

-- Mentett megrendelés javítása. A sorszám nem változik; sztornózott nem javítható.
create or replace function public.cm_update(p_password text, p_order_no integer, p_data jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_auth text;
  o public.cm_orders;
  v_start date; v_end date;
begin
  v_auth := public.cm_gate(p_password);
  if v_auth is not null then return jsonb_build_object('auth_error', v_auth); end if;
  if p_data is null or jsonb_typeof(p_data) <> 'object' then
    raise exception 'Hiányzó adatok.' using errcode = '22023';
  end if;
  select * into o from public.cm_orders where order_no = p_order_no for update;
  if not found then
    raise exception 'Nincs ilyen megrendelés.' using errcode = 'P0002';
  end if;
  if o.status = 'cancelled' then
    raise exception 'Sztornózott megrendelés nem módosítható.' using errcode = '55000';
  end if;
  v_start := public.cm_date(p_data, 'period_start', 'Hirdetési időszak kezdete');
  v_end   := public.cm_date(p_data, 'period_end', 'Hirdetési időszak vége');
  if v_end < v_start then
    raise exception 'A hirdetési időszak vége nem lehet korábbi a kezdeténél.' using errcode = '22023';
  end if;

  update public.cm_orders set
    surface         = public.cm_txt(p_data, 'surface', 'Felület/típus', 120, true),
    campaign_name   = public.cm_txt(p_data, 'campaign_name', 'Kampány neve', 200, true),
    campaign_spec   = coalesce(public.cm_txt(p_data, 'campaign_spec', 'Kampány specifikáció', 300, false), ''),
    spot_length_sec = public.cm_int(p_data, 'spot_length_sec', 'Szpot hossza', 1, 600),
    period_start    = v_start,
    period_end      = v_end,
    period_weeks    = public.cm_int(p_data, 'period_weeks', 'Hetek száma', 1, 104),
    price_text      = public.cm_txt(p_data, 'price_text', 'Nettónettó ár', 200, true),
    order_date      = public.cm_date(p_data, 'order_date', 'Dátum'),
    updated_by      = public.cm_txt(p_data, 'user_name', 'Kitöltő neve', 80, false),
    updated_at      = now()
  where order_no = p_order_no
  returning * into o;

  return public.cm_row(o);
end $$;

-- Sztornó / visszaállítás. Törlés nincs, így a sorszámsor hézagmentes marad.
create or replace function public.cm_set_cancelled(p_password text, p_order_no integer, p_cancelled boolean, p_reason text, p_user_name text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare v_auth text; o public.cm_orders;
begin
  v_auth := public.cm_gate(p_password);
  if v_auth is not null then return jsonb_build_object('auth_error', v_auth); end if;
  if p_reason is not null and length(p_reason) > 300 then
    raise exception 'Az indoklás legfeljebb 300 karakter lehet.' using errcode = '22023';
  end if;
  if p_user_name is not null and length(p_user_name) > 80 then
    raise exception 'A kitöltő neve legfeljebb 80 karakter lehet.' using errcode = '22023';
  end if;
  update public.cm_orders set
    status        = case when p_cancelled then 'cancelled' else 'active' end,
    cancel_reason = case when p_cancelled then nullif(btrim(coalesce(p_reason, '')), '') else null end,
    cancelled_at  = case when p_cancelled then now() else null end,
    updated_by    = nullif(btrim(coalesce(p_user_name, '')), ''),
    updated_at    = now()
  where order_no = p_order_no
  returning * into o;
  if not found then
    raise exception 'Nincs ilyen megrendelés.' using errcode = 'P0002';
  end if;
  return public.cm_row(o);
end $$;

-- Jogosultságok: a belső függvények senkinek, az RPC-k az anon/authenticated szerepnek.
revoke all on function public.cm_gate(text) from public, anon, authenticated;
revoke all on function public.cm_txt(jsonb, text, text, integer, boolean) from public, anon, authenticated;
revoke all on function public.cm_date(jsonb, text, text) from public, anon, authenticated;
revoke all on function public.cm_int(jsonb, text, text, integer, integer) from public, anon, authenticated;
revoke all on function public.cm_row(public.cm_orders) from public, anon, authenticated;

revoke all on function public.cm_info(text) from public;
revoke all on function public.cm_set_last_issued(text, integer) from public;
revoke all on function public.cm_list(text) from public;
revoke all on function public.cm_get(text, integer) from public;
revoke all on function public.cm_create(text, jsonb) from public;
revoke all on function public.cm_update(text, integer, jsonb) from public;
revoke all on function public.cm_set_cancelled(text, integer, boolean, text, text) from public;

grant execute on function public.cm_info(text) to anon, authenticated;
grant execute on function public.cm_set_last_issued(text, integer) to anon, authenticated;
grant execute on function public.cm_list(text) to anon, authenticated;
grant execute on function public.cm_get(text, integer) to anon, authenticated;
grant execute on function public.cm_create(text, jsonb) to anon, authenticated;
grant execute on function public.cm_update(text, integer, jsonb) to anon, authenticated;
grant execute on function public.cm_set_cancelled(text, integer, boolean, text, text) to anon, authenticated;
