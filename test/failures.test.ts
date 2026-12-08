import { describe, expect, it } from "vitest";
import { buildApp, isDbUnavailable } from "../src/app.js";
import { QuoteService } from "../src/quotes/service.js";
import type { QuoteRepo } from "../src/quotes/repo.js";
import { SnapshotStore } from "../src/rulesets/snapshot-store.js";
import { MemoryFacts, MemoryQuoteRepo, MemoryRuleSetRepo } from "./support/memory.js";

const NOW = new Date("2026-08-03T10:00:00Z");
const RULES = [{ id: "SHIRT10", type: "item_discount", target: { categories: ["shirts"] }, discount: { kind: "percent", bps: 1000 } }];
const CART = { lines: [{ lineId: "1", sku: "shirt", category: "shirts", unitPrice: 2000, qty: 2 }] };

function setup(quoteRepo: QuoteRepo = new MemoryQuoteRepo()) {
  const ruleSets = new MemoryRuleSetRepo();
  const store = new SnapshotStore(ruleSets);
  const facts = new MemoryFacts();
  const quotes = new QuoteService({ store, quotes: quoteRepo, facts, replicaId: "t", now: () => NOW });
  const app = buildApp({ replicaId: "t", pingDb: async () => {}, now: () => NOW, pricing: { ruleSets, store, quotes } });
  return { app, ruleSets, store, quoteRepo, facts };
}

const pgError = (code: string, message = "boom") => Object.assign(new Error(message), { code });

describe("database failures become 503s a client can retry", () => {
  it("quote store down → 503 quote_store_unavailable, and no quote is handed out", async () => {
    const repo = new MemoryQuoteRepo();
    const { app } = setup(repo);
    await app.inject({ method: "POST", url: "/rulesets", payload: RULES });
    repo.failInsert = true;
    const res = await app.inject({ method: "POST", url: "/quotes", payload: { cart: CART } });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe("quote_store_unavailable");
    expect(res.json().quoteId).toBeUndefined();
    expect(repo.rows.size).toBe(0);

    repo.failInsert = false; // database back → quotes work again, no restart needed
    expect((await app.inject({ method: "POST", url: "/quotes", payload: { cart: CART } })).statusCode).toBe(201);
  });

  it("a Postgres connection error anywhere maps to 503 database_unavailable", async () => {
    const broken: QuoteRepo = {
      insert: async () => {},
      get: async () => {
        throw pgError("57P01", "terminating connection due to administrator command");
      },
      recent: async () => {
        throw pgError("ECONNREFUSED");
      },
    };
    const { app } = setup(broken);
    const get = await app.inject({ method: "GET", url: "/quotes/0b7c8a52-3a43-4a51-9d3c-3a1f6c1d2e01" });
    expect(get.statusCode).toBe(503);
    expect(get.json()).toMatchObject({ error: "database_unavailable" });
    const sim = await app.inject({ method: "POST", url: "/rulesets/simulate", payload: { rules: RULES } });
    expect(sim.statusCode).toBe(503);
  });

  it("publish fails cleanly when the database drops mid-request", async () => {
    const { app, ruleSets } = setup();
    ruleSets.publish = async () => {
      throw new Error("Connection terminated unexpectedly");
    };
    const res = await app.inject({ method: "POST", url: "/rulesets", payload: RULES });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe("database_unavailable");
  });

  it("keeps quoting on the last good snapshot while the rule-set table is unreachable", async () => {
    const { app, ruleSets, store } = setup();
    await app.inject({ method: "POST", url: "/rulesets", payload: RULES });
    ruleSets.activeOverride = () => {
      throw pgError("ECONNREFUSED");
    };
    await expect(store.refresh()).rejects.toThrow(); // the poll/NOTIFY refresh fails…
    const q = await app.inject({ method: "POST", url: "/quotes", payload: { cart: CART } });
    expect(q.statusCode).toBe(201); // …but pricing carries on with v1
    expect(q.json()).toMatchObject({ version: 1, total: 3600 });
  });

  it("unknown errors → 500 without leaking internals", async () => {
    const broken: QuoteRepo = {
      insert: async () => {},
      get: async () => {
        throw new Error("secret detail: column xyz of table internal_stuff");
      },
      recent: async () => [],
    };
    const { app } = setup(broken);
    const res = await app.inject({ method: "GET", url: "/quotes/0b7c8a52-3a43-4a51-9d3c-3a1f6c1d2e01" });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: "internal_error" });
  });

  it("recognises the errors pg and node actually raise", () => {
    expect(isDbUnavailable(pgError("ECONNREFUSED"))).toBe(true);
    expect(isDbUnavailable(pgError("57014", "canceling statement due to statement timeout"))).toBe(true);
    expect(isDbUnavailable(new Error("timeout exceeded when trying to connect"))).toBe(true);
    expect(isDbUnavailable(pgError("23505", "duplicate key"))).toBe(false);
    expect(isDbUnavailable(null)).toBe(false);
  });
});

describe("bad input is refused before it reaches the engine", () => {
  const { app } = setup();
  const post = (url: string, payload: string, headers: Record<string, string> = { "content-type": "application/json" }) =>
    app.inject({ method: "POST", url, payload, headers });

  it("malformed JSON → 400", async () => {
    const res = await post("/quotes", '{"cart": {"lines": [');
    expect(res.statusCode).toBe(400);
  });

  it("wrong content type → 415", async () => {
    const res = await post("/quotes", "cart=1", { "content-type": "application/x-www-form-urlencoded" });
    expect(res.statusCode).toBe(415);
  });

  it("body over 1 MB → 413", async () => {
    const res = await post("/rulesets", JSON.stringify({ rules: [], note: "x".repeat(1_100_000) }));
    expect(res.statusCode).toBe(413);
  });

  it.each([
    ["negative price", { lines: [{ lineId: "1", sku: "a", category: "c", unitPrice: -1, qty: 1 }] }],
    ["fractional money", { lines: [{ lineId: "1", sku: "a", category: "c", unitPrice: 10.5, qty: 1 }] }],
    ["zero quantity", { lines: [{ lineId: "1", sku: "a", category: "c", unitPrice: 100, qty: 0 }] }],
    ["duplicate line ids", { lines: [1, 2].map(() => ({ lineId: "1", sku: "a", category: "c", unitPrice: 100, qty: 1 })) }],
    ["101 lines", { lines: Array.from({ length: 101 }, (_, i) => ({ lineId: `${i}`, sku: "a", category: "c", unitPrice: 100, qty: 1 })) }],
    ["unknown field", { lines: [{ lineId: "1", sku: "a", category: "c", unitPrice: 100, qty: 1 }], coupon: "FREE" }],
    ["empty cart", { lines: [] }],
    ["price above the cap", { lines: [{ lineId: "1", sku: "a", category: "c", unitPrice: 10_000_000_001, qty: 1 }] }],
  ])("%s → 422 with a reason", async (_name, cart) => {
    const res = await app.inject({ method: "POST", url: "/quotes", payload: { cart } });
    expect(res.statusCode).toBe(422);
    expect(res.json().errors.length).toBeGreaterThan(0);
  });

  it("money cannot overflow: the largest cart the schema allows still totals a safe integer", async () => {
    await app.inject({ method: "POST", url: "/rulesets", payload: RULES });
    const lines = Array.from({ length: 100 }, (_, i) => ({ lineId: `${i}`, sku: `s${i}`, category: "c", unitPrice: 10_000_000_000, qty: 100 }));
    const res = await app.inject({ method: "POST", url: "/quotes", payload: { cart: { lines } } });
    expect(res.statusCode).toBe(201);
    expect(res.json().total).toBe(100_000_000_000_000); // 10^14, no shirts so no discount
    expect(Number.isSafeInteger(res.json().total)).toBe(true);
  });
});
