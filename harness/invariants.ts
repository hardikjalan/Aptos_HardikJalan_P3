/**
 * Invariant checker: reads what the running system actually stored and checks the rules that
 * must hold for EVERY quote and order, however they were produced (load test, race, manual).
 *
 *   npx tsx harness/invariants.ts [--db postgres://pricing:pricing@localhost:55432/pricing]
 *                                 [--url http://localhost:8080] [--replays 200] [--limit 20000]
 *                                 [--since 2026-12-09T03:49:57Z]
 *
 * 1. Money (every stored quote): Σ line nets = total; total = subtotal − discount;
 *    discount = unit + order; Σ line unit discounts = unit discount; Σ order shares = order
 *    discount (exact spread); Σ applied savings = total discount; no negative line.
 * 2. Versions: result.version = trace.version = the quote's recorded version (no quote mixes
 *    versions), and the version was published before the quote was priced. Also reports how
 *    long after a newer publish a replica still quoted the old version (replica lag).
 * 3. Replay: N random quotes re-priced through GET /quotes/{id}/replay must all match.
 *    Replay runs TODAY's engine. Quotes priced by an earlier engine release can legitimately
 *    differ (a truncated search, a different tie-break); quotes do not record the engine
 *    version yet. --since <time the current build started> limits the invariant to quotes
 *    priced by the current engine and reports older mismatches separately, as information.
 * 4. Once per N days: no customer has two CONFIRMED orders using the same limited rule within
 *    its window, and every confirmed claim belongs to a confirmed order.
 * 5. Orders: an order's total equals its quote's total.
 * Exits 1 on any violation.
 */
import pg from "pg";

const arg = (name: string, dflt: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : dflt;
};
const DB = arg("db", "postgres://pricing:pricing@localhost:55432/pricing");
const BASE = arg("url", "http://localhost:8080");
const REPLAYS = Number(arg("replays", "200"));
const LIMIT = Number(arg("limit", "20000"));
const SINCE = arg("since", "");

interface Line { lineId: string; gross: number; unitDiscount: number; orderDiscountShare: number; net: number }
interface Result {
  version: number | null; subtotal: number; unitDiscount: number; orderDiscount: number; totalDiscount: number; total: number;
  lines: Line[]; trace: { version: number | null; applied: { rule: string; saving: number }[] };
}

const pool = new pg.Pool({ connectionString: DB, max: 4 });
const failures: string[] = [];
const report = (name: string, checked: number, bad: string[]) => {
  console.log(`${bad.length ? "  FAIL" : "  ok  "}  ${name}: ${checked} checked${bad.length ? `, ${bad.length} violation(s)` : ""}`);
  for (const b of bad.slice(0, 5)) console.log(`          ${b}`);
  if (bad.length) failures.push(name);
};
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

// ---- 1 + 2: every quote ------------------------------------------------------------------
const quotes = (
  await pool.query<{ id: string; version: number; priced_at: Date; result: Result }>(
    "SELECT id, version, priced_at, result FROM quotes ORDER BY priced_at DESC LIMIT $1",
    [LIMIT],
  )
).rows;
const versions = (
  await pool.query<{ version: number; published_at: Date }>(
    "SELECT version, min(published_at) AS published_at FROM publish_log GROUP BY version ORDER BY version",
  )
).rows;
const publishedAt = new Map(versions.map((v) => [v.version, v.published_at.getTime()]));

const money: string[] = [];
const mixed: string[] = [];
let maxLagMs = 0;
for (const q of quotes) {
  const r = q.result;
  const why: string[] = [];
  if (sum(r.lines.map((l) => l.net)) !== r.total) why.push("Σ net ≠ total");
  if (r.subtotal - r.totalDiscount !== r.total) why.push("subtotal − discount ≠ total");
  if (r.unitDiscount + r.orderDiscount !== r.totalDiscount) why.push("unit + order ≠ discount");
  if (sum(r.lines.map((l) => l.unitDiscount)) !== r.unitDiscount) why.push("Σ line unit discounts ≠ unit discount");
  if (sum(r.lines.map((l) => l.orderDiscountShare)) !== r.orderDiscount) why.push("Σ order shares ≠ order discount");
  if (sum(r.trace.applied.map((a) => a.saving)) !== r.totalDiscount) why.push("Σ applied savings ≠ discount");
  if (r.lines.some((l) => l.net < 0 || l.orderDiscountShare < 0 || l.gross - l.unitDiscount - l.orderDiscountShare !== l.net)) why.push("bad line");
  if (why.length) money.push(`${q.id}: ${why.join("; ")}`);

  if (r.version !== q.version || r.trace.version !== q.version) mixed.push(`${q.id}: stored v${q.version}, result v${r.version}, trace v${r.trace.version}`);
  const pub = publishedAt.get(q.version);
  // Replica and database clocks are the same host here; allow 1 s of skew anyway.
  if (pub === undefined || q.priced_at.getTime() < pub - 1000) mixed.push(`${q.id}: priced on v${q.version} before it was published`);
  const next = publishedAt.get(q.version + 1);
  if (next !== undefined) maxLagMs = Math.max(maxLagMs, q.priced_at.getTime() - next);
}
report("money adds up exactly on every quote", quotes.length, money);
report("each quote priced on exactly one, already published version", quotes.length, mixed);
console.log(`          replica lag: a superseded version was still quoted at most ${Math.max(0, maxLagMs)} ms after the newer publish`);

// ---- 3: replay ---------------------------------------------------------------------------
async function replayAll(ids: string[]) {
  const bad: string[] = [];
  const replicas: Record<string, number> = {};
  for (let i = 0; i < ids.length; i += 20) {
    await Promise.all(
      ids.slice(i, i + 20).map(async (id) => {
        try {
          const res = await fetch(`${BASE}/quotes/${id}/replay`);
          const rep = res.headers.get("x-replica-id") ?? "?";
          replicas[rep] = (replicas[rep] ?? 0) + 1;
          const body = (await res.json()) as { match?: boolean; differences?: string[] };
          if (res.status !== 200 || !body.match) bad.push(`${id}: status ${res.status}, differences ${JSON.stringify(body.differences?.slice(0, 4))}`);
        } catch (err) {
          bad.push(`${id}: ${(err as Error).message}`);
        }
      }),
    );
  }
  return { bad, replicas };
}
const current = (
  await pool.query<{ id: string }>(
    "SELECT id FROM quotes WHERE $2 = '' OR priced_at >= $2::timestamptz ORDER BY md5(id::text) LIMIT $1",
    [REPLAYS, SINCE],
  )
).rows.map((r) => r.id);
const cur = await replayAll(current);
report(
  `replay matches the original${SINCE ? ` (quotes since ${SINCE})` : ""} (served by ${JSON.stringify(cur.replicas)})`,
  current.length,
  cur.bad,
);
if (SINCE) {
  const older = (
    await pool.query<{ id: string }>("SELECT id FROM quotes WHERE priced_at < $2::timestamptz ORDER BY md5(id::text) LIMIT $1", [REPLAYS, SINCE])
  ).rows.map((r) => r.id);
  const old = await replayAll(older);
  console.log(`  info  replay of ${older.length} quotes priced by an earlier engine release: ${older.length - old.bad.length} identical, ${old.bad.length} differ (expected after an engine change)`);
}

// ---- 4: once per N days ------------------------------------------------------------------
const confirmed = (
  await pool.query<{ id: string; customer_id: string; confirmed_at: Date; claim_rule_ids: string[]; version: number; applied: string[] }>(
    `SELECT o.id, o.customer_id, o.confirmed_at, o.claim_rule_ids, q.version,
            ARRAY(SELECT a->>'rule' FROM jsonb_array_elements(q.result->'trace'->'applied') a) AS applied
       FROM orders o JOIN quotes q ON q.id = o.quote_id
      WHERE o.status = 'CONFIRMED' AND o.customer_id IS NOT NULL
      ORDER BY o.confirmed_at`,
  )
).rows;
const windows = new Map<string, number>(); // version:rule → oncePerDays
for (const v of new Set(confirmed.map((o) => o.version))) {
  const rules = (await pool.query<{ rules: { id: string; conditions?: { oncePerDays?: number } }[] }>("SELECT rules FROM rule_sets WHERE version = $1", [v])).rows[0]!.rules;
  for (const r of rules) if (r.conditions?.oncePerDays) windows.set(`${v}:${r.id}`, r.conditions.oncePerDays);
}
const lastUse = new Map<string, number>(); // customer:rule → confirmed_at
const once: string[] = [];
let uses = 0;
for (const o of confirmed) {
  for (const rule of o.applied) {
    const days = windows.get(`${o.version}:${rule}`);
    if (!days) continue;
    uses++;
    const key = `${o.customer_id}:${rule}`;
    const prev = lastUse.get(key);
    if (prev !== undefined && o.confirmed_at.getTime() - prev < days * 86_400_000) once.push(`${key}: confirmed twice within ${days} days`);
    lastUse.set(key, o.confirmed_at.getTime());
    if (!o.claim_rule_ids.includes(rule)) once.push(`order ${o.id}: used ${rule} without holding a claim`);
  }
}
const orphanClaims = (
  await pool.query(
    `SELECT c.customer_id, c.rule_id FROM offer_claims c LEFT JOIN orders o ON o.id = c.order_id
      WHERE c.status = 'CONFIRMED' AND (o.id IS NULL OR o.status <> 'CONFIRMED')`,
  )
).rows;
for (const c of orphanClaims) once.push(`claim ${c.customer_id}:${c.rule_id} CONFIRMED without a confirmed order`);
report("once-per-N-days offers used at most once per window", uses, once);

// ---- 5: orders ---------------------------------------------------------------------------
const orderBad = (
  await pool.query<{ id: string }>("SELECT o.id FROM orders o JOIN quotes q ON q.id = o.quote_id WHERE o.total <> q.total")
).rows.map((r) => `order ${r.id}: total differs from its quote`);
const orderCount = (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM orders")).rows[0]!.n;
report("order total = quote total", orderCount, orderBad);

await pool.end();
console.log(failures.length ? `\n${failures.length} invariant(s) violated` : "\nall invariants hold");
process.exit(failures.length ? 1 : 0);
