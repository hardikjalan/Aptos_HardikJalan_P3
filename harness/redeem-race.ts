/**
 * Once-per-30-days race through the real stack (nginx → 2 replicas → Postgres).
 *
 *   npx tsx harness/redeem-race.ts [--url http://localhost:8080] [--n 200] [--db postgres://...]
 *
 * 1. Publishes a rule set with WELCOME (500 off, once per customer per 30 days).
 * 2. Creates N quotes for ONE fresh customer (as if N branches quoted them at once).
 * 3. Fires all N redemptions at the same moment, spread over both replicas.
 * 4. Asserts exactly 1 success, N−1 "offer_already_claimed" each re-priced without the offer,
 *    and (with --db) exactly one claim row in Postgres. Exits non-zero otherwise.
 */
import pg from "pg";

const arg = (name: string, dflt: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : dflt;
};
const BASE = arg("url", "http://localhost:8080");
const N = Number(arg("n", "200"));
const DB = arg("db", "postgres://pricing:pricing@localhost:55432/pricing");

const RULES = [
  { id: "WELCOME", type: "order_threshold", minSubtotal: 0, discount: { kind: "fixed", amount: 500 }, conditions: { oncePerDays: 30 } },
  { id: "SHIRT10", type: "item_discount", target: { categories: ["shirts"] }, discount: { kind: "percent", bps: 1000 } },
];
const WITH_OFFER = 3100;
const WITHOUT_OFFER = 3600;

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, replica: res.headers.get("x-replica-id") ?? "?", body: (await res.json()) as Record<string, any> };
}

const count = <T extends string>(xs: T[]) => xs.reduce<Record<string, number>>((m, x) => ((m[x] = (m[x] ?? 0) + 1), m), {});
const failures: string[] = [];
const check = (ok: boolean, msg: string) => {
  console.log(`${ok ? "  ok  " : "  FAIL"}  ${msg}`);
  if (!ok) failures.push(msg);
};

const pub = await call("POST", "/rulesets", { rules: RULES, note: "redeem-race harness" });
if (pub.status !== 201) throw new Error(`publish failed: ${JSON.stringify(pub.body)}`);
console.log(`published v${pub.body.version}; waiting for both replicas...`);
await new Promise((r) => setTimeout(r, 500));

const customer = `race-${Date.now()}`;
const cart = { customerId: customer, lines: [{ lineId: "1", sku: "shirt", category: "shirts", unitPrice: 2000, qty: 2 }] };

const quotes = await Promise.all(Array.from({ length: N }, () => call("POST", "/quotes", { cart })));
check(quotes.every((q) => q.status === 201 && q.body.total === WITH_OFFER), `${N} quotes created, all priced WITH the offer (${WITH_OFFER})`);
console.log(`        quotes served by: ${JSON.stringify(count(quotes.map((q) => q.replica)))}`);

const t0 = performance.now();
const results = await Promise.all(
  quotes.map((q, i) => call("POST", "/orders", { quoteId: q.body.quoteId }, { "idempotency-key": `${customer}-${i}` })),
);
const ms = Math.round(performance.now() - t0);

const won = results.filter((r) => r.status === 201);
const lost = results.filter((r) => r.status === 409 && r.body.error === "offer_already_claimed");
const st = count(results.map((r) => String(r.status)));
const other = N - (st["201"] ?? 0) - (st["409"] ?? 0);
console.log(`        ${N} simultaneous redemptions in ${ms} ms: ${st["201"] ?? 0} created, ${st["409"] ?? 0} refused (offer already used)${other ? `, ${other} other ${JSON.stringify(st)}` : ""}`);
console.log(`        handled by replicas: ${JSON.stringify(count(results.map((r) => r.replica)))}`);
check(won.length === 1, `exactly 1 redemption succeeded (got ${won.length})`);
check(lost.length === N - 1, `${N - 1} refused with offer_already_claimed (got ${lost.length})`);
check(
  lost.every((l) => l.body.repriced?.total === WITHOUT_OFFER && l.body.repriced.trace.rejected.some((x: any) => x.rule === "WELCOME" && x.reason === "already_redeemed_in_window")),
  `all ${N - 1} refused orders were re-quoted at ${WITHOUT_OFFER} without the WELCOME offer, and their trace says why (already_redeemed_in_window)`,
);

if (won[0]) {
  const conf = await call("POST", `/orders/${won[0].body.orderId}/confirm`);
  check(conf.status === 200 && conf.body.status === "CONFIRMED", "winner confirmed");
}

if (DB !== "none") {
  const pool = new pg.Pool({ connectionString: DB });
  const claims = await pool.query("SELECT order_id, status FROM offer_claims WHERE customer_id = $1", [customer]);
  const orders = await pool.query("SELECT count(*)::int AS n FROM orders WHERE customer_id = $1", [customer]);
  await pool.end();
  check(claims.rowCount === 1 && claims.rows[0].status === "CONFIRMED" && claims.rows[0].order_id === won[0]?.body.orderId, "database: the offer is recorded as used once, by the winning order");
  check(orders.rows[0].n === 1, `Postgres: one order for the customer (got ${orders.rows[0].n})`);
}

console.log(failures.length ? `\n${failures.length} check(s) FAILED` : "\nall checks passed");
process.exit(failures.length ? 1 : 0);
