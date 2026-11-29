-- Rollback for gc_24: restore the gc_22 versions of gc.rl_hit (fixed window) and gc.purge_stale (no hosted cleanup).
create or replace function gc.rl_hit(p_bucket text, p_limit integer, p_window_s integer)
returns jsonb language plpgsql set search_path = gc, pg_temp as $$
declare w bigint := floor(extract(epoch from clock_timestamp()) / p_window_s); c integer;
begin
  insert into gc.rate_hits as r (bucket, win, n) values (p_bucket, w, 1)
  on conflict (bucket, win) do update set n = r.n + 1 returning n into c;
  return jsonb_build_object('ok', c <= p_limit, 'n', c,
    'retry_after', greatest(1, ceil(p_window_s - (extract(epoch from clock_timestamp()) - w * p_window_s))::int));
end $$;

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
