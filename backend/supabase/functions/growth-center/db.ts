// Postgres access for the Growth Center. The gc schema is NOT exposed through the public API;
// only this server-side function can reach it, using the database URL Supabase injects.
import postgres from "npm:postgres@3.4.5";

const url = Deno.env.get("SUPABASE_DB_URL");
if (!url) throw new Error("SUPABASE_DB_URL is not configured");

// Connection budget: the database has a small fixed number of slots shared by every edge instance, so each instance keeps
// few connections and returns idle ones quickly (a burst of instances must not exhaust the server; see ops.ts admit()).
export const sql = postgres(url, { prepare: false, max: 3, idle_timeout: 5, max_lifetime: 300, connect_timeout: 8 });

export const WS_RE = /^[a-z0-9-]{8,64}$/;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const MIN_DATE = "2025-01-15";
export const MAX_DATE = "2025-04-20";

export function checkWs(ws: unknown): string {
  if (typeof ws !== "string" || !WS_RE.test(ws)) throw new UserError("Invalid workspace id.");
  return ws;
}

export function checkDate(d: unknown, field = "as_of"): string {
  if (typeof d !== "string" || !DATE_RE.test(d)) throw new UserError(`${field} must be a date in YYYY-MM-DD format.`);
  const dt = new Date(`${d}T00:00:00Z`);
  if (Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== d) throw new UserError(`${field} ${d} is not a real calendar date.`);
  if (d < MIN_DATE || d > MAX_DATE) throw new UserError(`${field} ${d} is outside the dataset (${MIN_DATE} to ${MAX_DATE}).`);
  return d;
}

export class UserError extends Error {}

/** Database-wide limits on concurrent expensive work, shared by every edge instance (gc.take_slot, gc_27). A request waits
 *  up to ~2 s for a free slot, otherwise gets SQLSTATE 55P03, which the API returns as 503 + Retry-After. Without this, a
 *  sustained 4 req/s soak test saturated the database and 80% of requests failed (HARDENING.md section 8c). */
// v18: read 2 + heavy 1 (was 3 + 2): on the 2-vCPU database five concurrent heavy queries made admitted ones slow enough to
// hit the timeout; fewer slots keep admitted work fast and turn the rest away quickly.
export const SLOTS = { read: 2, heavy: 1 } as const;
/** Throttled queries normally finish in under 1 s; anything past this is shed rather than left to block a slot. */
const SLOT_TIMEOUT = "12s";

/** Run read-only SQL: any accidental write inside fails. Pass a slot class for expensive queries. */
export async function readOnly<T>(fn: (tx: postgres.TransactionSql) => Promise<T>, slot?: keyof typeof SLOTS): Promise<T> {
  return await sql.begin("read only", async (tx) => {
    if (slot) { await tx`select set_config('statement_timeout', ${SLOT_TIMEOUT}, true)`; await tx`select gc.take_slot(${slot}, ${SLOTS[slot]})`; }
    else await tx`set local statement_timeout = '25s'`;
    return await fn(tx);
  }) as T;
}

/** Dashboard data. Untouched workspaces are served from gc.bootstrap_cache (one row per date, keyed to the current code);
 *  this needs a read-write transaction only to fill that cache, and gc.bootstrap_cached writes nothing else. */
export async function bootstrapCached(ws: string, asOf: string): Promise<unknown> {
  return await sql.begin(async (tx) => {
    await tx`select set_config('statement_timeout', ${SLOT_TIMEOUT}, true)`;
    const [r] = await tx`select gc.bootstrap_cached(${ws}, ${asOf}::date, ${SLOTS.read}) b`;
    return r.b;
  });
}

/** Normalise numeric strings that postgres returns for numeric/bigint into JS numbers. */
export function num(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(num);
  if (v && typeof v === "object" && !(v instanceof Date)) {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) o[k] = num(x);
    return o;
  }
  if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v) && v.length < 16) return Number(v);
  if (typeof v === "bigint") return Number(v);
  return v;
}
