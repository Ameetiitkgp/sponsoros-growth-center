# SponsorOS Growth Center: operations runbook

## Architecture in one paragraph
Static site (GitHub Pages) -> one Supabase Edge Function `growth-center` (Deno) -> Postgres schema `gc`. The browser holds no secrets. The Gemini key lives only in Supabase function secrets. Reviewers get a private workspace id (`r-<16 hex>`) stored in their browser; it is a bearer capability, so anyone holding the id can open that workspace and nobody else's. `ci-*` workspaces are read-only and used by the daily check.

## Health and monitoring
- Health: `GET https://vcuiutyfuuwgubfyvtjo.supabase.co/functions/v1/growth-center?forceFunctionRegion=ap-south-1` returns `status` (ok, degraded, down), DB latency, AI breaker state, in-flight load, and per-action p50/p95 latency, 429 and 5xx counts for the last 15 minutes. HTTP 503 means the database is unreachable.
- Per-request logs: table `gc.request_log` (workspace stored only as a short hash, pruned after 7 days). Every response carries `x-request-id`; the UI shows it as "(ref ...)" in errors, so a reviewer can quote it.
- AI usage: `gc.llm_log` (model, latency, tokens, ok) and `gc.llm_breaker` (state). 
- Daily GitHub Action `keepalive.yml`: health, golden numbers (17 deals, Rs 15,05,000, 55 qualified brands, 243 outreach sends), housekeeping.
- Daily and on-push GitHub Action `e2e.yml`: Playwright suite plus a secret scan of the full git history.
- Nightly GitHub Action `backup.yml`: encrypted backup plus a restore test with the golden check. Manual: `soak-test` (sustained load), `latency-probe` (region routing).

## Incident playbook
| Symptom | Cause | Action |
|---|---|---|
| Chat says "AI offline: dashboard KPIs only" | Gemini failing 3 times in a row; breaker open 45 s, then one probe | Check `select * from gc.llm_log order by id desc limit 20`. Fix key or models in `gc.copilot_config` (key `models`). Breaker closes itself after one good call. |
| Many 429 | Per-workspace or per-IP limit | Expected under abuse. Limits per minute [workspace, IP, global]: read 240/900/none, mutate 60/240/1500, heavy 30/120/300, AI 20/80/300. |
| 503 "busy" | Database-wide slots in use (more expensive work than the free-tier database can run at once), or more than 6 requests in flight and 12 queued in one function instance | Clients retry automatically with backoff. Expected under heavy load (load shedding, gc_27/gc_28). If persistent at low traffic, look at `status.load`, active queries in `pg_stat_activity` and Supabase DB connections. |
| Health `down` | DB unreachable or project paused | Restore the project in the Supabase dashboard. The daily keepalive prevents free-tier pausing. |
| Golden check fails | Dataset or model regression | Do not deploy. Roll back (below) and compare `gc.bootstrap('ci-golden-check','2025-03-15')`. |

## Deploy (reproducible)
1. Merge to `main` (Pages deploys the front end automatically).
2. Function: the deployed entrypoint is one line that imports `index.ts` from this repo at an immutable commit SHA on raw.githubusercontent.com. Deploy with the Supabase connector or `supabase functions deploy growth-center --no-verify-jwt` using an entrypoint of the form:
   `import "https://raw.githubusercontent.com/Ameetiitkgp/sponsoros-growth-center/<COMMIT_SHA>/backend/supabase/functions/growth-center/index.ts";`
3. Database: apply new migrations in order (all are idempotent): `backend/sql/migrations/`, then `gc_15` to `gc_30` in `backend/sql/` (exact order in `backend/sql/replay_local.sh`). Apply with the Supabase connector, `supabase db push` or the SQL editor. Apply a database migration before deploying function code that needs it (v17+ needs gc_27).
4. Current live state (29 Nov 2026): function v18, pinned to commit `8829792888f5572f1b27af28ca7972ab607b4968`; database at gc_30.

## Rollback
- Function: redeploy the entrypoint with an earlier commit SHA (takes seconds, no build): v17 = `22d32683e9c2ec82ae2eb94454a5c4f56c1e6def`, v16 = `2edfebf02dfc75b8c17740dad6d1d48d751d5b29`. Going back to v16 needs no database change (older code simply ignores the gc_27 cache and slots).
- Database: one script per hardening migration in `backend/sql/rollback/`: `gc_22_down` (removes the hardening objects; dry-run in a rolled-back transaction), `gc_23_down` (re-pins search_path; tested the same way), `gc_24_down` and `gc_25_down` (rate limiter versions; tested), `gc_27_down` (cache and slots; deploy v16 first), `gc_30_down` (storage limits and activity tracking; re-opening the dataset export is a deliberate decision). gc_26 is undone by `tests/live_only_dev_helpers.sql`, gc_28 by re-running the gc_27 `take_slot`, gc_29 by `alter role gc_backup nologin`.
- Front end: `git revert` and push; Pages redeploys.

## Backups
Nightly, encrypted and restore-tested: see "Backups (nightly, encrypted)" below. The free tier itself has no managed backups or point-in-time recovery.

## Secrets
Secrets: the Gemini key in Supabase function secrets (`GEMINI_API_KEY`), and the backup login password and backup passphrase in GitHub Actions secrets (`BACKUP_DB_PASSWORD`, `BACKUP_PASSPHRASE`). The repo contains no keys, no database URLs and no dataset files; CI scans the entire history on every run. If a key leaks: rotate it in Google AI Studio, update the Supabase secret, and nothing else changes.

## Rebuilding from scratch

Run `SRC_DIR=<folder with the dataset loaders> backend/sql/replay_local.sh [db_name]` against any PostgreSQL 15 or 16 server. It creates the roles, applies every migration in order, loads the dataset, loads the configuration seed (`backend/sql/seed/gc_seed_live_config.sql`) and runs the golden check; it exits with an error if any golden row is false. Evidence and what it found: HARDENING.md section 9.

## Rate limits, load shedding and cleanup (gc_24, gc_25, gc_27, gc_28, gc_30)

- Limits are exact per rolling 60 seconds (one counter per second in `gc.rate_hits`). A 429 carries `Retry-After` with the exact wait. To see a bucket: `select * from gc.rate_hits where bucket like '%<ws>%' order by win`.
- Rollback the limiter: `backend/sql/rollback/gc_25_down.sql` (to the gc_24 estimate) or `gc_24_down.sql` (to the gc_22 fixed window).
- Load shedding: expensive database work takes one of a few database-wide slots (2 read, 1 heavy, `gc.take_slot`); with none free after 300 ms the API answers 503 + Retry-After and the app retries. Untouched workspaces get dashboard data from `gc.bootstrap_cache` (cleared automatically when base data or function code changes; safe to empty with `delete from gc.bootstrap_cache`).
- Hosted workspace storage (sponsoros-runtime / sponsoros-storage, gc_30): per workspace 120 loads and 60 saves a minute, overall 600 saves and 30 new workspaces a minute, at most 500 hosted workspaces; over a limit the call returns `rate_limited` (with `retry_after`) or `capacity`. The unauthenticated dataset export (`/seed`) is closed.
- Daily purge (`maintenance` action from the keepalive workflow) removes Growth Center workspaces and hosted reviewer states (`sponsoros.workspace_state`, `hosted:*`) only when both the last edit and the last visit are older than 30 days (visits are recorded in `gc.ws_activity` and `workspace_state.last_seen_at`, at most once an hour). Check first with `select gc.purge_stale(30, true)`.
- Capacity: the free-tier database sustains realistic traffic of about 4 requests a second (96.6% success in a 10-minute test); beyond that, requests are shed quickly rather than timing out. The `soak-test` workflow (manual) measures this; it cleans up after itself.

## Backups (nightly, encrypted)

`.github/workflows/backup.yml` dumps the `gc`, `src`, `sponsoros` and `supabase_migrations` schemas every night (02:47 IST)
with the read-only role `gc_backup`, encrypts the file with AES-256 (the dump contains the confidential dataset), keeps it
30 days as a workflow artifact, and proves it by restoring it into a fresh Postgres 17 and running the golden check.

One-time setup (about 3 minutes):
1. Make a password of 16+ letters and digits (no symbols), for example with https://bitwarden.com/password-generator/.
2. Supabase SQL editor (https://supabase.com/dashboard/project/vcuiutyfuuwgubfyvtjo/sql/new), run:
   `alter role gc_backup with login password 'PUT-THE-PASSWORD-HERE';`
3. GitHub new secret page (https://github.com/Ameetiitkgp/sponsoros-growth-center/settings/secrets/actions/new):
   `BACKUP_DB_PASSWORD` = the same password; then a second secret `BACKUP_PASSPHRASE` = another long random phrase (20+
   characters). Keep a copy of the passphrase in a password manager: without it no backup can be decrypted.
4. GitHub > Actions > nightly-backup > Run workflow. It should end green with "Restore test passed: 8 of 8".
The workflow builds the connection string itself (pooler aws-1-ap-south-1, user gc_backup.vcuiutyfuuwgubfyvtjo).

Restore: download the `encrypted-backup` artifact, then
`gpg -d sponsoros-<date>.dump.gpg > restore.dump` (asks for the passphrase) and
`pg_restore --no-owner --no-privileges -d <target database URL> restore.dump`.
To switch backups off: `alter role gc_backup nologin;`
