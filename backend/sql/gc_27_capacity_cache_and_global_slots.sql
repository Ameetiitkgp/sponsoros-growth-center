-- gc_27: survive sustained load (idempotent; safe to re-run). Rollback: backend/sql/rollback/gc_27_down.sql
--
-- Finding (soak test 29 Nov 2026, 10 min at 4 req/s from a GitHub runner): only 92 of 474 requests succeeded; dashboard
-- loads sat 28-52 s in the database, 28 connections were active at once and new connections timed out. The small database
-- ran out of CPU and every request queued behind every other one until the 25 s statement timeout. Two causes:
--   (a) every dashboard load recomputed ~0.5 s of SQL, although a workspace with no edits gets byte-identical output;
--   (b) the edge admission limit is per function instance, so many instances together could still flood the database.
-- Fixes:
--   1. gc.bootstrap_cached: an untouched ("pristine") workspace is served from gc.bootstrap_cache, one row per as-of date,
--      built once (one builder per date) and keyed to the current version of every gc function, so a code change can never
--      serve stale output. Base-data and configuration changes clear the cache through statement triggers.
--      Workspaces with edits are computed exactly as before.
--   2. gc.take_slot: a database-wide limit on concurrent expensive work, shared by every edge instance. A request waits up
--      to ~2 s for a free slot and otherwise fails fast with SQLSTATE 55P03, which the API already maps to
--      503 + Retry-After. Shedding a few requests early keeps the admitted ones fast instead of letting all of them time out.

create table if not exists gc.bootstrap_cache (
  as_of date primary key, logic text not null, payload jsonb not null, built_at timestamptz not null default now());
alter table gc.bootstrap_cache enable row level security;

-- fingerprint of all gc function code: changes whenever any gc function is created, replaced or dropped
create or replace function gc._logic_version() returns text language sql stable set search_path = gc, pg_temp as $$
  select md5(string_agg(p.oid::text || ':' || p.xmin::text, ',' order by p.oid)) from pg_proc p where p.pronamespace = 'gc'::regnamespace $$;

-- true when the workspace has no rows in any table that gc.bootstrap reads per workspace
create or replace function gc._pristine(p_ws text) returns boolean language sql stable set search_path = gc, pg_temp as $$
  select not (exists (select 1 from gc.audit where ws = p_ws) or exists (select 1 from gc.proposals where ws = p_ws)
    or exists (select 1 from gc.tasks where ws = p_ws) or exists (select 1 from gc.ws_settings where ws = p_ws)
    or exists (select 1 from gc.ws_rules where ws = p_ws) or exists (select 1 from gc.ws_campaigns where ws = p_ws)
    or exists (select 1 from gc.ws_brands where ws = p_ws) or exists (select 1 from gc.ws_opportunities where ws = p_ws)
    or exists (select 1 from gc.ws_opportunity_history where ws = p_ws) or exists (select 1 from gc.ws_interactions where ws = p_ws)
    or exists (select 1 from gc.ws_invoice_terms where ws = p_ws)) $$;

create or replace function gc.take_slot(p_class text, p_slots integer, p_wait_ms integer default 2000)
returns integer language plpgsql set search_path = gc, pg_temp as $$
declare k integer := hashtext('gc.slot:' || p_class); waited integer := 0; i integer;
begin
  loop
    for i in 1..p_slots loop
      if pg_try_advisory_xact_lock(k, i) then return i; end if;
    end loop;
    exit when waited >= p_wait_ms;
    perform pg_sleep(0.05); waited := waited + 50;
  end loop;
  raise exception 'The service is busy (all % slots in use). Please retry in a moment.', p_class using errcode = '55P03';
end $$;

create or replace function gc.bootstrap_cached(p_ws text, p_as_of date, p_slots integer default 4)
returns jsonb language plpgsql set search_path = gc, pg_temp as $$
declare v jsonb; lv text;
begin
  perform gc._ws_ok(p_ws);
  if not gc._pristine(p_ws) then
    perform gc.take_slot('read', p_slots);
    return gc.bootstrap(p_ws, p_as_of);
  end if;
  lv := gc._logic_version();
  select payload into v from gc.bootstrap_cache where as_of = p_as_of and logic = lv;
  if found then return v; end if;
  perform gc.take_slot('read', p_slots);
  perform pg_advisory_xact_lock(hashtext('gc.bootstrap_cache'), p_as_of - date '2025-01-01');   -- one builder per date
  select payload into v from gc.bootstrap_cache where as_of = p_as_of and logic = lv;
  if found then return v; end if;
  v := gc.bootstrap(p_ws, p_as_of);
  insert into gc.bootstrap_cache (as_of, logic, payload) values (p_as_of, lv, v)
  on conflict (as_of) do update set logic = excluded.logic, payload = excluded.payload, built_at = now();
  return v;
end $$;

create or replace function gc._bootstrap_cache_clear() returns trigger language plpgsql set search_path = gc, pg_temp as $$
begin delete from gc.bootstrap_cache; return null; end $$;

do $$ declare t text; begin
  foreach t in array array['activations','brands','campaigns','contacts','event','interactions','opportunities','opportunity_history',
                           'qualification_history','rules','settings_default','targets','team'] loop
    execute format('drop trigger if exists bootstrap_cache_clear on gc.%I', t);
    execute format('create trigger bootstrap_cache_clear after insert or update or delete or truncate on gc.%I for each statement execute function gc._bootstrap_cache_clear()', t);
  end loop;
end $$;

delete from gc.bootstrap_cache;
revoke all on function gc._logic_version(), gc._pristine(text), gc.take_slot(text, integer, integer), gc.bootstrap_cached(text, date, integer),
  gc._bootstrap_cache_clear() from public, anon, authenticated;
revoke all on table gc.bootstrap_cache from public, anon, authenticated;
