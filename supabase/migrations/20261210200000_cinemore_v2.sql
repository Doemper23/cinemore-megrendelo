-- CINEMORE megrendelőlap – 2. kör
--
--   * Partner (hirdető) mező, és a partnerek nyilvántartása (cm_partners): a mentéskor
--     használt partner bekerül a listába, a visszatérők legördülőből választhatók.
--     Induló lista: az Etelka (et_partners) „hirdeto” szerepű partnerei.
--   * Display esetén kötelező legalább egy típus: TV, LED, Projektor (display_types).
--   * A kampány csütörtökön indul és szerdán ér véget; a hetek számát a szerver számolja.
--   * Fix ár (nettó Ft) Display és Autókihelyezés esetén kötelező (fixed_price).
--   * Fix árlista (cm_price_items): a keretszerződés fix árai. Az Etelka adataiban
--     nincsenek benne, ezért üresen indul, az app felületén tölthető ki.
--   * Onscreen díj: a cm_info az Etelka et_terms táblájából adja az éves díjat
--     (Ft / kontaktus / mp) és a keretszerződés-hivatkozást.
--   * A kitöltő nevét az app már nem kéri (created_by / updated_by oszlop marad, üresen).

-- ---------------------------------------------------------------------------
-- Táblák
-- ---------------------------------------------------------------------------
alter table public.cm_orders
  add column if not exists partner       text,
  add column if not exists display_types text[] not null default '{}',
  add column if not exists fixed_price   bigint;

alter table public.cm_orders drop constraint if exists cm_orders_partner_check;
alter table public.cm_orders add constraint cm_orders_partner_check
  check (partner is null or length(partner) between 1 and 120);
alter table public.cm_orders drop constraint if exists cm_orders_display_types_check;
alter table public.cm_orders add constraint cm_orders_display_types_check
  check (display_types <@ array['TV', 'LED', 'Projektor']::text[]);
alter table public.cm_orders drop constraint if exists cm_orders_fixed_price_check;
alter table public.cm_orders add constraint cm_orders_fixed_price_check
  check (fixed_price is null or fixed_price between 0 and 10000000000);
-- az Onscreen díjszabály szövege hosszabb lehet 200 karakternél
alter table public.cm_orders drop constraint if exists cm_orders_price_text_check;
alter table public.cm_orders add constraint cm_orders_price_text_check
  check (length(price_text) between 1 and 400);

create table if not exists public.cm_partners (
  name         text primary key check (length(name) between 1 and 120),
  source       text not null default 'order' check (source in ('order', 'etelka')),
  use_count    integer not null default 0 check (use_count >= 0),
  last_used_at timestamptz,
  created_at   timestamptz not null default now()
);
create unique index if not exists cm_partners_name_ci on public.cm_partners (lower(name));
comment on table public.cm_partners is
  'CINEMORE megrendelőlap: partnerek (hirdetők) a legördülőhöz. Csak a cm_* függvények írják.';

create table if not exists public.cm_price_items (
  key        text primary key check (key in ('display_tv', 'display_led', 'display_projektor', 'auto')),
  label      text not null,
  unit       text not null default 'week' check (unit in ('week', 'campaign')),
  price      bigint check (price is null or price between 0 and 10000000000),
  sort       integer not null default 0,
  updated_at timestamptz not null default now()
);
comment on table public.cm_price_items is
  'CINEMORE megrendelőlap: keretszerződés szerinti fix árak (nettó Ft / hét vagy / kampány). Üres ár = nincs megadva.';

insert into public.cm_price_items (key, label, unit, price, sort) values
  ('display_tv',        'Display – TV',        'week', null, 10),
  ('display_led',       'Display – LED',       'week', null, 20),
  ('display_projektor', 'Display – Projektor', 'week', null, 30),
  ('auto',              'Autókihelyezés',      'week', null, 40)
on conflict (key) do nothing;

alter table public.cm_partners    enable row level security;
alter table public.cm_price_items enable row level security;
revoke all on public.cm_partners    from anon, authenticated;
revoke all on public.cm_price_items from anon, authenticated;

-- Induló partnerlista az Etelkából (ha a tábla létezik).
do $$
begin
  if to_regclass('public.et_partners') is not null then
    execute $q$
      insert into public.cm_partners (name, source)
      select distinct on (lower(btrim(name))) btrim(name), 'etelka'
      from public.et_partners
      where 'hirdeto' = any(roles) and length(btrim(name)) between 1 and 120
      order by lower(btrim(name)), btrim(name)
      on conflict do nothing
    $q$;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Belső segédfüggvények
-- ---------------------------------------------------------------------------
create or replace function public.cm_row(o public.cm_orders)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'order_no', o.order_no, 'order_code', o.order_code,
    'surface', o.surface, 'display_types', to_jsonb(o.display_types),
    'partner', o.partner,
    'campaign_name', o.campaign_name, 'campaign_spec', o.campaign_spec,
    'spot_length_sec', o.spot_length_sec,
    'period_start', o.period_start, 'period_end', o.period_end, 'period_weeks', o.period_weeks,
    'fixed_price', o.fixed_price, 'price_text', o.price_text, 'order_date', o.order_date,
    'status', o.status, 'cancel_reason', o.cancel_reason, 'cancelled_at', o.cancelled_at,
    'created_by', o.created_by, 'updated_by', o.updated_by,
    'created_at', o.created_at, 'updated_at', o.updated_at)
$$;

create or replace function public.cm_money(p_data jsonb, p_key text, p_label text)
returns bigint
language plpgsql
immutable
set search_path = ''
as $$
declare v text := nullif(btrim(coalesce(p_data ->> p_key, '')), '');
begin
  if v is null then return null; end if;
  if v !~ '^\d{1,11}$' or v::bigint > 10000000000 then
    raise exception '% nem negatív egész szám (Ft) lehet.', p_label using errcode = '22023';
  end if;
  return v::bigint;
end $$;

-- A beküldött adatok ellenőrzése és normalizálása (sorszám nélkül).
create or replace function public.cm_payload(p_data jsonb)
returns public.cm_orders
language plpgsql
stable
set search_path = ''
as $$
declare
  o public.cm_orders;
  v_kind text;
  v_raw jsonb;
  v_types text[];
begin
  if p_data is null or jsonb_typeof(p_data) <> 'object' then
    raise exception 'Hiányzó adatok.' using errcode = '22023';
  end if;

  o.surface := public.cm_txt(p_data, 'surface', 'Felület/típus', 120, true);
  v_kind := lower(o.surface);
  o.partner := public.cm_txt(p_data, 'partner', 'Partner (hirdető)', 120, true);
  o.campaign_name := public.cm_txt(p_data, 'campaign_name', 'Kampány neve', 200, true);
  o.campaign_spec := coalesce(public.cm_txt(p_data, 'campaign_spec', 'Kampány specifikáció', 300, false), '');
  o.spot_length_sec := public.cm_int(p_data, 'spot_length_sec', 'Szpot hossza', 1, 600);
  if v_kind = 'onscreen' and o.spot_length_sec is null then
    raise exception 'Onscreen esetén kötelező a szpot hossza.' using errcode = '22023';
  end if;

  -- Display-típusok (TV, LED, Projektor), kötött sorrendben
  v_raw := coalesce(p_data -> 'display_types', '[]'::jsonb);
  if jsonb_typeof(v_raw) = 'null' then v_raw := '[]'::jsonb; end if;
  if jsonb_typeof(v_raw) <> 'array' then
    raise exception 'Érvénytelen Display-típus.' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(v_raw) e
             where jsonb_typeof(e) <> 'string' or (e #>> '{}') not in ('TV', 'LED', 'Projektor')) then
    raise exception 'Display-típus csak TV, LED vagy Projektor lehet.' using errcode = '22023';
  end if;
  if v_kind = 'display' then
    select coalesce(array_agg(x.t order by array_position(array['TV', 'LED', 'Projektor'], x.t)), '{}')
      into v_types
      from (select distinct u.t from jsonb_array_elements_text(v_raw) as u(t)) x;
    o.display_types := v_types;
    if cardinality(o.display_types) = 0 then
      raise exception 'Display esetén jelölj be legalább egy típust: TV, LED vagy Projektor.' using errcode = '22023';
    end if;
  else
    o.display_types := '{}';
  end if;

  -- Időszak: csütörtöktől szerdáig, egész hetek
  o.period_start := public.cm_date(p_data, 'period_start', 'Hirdetési időszak kezdete');
  o.period_end   := public.cm_date(p_data, 'period_end', 'Hirdetési időszak vége');
  if extract(isodow from o.period_start) <> 4 then
    raise exception 'A kampány csak csütörtökön indulhat (megadott kezdet: %).', to_char(o.period_start, 'YYYY.MM.DD.')
      using errcode = '22023';
  end if;
  if extract(isodow from o.period_end) <> 3 then
    raise exception 'A kampány csak szerdán érhet véget (megadott vége: %).', to_char(o.period_end, 'YYYY.MM.DD.')
      using errcode = '22023';
  end if;
  if o.period_end < o.period_start then
    raise exception 'A hirdetési időszak vége nem lehet korábbi a kezdeténél.' using errcode = '22023';
  end if;
  o.period_weeks := (o.period_end - o.period_start + 1) / 7;
  if o.period_weeks > 104 then
    raise exception 'A hirdetési időszak legfeljebb 104 hét lehet.' using errcode = '22023';
  end if;

  o.fixed_price := public.cm_money(p_data, 'fixed_price', 'Fix ár');
  if v_kind in ('display', 'autókihelyezés') and o.fixed_price is null then
    raise exception 'Kötelező mező: Fix ár (nettó Ft).' using errcode = '22023';
  end if;
  o.price_text := public.cm_txt(p_data, 'price_text', 'Nettónettó ár', 400, true);
  o.order_date := public.cm_date(p_data, 'order_date', 'Dátum');
  return o;
end $$;

-- Partner felvétele / használat rögzítése; a meglévő (kis-nagybetűtől független) nevet adja vissza.
create or replace function public.cm_partner_touch(p_name text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare v text;
begin
  insert into public.cm_partners (name) values (p_name) on conflict do nothing;
  update public.cm_partners
     set use_count = use_count + 1, last_used_at = now()
   where lower(name) = lower(p_name)
  returning name into v;
  return coalesce(v, p_name);
end $$;

create or replace function public.cm_partner_list()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object('name', name, 'use_count', use_count, 'last_used_at', last_used_at)
                            order by lower(name)), '[]'::jsonb)
  from public.cm_partners
$$;

create or replace function public.cm_price_list()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object('key', key, 'label', label, 'unit', unit, 'price', price,
                                               'updated_at', updated_at) order by sort), '[]'::jsonb)
  from public.cm_price_items
$$;

-- Onscreen díj évenként az Etelka keretszerződés-adataiból (et_terms, key = 'rate').
create or replace function public.cm_terms()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare v jsonb;
begin
  if to_regclass('public.et_terms') is null then return '[]'::jsonb; end if;
  execute $q$
    select coalesce(jsonb_agg(jsonb_build_object('year', year, 'rate', value, 'source', source, 'note', note)
                              order by year), '[]'::jsonb)
    from public.et_terms where key = 'rate' and value is not null
  $q$ into v;
  return v;
exception when others then
  return '[]'::jsonb;
end $$;

-- ---------------------------------------------------------------------------
-- Nyilvános RPC-k
-- ---------------------------------------------------------------------------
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
    'can_set_start', v_count = 0,
    'partners', public.cm_partner_list(),
    'prices', public.cm_price_list(),
    'terms', public.cm_terms());
end $$;

create or replace function public.cm_create(p_password text, p_data jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_auth text;
  v_no integer;
  d public.cm_orders;
  o public.cm_orders;
begin
  v_auth := public.cm_gate(p_password);
  if v_auth is not null then return jsonb_build_object('auth_error', v_auth); end if;
  d := public.cm_payload(p_data);
  d.partner := public.cm_partner_touch(d.partner);

  -- Sorzár a számlálón: a párhuzamos mentések itt sorba állnak.
  update public.cm_counters set value = value + 1 where key = 'order' returning value into v_no;
  if v_no is null then
    raise exception 'A sorszám-számláló hiányzik.' using errcode = '55000';
  end if;

  insert into public.cm_orders (
    order_no, surface, display_types, partner, campaign_name, campaign_spec, spot_length_sec,
    period_start, period_end, period_weeks, fixed_price, price_text, order_date)
  values (
    v_no, d.surface, d.display_types, d.partner, d.campaign_name, d.campaign_spec, d.spot_length_sec,
    d.period_start, d.period_end, d.period_weeks, d.fixed_price, d.price_text, d.order_date)
  returning * into o;

  return public.cm_row(o);
end $$;

create or replace function public.cm_update(p_password text, p_order_no integer, p_data jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_auth text;
  d public.cm_orders;
  o public.cm_orders;
begin
  v_auth := public.cm_gate(p_password);
  if v_auth is not null then return jsonb_build_object('auth_error', v_auth); end if;
  select * into o from public.cm_orders where order_no = p_order_no for update;
  if not found then
    raise exception 'Nincs ilyen megrendelés.' using errcode = 'P0002';
  end if;
  if o.status = 'cancelled' then
    raise exception 'Sztornózott megrendelés nem módosítható.' using errcode = '55000';
  end if;
  d := public.cm_payload(p_data);
  if o.partner is null or lower(o.partner) <> lower(d.partner) then
    d.partner := public.cm_partner_touch(d.partner);
  else
    -- ugyanaz a partner: a nyilvántartott írásmód marad, a használatszám nem nő
    d.partner := coalesce((select p.name from public.cm_partners p where lower(p.name) = lower(d.partner)), o.partner);
  end if;

  update public.cm_orders set
    surface         = d.surface,
    display_types   = d.display_types,
    partner         = d.partner,
    campaign_name   = d.campaign_name,
    campaign_spec   = d.campaign_spec,
    spot_length_sec = d.spot_length_sec,
    period_start    = d.period_start,
    period_end      = d.period_end,
    period_weeks    = d.period_weeks,
    fixed_price     = d.fixed_price,
    price_text      = d.price_text,
    order_date      = d.order_date,
    updated_at      = now()
  where order_no = p_order_no
  returning * into o;

  return public.cm_row(o);
end $$;

-- Fix árlista mentése: [{key, price, unit}, ...]; üres ár = nincs megadva.
create or replace function public.cm_set_prices(p_password text, p_items jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare v_auth text; it jsonb; v_price bigint; v_unit text; v_key text;
begin
  v_auth := public.cm_gate(p_password);
  if v_auth is not null then return jsonb_build_object('auth_error', v_auth); end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'Hiányzó árlista.' using errcode = '22023';
  end if;
  for it in select * from jsonb_array_elements(p_items) loop
    if jsonb_typeof(it) <> 'object' then
      raise exception 'Érvénytelen árlista-tétel.' using errcode = '22023';
    end if;
    v_key := it ->> 'key';
    if not exists (select 1 from public.cm_price_items where key = v_key) then
      raise exception 'Ismeretlen árlista-tétel: %', coalesce(v_key, '–') using errcode = '22023';
    end if;
    v_price := public.cm_money(it, 'price', 'Az ár');
    v_unit := coalesce(nullif(it ->> 'unit', ''), 'week');
    if v_unit not in ('week', 'campaign') then
      raise exception 'Az egység csak „hét” vagy „kampány” lehet.' using errcode = '22023';
    end if;
    update public.cm_price_items set price = v_price, unit = v_unit, updated_at = now() where key = v_key;
  end loop;
  return public.cm_price_list();
end $$;

-- Partner törlése a legördülő listából (a mentett lapokon a név megmarad).
create or replace function public.cm_partner_delete(p_password text, p_name text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare v_auth text;
begin
  v_auth := public.cm_gate(p_password);
  if v_auth is not null then return jsonb_build_object('auth_error', v_auth); end if;
  delete from public.cm_partners where lower(name) = lower(btrim(coalesce(p_name, '')));
  return public.cm_partner_list();
end $$;

-- ---------------------------------------------------------------------------
-- Jogosultságok
-- ---------------------------------------------------------------------------
revoke all on function public.cm_row(public.cm_orders) from public, anon, authenticated;
revoke all on function public.cm_money(jsonb, text, text) from public, anon, authenticated;
revoke all on function public.cm_payload(jsonb) from public, anon, authenticated;
revoke all on function public.cm_partner_touch(text) from public, anon, authenticated;
revoke all on function public.cm_partner_list() from public, anon, authenticated;
revoke all on function public.cm_price_list() from public, anon, authenticated;
revoke all on function public.cm_terms() from public, anon, authenticated;

revoke all on function public.cm_info(text) from public;
revoke all on function public.cm_create(text, jsonb) from public;
revoke all on function public.cm_update(text, integer, jsonb) from public;
revoke all on function public.cm_set_prices(text, jsonb) from public;
revoke all on function public.cm_partner_delete(text, text) from public;

grant execute on function public.cm_info(text) to anon, authenticated;
grant execute on function public.cm_create(text, jsonb) to anon, authenticated;
grant execute on function public.cm_update(text, integer, jsonb) to anon, authenticated;
grant execute on function public.cm_set_prices(text, jsonb) to anon, authenticated;
grant execute on function public.cm_partner_delete(text, text) to anon, authenticated;
