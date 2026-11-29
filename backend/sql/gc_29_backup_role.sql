-- gc_29: a read-only role for the nightly encrypted logical backup (.github/workflows/backup.yml). Idempotent.
-- Created WITHOUT a password and NOLOGIN: the project owner turns it on with one line in the Supabase SQL editor
--   alter role gc_backup with login password '<a long random password>';
-- (see docs/RUNBOOK.md, "Backups"). BYPASSRLS is needed because every table has RLS on with no policies (deny-all);
-- without it pg_dump would refuse to read them. The role can only SELECT: no INSERT, UPDATE, DELETE or DDL anywhere.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'gc_backup') then
    create role gc_backup nologin bypassrls;
  else
    alter role gc_backup bypassrls;
  end if;
end $$;
grant usage on schema gc, src, sponsoros, supabase_migrations to gc_backup;
grant select on all tables in schema gc, src, sponsoros, supabase_migrations to gc_backup;
grant select on all sequences in schema gc, src, sponsoros to gc_backup;
alter default privileges in schema gc grant select on tables to gc_backup;
alter default privileges in schema gc grant select on sequences to gc_backup;
alter role gc_backup set statement_timeout = '10min';
alter role gc_backup set default_transaction_read_only = on;
