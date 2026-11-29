# SponsorOS Growth Center: operations runbook

## Architecture in one paragraph
Static site (GitHub Pages) -> one Supabase Edge Function `growth-center` (Deno) -> Postgres schema `gc`. The browser holds no secrets. The Gemini key lives only in Supabase function secrets. Reviewers get a private workspace id (`r-<16 hex>`) stored in their browser; it is a bearer capability, so anyone holding the id can open that workspace and nobody else's. `ci-*` workspaces are read-only and used by the daily check.

## Health and monitoring
- Health: `GET https://vcuiutyfuuwgubfyvtjo.supabase.co/functions/v1/growth-center` returns `status` (ok, degraded, down), DB latency, AI breaker state, in-flight load, and per-action p50/p95 latency, 429 and 5xx counts for the last 15 minutes. HTTP 503 means the database is unreachable.
- Per-request logs: table `gc.request_log` (workspace stored only as a short hash, pruned after 7 days). Every response carries `x-request-id`; the UI shows it as "(ref ...)" in errors, so a reviewer can quote it.
- AI usage: `gc.llm_log` (model, latency, tokens, ok) and `gc.llm_breaker` (state). 
- Daily GitHub Action `keepalive.yml`: health, golden numbers (17 deals, Rs 15,05,000, 55 qualified brands, 243 outreach sends), housekeeping.
- Daily and on-push GitHub Action `e2e.yml`: Playwright suite plus a secret scan of the full git history.

## Incident playbook
| Symptom | Cause | Action |
|---|---|---|
| Chat says "AI offline: dashboard KPIs only" | Gemini failing 3 times in a row; breaker open 45 s, then one probe | Check `select * from gc.llm_log order by id desc limit 20`. Fix key or models in `gc.copilot_config` (key `models`). Breaker closes itself after one good call. |
| Many 429 | Per-workspace or per-IP limit | Expected under abuse. Limits per minute [workspace, IP, global]: read 240/900/none, mutate 60/240/1500, heavy 30/120/300, AI 20/80/300. |
| 503 "busy" | More than 6 requests in flight and 12 queued, or DB slots exhausted | Clients retry automatically with backoff. If persistent, look at `status.load` and Supabase DB connections. |
| Health `down` | DB unreachable or project paused | Restore the project in the Supabase dashboard. The daily keepalive prevents free-tier pausing. |
| Golden check fails | Dataset or model regression | Do not deploy. Roll back (below) and compare `gc.bootstrap('ci-golden-check','2025-03-15')`. |

## Deploy (reproducible)
1. Merge to `main` (Pages deploys the front end automatically).
2. Function: the deployed entrypoint is one line that imports `index.ts` from this repo at an immutable commit SHA on raw.githubusercontent.com. Deploy with the Supabase connector or `supabase functions deploy growth-center --no-verify-jwt` using an entrypoint of the form:
   `import "https://raw.githubusercontent.com/Ameetiitkgp/sponsoros-growth-center/<COMMIT_SHA>/backend/supabase/functions/growth-center/index.ts";`
3. Database: apply `backend/sql/gc_22_hardening.sql` (idempotent) after the earlier migrations. Apply with `supabase db push` or the SQL editor.

## Rollback
- Function: redeploy the entrypoint with the previous commit SHA (takes seconds, no build).
- Database: `backend/sql/rollback/gc_22_down.sql` removes every hardening object and leaves workspace and dataset data untouched. It was dry-run inside a transaction that was forced to roll back: it removed all 5 tables, 8 functions, 11 triggers and the constraint, and a follow-up check confirmed everything was restored afterwards. It deliberately keeps the search_path pins, RLS and revoked privileges (strictly safer).
- Front end: `git revert` and push; Pages redeploys.

## Backups
Supabase takes daily backups on paid plans; free-tier projects have none. Reviewer workspaces are disposable (the dataset can be rebuilt by Reset). To export the data you care about: `pg_dump --schema=gc --data-only` from the Supabase dashboard connection string. Backup restore has NOT been tested on this project (see HARDENING.md limitations).

## Secrets
Only the Gemini key is secret and it lives in Supabase function secrets (`GEMINI_API_KEY`). The repo contains no keys, no database URLs and no dataset files; CI scans the entire history on every run. If a key leaks: rotate it in Google AI Studio, update the Supabase secret, and nothing else changes.

## Rebuilding from scratch

Run `SRC_DIR=<folder with the dataset loaders> backend/sql/replay_local.sh [db_name]` against any PostgreSQL 15 or 16 server. It creates the roles, applies every migration in order, loads the dataset, loads the configuration seed (`backend/sql/seed/gc_seed_live_config.sql`) and runs the golden check; it exits with an error if any golden row is false. Evidence and what it found: HARDENING.md section 9.

## Rate limits and cleanup (gc_25, gc_24)

- Limits are exact per rolling 60 seconds (one counter per second in `gc.rate_hits`). A 429 carries `Retry-After` with the exact wait. To see a bucket: `select * from gc.rate_hits where bucket like '%<ws>%' order by win`.
- Rollback the limiter: `backend/sql/rollback/gc_25_down.sql` (to the gc_24 estimate) or `gc_24_down.sql` (to the gc_22 fixed window).
- Daily purge (`maintenance` action from the keepalive workflow) removes Growth Center workspaces and hosted reviewer states (`sponsoros.workspace_state`, `hosted:*`) idle for 30 days. Check first with `select gc.purge_stale(30, true)`.

## Backups (nightly, encrypted)

`.github/workflows/backup.yml` dumps the `gc`, `src`, `sponsoros` and `supabase_migrations` schemas every night (02:47 IST)
with the read-only role `gc_backup`, encrypts the file with AES-256 (the dump contains the confidential dataset), keeps it
30 days as a workflow artifact, and proves it by restoring it into a fresh Postgres 17 and running the golden check.

One-time setup (about 5 minutes):
1. Supabase dashboard > SQL Editor > New query. Run, with a long random password of your own (letters and digits only):
   `alter role gc_backup with login password 'PUT-A-LONG-RANDOM-PASSWORD-HERE';`
2. Supabase dashboard > Connect (top bar) > Session pooler. Copy the URI. It looks like
   `postgresql://postgres.vcuiutyfuuwgubfyvtjo:[YOUR-PASSWORD]@aws-...pooler.supabase.com:5432/postgres`.
   Change `postgres.vcuiutyfuuwgubfyvtjo` to `gc_backup.vcuiutyfuuwgubfyvtjo` and `[YOUR-PASSWORD]` to the password from step 1.
3. GitHub > the repository > Settings > Secrets and variables > Actions > New repository secret:
   `BACKUP_DB_URL` = the URI from step 2; then another one, `BACKUP_PASSPHRASE` = a second long random phrase (20+ characters).
   Keep a copy of the passphrase somewhere safe (a password manager): without it no backup can be decrypted.
4. GitHub > Actions > nightly-backup > Run workflow. It should end green with "Restore test passed: 8 of 8".

Restore: download the `encrypted-backup` artifact, then
`gpg -d sponsoros-<date>.dump.gpg > restore.dump` (asks for the passphrase) and
`pg_restore --no-owner --no-privileges -d <target database URL> restore.dump`.
To switch backups off: `alter role gc_backup nologin;`
