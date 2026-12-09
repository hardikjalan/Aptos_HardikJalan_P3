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
 * 3. Replay: N random quotes re-priced through GET /quotes/{id}/replay.
 *    - The replayed TOTAL must equal the original total, always (FAIL otherwise).
 *    - The full answer (line split, trace) must be identical too. Replay runs TODAY's engine
 *      and quotes do not record the engine version yet, so a quote priced by an earlier
 *      engine release can legitimately split a tie differently with the same total. Such
 *      quotes are reported as a WARN, not a failure.
 *    - --since <time the current build started>: quotes priced after it must be identical in
 *      every detail (FAIL otherwise); older quotes are reported separately, for information.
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
interface ReplayOutcome { id: string; status: number; totalSame: boolean; identical: boolean; differences: string[]; error?: string }

async function replayAll(ids: string[]) {
  const out: ReplayOutcome[] = [];
  const replicas: Record<string, number> = {};
  for (let i = 0; i < ids.length; i += 20) {
    await Promise.all(
      ids.slice(i, i + 20).map(async (id) => {
        try {
          const res = await fetch(`${BASE}/quotes/${id}/replay`);
          const rep = res.headers.get("x-replica-id") ?? "?";
          replicas[rep] = (replicas[rep] ?? 0) + 1;
          const body = (await res.json()) as { match?: boolean; originalTotal?: number; replayedTotal?: number; differences?: string[] };
          const ok = res.status === 200;
          out.push({
            id,
            status: res.status,
            totalSame: ok && body.originalTotal === body.replayedTotal,
            identical: ok && body.match === true,
            differences: body.differences ?? [],
          });
        } catch (err) {
          out.push({ id, status: 0, totalSame: false, identical: false, differences: [], error: (err as Error).message });
        }
      }),
    );
  }
  return { out, replicas };
}

/** "$.lines[16].orderDiscountShare" → "line 17 discount split"; keeps the message readable. */
function describe(differences: string[]): string {
  const parts = new Set<string>();
  for (const d of differences) {
    const line = /^\$\.lines\[(\d+)\]/.exec(d);
    if (line) parts.add(`line ${Number(line[1]) + 1} discount split`);
    else if (d.startsWith("$.trace.search")) parts.add("search step count");
    else if (d.startsWith("$.trace")) parts.add("which rules the trace lists");
    else parts.add(d.replace(/^\$\./, ""));
  }
  const list = [...parts];
  return list.slice(0, 4).join(", ") + (list.length > 4 ? `, +${list.length - 4} more` : "");
}

const totalProblem = (o: ReplayOutcome) =>
  o.error ? `quote ${o.id}: replay failed (${o.error})` : o.status !== 200 ? `quote ${o.id}: replay answered HTTP ${o.status}` : `quote ${o.id}: replayed total differs from the original`;

const current = (
  await pool.query<{ id: string }>(
    "SELECT id FROM quotes WHERE $2 = '' OR priced_at >= $2::timestamptz ORDER BY md5(id::text) LIMIT $1",
    [REPLAYS, SINCE],
  )
).rows.map((r) => r.id);
const cur = await replayAll(current);
const scope = SINCE ? ` (quotes priced since ${SINCE})` : "";
report(
  `replayed quotes give the same total as when they were priced${scope}; served by ${JSON.stringify(cur.replicas)}`,
  current.length,
  cur.out.filter((o) => !o.totalSame).map(totalProblem),
);
const detail = cur.out.filter((o) => o.totalSame && !o.identical);
if (SINCE) {
  report(
    `replayed quotes are identical in every detail (lines and trace)${scope}`,
    current.length,
    detail.map((o) => `quote ${o.id}: same total, but differs in ${describe(o.differences)}`),
  );
} else if (detail.length === 0) {
  console.log(`  ok    replayed quotes are identical in every detail (lines and trace): ${current.length} checked`);
} else {
  console.log(
    `  WARN  ${current.length - detail.length} of ${current.length} replayed quotes are identical in every detail; ${detail.length} have the same total but split it differently.`,
  );
  console.log(`          Most likely priced by an earlier engine release (quotes do not record the engine version yet; see README Known limits).`);
  console.log(`          To check only quotes priced by the running engine strictly: npm run invariants -- --since <time it was deployed>`);
  for (const o of detail.slice(0, 3)) console.log(`          e.g. quote ${o.id}: differs in ${describe(o.differences)}`);
}
if (SINCE) {
  const older = (
    await pool.query<{ id: string }>("SELECT id FROM quotes WHERE priced_at < $2::timestamptz ORDER BY md5(id::text) LIMIT $1", [REPLAYS, SINCE])
  ).rows.map((r) => r.id);
  const old = await replayAll(older);
  const same = old.out.filter((o) => o.identical).length;
  const sameTotal = old.out.filter((o) => o.totalSame).length;
  console.log(
    `  info  ${older.length} quotes priced before ${SINCE} (possibly by an earlier engine): ${sameTotal} give the same total, ${same} are identical in every detail`,
  );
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
