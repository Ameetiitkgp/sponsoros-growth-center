# Production-readiness hardening: final test matrix (28-29 Nov 2026)

Scope: the Supabase Edge Function `growth-center` (v16), its Postgres schema `gc`, the static front end, and CI.
Every number below was measured in this sprint against the live deployment (project `vcuiutyfuuwgubfyvtjo`) or in GitHub Actions.
Nothing here is a claim of "production ready". It is a statement of what was tested, what passed, and what is still open.

Commits: `2edfebf` v16 backend + gc_22 | `380d231` client retries, Playwright, CI, runbook | `45e54cc` test fixes | `134dc5a` contrast fix + gc_23 | final docs commit (this file).
Migrations applied to the live database: `gc_22_hardening`, `gc_23_perf_search_path`.

## 1. Original defects, reproduced against the hardened deployment

| # | Defect (v15 behaviour) | Hardened result (measured) | Sev | Fix | Pass |
|---|---|---|---|---|---|
| D1 | Body `null` returned HTTP 500 | 400 "Request body must be a JSON object." (also for `[1,2]`) | High | body type check | PASS |
| D2 | `history:[null,1,{"role":"x"}]` in chat returned 500 | 200 with the correct answer (17 partnerships, verified) | High | only well-formed history items used | PASS |
| D3 | `as_of: 2025-02-30` silently rolled to 2 Mar | 400 "not a real calendar date" | Med | real-calendar `checkDate` | PASS |
| D4 | `weekly_hours: 99999999` was not validated before reaching the database | 400 "Invalid input: a value is malformed or out of range." | Med | validated constraint 0-168 + error mapper | PASS |
| D5 | Retrying a write created duplicates | 5 identical keyed requests: 5 x 200, 4 flagged replayed, 1 opportunity, 1 brand | High | `gc.idempotency`, committed in the same transaction | PASS |
| D6 | Concurrent adds of one new brand raced | 5 concurrent adds (distinct keys): 5 x 200, 5 opportunities, exactly 1 brand row | High | per-workspace advisory lock | PASS |
| D7 | 120-write burst: 20 x HTTP 500, DB slots exhausted (53300) | 120 writes: 90 ok, 29 x 429, 1 x 503, 0 other 5xx. Rows: 90 opportunities = 90 brands = 90 idempotency = 270 audit (3 per add), no partial writes. DB connections after the burst: 7 | Crit | admission control, small pool, shared rate limits, busy-code mapping | PASS |
| D8 | Error bodies leaked internal `detail` | 0 of 18 error responses contained `detail`; all carry `request_id` | Med | removed | PASS |
| D9 | Workspace id injection `x'; drop table gc.audit;--` | 400 "Invalid workspace id." | High | strict regex | PASS |
| D10 | Writes to the CI workspace | 400 read-only | Med | `ci-*` guard | PASS |
| D11 | Malformed idempotency key | 400 | Low | regex | PASS |

Repro for each: send the body shown to `POST https://vcuiutyfuuwgubfyvtjo.supabase.co/functions/v1/growth-center` (see `tests/e2e/journeys.spec.ts` J6-J8 and `backend/supabase/tests/ops_test.ts`).
Correction to my own earlier note: with no idempotency key, 5 concurrent adds create 5 opportunities by design (they are 5 genuine requests); brand uniqueness is what the lock guarantees.

## 2. Resilience

| Test | Expected | Actual | Pass |
|---|---|---|---|
| Rate limit then recovery | 429 under burst, normal service after the window | 29 x 429 at 20:09; the same workspace accepted a write at 20:12 (200) | PASS |
| AI outage (models set to non-existent names) | After 3 failures breaker opens; answers fall back to dashboard KPIs, flagged degraded | 4 of 4 requests: HTTP 200, `degraded:true`, `fallback:deterministic_kpi`, numbers verified, 105-182 ms; breaker `fails=3` then open for 45 s | PASS |
| Breaker recovery | Half-open probe, then closed after a good call | Probe during outage failed and re-opened (fails=4). After restoring the models, the next request after the open window returned a normal answer in 5.9 s and the breaker returned to `closed, fails 0`. Models restored to the original value | PASS |
| Health endpoint | `ok`, DB latency, breaker state, load | `status ok, v16, db 110 ms, breaker closed`, ops table populated | PASS |
| 3 simultaneous approvals of one proposal | exactly 1 succeeds | 1 x 200, 2 x 400, 1 task created | PASS |
| Browser failure injection (7 tests, Playwright) | clear message, no crash, bounded retries | API down, HTTP 500 with ref id, 429 then retry, persistent 503 (max 4 calls), browser offline (0 requests), slow API, chat AI failure with Retry button: 7/7 | PASS |

## 3. Live Playwright, accessibility and mobile (GitHub Actions, run 46186070193)

21 of 21 tests passed in 2.3 min against the live Pages URL and backend; secret-scan job also passed.
Journeys: no-login load with isolated workspace, golden values via API and UI, all 12 tabs without console errors, snapshot-date change, add opportunity then Reset through the UI, workspace isolation, idempotent retry, input rejection, provenance labels, grounded copilot answer. Plus axe (WCAG 2 A/AA, serious+critical) and a Pixel 5 mobile layout check (no sideways overflow).

History of this suite (not hidden):
- Run 1: 21/24. A1 accessibility was a REAL defect (amber text `#b26b00` on white, contrast 4.2:1, needs 4.5:1). J6 and J7 failed because MY TEST used a wrong stage name and omitted the required owner. Fixed test.
- Run 2: 20/21, only the real contrast defect left.
- Fix: `--warn` colour darkened to `#8f5400` (one CSS variable, no redesign). Run 3: 21/21.

## 4. search_path hardening: latency before and after

Method: same rig, `gc.bootstrap('ci-golden-check','2025-03-15')`, 12-15 iterations per phase after 2 warm-ups, inside a transaction that was forced to roll back, phases alternated (A-B-A-B) to rule out order effects.

| State | Bootstrap time in database |
|---|---|
| Before gc_22 (no pins) | 460-490 ms |
| After gc_22 (all 67 gc functions pinned) | 860-950 ms (about 1.9x slower) |
| After gc_23 (33 read-only SQL helpers unpinned, 34 pinned incl. every write path) | 444 ms |

Cause: Postgres cannot inline a SQL function that has a SET clause, so pinning every helper turned the dashboard query into many opaque calls. This was a regression I introduced; gc_23 fixes it (`backend/sql/gc_23_perf_search_path.sql`, rollback `rollback/gc_23_down.sql`).
End to end (browser to API) the improvement was NOT cleanly demonstrated: 6 concurrent dashboard loads averaged 2.5 s before and 3.2 s after (a cold-start batch), then 1.2-1.6 s for later batches of 3. Those samples are not like for like, so I report the controlled in-database figures as the evidence. The logged median over 42 mixed-load dashboard requests during this sprint was 3.3 s.

## 5. Cleanup policy (`gc.purge_stale`), tested in a rolled-back transaction

| Case | Expected | Actual |
|---|---|---|
| Workspace whose last write is 40 days old | purged | purged (0 rows left) |
| Workspace with a 40-day-old and a 1-day-old write | kept | kept (2 rows) |
| Workspace with an old write and a fresh idempotency key | kept | kept |
| `ci-*` workspace, 400 days old | protected | kept |
Real stale workspaces found in the live database: 0 (the dry run counted only my planted one).

## 6. Regression suites (all after gc_23)

| Suite | Result |
|---|---|
| Golden dataset (6 dates + open/value/replies/meetings/sends + interaction counts) | 8/8; 17 deals, Rs 15,05,000, 55 qualified brands, 243 sends at 15 Mar 2025 |
| Financial model, Python | 28/28; base P50 17.76L, stretch P50 41.91L unchanged |
| Financial model, JS parity | 38/38 |
| Edge function unit tests (binding, lesson guard, ops) | 17/17, 15/15, 5/5 |
| Copilot adversarial suite, live | 11/11 correct (wrong-owner, wrong-channel, wrong-denominator, wrong-date, 2025 vs 2027 target, 3 feedback attacks rejected, legit feedback accepted, bad lesson not applied) |
| Daily keepalive workflow (health assertion, golden check, housekeeping) | success |
The financial projections were not modified.

## 7. Provenance (simulated vs forecast vs actual)

Verified live: `provenance.classes` = DATASET, SIMULATED, FORECAST, USER_ENTERED; every cash ledger row and the `sim_*` KPIs are SIMULATED; targets are TARGET; `plan_actuals` is USER_ENTERED or SIMULATED_DEMO. No field mixes classes. The UI shows the same labels.

## 8. Secrets and confidential data

- Full git history scan (all commits, keys, JWTs, DB URLs, private keys): 0 matches; the scan now runs in CI on every push and daily. No dataset files are tracked. On 29 Nov 2026 the scan went red on the exported migrations because one pattern was the bare word `service_role` (a Postgres role name in `grant ... to service_role`, not a credential). It now matches a service-role key assigned a value (`SERVICE_ROLE_KEY=<20+ chars>`); service-role JWTs are still caught by the `eyJ...` pattern. Re-checked: 0 matches over all history, and test strings for both key forms still match. Later the same day two more false positives were removed the same way: a placeholder password (`[YOUR-PASSWORD]`) in the runbook and a variable reference (`${BACKUP_DB_PASSWORD}`) in the backup workflow; passwords in `[...]`, `<...>` or starting with `$` are skipped, real ones still match.
- The only secret is `GEMINI_API_KEY` (Supabase function secret). The browser holds none.
- By design the public API serves dataset-derived facts for the (fictional) event to anyone with a workspace id. Raw dataset tables in `src` are not exposed.
- DB: RLS on all `gc` tables, privileges revoked from anon/authenticated. Advisors re-run after gc_23 (28 Nov 2026): 39 INFO "RLS enabled, no policy" (intended deny-all), 33 WARN `function_search_path_mutable` (down from 62; all are read-only SECURITY INVOKER helpers left unpinned on purpose, see section 4; every write path is pinned) and 1 WARN `pg_net` in `public` (needed by the test harness).

## 8b. Fixes made on 29 Nov 2026 (gc_24, gc_25, gc_26)

| Defect | Before | Fix | After (measured) |
|---|---|---|---|
| Rate limiter let a burst through at a minute boundary | 90 writes passed against a 60 per minute limit (gc_22 fixed windows) | gc_24 sliding-window estimate, then gc_25 exact count: one counter per second, sum of the last 60 s, per-bucket advisory lock, rejected calls not counted | Live API, 75 rapid writes: gc_24 let 62 through (estimate still overshoots on a burst at second 58), gc_25 lets exactly 60 through, 15 x 429 with `retry_after` 59 s; a write 62 s later returned 200 |
| Same, unit level (`tests/rate_limit_test.sql`, rolled back) | fresh bucket stored 200 hits for 60 accepted (rejections counted, slowing recovery) | as above | live and local: A 60 of 200 (60 stored), B 0 of 60 after 60 two seconds ago, C 20 of 60 after 40 thirty seconds ago, `retry_after` 30 s exact, D 60 of 60 once the old hits are 61 s old. 8 parallel sessions on one bucket accepted exactly 60. Cost 0.033 ms per call |
| `sponsoros.workspace_state` (hosted reviewer storage) never cleaned | any number of tokens, 512 KB each, kept forever | gc_24: `gc.purge_stale` also removes `hosted:*` rows not saved for 30 days; the owner's desktop row is never touched; the daily keepalive already runs purge | live, rolled back: a 40-day-old test row removed, a 2-day-old test row and all 3 real rows kept |
| Dev helpers `gc._t`, `gc._selftest` existed only in live | 2 functions not in any migration | gc_26 drops them (definitions kept in `tests/live_only_dev_helpers.sql`) | gone; live and a fresh rebuild now match on 67 of 67 functions with nothing extra on either side |

Rollbacks: `rollback/gc_24_down.sql` (back to gc_22 versions) and `rollback/gc_25_down.sql` (back to gc_24, tested in a rolled-back transaction). After these changes: golden 8 of 8 live and on a fresh rebuild (`replay_local.sh` now also runs the rate limiter test), health ok, dashboard load 200, the read-only `ci-*` workspace still refuses writes, advisors unchanged (39 INFO, 33 WARN search_path on read-only helpers, 1 WARN pg_net). All test workspaces and harness rows removed; only the 3 real `r-*` reviewer workspaces remain.

## 8c. First-load latency and sustained load (29 Nov 2026)

**First dashboard load (fixed and deployed, commit 51a06ff).** The database is in ap-south-1 (Mumbai); edge functions run in the region nearest the caller, so a visitor far away had every database round trip cross the world. Server logs: the query itself is 0.5-0.7 s and CPU per request about 0.13 s, but US-served requests took 4.4 s. Fix: the app calls `...?forceFunctionRegion=ap-south-1` (no CORS change; no failover lost, the database only exists in that region).

| Measure (bootstrap, from a US GitHub runner) | Before | After |
|---|---|---|
| End-to-end median of 6 (`latency-probe` workflow) | 4.50 s (served in us-east-1) | 0.97 s (served in ap-south-1) |
| Server time, US callers, today's logs | p50 4,422 ms, p90 4,861 ms | p50 780 ms, p90 1,347 ms |
| Full Playwright suite | 21 tests in 2.6 min | 22 tests in 1.1 min (new J1b asserts the app's calls run in ap-south-1) |

**Sustained load (real defect found and fixed; deployed as function v18 with gc_27 and gc_28).** `soak-test` workflow from a GitHub runner, 10 min at 4 req/s, mixed dashboards, other reads, writes and forecasts, inside the rate limits. "Edited" mix = worst case for the cache (dashboards mostly on workspaces with edits); "realistic" = 70% of dashboards on fresh workspaces, which is what a reviewer opening the link gets.

| Run | Mix | Sent | Success | Fast 503 (shed) | Slow 503 (5 s+) | Timeouts / other 5xx | Health not ok | Dashboard p50 |
|---|---|---|---|---|---|---|---|---|
| v16 (run 46217606091) | edited | 474 | 92 (19.4%) | n/a | n/a | 148 / 234 | 7 of 21 | n/a |
| v17 (run 46219699354) | edited | 1,691 | 680 (40.2%) | 418 | 593 | 0 / 0 | 0 | 4.4 s |
| v18 (run 46220768903) | edited | 2,330 | 1,082 (46.4%) | 1,068 | 180 | 0 / 0 | 0 | 1.3 s |
| v18 (run 46221606344) | realistic | 2,384 | 2,302 (96.6%) | 68 | 14 | 0 / 0 | 0 | fresh 256 ms (1,055 of 1,055 ok), edited 961 ms |

In every run the golden numbers were unchanged before and after and all 6 soak workspaces reset cleanly. In the realistic run every write succeeded (475 of 475).

Cause: the free-tier database (2 shared vCPU) ran out of CPU; every request queued behind every other one until the 25 s statement timeout, and the per-instance admission limit did not cap the database as a whole. Fixes:
- gc_27: untouched workspaces get dashboard data from a per-date cache keyed to the current function code; base-data or code changes invalidate it. Verified live: cached output byte-identical to computed (hit 3.4 ms, compute 627 ms).
- gc_27 + gc_28 + v18: a database-wide slot limit (2 read, 1 heavy; 300 ms wait; 12 s timeout for throttled work; 3 s edge admission wait) that turns excess requests away quickly with 503 + Retry-After. The app retries a 503 automatically.

Honest status: the strict soak rule (no slow 503 at all) still fails: 14 slow refusals in the realistic run and 180 in the worst case. At 4 req/s of mostly edited workspaces the database is simply too small; the service now degrades (fast refusals, admitted requests fast, health up) instead of collapsing. More capacity needs a larger database tier.

## 9. Reproducibility (clean-environment rebuild, measured)

`backend/sql/replay_local.sh` rebuilds the whole database from the repo on a plain PostgreSQL 16 server (no Supabase) and runs the golden check. It was run from an empty cluster, twice (once step by step, once as the script), and passed 8 of 8 golden rows. The dataset itself is confidential and is not in the repo: the script takes it from `SRC_DIR`.

What the rebuild compared against the live database (all identical unless stated):

| Check | Result |
|---|---|
| 10 base tables (team, brands, contacts, interactions, qualification, opportunities, opportunity history, targets, activations, event): row counts and an md5 over every row | 10 of 10 identical (interactions 950 of 953 raw, opportunity history 228 of 230, qualification 433 of 434, after de-duplication) |
| `gc` and `public` function definitions (md5 of `pg_get_functiondef`) | 66 of 67 identical at first; the 1 difference (`gc.llm_breaker_check`) was a comment only and the repo file was aligned, after which its md5 matches live (3468ec65...) |
| Structure: 36 tables with RLS flag, 48 indexes, 11 triggers, 78 constraints | identical (md5 over the sorted names) |
| Configuration seed: `gc.settings_default` (14 rows), `gc.copilot_config` (9 rows) | identical after loading `backend/sql/seed/gc_seed_live_config.sql` |
| Function outputs for a fresh workspace at 28 Feb, 15 Mar and 20 Apr 2025: KPIs, weekly series, campaign table, rules, pipeline, cash, win rates (7 outputs x 3 dates) | 21 of 21 md5 hashes identical to live |
| Golden numbers on the rebuilt database | 17 deals, Rs 15,05,000, 55 qualified brands, 243 sends at 15 Mar 2025, plus the 5 other dates and the 950 of 953 de-duplication: 8 of 8 true |
| Backup and restore (`pg_dump -Fc` 288 KB, `pg_restore` into a new database) | golden check 8 of 8 on the restored copy; table hashes identical to the source |
| gc_23 rollback (`rollback/gc_23_down.sql`) in a transaction that was rolled back | unpinned functions 33 to 0 inside the transaction, golden values still correct, back to 33 after `rollback` |
| gc_22 rollback | executed earlier in a rolled-back transaction (removed 5 tables, 8 functions, 11 triggers, 1 constraint; all restored) |

Defects that the clean rebuild found (and that a review of the live database alone could not):

1. **gc_22 could not run on an empty database.** `gc.ops_health` (section 3 of the file) read `gc.llm_log`, which the file created later (section 4). Live never failed because the tables already existed. Fixed by moving the function below the tables; the live function is unchanged (same md5).
2. **The step that fills the `gc.*` base tables from `src.*` was never saved.** It had been run by hand. Reconstructed as `migrations/gc_01b_load_from_src.sql` (including the de-duplication and the `channel_group` rule) and proven by the 10 table hashes above.
3. **Tuned configuration existed only in the live database** (the Gemini model list and timeouts, the 8 KB of prompt rules `extra_core_rules`, `router_extra`, the `plan_2027` model summary). Without it a rebuilt project would behave differently from production and `get_assumptions` would have no 2027 plan. Exported to `seed/gc_seed_live_config.sql` and proven by hash.
4. **gc_22 expects the `gc_test` schema**, which only exists where the Supabase-only gc_11 harness ran. The replay script creates an empty stub; gc_10 (pg_net) and gc_11 (harness) are kept in `migrations/` for fidelity but skipped on a plain server.

| Item | Status |
|---|---|
| Function deploy | Pinned one-line entrypoint at a commit SHA; the raw GitHub URLs for the pinned commit return 200. Rollback = redeploy an earlier SHA |
| All SQL (`sponsoros_00`, `sponsoros_01`, `gc_01` to `gc_14` in `backend/sql/migrations/`; `gc_15` to `gc_26` in `backend/sql/`), rollbacks for gc_22 to gc_25, seed | In the repo and replayable with `replay_local.sh` |
| Dataset loader | Not in the repo (confidential). A fresh project needs it to reach the golden numbers |
| Supabase managed backups | None on the free tier. The logical backup above (`pg_dump`/`pg_restore`) was tested locally on the rebuilt copy, not on the live project |

## 10. Remaining limitations

1. Capacity: the free-tier database handles a realistic 4 req/s at 96.6% success (fresh dashboards 100%) but sheds about half of a worst-case load (section 8c). Beyond that needs a larger database tier. The earlier slow first load is fixed (region pinning, 4.5 s to 1.0 s from the US).
2. The rate limiter fails open if its own table is unavailable (a deliberate choice: availability over strictness). The per-instance in-memory pre-check still stops floods in that case. The limit itself is now exact (section 8b).
3. `maintenance` (purge) is an unauthenticated action; it is limited to 5 per minute globally and only removes workspaces with no write for 30+ days. A workspace whose last edit was 30+ days ago is purged even if it was opened since (reads leave no timestamp).
4. A workspace id is a bearer secret (no login by design): anyone who has the link can edit that workspace.
5. `feedback` (AI call inside) is not transactional and only best-effort idempotent.
6. **Other two edge functions: source reviewed and live probes done.** Review of the deployed source (28 Nov 2026):
   - `sponsoros-storage` (v2): POST only, requires a 64 hex bearer credential that the database checks against a SHA-256 hash table (1 key exists), 512 KB body cap enforced before and after reading, service key only from the environment, generic errors, no CORS headers. No findings.
   - `sponsoros-runtime` (v4): no secrets in the source (pattern scan over both files, 0 matches); service key only from the environment; workspace token must be 64 hex; 512 KB cap enforced while streaming; CORS is `*` (it serves public static assets and an opaque-token API, no cookies). Two findings, both unchanged because fixing them would change the hosted reviewer: (a) `GET /seed` serves a reduced copy of the dataset (10 sheets, selected columns only, 403 kB source document) to anyone without authentication, by design for the hosted reviewer; if the dataset must stay confidential this endpoint is the place to put a gate; (b) unlimited distinct tokens could each store up to 512 KB in `sponsoros.workspace_state` with no cleanup: FIXED by gc_24 (30-day idle purge, section 8b). Remaining: within 30 days a flood of new tokens is limited only by Supabase's platform limits, as the function has no rate limit of its own.
   - Live probes (29 Nov 2026, sent from inside the database with pg_net because the shell cannot reach the project). Measured: unauthenticated `GET /seed` returned 200 with 174,682 bytes (confirms finding a); `GET /theme.css` 200; `sponsoros-storage` POST with no credential 401; with a wrong 64-hex credential 401; `sponsoros-runtime` POST `/workspace` with no token 401; with a malformed token 401. Auth on the two write paths behaves as the source says.
7. The Deno unit tests need `backend/supabase/deno.json` because the root `package.json` (for Playwright) otherwise changes Deno's module mode.
8. Load tested only to 120 concurrent writes from one source and a few concurrent reads; no sustained soak test.
9. The AI depends on a free-tier Gemini key; the breaker and KPI fallback cover outages, not wrong-but-plausible answers beyond the verification layer.
10. The configuration seed (`seed/gc_seed_live_config.sql`) is a snapshot: if someone tunes `gc.copilot_config` or `gc.settings_default` by hand in the live database again, re-export it or the rebuild drifts.
11. Backups are active: nightly encrypted logical backup with an automatic restore test (`backup.yml`, read-only role `gc_backup`, gc_29). First run 29 Nov 2026 (run 46225165030): 339 entries, 479 KB encrypted, restored into a fresh Postgres 17, golden check 8 of 8. Artifacts are kept 30 days; Supabase's free tier itself has no managed backups or point-in-time recovery.
