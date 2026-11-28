-- gc_22: production hardening (idempotent; safe to re-run).
-- Rollback: backend/sql/rollback/gc_22_down.sql
-- Contents: DB-backed rate limiting, idempotency keys, request log + latency diagnostics, LLM circuit breaker and usage log,
-- per-workspace row quotas, stale-workspace purge, pinned search_path, deny-by-default privileges.

-- ---------- 1. rate limiting (fixed window, shared by every edge instance) ----------
create table if not exists gc.rate_hits (
  bucket text not null, win bigint not null, n integer not null default 0,
  primary key (bucket, win));

create or replace function gc.rl_hit(p_bucket text, p_limit integer, p_window_s integer)
returns jsonb language plpgsql set search_path = gc, pg_temp as $$
declare w bigint := floor(extract(epoch from clock_timestamp()) / p_window_s); c integer;
begin
  insert into gc.rate_hits as r (bucket, win, n) values (p_bucket, w, 1)
  on conflict (bucket, win) do update set n = r.n + 1 returning n into c;
  return jsonb_build_object('ok', c <= p_limit, 'n', c,
    'retry_after', greatest(1, ceil(p_window_s - (extract(epoch from clock_timestamp()) - w * p_window_s))::int));
end $$;

-- ---------- 2. idempotency keys (exactly-once mutations under client retries) ----------
create table if not exists gc.idempotency (
  ws text not null, key text not null, op text not null, response jsonb,
  created_at timestamptz not null default now(), primary key (ws, key));
alter table gc.idempotency enable row level security;

-- ---------- 3. request log + latency diagnostics (no payloads, workspace id stored only as a short hash) ----------
create table if not exists gc.request_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(), rid text, action text, op text, ws_h text,
  status integer, ms integer, err text, cached boolean default false);
create index if not exists request_log_at_idx on gc.request_log (at desc);
alter table gc.request_log enable row level security;

create or replace function gc.log_request(p_rid text, p_action text, p_op text, p_ws_h text, p_status integer, p_ms integer, p_err text, p_cached boolean)
returns void language sql set search_path = gc, pg_temp as $$
  insert into gc.request_log (rid, action, op, ws_h, status, ms, err, cached)
  values (p_rid, left(p_action, 40), left(p_op, 40), left(p_ws_h, 12), p_status, p_ms, left(p_err, 160), coalesce(p_cached, false)) $$;

-- ---------- 4. AI usage log + circuit breaker (shared across instances) ----------
create table if not exists gc.llm_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(), kind text, model text, ms integer, tokens integer, ok boolean not null, err text);
create index if not exists llm_log_at_idx on gc.llm_log (at desc);
alter table gc.llm_log enable row level security;

create table if not exists gc.llm_breaker (
  id integer primary key check (id = 1), state text not null default 'closed',
  fails integer not null default 0, opened_until timestamptz, last_error text, updated_at timestamptz not null default now());
insert into gc.llm_breaker (id) values (1) on conflict do nothing;
alter table gc.llm_breaker enable row level security;

-- (defined here, after gc.llm_log and gc.llm_breaker exist, so a clean-database replay works)
create or replace function gc.ops_health(p_minutes integer default 15)
returns jsonb language sql stable set search_path = gc, pg_temp as $$
  with r as (select * from gc.request_log where at > now() - make_interval(mins => p_minutes)),
  per as (select action, count(*) n, count(*) filter (where status >= 500) e5, count(*) filter (where status = 429) e429,
            round(percentile_cont(0.5) within group (order by ms))::int p50, round(percentile_cont(0.95) within group (order by ms))::int p95, max(ms) max_ms
          from r where action not in ('health') group by action)
  select jsonb_build_object(
    'window_minutes', p_minutes,
    'requests', (select count(*) from r),
    'errors_5xx', (select count(*) from r where status >= 500),
    'rate_limited_429', (select count(*) from r where status = 429),
    'shed_503', (select count(*) from r where status = 503),
    'by_action', coalesce((select jsonb_object_agg(action, jsonb_build_object('n', n, 'e5xx', e5, 'e429', e429, 'p50_ms', p50, 'p95_ms', p95, 'max_ms', max_ms)) from per), '{}'::jsonb),
    'llm', (select jsonb_build_object('calls', count(*), 'failures', count(*) filter (where not ok),
              'p95_ms', round(percentile_cont(0.95) within group (order by ms))::int, 'tokens', coalesce(sum(tokens), 0))
            from gc.llm_log where at > now() - make_interval(mins => p_minutes)),
    'breaker', (select to_jsonb(b) - 'id' from gc.llm_breaker b where id = 1)) $$;

-- returns 'closed' | 'open' | 'half_open'. After the open window ends exactly one caller is let through as a probe
-- (it flips to half_open and holds every other caller off for 15 s while the probe runs).
create or replace function gc.llm_breaker_check()
returns text language plpgsql set search_path = gc, pg_temp as $$
declare b gc.llm_breaker;
begin
  select * into b from gc.llm_breaker where id = 1 for update;
  if b.state = 'closed' then return 'closed'; end if;
  if b.opened_until is not null and b.opened_until > clock_timestamp() then return 'open'; end if;
  update gc.llm_breaker set state = 'half_open', opened_until = clock_timestamp() + interval '15 seconds', updated_at = now() where id = 1;
  return case when b.state = 'half_open' then 'open' else 'half_open' end;
end $$;

create or replace function gc.llm_breaker_record(p_ok boolean, p_err text default null, p_threshold integer default 3, p_open_s integer default 45)
returns text language plpgsql set search_path = gc, pg_temp as $$
declare b gc.llm_breaker;
begin
  select * into b from gc.llm_breaker where id = 1 for update;
  if p_ok then
    update gc.llm_breaker set state = 'closed', fails = 0, opened_until = null, updated_at = now() where id = 1;
    return 'closed';
  end if;
  if b.state = 'half_open' or b.fails + 1 >= p_threshold then
    update gc.llm_breaker set state = 'open', fails = b.fails + 1, opened_until = clock_timestamp() + make_interval(secs => p_open_s), last_error = left(p_err, 200), updated_at = now() where id = 1;
    return 'open';
  end if;
  update gc.llm_breaker set fails = b.fails + 1, last_error = left(p_err, 200), updated_at = now() where id = 1;
  return 'closed';
end $$;

create or replace function gc.llm_log_add(p_kind text, p_model text, p_ms integer, p_tokens integer, p_ok boolean, p_err text)
returns void language sql set search_path = gc, pg_temp as $$
  insert into gc.llm_log (kind, model, ms, tokens, ok, err) values (left(p_kind, 20), left(p_model, 60), p_ms, p_tokens, p_ok, left(p_err, 200)) $$;

-- ---------- 5. per-workspace quotas (a reviewer workspace cannot grow without bound) ----------
create or replace function gc._quota_guard() returns trigger language plpgsql set search_path = gc, pg_temp as $$
declare lim integer := tg_argv[0]::int; c integer;
begin
  execute format('select count(*) from %I.%I where ws = $1', tg_table_schema, tg_table_name) into c using new.ws;
  if c >= lim then raise exception 'Workspace limit reached: at most % rows in %. Use Reset to start again.', lim, tg_table_name; end if;
  return new;
end $$;

do $$ declare t record; begin
  for t in select * from (values ('ws_opportunities', 300), ('ws_brands', 300), ('tasks', 300), ('ws_campaigns', 60), ('proposals', 400),
                               ('audit', 3000), ('copilot_feedback', 100), ('copilot_lessons', 60), ('copilot_evals', 60), ('idempotency', 4000), ('copilot_cache', 250)) v(tbl, lim) loop
    execute format('drop trigger if exists quota_guard on gc.%I', t.tbl);
    execute format('create trigger quota_guard before insert on gc.%I for each row execute function gc._quota_guard(%s)', t.tbl, t.lim);
  end loop;
end $$;

-- sane bounds the API layer cannot express
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'ws_campaigns_weekly_hours_sane') then
    alter table gc.ws_campaigns add constraint ws_campaigns_weekly_hours_sane check (weekly_hours is null or (weekly_hours >= 0 and weekly_hours <= 168)) not valid;
  end if;
end $$;

-- ---------- 6. retention: purge stale reviewer workspaces and old operational rows ----------
create or replace function gc.purge_stale(p_days integer default 30, p_dry_run boolean default false)
returns jsonb language plpgsql set search_path = gc, pg_temp as $$
declare stale text[]; t record; n bigint; out jsonb := '{}'::jsonb;
begin
  select coalesce(array_agg(ws), '{}') into stale from (
    select ws, max(ts) last_at from (
      select ws, "at" ts from gc.audit union all select ws, created_at from gc.copilot_cache union all select ws, created_at from gc.proposals
      union all select ws, created_at from gc.idempotency) a
    where ws not like 'ci-%' group by ws having max(ts) < now() - make_interval(days => p_days)) s;
  out := jsonb_build_object('stale_workspaces', cardinality(stale), 'dry_run', p_dry_run);
  if not p_dry_run and cardinality(stale) > 0 then
    for t in select c.table_name from information_schema.columns c join information_schema.tables x using (table_schema, table_name)
             where c.table_schema = 'gc' and c.column_name = 'ws' and x.table_type = 'BASE TABLE' loop
      execute format('delete from gc.%I where ws = any($1)', t.table_name) using stale;
    end loop;
  end if;
  if not p_dry_run then
    delete from gc.request_log where at < now() - interval '7 days'; get diagnostics n = row_count; out := out || jsonb_build_object('request_log_pruned', n);
    delete from gc.llm_log where at < now() - interval '7 days';
    delete from gc.idempotency where created_at < now() - interval '2 days';
    delete from gc.rate_hits where win < floor(extract(epoch from now()) / 60) - 120;
  end if;
  return out;
end $$;

-- ---------- 7. security posture ----------
-- pin search_path on every function in our schemas (fixes the 62 "function_search_path_mutable" advisories)
do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname in ('gc', 'gc_test', 'src') and (p.proconfig is null or not exists (select 1 from unnest(p.proconfig) c where c like 'search_path=%')) loop
    execute format('alter function %s set search_path = gc, src, public, extensions, net, pg_temp', f.sig);
  end loop;
end $$;

-- deny-by-default: row level security on every gc table, and no API role can execute or touch our objects
do $$ declare t record; begin
  for t in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'gc' and c.relkind = 'r' and not c.relrowsecurity loop
    execute format('alter table gc.%I enable row level security', t.relname);
  end loop;
end $$;
revoke all on all functions in schema gc, gc_test, src from public, anon, authenticated;
revoke all on all tables in schema gc, gc_test, src from public, anon, authenticated;
revoke usage on schema gc, gc_test, src from public, anon, authenticated;
alter default privileges in schema gc revoke all on functions from public, anon, authenticated;
alter default privileges in schema gc revoke all on tables from public, anon, authenticated;

-- ---------- 8. sanity ----------
do $$ begin
  assert (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'gc' and has_function_privilege('anon', p.oid, 'execute')) = 0, 'anon can still execute gc functions';
end $$;
