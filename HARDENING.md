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

- Full git history scan (all commits, keys, JWTs, DB URLs, private keys): 0 matches; the scan now runs in CI on every push and daily. No dataset files are tracked.
- The only secret is `GEMINI_API_KEY` (Supabase function secret). The browser holds none.
- By design the public API serves dataset-derived facts for the (fictional) event to anyone with a workspace id. Raw dataset tables in `src` are not exposed.
- DB: RLS on all `gc` tables, privileges revoked from anon/authenticated. Advisors: 39 INFO "RLS enabled, no policy" (intended deny-all) and 1 WARN `pg_net` in `public` (needed by the test harness).

## 9. Reproducibility

| Item | Status |
|---|---|
| Function deploy | Pinned one-line entrypoint at a commit SHA; the raw GitHub URLs for the pinned commit return 200. Rollback = redeploy an earlier SHA |
| gc_15 to gc_23 SQL, rollback for gc_22 and gc_23 | In the repo. gc_22 rollback executed in a rolled-back transaction (removed 5 tables, 8 functions, 11 triggers, 1 constraint; all restored afterwards). gc_23 rollback written but NOT executed |
| gc_01 to gc_14 and the two `sponsoros_*` migrations | NOT in the repo. They exist only in the project's migration history. A clean-room rebuild was NOT performed. `backend/sql/export_schema.sh` exports them with the Supabase CLI |
| Dataset loader | Not in the repo (the dataset is confidential), so a fresh project cannot reach the golden numbers without it |
| Backups | Not tested (free tier has none) |

## 10. Remaining limitations

1. Clean-environment rebuild not proven (section 9). This is the main open item.
2. First dashboard load is slow (median 3.3 s under mixed load, cold starts), a one-time cost per visit.
3. Rate limits are fixed windows: a burst can get up to about 2x the stated limit across a window boundary (90 writes passed against a 60 per minute limit). The limiter fails open if its own table is unavailable.
4. `maintenance` (purge) is an unauthenticated action; it is limited to 5 per minute globally and only removes workspaces with no write for 30+ days. A workspace used only for reading for 30 days is treated as stale.
5. A workspace id is a bearer secret (no login by design): anyone who has the link can edit that workspace.
6. `feedback` (AI call inside) is not transactional and only best-effort idempotent.
7. The other two edge functions (`sponsoros-runtime`, `sponsoros-storage`) were not audited.
8. After gc_23 the Supabase linter will again list about 33 `function_search_path_mutable` warnings for the unpinned read-only helpers (expected trade-off, not re-measured). The Deno unit tests need `backend/supabase/deno.json` because the root `package.json` (for Playwright) otherwise changes Deno's module mode.
9. Load tested only to 120 concurrent writes from one source and a few concurrent reads; no sustained soak test.
10. The AI depends on a free-tier Gemini key; the breaker and KPI fallback cover outages, not wrong-but-plausible answers beyond the verification layer.
