-- gc_25: make the rate limiter exact (idempotent; safe to re-run).
-- Rollback: backend/sql/rollback/gc_25_down.sql (goes back to the gc_24 sliding estimate)
--
-- Why: the gc_24 sliding-window ESTIMATE assumes the previous minute's calls were spread evenly. Measured through the live
-- API on 29 Nov 2026, 75 writes fired 58 s into a minute: 62 passed against a limit of 60 (gc_22 fixed windows let 90 pass).
-- Now: one counter row per bucket per SECOND; a call is allowed only if the calls accepted in the last p_window_s seconds
-- are below the limit. Calls on the same bucket are serialised with a transaction-level advisory lock, so concurrent edge
-- instances cannot both see "59" and both pass. Rejected calls are not counted. Each call also deletes that bucket's
-- expired seconds, so a bucket never holds more than p_window_s rows.
-- retry_after is exact: the number of seconds until enough of the oldest accepted calls leave the window.

create or replace function gc.rl_hit(p_bucket text, p_limit integer, p_window_s integer)
returns jsonb language plpgsql set search_path = gc, pg_temp as $$
declare
  now_s bigint := floor(extract(epoch from clock_timestamp()));
  used integer; excess integer; free_at bigint;
begin
  perform pg_advisory_xact_lock(hashtextextended('gc.rl:' || p_bucket, 0));
  delete from gc.rate_hits where bucket = p_bucket and win <= now_s - p_window_s;
  select coalesce(sum(n), 0) into used from gc.rate_hits where bucket = p_bucket and win > now_s - p_window_s;
  if used < p_limit then
    insert into gc.rate_hits as r (bucket, win, n) values (p_bucket, now_s, 1)
    on conflict (bucket, win) do update set n = r.n + 1;
    return jsonb_build_object('ok', true, 'n', used + 1, 'retry_after', 0);
  end if;
  -- how many of the oldest accepted calls must age out before one more fits, and when the last of those leaves
  excess := used - p_limit + 1;
  select win into free_at from (
    select win, sum(n) over (order by win) cum from gc.rate_hits where bucket = p_bucket and win > now_s - p_window_s) x
  where cum >= excess order by win limit 1;
  return jsonb_build_object('ok', false, 'n', used,
    'retry_after', greatest(1, least(p_window_s, coalesce(free_at + p_window_s - now_s, p_window_s))));
end $$;

-- purge: rate_hits now stores seconds, so prune by seconds (this also removes any leftover minute-numbered rows)
create or replace function gc.purge_stale(p_days integer default 30, p_dry_run boolean default false)
returns jsonb language plpgsql set search_path = gc, pg_temp as $$
declare stale text[]; t record; n bigint; hosted bigint; out jsonb := '{}'::jsonb;
begin
  select coalesce(array_agg(ws), '{}') into stale from (
    select ws, max(ts) last_at from (
      select ws, "at" ts from gc.audit union all select ws, created_at from gc.copilot_cache union all select ws, created_at from gc.proposals
      union all select ws, created_at from gc.idempotency) a
    where ws not like 'ci-%' group by ws having max(ts) < now() - make_interval(days => p_days)) s;
  select count(*) into hosted from sponsoros.workspace_state
    where workspace like 'hosted:%' and updated_at < now() - make_interval(days => p_days);
  out := jsonb_build_object('stale_workspaces', cardinality(stale), 'stale_hosted_reviewer_states', hosted, 'dry_run', p_dry_run);
  if not p_dry_run and cardinality(stale) > 0 then
    for t in select c.table_name from information_schema.columns c join information_schema.tables x using (table_schema, table_name)
             where c.table_schema = 'gc' and c.column_name = 'ws' and x.table_type = 'BASE TABLE' loop
      execute format('delete from gc.%I where ws = any($1)', t.table_name) using stale;
    end loop;
  end if;
  if not p_dry_run then
    delete from sponsoros.workspace_state where workspace like 'hosted:%' and updated_at < now() - make_interval(days => p_days);
    delete from gc.request_log where at < now() - interval '7 days'; get diagnostics n = row_count; out := out || jsonb_build_object('request_log_pruned', n);
    delete from gc.llm_log where at < now() - interval '7 days';
    delete from gc.idempotency where created_at < now() - interval '2 days';
    delete from gc.rate_hits where win < floor(extract(epoch from now())) - 7200;
  end if;
  return out;
end $$;

-- the old minute-numbered counters are meaningless under the new scheme
delete from gc.rate_hits where win < floor(extract(epoch from now())) - 7200;

revoke all on function gc.rl_hit(text, integer, integer), gc.purge_stale(integer, boolean) from public, anon, authenticated;
