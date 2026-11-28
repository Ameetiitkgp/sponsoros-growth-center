-- Rollback for gc_22_hardening.sql. Removes the hardening objects; does not touch dataset or workspace data.
-- Note: search_path pins, RLS and revoked privileges are deliberately NOT reverted (they are strictly safer and nothing depends on their absence).
do $$ declare t record; begin
  for t in select c.relname from pg_trigger g join pg_class c on c.oid = g.tgrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'gc' and g.tgname = 'quota_guard' loop
    execute format('drop trigger if exists quota_guard on gc.%I', t.relname);
  end loop;
end $$;
alter table gc.ws_campaigns drop constraint if exists ws_campaigns_weekly_hours_sane;
drop function if exists gc._quota_guard();
drop function if exists gc.purge_stale(integer, boolean);
drop function if exists gc.llm_log_add(text, text, integer, integer, boolean, text);
drop function if exists gc.llm_breaker_record(boolean, text, integer, integer);
drop function if exists gc.llm_breaker_check();
drop function if exists gc.ops_health(integer);
drop function if exists gc.log_request(text, text, text, text, integer, integer, text, boolean);
drop function if exists gc.rl_hit(text, integer, integer);
drop table if exists gc.llm_breaker, gc.llm_log, gc.request_log, gc.idempotency, gc.rate_hits;
