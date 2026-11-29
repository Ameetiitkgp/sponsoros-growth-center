-- gc_24: two measured defects from the production-readiness audit (idempotent; safe to re-run).
-- Rollback: backend/sql/rollback/gc_24_down.sql
--
-- 1. Rate limiter boundary burst. gc.rl_hit counted fixed one-minute windows, so a client could send the full limit at the
--    end of one minute and again at the start of the next: 90 writes passed against a 60 per minute limit in the audit.
--    Now it uses the sliding-window estimate  previous_window * (1 - elapsed_fraction) + current_window,  so at any moment
--    the last 60 seconds hold at most about one limit's worth. Rejected calls are not counted, so a client that keeps
--    hammering recovers as soon as its real rate drops (same recovery behaviour as before).
-- 2. Unbounded hosted-reviewer storage. sponsoros.workspace_state (used by the sponsoros-runtime function) had no cleanup:
--    any number of random tokens could each keep up to 512 KB forever. gc.purge_stale now also removes hosted:* rows that
--    have not been saved for p_days (the same 30-day idle policy as Growth Center workspaces). The owner's desktop row
--    (not hosted:*) is never touched. The daily keepalive workflow already calls purge through the maintenance action.

create or replace function gc.rl_hit(p_bucket text, p_limit integer, p_window_s integer)
returns jsonb language plpgsql set search_path = gc, pg_temp as $$
declare
  t numeric := extract(epoch from clock_timestamp());
  w bigint := floor(t / p_window_s);
  frac numeric := (t - w * p_window_s) / p_window_s;          -- 0..1, how far into the current window we are
  cur integer; prev integer; est numeric; wait numeric;
begin
  insert into gc.rate_hits as r (bucket, win, n) values (p_bucket, w, 1)
  on conflict (bucket, win) do update set n = r.n + 1 returning n into cur;
  select coalesce((select n from gc.rate_hits where bucket = p_bucket and win = w - 1), 0) into prev;
  est := prev * (1 - frac) + cur;
  if est <= p_limit then
    return jsonb_build_object('ok', true, 'n', cur, 'est', round(est, 2), 'retry_after', 0);
  end if;
  -- rejected: do not count this call
  update gc.rate_hits set n = n - 1 where bucket = p_bucket and win = w;
  cur := cur - 1;
  -- seconds until one more call fits: either the previous window decays enough, or (if the current window alone is full)
  -- until the next window starts and the current count becomes the decaying "previous" one
  if cur >= p_limit or prev = 0 then
    wait := (1 - frac) * p_window_s + greatest(0, (1 - (p_limit - 1)::numeric / greatest(cur, 1))) * p_window_s;
  else
    wait := greatest(0, (1 - (p_limit - 1 - cur)::numeric / prev) - frac) * p_window_s;
  end if;
  return jsonb_build_object('ok', false, 'n', cur, 'est', round(est, 2), 'retry_after', least(p_window_s * 2, greatest(1, ceil(wait)::int)));
end $$;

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
    delete from gc.rate_hits where win < floor(extract(epoch from now()) / 60) - 120;
  end if;
  return out;
end $$;

revoke all on function gc.rl_hit(text, integer, integer), gc.purge_stale(integer, boolean) from public, anon, authenticated;
