-- Re-pins every gc function that has no search_path (restores the gc_22 state; slower dashboard load).
do $$ declare r record; begin
  for r in select p.oid::regprocedure fn from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'gc' and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) c where c like 'search_path=%')
  loop
    execute format('alter function %s set search_path = gc, pg_temp', r.fn);
  end loop;
end $$;
