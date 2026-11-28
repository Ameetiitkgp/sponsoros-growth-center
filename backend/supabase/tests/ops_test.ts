// Unit tests for the operational guards. Run: SUPABASE_DB_URL=postgres://u:p@127.0.0.1:1/x deno test --allow-env --allow-net tests/ops_test.ts
import { checkDate, checkWs, UserError } from "../functions/growth-center/db.ts";
import { admit, Busy } from "../functions/growth-center/ops.ts";

const assert = (c: unknown, m: string) => { if (!c) throw new Error(m); };
const throws = (f: () => unknown, re: RegExp) => { try { f(); } catch (e) { assert(e instanceof UserError && re.test(e.message), `wrong error: ${(e as Error).message}`); return; } throw new Error("did not throw"); };

Deno.test("checkDate accepts real in-range dates", () => { assert(checkDate("2025-03-15") === "2025-03-15", "valid"); assert(checkDate("2025-02-28") === "2025-02-28", "feb 28"); });
Deno.test("checkDate rejects impossible calendar dates instead of rolling over", () => {
  throws(() => checkDate("2025-02-30"), /real calendar date/);
  throws(() => checkDate("2025-04-31"), /real calendar date/);
  throws(() => checkDate("2025-13-01"), /real calendar date/);
  throws(() => checkDate("2025-02-29"), /real calendar date/);
});
Deno.test("checkDate rejects out-of-range and malformed input", () => {
  throws(() => checkDate("2031-01-01"), /outside the dataset/); throws(() => checkDate("15/03/2025"), /YYYY-MM-DD/);
  throws(() => checkDate(20250315), /YYYY-MM-DD/); throws(() => checkDate(null), /YYYY-MM-DD/);
});
Deno.test("checkWs rejects injection, case, length and type tricks", () => {
  for (const bad of ["abc", "A'; drop table gc.audit;--", "a".repeat(65), { a: 1 }, null, undefined, 12345678, "UPPERCASE-WS-1", "ws with space"]) {
    try { checkWs(bad); throw new Error(`accepted ${JSON.stringify(bad)}`); } catch (e) { assert(e instanceof UserError, `non-UserError for ${JSON.stringify(bad)}`); }
  }
  assert(checkWs("r-0123456789abcdef") === "r-0123456789abcdef", "valid ws");
});
Deno.test("admission control: serves up to the limit, queues, then sheds with Busy", async () => {
  const slots: Array<() => void> = [];
  for (let i = 0; i < 6; i++) slots.push(await admit());                       // fills MAX_INFLIGHT
  const queued: Promise<() => void>[] = [];
  for (let i = 0; i < 12; i++) queued.push(admit());                           // fills MAX_QUEUE
  let shed = false; try { await admit(); } catch (e) { shed = e instanceof Busy; }
  assert(shed, "request beyond the queue must be shed immediately");
  slots[0](); slots[0]();                                                      // double release must not free two slots
  const first = await queued[0];
  let extra = false; const probe = admit().then((r) => { extra = true; return r; });
  await new Promise((r) => setTimeout(r, 20)); assert(!extra, "a double release must not leak a slot");
  for (const s of slots.slice(1)) s();
  first();
  for (const q of queued.slice(1)) (await q)();
  (await probe)();
});
