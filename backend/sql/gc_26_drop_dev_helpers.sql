-- gc_26: remove two development helpers that existed only in the live database (never in a migration, not referenced by
-- any code or CI). Their definitions are kept in backend/sql/tests/live_only_dev_helpers.sql, which is also the rollback.
drop function if exists gc._t(text);
drop function if exists gc._selftest();
