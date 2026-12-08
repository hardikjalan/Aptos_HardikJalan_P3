import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { PgCustomerFactsRepo } from "../../src/customers/facts.js";
import { migrate } from "../../src/db/migrate.js";
import { MIGRATIONS } from "../../src/db/schema.js";
import type { Rule } from "../../src/domain/rules.js";
import { parseRuleSet } from "../../src/domain/rules.js";
import { PgQuoteRepo } from "../../src/quotes/repo.js";
import { QuoteService } from "../../src/quotes/service.js";
import { startPublishListener, type PublishListener } from "../../src/rulesets/listener.js";
import { PgRuleSetRepo } from "../../src/rulesets/repo.js";
import { SnapshotStore } from "../../src/rulesets/snapshot-store.js";

const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL!;
const TEST_DB = "pricing_test";
const TEST_URL = ADMIN_URL.replace(/\/[^/]+$/, `/${TEST_DB}`);

let pool: pg.Pool;
const listeners: PublishListener[] = [];

/** Rule set whose shirt discount is `pct`%, so a quote's total tells you which version priced it. */
const shirtSale = (pct: number): Rule[] => {
  const r = parseRuleSet([{ id: `SHIRT${pct}`, type: "item_discount", target: { categories: ["shirts"] }, discount: { kind: "percent", bps: pct * 100 } }]);
  if (!r.ok) throw new Error(r.errors.join());
  return r.value;
};
const CART = { lines: [{ lineId: "1", sku: "shirt", category: "shirts", unitPrice: 2000, qty: 2 }] };

async function waitFor(cond: () => boolean, ms = 3000): Promise<number> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
  return Date.now() - start;
}

async function resetSchema() {
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  await migrate(pool);
}

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [TEST_DB]);
  if (exists.rowCount === 0) await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();
  pool = new pg.Pool({ connectionString: TEST_URL, max: 20 });
});

afterAll(async () => {
  await Promise.all(listeners.map((l) => l.stop()));
  await pool?.end();
});

describe("migrations", () => {
  it("are safe to run from several replicas at once", async () => {
    await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    const results = await Promise.all([migrate(pool), migrate(pool), migrate(pool)]);
    // Exactly one runner applied each migration; the others found them done.
    expect(results.flat().sort()).toEqual(MIGRATIONS.map((m) => m.id));
  });
});

describe("atomic publish", () => {
  beforeAll(resetSchema);

  it("concurrent publishes get distinct consecutive versions; pointer ends on the last", async () => {
    const repo = new PgRuleSetRepo(pool);
    const got = await Promise.all(Array.from({ length: 20 }, (_, i) => repo.publish(shirtSale(i + 1))));
    expect(got.map((g) => g.version).sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect((await repo.active())?.version).toBe(20);
    const log = await pool.query("SELECT version, previous_version FROM publish_log ORDER BY seq");
    expect(log.rowCount).toBe(20);
    // The log is a chain: each publish saw the previous one as live.
    log.rows.forEach((r, i) => expect(r.previous_version).toBe(i === 0 ? null : log.rows[i - 1].version));
  });

  it("a failed publish leaves no version and no pointer move", async () => {
    const repo = new PgRuleSetRepo(pool);
    const before = await repo.active();
    // Postgres rejects NUL in text, so this fails INSIDE the transaction, after the lock.
    await expect(repo.publish(shirtSale(99), "bad\u0000note")).rejects.toThrow();
    expect(await repo.active()).toEqual(before);
    const n = await pool.query("SELECT max(version) AS v FROM rule_sets");
    expect(n.rows[0].v).toBe(before!.version);
  });
});

describe("replicas follow the published version", () => {
  beforeAll(resetSchema);

  it("via NOTIFY, well under a second, with polling disabled", async () => {
    const repo = new PgRuleSetRepo(pool);
    const r1 = new SnapshotStore(repo);
    const r2 = new SnapshotStore(repo);
    listeners.push(startPublishListener(r1, { connectionString: TEST_URL, pollMs: 0 }));
    listeners.push(startPublishListener(r2, { connectionString: TEST_URL, pollMs: 0 }));
    await new Promise((r) => setTimeout(r, 300)); // let LISTEN connect

    const { version } = await repo.publish(shirtSale(10));
    const ms = await waitFor(() => r1.current()?.version === version && r2.current()?.version === version);
    expect(ms).toBeLessThan(1000);
  });

  it("via the poll when the LISTEN connection is down", async () => {
    const repo = new PgRuleSetRepo(pool);
    const store = new SnapshotStore(repo);
    // LISTEN can never connect (bad port); only the poll can bring this replica up to date.
    listeners.push(startPublishListener(store, { connectionString: "postgres://x:y@127.0.0.1:1/none", pollMs: 100 }));
    const { version } = await repo.publish(shirtSale(20));
    await waitFor(() => store.current()?.version === version);
  });
});

describe("customer facts (one indexed read)", () => {
  beforeAll(resetSchema);

  it("counts this month's confirmed visits and live claims only", async () => {
    const repo = new PgRuleSetRepo(pool);
    await repo.publish(shirtSale(10));
    const store = new SnapshotStore(repo);
    await store.refresh();
    const quotes = new QuoteService({ store, quotes: new PgQuoteRepo(pool), facts: new PgCustomerFactsRepo(pool), replicaId: "t", now: () => new Date("2026-08-01T00:00:00Z") });

    // One quote per order (a quote can become at most one order).
    const order = async (status: string, confirmedAt: string | null) => {
      const q = await quotes.create(CART);
      await pool.query("INSERT INTO orders (id, quote_id, customer_id, status, total, result, confirmed_at) VALUES ($1,$2,'c1',$3,0,'{}',$4)", [
        randomUUID(), q.quoteId, status, confirmedAt,
      ]);
    };
    await order("CONFIRMED", "2026-07-31T23:59:59Z"); // last month
    await order("CONFIRMED", "2026-08-02T10:00:00Z"); // this month
    await order("CONFIRMED", "2026-08-05T10:00:00Z"); // this month
    await order("PENDING", null);
    await order("CONFIRMED", "2026-08-20T10:00:00Z"); // after "now": not counted

    const claim = (rule: string, status: string, claimedAt: string, expiresAt: string | null, days = 30) =>
      pool.query("INSERT INTO offer_claims (customer_id, rule_id, status, window_days, claimed_at, expires_at) VALUES ('c1',$1,$2,$3,$4,$5)", [
        rule, status, days, claimedAt, expiresAt,
      ]);
    await claim("RECENT", "CONFIRMED", "2026-07-20T10:00:00Z", null); // 21 days ago: held
    await claim("OLD", "CONFIRMED", "2026-07-01T10:00:00Z", null); // 40 days ago: free again
    await claim("HELD", "RESERVED", "2026-08-10T09:55:00Z", "2026-08-10T10:10:00Z"); // live reservation
    await claim("LAPSED", "RESERVED", "2026-08-10T09:00:00Z", "2026-08-10T09:15:00Z"); // expired
    await claim("GONE", "RELEASED", "2026-08-10T09:00:00Z", null);

    const facts = await new PgCustomerFactsRepo(pool).get("c1", "2026-08-10T10:00:00Z");
    expect(facts).toEqual({ id: "c1", visitsThisMonth: 2, claimedRuleIds: ["HELD", "RECENT"] });
    expect(await new PgCustomerFactsRepo(pool).get("nobody", "2026-08-10T10:00:00Z")).toEqual({ id: "nobody", visitsThisMonth: 0, claimedRuleIds: [] });
  });
});

describe("no quote mixes versions; every replay matches", () => {
  beforeAll(resetSchema);

  it("200 quotes on 2 replicas while 5 versions are published", async () => {
    const repo = new PgRuleSetRepo(pool);
    await repo.publish(shirtSale(5));
    const quoteRepo = new PgQuoteRepo(pool);
    const facts = new PgCustomerFactsRepo(pool);
    const replicas = ["r1", "r2"].map((id) => {
      const store = new SnapshotStore(repo);
      listeners.push(startPublishListener(store, { connectionString: TEST_URL, pollMs: 200 }));
      return { store, svc: new QuoteService({ store, quotes: quoteRepo, facts, replicaId: id, now: () => new Date() }) };
    });
    await waitFor(() => replicas.every((r) => r.store.current()?.version === 1));

    // Marketing publishes from elsewhere (own pool), so publishes are not stuck behind quote traffic.
    // Each round: 40 quotes are fired, a publish lands WHILE they are in flight, then we wait
    // for both replicas to pick it up. Deterministic coverage: every version gets quotes, and
    // in-flight quotes straddle every publish.
    const marketingPool = new pg.Pool({ connectionString: TEST_URL, max: 1 });
    const marketing = new PgRuleSetRepo(marketingPool);
    const quotes: Awaited<ReturnType<QuoteService["create"]>>[] = [];
    for (const pct of [10, 15, 20, 25, 30]) {
      const batch = Array.from({ length: 40 }, (_, i) => replicas[i % 2]!.svc.create({ ...CART, customerId: `c${i % 7}` }));
      const { version } = await marketing.publish(shirtSale(pct));
      quotes.push(...(await Promise.all(batch)));
      await waitFor(() => replicas.every((r) => r.store.current()?.version === version));
    }
    await marketingPool.end();

    const pctOfVersion = [0, 5, 10, 15, 20, 25, 30];
    const versionsSeen = new Set<number>();
    for (const q of quotes) {
      versionsSeen.add(q.version!);
      expect(q.trace.version).toBe(q.version);
      // The total is exactly what this version's rule gives: nothing from any other version leaked in.
      expect(q.total).toBe(4000 - 2 * Math.round((2000 * pctOfVersion[q.version!]!) / 100));
    }
    expect(versionsSeen.size).toBeGreaterThan(1); // the test really did straddle publishes

    const replays = await Promise.all(quotes.map((q) => replicas[1]!.svc.replay(q.quoteId)));
    expect(replays.filter((r) => !r?.match)).toEqual([]);
  });
});

describe("Postgres drops our connections (restart, failover, admin kill)", () => {
  beforeAll(resetSchema);

  const killAll = (appName: string) =>
    pool.query("SELECT count(pg_terminate_backend(pid))::int AS n FROM pg_stat_activity WHERE application_name = $1", [appName]);

  it("quotes answer 503 at worst, never 500, and recover without a restart", async () => {
    const victim = new pg.Pool({ connectionString: TEST_URL, max: 4, application_name: "victim-app" });
    victim.on("error", () => {}); // as in server.ts: an idle client dying must not crash the process
    try {
      const ruleSets = new PgRuleSetRepo(victim);
      const store = new SnapshotStore(ruleSets);
      const quotes = new QuoteService({ store, quotes: new PgQuoteRepo(victim), facts: new PgCustomerFactsRepo(victim), replicaId: "v", now: () => new Date() });
      const app = buildApp({ replicaId: "v", pingDb: async () => void (await victim.query("SELECT 1")), pricing: { ruleSets, store, quotes } });
      await app.inject({ method: "POST", url: "/rulesets", payload: shirtSale(10) });
      const quote = () => app.inject({ method: "POST", url: "/quotes", payload: { cart: { ...CART, customerId: "c1" } } });
      // Warm the pool so there are idle connections to kill.
      await Promise.all(Array.from({ length: 4 }, quote));

      const { n } = (await killAll("victim-app")).rows[0]!;
      expect(n).toBeGreaterThan(0);

      const statuses: number[] = [];
      for (let i = 0; i < 6; i++) statuses.push((await quote()).statusCode);
      expect(statuses.every((s) => s === 201 || s === 503)).toBe(true);
      expect(statuses.at(-1)).toBe(201); // pool replaced the dead connections
      expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
      await app.close();
    } finally {
      await victim.end();
    }
  });

  it("the LISTEN connection reconnects by itself and NOTIFY works again (poll disabled)", async () => {
    const repo = new PgRuleSetRepo(pool);
    const store = new SnapshotStore(repo);
    listeners.push(startPublishListener(store, { connectionString: `${TEST_URL}?application_name=victim-listen`, pollMs: 0 }));
    await new Promise((r) => setTimeout(r, 300));
    expect((await killAll("victim-listen")).rows[0]!.n).toBe(1);

    await new Promise((r) => setTimeout(r, 1200)); // first retry after 500 ms
    const { version } = await repo.publish(shirtSale(35));
    await waitFor(() => store.current()?.version === version, 3000);
  });
});
