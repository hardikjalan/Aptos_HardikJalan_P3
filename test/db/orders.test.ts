import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PgCustomerFactsRepo } from "../../src/customers/facts.js";
import { migrate } from "../../src/db/migrate.js";
import { parseRuleSet } from "../../src/domain/rules.js";
import { OrderService, type OrderBody } from "../../src/orders/service.js";
import { PgQuoteRepo } from "../../src/quotes/repo.js";
import { QuoteService } from "../../src/quotes/service.js";
import { PgRuleSetRepo } from "../../src/rulesets/repo.js";
import { SnapshotStore } from "../../src/rulesets/snapshot-store.js";

const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL!;
const TEST_DB = "pricing_test";
const TEST_URL = ADMIN_URL.replace(/\/[^/]+$/, `/${TEST_DB}`);

/** One "replica": its own pool (like a separate process), store and services. */
function replica(id: string, opts: { reservationTtlSec?: number; quoteTtlSec?: number } = {}) {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 10 });
  const ruleSets = new PgRuleSetRepo(pool);
  const store = new SnapshotStore(ruleSets);
  const quotes = new QuoteService({ store, quotes: new PgQuoteRepo(pool), facts: new PgCustomerFactsRepo(pool), replicaId: id, now: () => new Date() });
  const orders = new OrderService({
    pool,
    store,
    quotes,
    config: { reservationTtlSec: opts.reservationTtlSec ?? 900, quoteTtlSec: opts.quoteTtlSec ?? 1800 },
  });
  return { pool, ruleSets, store, quotes, orders };
}
type Replica = ReturnType<typeof replica>;

// WELCOME: 500 off any order, once per customer per 30 days. Shirts are also 10% off (no limit).
const RULES = (() => {
  const r = parseRuleSet([
    { id: "WELCOME", type: "order_threshold", minSubtotal: 0, discount: { kind: "fixed", amount: 500 }, conditions: { oncePerDays: 30 } },
    { id: "SHIRT10", type: "item_discount", target: { categories: ["shirts"] }, discount: { kind: "percent", bps: 1000 } },
  ]);
  if (!r.ok) throw new Error(r.errors.join());
  return r.value;
})();
const cart = (customerId?: string) => ({
  ...(customerId ? { customerId } : {}),
  lines: [{ lineId: "1", sku: "shirt", category: "shirts", unitPrice: 2000, qty: 2 }],
});
// 4000 − 10% shirts (400) = 3600, − WELCOME 500 = 3100.
const WITH_OFFER = 3100;
const WITHOUT_OFFER = 3600;

let admin: pg.Pool;
let r1: Replica;
let r2: Replica;
const extra: Replica[] = [];

beforeAll(async () => {
  const c = new pg.Client({ connectionString: ADMIN_URL });
  await c.connect();
  if ((await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [TEST_DB])).rowCount === 0) await c.query(`CREATE DATABASE ${TEST_DB}`);
  await c.end();
  admin = new pg.Pool({ connectionString: TEST_URL, max: 2 });
});

beforeEach(async () => {
  await Promise.all([r1?.pool.end(), r2?.pool.end()]);
  await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  await migrate(admin);
  r1 = replica("r1");
  r2 = replica("r2");
  await r1.ruleSets.publish(RULES);
  await Promise.all([r1.store.refresh(), r2.store.refresh()]);
});

afterAll(async () => {
  await Promise.all([r1, r2, ...extra].map((r) => r?.pool.end().catch(() => {})));
  await admin?.end();
});

const key = (s: string) => `key-${s}-${Math.random().toString(36).slice(2)}`;

describe("redeem → confirm", () => {
  it("reserves the offer, confirms it, and the next quote no longer gets it", async () => {
    const q = await r1.quotes.create(cart("c1"));
    expect(q.total).toBe(WITH_OFFER);

    const red = await r1.orders.redeem(q.quoteId, key("a"));
    expect(red.status).toBe(201);
    const order = red.body as OrderBody;
    expect(order).toMatchObject({ status: "PENDING", customerId: "c1", total: WITH_OFFER, claims: ["WELCOME"] });
    expect(order.reservedUntil).not.toBeNull();

    // While merely reserved, a new quote already does not offer it (no double promise).
    expect((await r2.quotes.create(cart("c1"))).total).toBe(WITHOUT_OFFER);

    const conf = await r2.orders.confirm(order.orderId);
    expect(conf.status).toBe(200);
    expect(conf.body).toMatchObject({ status: "CONFIRMED", reservedUntil: null });
    expect(await r1.orders.get(order.orderId)).toMatchObject({ status: "CONFIRMED" });

    const next = await r1.quotes.create(cart("c1"));
    expect(next.total).toBe(WITHOUT_OFFER);
    expect(next.trace.rejected).toContainEqual({ rule: "WELCOME", reason: "already_redeemed_in_window" });
    // Confirmed orders count as visits.
    expect((await new PgCustomerFactsRepo(admin).get("c1", new Date().toISOString())).visitsThisMonth).toBe(1);

    // Confirm is idempotent.
    expect((await r1.orders.confirm(order.orderId)).status).toBe(200);
  });

  it("orders without limited offers need no claim", async () => {
    const q = await r1.quotes.create(cart());
    const red = await r1.orders.redeem(q.quoteId, key("anon"));
    expect(red.status).toBe(201);
    expect(red.body).toMatchObject({ claims: [], reservedUntil: null, customerId: null });
  });
});

describe("once per 30 days across 2 replicas", () => {
  it("200 concurrent redemptions for one customer → exactly 1 success", async () => {
    // Two branches quoted the same customer: 200 quotes, all priced WITH the offer.
    const quotes = await Promise.all(Array.from({ length: 200 }, (_, i) => (i % 2 ? r2 : r1).quotes.create(cart("c-race"))));
    expect(quotes.every((q) => q.total === WITH_OFFER)).toBe(true);

    const results = await Promise.all(quotes.map((q, i) => (i % 2 ? r1 : r2).orders.redeem(q.quoteId, key(`race${i}`))));
    const won = results.filter((r) => r.status === 201);
    const lost = results.filter((r) => r.status === 409);
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(199);

    // Every loser is told why and gets a fresh price without the offer.
    for (const l of lost) {
      const b = l.body as { error: string; lost: string[]; repriced: { total: number; trace: { rejected: unknown[] } } };
      expect(b.error).toBe("offer_already_claimed");
      expect(b.lost).toEqual(["WELCOME"]);
      expect(b.repriced.total).toBe(WITHOUT_OFFER);
      expect(b.repriced.trace.rejected).toContainEqual({ rule: "WELCOME", reason: "already_redeemed_in_window" });
    }

    // The database agrees: one order, one claim, owned by the winner.
    const winner = won[0]!.body as OrderBody;
    const claims = await admin.query("SELECT order_id, status FROM offer_claims WHERE customer_id = 'c-race'");
    expect(claims.rows).toEqual([{ order_id: winner.orderId, status: "RESERVED" }]);
    expect((await admin.query("SELECT count(*)::int AS n FROM orders WHERE customer_id = 'c-race'")).rows[0].n).toBe(1);
  });

  it("different customers do not block each other", async () => {
    const qs = await Promise.all(Array.from({ length: 20 }, (_, i) => r1.quotes.create(cart(`cust${i}`))));
    const rs = await Promise.all(qs.map((q, i) => (i % 2 ? r1 : r2).orders.redeem(q.quoteId, key(`d${i}`))));
    expect(rs.every((r) => r.status === 201)).toBe(true);
  });
});

describe("idempotency", () => {
  it("a retry with the same key returns the first answer, even 20 at once", async () => {
    const q = await r1.quotes.create(cart("c2"));
    const k = key("same");
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? r1 : r2).orders.redeem(q.quoteId, k)));
    const ids = new Set(results.map((r) => (r.body as OrderBody).orderId));
    expect(ids.size).toBe(1);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200)).toHaveLength(19);
    expect((await admin.query("SELECT count(*)::int AS n FROM orders")).rows[0].n).toBe(1);
  });

  it("the same key on a different quote is refused", async () => {
    const k = key("reuse");
    const a = await r1.quotes.create(cart("c3"));
    const b = await r1.quotes.create(cart("c4"));
    expect((await r1.orders.redeem(a.quoteId, k)).status).toBe(201);
    expect(await r1.orders.redeem(b.quoteId, k)).toMatchObject({ status: 422, body: { error: "idempotency_key_reused" } });
  });

  it("a quote becomes at most one order", async () => {
    const q = await r1.quotes.create(cart());
    expect((await r1.orders.redeem(q.quoteId, key("x"))).status).toBe(201);
    expect(await r2.orders.redeem(q.quoteId, key("y"))).toMatchObject({ status: 409, body: { error: "quote_already_redeemed" } });
  });
});

describe("abandoned orders free the offer", () => {
  it("cancel releases it immediately", async () => {
    const a = await r1.quotes.create(cart("c5"));
    const b = await r1.quotes.create(cart("c5"));
    const ra = (await r1.orders.redeem(a.quoteId, key("a"))).body as OrderBody;
    expect((await r2.orders.redeem(b.quoteId, key("b"))).status).toBe(409);
    expect((await r1.orders.cancel(ra.orderId)).body).toMatchObject({ status: "ABANDONED" });

    const c = await r2.quotes.create(cart("c5"));
    expect(c.total).toBe(WITH_OFFER);
    expect((await r2.orders.redeem(c.quoteId, key("c"))).status).toBe(201);
  });

  it("an unconfirmed reservation expires by itself (no cleanup job); the late confirm is refused", async () => {
    const fast = replica("fast", { reservationTtlSec: 1 });
    extra.push(fast);
    await fast.store.refresh();
    const a = await fast.quotes.create(cart("c6"));
    const b = await fast.quotes.create(cart("c6"));
    const ra = (await fast.orders.redeem(a.quoteId, key("a"))).body as OrderBody;
    expect((await fast.orders.redeem(b.quoteId, key("b"))).status).toBe(409); // still held

    await new Promise((r) => setTimeout(r, 1200)); // reservation lapses
    const c = await fast.quotes.create(cart("c6"));
    const rc = await fast.orders.redeem(c.quoteId, key("c"));
    expect(rc.status).toBe(201); // taken over

    // The first order's confirm arrives too late: its claim now belongs to someone else.
    expect(await fast.orders.confirm(ra.orderId)).toMatchObject({ status: 409, body: { error: "reservation_lost" } });
    expect(await fast.orders.get(ra.orderId)).toMatchObject({ status: "ABANDONED" });
    expect((await fast.orders.confirm((rc.body as OrderBody).orderId)).status).toBe(200);
  });

  it("a confirmed claim frees up once the 30 days have passed", async () => {
    const a = await r1.quotes.create(cart("c7"));
    const ra = (await r1.orders.redeem(a.quoteId, key("a"))).body as OrderBody;
    await r1.orders.confirm(ra.orderId);
    await admin.query("UPDATE offer_claims SET claimed_at = now() - interval '31 days' WHERE customer_id = 'c7'");
    const b = await r1.quotes.create(cart("c7"));
    expect(b.total).toBe(WITH_OFFER);
    expect((await r1.orders.redeem(b.quoteId, key("b"))).status).toBe(201);
  });
});

describe("partial return", () => {
  it("refunds what the returned line actually paid, including its share of the order discount", async () => {
    // Three 1000 lines, WELCOME 500 off the order → spread 166 / 167 / 167 (largest remainder, ties to the last lines).
    const three = {
      customerId: "c9",
      lines: ["a", "b", "c"].map((id) => ({ lineId: id, sku: `sock-${id}`, category: "socks", unitPrice: 1000, qty: 1 })),
    };
    const q = await r1.quotes.create(three);
    expect(q.total).toBe(2500);
    expect(q.lines.map((l) => l.orderDiscountShare)).toEqual([166, 167, 167]);
    const order = (await r1.orders.redeem(q.quoteId, key("ret"))).body as OrderBody;

    // Not paid yet → nothing to refund.
    expect((await r1.orders.refundAmount(order.orderId, ["c"])).status).toBe(409);
    await r1.orders.confirm(order.orderId);

    expect(await r2.orders.refundAmount(order.orderId, ["c"])).toMatchObject({ status: 200, body: { refund: 833 } });
    // Returning everything refunds exactly what was paid: no cent lost or invented.
    expect((await r2.orders.refundAmount(order.orderId, ["a", "b", "c"])).body).toMatchObject({ refund: 2500 });
    expect((await r2.orders.refundAmount(order.orderId, ["zzz"])).status).toBe(422);
    expect((await r2.orders.refundAmount("00000000-0000-0000-0000-000000000000", ["a"])).status).toBe(404);
  });
});

describe("refusals", () => {
  it("expired quote → 410; unknown quote → 404", async () => {
    const q = await r1.quotes.create(cart("c8"));
    await admin.query("UPDATE quotes SET priced_at = now() - interval '1 hour' WHERE id = $1", [q.quoteId]);
    expect(await r1.orders.redeem(q.quoteId, key("old"))).toMatchObject({ status: 410, body: { error: "quote_expired" } });
    expect((await r1.orders.redeem("00000000-0000-0000-0000-000000000000", key("none"))).status).toBe(404);
    // Nothing was left behind by the refused attempt.
    expect((await admin.query("SELECT count(*)::int AS n FROM orders")).rows[0].n).toBe(0);
  });
});
