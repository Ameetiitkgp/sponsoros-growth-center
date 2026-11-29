-- gc_30: final submission-readiness fixes (idempotent). Rollback: backend/sql/rollback/gc_30_down.sql
--
-- 1. Close the unauthenticated dataset export. sponsoros-runtime GET /seed returned a row-level copy of the dataset
--    (10 sheets, 174 KB) to anyone. Nothing in the submitted app, the repository or the submission documents uses it,
--    and in the last 24 h its only callers were our own security probes. The assignment has no confidentiality clause
--    (it calls the datasets placeholders), but the project rule is that the raw dataset is not published, so the
--    export is switched off at the database: the 'seed' operation now returns an error and the endpoint answers 503.
--    The Growth Center app is unaffected: it serves computed views, not raw sheets. Reversible (gc_30_down.sql).
-- 2. Rate limits and a size cap for hosted workspace storage (public.sponsoros_reviewer, used by sponsoros-runtime
--    /workspace, and public.sponsoros_storage, used by sponsoros-storage). Per workspace: 120 loads and 60 saves a
--    minute; across all workspaces: 600 saves and 30 new workspaces a minute; at most 500 hosted workspaces in total.
--    Over a limit the call returns {"error":"rate_limited","retry_after":n} or {"error":"capacity"} (the edge
--    functions pass these through as HTTP 400 because their code is unchanged). Uses the exact limiter gc.rl_hit.
-- 3. Active read-only workspaces are protected from the 30-day cleanup. Before, gc.purge_stale looked only at writes,
--    so a workspace edited 31 days ago but opened every day would be deleted, and hosted states counted only saves.
--    Now opening a Growth Center workspace (bootstrap) and loading a hosted state record a last-seen time (at most one
--    write per hour per workspace; untouched "pristine" workspaces hold no data and are not tracked), and cleanup
--    requires both the last write and the last visit to be older than p_days.

-- ---------- 3a. activity tracking ----------
create table if not exists gc.ws_activity (ws text primary key, last_seen timestamptz not null default now());
alter table gc.ws_activity enable row level security;
revoke all on table gc.ws_activity from public, anon, authenticated;

alter table sponsoros.workspace_state add column if not exists last_seen_at timestamptz;

create or replace function gc.bootstrap_cached(p_ws text, p_as_of date, p_slots integer default 4)
returns jsonb language plpgsql set search_path = gc, pg_temp as $$
declare v jsonb; lv text;
begin
  perform gc._ws_ok(p_ws);
  if not gc._pristine(p_ws) then
    -- a workspace with data: remember the visit (at most once an hour) so cleanup never removes an active one
    insert into gc.ws_activity as a (ws, last_seen) values (p_ws, now())
    on conflict (ws) do update set last_seen = excluded.last_seen where a.last_seen < now() - interval '1 hour';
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

create or replace function gc.purge_stale(p_days integer default 30, p_dry_run boolean default false)
returns jsonb language plpgsql set search_path = gc, pg_temp as $$
declare stale text[]; t record; n bigint; hosted bigint; out jsonb := '{}'::jsonb;
begin
  select coalesce(array_agg(ws), '{}') into stale from (
    select ws, max(ts) last_at from (
      select ws, "at" ts from gc.audit union all select ws, created_at from gc.copilot_cache union all select ws, created_at from gc.proposals
      union all select ws, created_at from gc.idempotency union all select ws, last_seen from gc.ws_activity) a
    where ws not like 'ci-%' group by ws having max(ts) < now() - make_interval(days => p_days)) s;
  select count(*) into hosted from sponsoros.workspace_state
    where workspace like 'hosted:%' and greatest(updated_at, coalesce(last_seen_at, updated_at)) < now() - make_interval(days => p_days);
  out := jsonb_build_object('stale_workspaces', cardinality(stale), 'stale_hosted_reviewer_states', hosted, 'dry_run', p_dry_run);
  if not p_dry_run and cardinality(stale) > 0 then
    for t in select c.table_name from information_schema.columns c join information_schema.tables x using (table_schema, table_name)
             where c.table_schema = 'gc' and c.column_name = 'ws' and x.table_type = 'BASE TABLE' loop
      execute format('delete from gc.%I where ws = any($1)', t.table_name) using stale;
    end loop;
  end if;
  if not p_dry_run then
    delete from sponsoros.workspace_state
      where workspace like 'hosted:%' and greatest(updated_at, coalesce(last_seen_at, updated_at)) < now() - make_interval(days => p_days);
    delete from gc.request_log where at < now() - interval '7 days'; get diagnostics n = row_count; out := out || jsonb_build_object('request_log_pruned', n);
    delete from gc.llm_log where at < now() - interval '7 days';
    delete from gc.idempotency where created_at < now() - interval '2 days';
    delete from gc.rate_hits where win < floor(extract(epoch from now())) - 7200;
  end if;
  return out;
end $$;

-- ---------- 2. limiter bridge (service_role may not touch gc directly) ----------
create or replace function sponsoros.rate_check(p_bucket text, p_limit integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r jsonb;
begin
  r := gc.rl_hit('sponsoros:' || left(p_bucket, 120), p_limit, 60);
  if (r->>'ok')::boolean then return null; end if;
  return jsonb_build_object('error', 'rate_limited', 'retry_after', (r->>'retry_after')::int);
end $$;
revoke all on function sponsoros.rate_check(text, integer) from public, anon, authenticated;
grant execute on function sponsoros.rate_check(text, integer) to service_role;

-- shared guard for load/save on one workspace key; returns an error object or null
create or replace function sponsoros.storage_guard(p_workspace text, p_operation text, p_version bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare e jsonb; h text := md5(p_workspace);
begin
  if p_operation = 'load' then
    return sponsoros.rate_check('load:' || h, 120);
  end if;
  e := sponsoros.rate_check('save:' || h, 60);           if e is not null then return e; end if;
  e := sponsoros.rate_check('save:global', 600);         if e is not null then return e; end if;
  if p_version = 0 and not exists (select 1 from sponsoros.workspace_state where workspace = p_workspace) then
    e := sponsoros.rate_check('new:global', 30);         if e is not null then return e; end if;
    if p_workspace like 'hosted:%' and (select count(*) from sponsoros.workspace_state where workspace like 'hosted:%') >= 500 then
      return jsonb_build_object('error', 'capacity');
    end if;
  end if;
  return null;
end $$;
revoke all on function sponsoros.storage_guard(text, text, bigint) from public, anon, authenticated;
grant execute on function sponsoros.storage_guard(text, text, bigint) to service_role;

-- ---------- 1 + 2 + 3b. hosted reviewer storage (sponsoros-runtime) ----------
create or replace function public.sponsoros_reviewer(p_operation text, p_token text default null,
    p_version bigint default null, p_state jsonb default null)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
    workspace_key text;
    saved sponsoros.workspace_state%rowtype;
    guard jsonb;
begin
    if p_operation = 'seed' then
        -- gc_30: the unauthenticated row-level dataset export is closed (see header)
        return jsonb_build_object('error', 'seed_disabled');
    end if;
    if p_token is null or p_token !~ '^[0-9a-f]{64}$' then
        return jsonb_build_object('error', 'unauthorized');
    end if;
    workspace_key := 'hosted:' || encode(extensions.digest(p_token, 'sha256'), 'hex');
    if p_operation not in ('load', 'save') then
        return jsonb_build_object('error', 'invalid_request');
    end if;
    guard := sponsoros.storage_guard(workspace_key, p_operation, p_version);
    if guard is not null then return guard; end if;
    if p_operation = 'load' then
        update sponsoros.workspace_state set last_seen_at = now()
        where workspace = workspace_key and (last_seen_at is null or last_seen_at < now() - interval '1 hour');
        select * into saved from sponsoros.workspace_state where workspace = workspace_key;
        return jsonb_build_object('version', coalesce(saved.version, 0), 'state', coalesce(saved.payload, '{}'));
    end if;
    if p_version is null or p_version < 0 or p_state is null
       or jsonb_typeof(p_state) <> 'object' or octet_length(p_state::text) > 524288 then
        return jsonb_build_object('error', 'invalid_request');
    end if;
    if p_version = 0 then
        insert into sponsoros.workspace_state(workspace) values (workspace_key) on conflict do nothing;
    end if;
    update sponsoros.workspace_state set version = version + 1, payload = p_state, updated_at = now()
    where workspace = workspace_key and version = p_version returning * into saved;
    if not found then return jsonb_build_object('error', 'conflict'); end if;
    return jsonb_build_object('version', saved.version);
end;
$$;
revoke all on function public.sponsoros_reviewer(text,text,bigint,jsonb) from public, anon, authenticated;
grant execute on function public.sponsoros_reviewer(text,text,bigint,jsonb) to service_role;

-- ---------- 2 + 3b. keyed storage (sponsoros-storage) ----------
create or replace function public.sponsoros_storage(
    p_key text,
    p_operation text,
    p_workspace text default null,
    p_version bigint default null,
    p_payload jsonb default null
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
    v_state sponsoros.workspace_state%rowtype;
    v_document jsonb;
    guard jsonb;
begin
    if p_key is null or p_key !~ '^[0-9a-f]{64}$' or not exists (
        select 1 from sponsoros.access_keys
        where key_hash = encode(extensions.digest(p_key, 'sha256'), 'hex')
    ) then
        return jsonb_build_object('error', 'unauthorized');
    end if;

    if p_operation = 'seed' then
        select document into v_document from sponsoros.dataset where singleton;
        if v_document is null then
            return jsonb_build_object('error', 'seed_unavailable');
        end if;
        return jsonb_build_object('seed', v_document);
    end if;

    if p_workspace is null or char_length(p_workspace) not between 1 and 200 then
        return jsonb_build_object('error', 'invalid_workspace');
    end if;
    if p_operation not in ('load', 'save') then
        return jsonb_build_object('error', 'invalid_operation');
    end if;
    guard := sponsoros.storage_guard(p_workspace, p_operation, p_version);
    if guard is not null then return guard; end if;
    if p_operation = 'load' then
        update sponsoros.workspace_state set last_seen_at = now()
        where workspace = p_workspace and (last_seen_at is null or last_seen_at < now() - interval '1 hour');
        select * into v_state from sponsoros.workspace_state where workspace = p_workspace;
        return jsonb_build_object('version', coalesce(v_state.version, 0), 'state', coalesce(v_state.payload, '{}'));
    end if;
    if p_version is null or p_version < 0 or p_payload is null
        or jsonb_typeof(p_payload) <> 'object' then
        return jsonb_build_object('error', 'invalid_operation');
    end if;

    if p_version = 0 then
        insert into sponsoros.workspace_state (workspace) values (p_workspace) on conflict (workspace) do nothing;
    end if;
    update sponsoros.workspace_state
    set payload = p_payload, version = version + 1, updated_at = now()
    where workspace = p_workspace and version = p_version
    returning * into v_state;
    if not found then
        return jsonb_build_object('error', 'conflict');
    end if;
    return jsonb_build_object('version', v_state.version);
end;
$$;
revoke execute on function public.sponsoros_storage(text, text, text, bigint, jsonb) from public, anon, authenticated;
grant execute on function public.sponsoros_storage(text, text, text, bigint, jsonb) to service_role;
