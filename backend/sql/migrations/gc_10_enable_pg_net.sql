-- Supabase-only (used by the gc_test harness and the keepalive cron). Skipped on a plain local Postgres replay.
create extension if not exists pg_net;
