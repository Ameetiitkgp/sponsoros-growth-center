#!/usr/bin/env bash
# Rebuild the SponsorOS Growth Center database from scratch on a plain PostgreSQL 15/16 server, then run the golden check.
# This is the "clean environment" proof: nothing here touches Supabase.
#
# Usage:
#   SRC_DIR=/path/to/dataset_loaders ./replay_local.sh [database_name]
#
# Needs: psql, a running Postgres you can create databases on (set PGHOST, PGPORT, PGUSER as usual),
#        and SRC_DIR holding the confidential dataset loaders (src_*.sql). The dataset is NOT in this repo.
# Skips the two Supabase-only migrations (gc_10 pg_net, gc_11 test harness) and stubs the gc_test schema that gc_22 expects.
set -euo pipefail
DB="${1:-gc_replay}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
: "${SRC_DIR:?set SRC_DIR to the folder with the src_*.sql dataset loaders}"
export PGOPTIONS='-c timezone=UTC'
P="psql -v ON_ERROR_STOP=1 -q"

echo "[1/7] create database $DB"
$P -d postgres -c "drop database if exists $DB" -c "create database $DB"
P="$P -d $DB"

echo "[2/7] Supabase-compatible roles, extensions schema, gc_test stub"
$P <<'SQL'
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
end $$;
create schema extensions;
create extension pgcrypto with schema extensions;
create schema gc_test;
create schema supabase_migrations;           -- Supabase keeps migration history here; gc_29 grants read on it
grant usage on schema extensions to service_role;   -- Supabase default, needed by the sponsoros storage functions
grant execute on all functions in schema extensions to service_role;
SQL

echo "[3/7] migrations"
for f in "$HERE"/migrations/sponsoros_00_private_storage.sql "$HERE"/migrations/sponsoros_01_hosted_reviewer.sql \
         "$HERE"/migrations/gc_0[1-9]_*.sql "$HERE"/migrations/gc_12_*.sql "$HERE"/migrations/gc_13_*.sql "$HERE"/migrations/gc_14_*.sql \
         "$HERE"/gc_15_learning.sql "$HERE"/gc_16_to_20_stress_fixes.sql "$HERE"/gc_21_audit_pipeline_cash_per_hour.sql \
         "$HERE"/gc_22_hardening.sql "$HERE"/gc_23_perf_search_path.sql \
         "$HERE"/gc_24_sliding_rate_limit_and_storage_retention.sql "$HERE"/gc_25_exact_rate_limit.sql "$HERE"/gc_26_drop_dev_helpers.sql "$HERE"/gc_27_capacity_cache_and_global_slots.sql "$HERE"/gc_28_fast_shed.sql \
         "$HERE"/gc_29_backup_role.sql "$HERE"/gc_30_readiness_seed_storage_activity.sql; do
  case "$(basename "$f")" in gc_01b_*|gc_10_*|gc_11_*) continue;; esac
  echo "  $(basename "$f")"; $P -f "$f" >/dev/null
done

echo "[4/7] load dataset into src.*"
for f in $(ls "$SRC_DIR"/src_*.sql | sort); do $P -f "$f" >/dev/null; done

echo "[5/7] src -> gc base tables"
$P -f "$HERE/migrations/gc_01b_load_from_src.sql"

echo "[6/7] live configuration seed"
$P -f "$HERE/seed/gc_seed_live_config.sql"

echo "[7/7] golden check and rate limiter test (every row must be t)"
$P -At -f "$HERE/tests/rate_limit_test.sql" | tee /tmp/rl_replay.txt
if grep -q '|f$' /tmp/rl_replay.txt; then echo "RATE LIMIT TEST FAILED"; exit 1; fi
$P -At -f "$HERE/tests/golden_check.sql" | tee /tmp/golden_replay.txt
if grep -q '|f$' /tmp/golden_replay.txt; then echo "GOLDEN CHECK FAILED"; exit 1; fi
echo "OK: $DB rebuilt from the repo and the golden numbers hold."
