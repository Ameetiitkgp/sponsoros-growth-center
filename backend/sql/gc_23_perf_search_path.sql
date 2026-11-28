-- gc_23: restore dashboard speed lost to blanket search_path pinning (measured: bootstrap 950 ms -> 444 ms in-database).
-- Postgres cannot inline a SQL-language function that has a SET clause, so pinning every read helper turned the
-- bootstrap query into many black-box calls. Only read-only SQL helpers (STABLE/IMMUTABLE, no side effects) and the hot
-- plpgsql helper gc.pick are unpinned. Every write path (cmd_*, rl_hit, idempotency, breaker, logging, purge) stays pinned.
-- These helpers are not SECURITY DEFINER, schema gc is not exposed to anon/authenticated, and callers that are pinned
-- pass their search_path down to them, so the hijack risk the pin guards against does not apply.
do $$ declare r record; begin
  for r in select p.oid::regprocedure fn
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_language l on l.oid = p.prolang
           where n.nspname = 'gc' and not p.prosecdef
             and exists (select 1 from unnest(coalesce(p.proconfig, '{}')) c where c like 'search_path=%')
             and ((l.lanname = 'sql' and p.provolatile in ('i', 's')) or p.proname = 'pick')
  loop
    execute format('alter function %s reset search_path', r.fn);
  end loop;
end $$;
