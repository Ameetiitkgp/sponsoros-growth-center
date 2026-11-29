-- Rollback for gc_30: restore the sponsoros functions from migrations/sponsoros_00 and sponsoros_01 (re-run those two
-- function definitions), restore gc.bootstrap_cached and gc.purge_stale from gc_27 / gc_25, then drop the new objects.
-- Re-opening /seed is a deliberate decision: it publishes a row-level copy of the dataset.
drop function if exists sponsoros.storage_guard(text, text, bigint);
drop function if exists sponsoros.rate_check(text, integer);
drop table if exists gc.ws_activity;
alter table sponsoros.workspace_state drop column if exists last_seen_at;
