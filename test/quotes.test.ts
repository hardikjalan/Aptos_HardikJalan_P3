import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { diffPaths, QuoteService } from "../src/quotes/service.js";
import { SnapshotStore } from "../src/rulesets/snapshot-store.js";
import { MemoryFacts, MemoryQuoteRepo, MemoryRuleSetRepo } from "./support/memory.js";

const NOW = new Date("2026-08-03T10:00:00Z");

function setup() {
  const ruleSets = new MemoryRuleSetRepo();
  const store = new SnapshotStore(ruleSets);
  const quoteRepo = new MemoryQuoteRepo();
  const facts = new MemoryFacts();
  const quotes = new QuoteService({ store, quotes: quoteRepo, facts, replicaId: "t", now: () => NOW });
  const app = buildApp({ replicaId: "t", pingDb: async () => {}, now: () => NOW, pricing: { ruleSets, store, quotes } });
  return { app, ruleSets, store, quoteRepo, facts };
}

const V1 = [{ id: "SHIRT10", type: "item_discount", target: { categories: ["shirts"] }, discount: { kind: "percent", bps: 1000 } }];
const V2 = [{ id: "SHIRT40", type: "item_discount", target: { categories: ["shirts"] }, discount: { kind: "percent", bps: 4000 } }];
const CART = { lines: [{ lineId: "1", sku: "shirt", category: "shirts", unitPrice: 2000, qty: 2 }] };

describe("publish → quote → replay", () => {
  it("quotes against the published version and replay matches", async () => {
    const { app } = setup();
    const pub = await app.inject({ method: "POST", url: "/rulesets", payload: V1 });
    expect(pub.statusCode).toBe(201);
    expect(pub.json()).toMatchObject({ version: 1, ruleCount: 1 });

    const q = await app.inject({ method: "POST", url: "/quotes", payload: { cart: CART } });
    expect(q.statusCode).toBe(201);
    const quote = q.json();
    expect(quote).toMatchObject({ version: 1, total: 3600, pricedAt: NOW.toISOString() });
    expect(quote.trace.version).toBe(1);

    const r = (await app.inject({ method: "GET", url: `/quotes/${quote.quoteId}/replay` })).json();
    expect(r).toMatchObject({ version: 1, match: true, originalTotal: 3600, replayedTotal: 3600, differences: [] });
  });

  it("an old quote replays on ITS version after a new one is published", async () => {
    const { app } = setup();
    await app.inject({ method: "POST", url: "/rulesets", payload: V1 });
    const old = (await app.inject({ method: "POST", url: "/quotes", payload: { cart: CART } })).json();
    await app.inject({ method: "POST", url: "/rulesets", payload: { rules: V2, note: "bigger shirt sale" } });

    const fresh = (await app.inject({ method: "POST", url: "/quotes", payload: { cart: CART } })).json();
    expect(fresh).toMatchObject({ version: 2, total: 2400 });

    const r = (await app.inject({ method: "GET", url: `/quotes/${old.quoteId}/replay` })).json();
    expect(r).toMatchObject({ version: 1, match: true, replayedTotal: 3600 });
  });

  it("replay uses the customer facts stored on the quote, not today's", async () => {
    const { app, facts } = setup();
    await app.inject({
      method: "POST",
      url: "/rulesets",
      payload: [{ id: "WELCOME", type: "order_threshold", minSubtotal: 0, discount: { kind: "fixed", amount: 500 }, conditions: { oncePerDays: 30 } }],
    });
    const q = (await app.inject({ method: "POST", url: "/quotes", payload: { cart: { ...CART, customerId: "c1" } } })).json();
    expect(q.total).toBe(3500);
    // The customer redeems it afterwards; a NEW quote loses it, the old replay must not.
    facts.facts.set("c1", { visitsThisMonth: 1, claimedRuleIds: ["WELCOME"] });
    const again = (await app.inject({ method: "POST", url: "/quotes", payload: { cart: { ...CART, customerId: "c1" } } })).json();
    expect(again.total).toBe(4000);
    expect(again.trace.rejected).toContainEqual({ rule: "WELCOME", reason: "already_redeemed_in_window" });
    const r = (await app.inject({ method: "GET", url: `/quotes/${q.quoteId}/replay` })).json();
    expect(r).toMatchObject({ match: true, replayedTotal: 3500 });
  });

  it("a publish landing mid-quote does not change that quote's version", async () => {
    const { app, facts } = setup();
    await app.inject({ method: "POST", url: "/rulesets", payload: V1 });
    let release!: () => void;
    facts.gate = new Promise((r) => (release = r));
    // Quote starts on v1, then blocks reading customer facts...
    const pending = app.inject({ method: "POST", url: "/quotes", payload: { cart: { ...CART, customerId: "c1" } } });
    await new Promise((r) => setTimeout(r, 10));
    // ...v2 is published and swapped in meanwhile...
    facts.gate = null;
    await app.inject({ method: "POST", url: "/rulesets", payload: V2 });
    release();
    const quote = (await pending).json();
    // ...the in-flight quote is still entirely v1.
    expect(quote).toMatchObject({ version: 1, total: 3600 });
    expect(quote.trace.version).toBe(1);
    const r = (await app.inject({ method: "GET", url: `/quotes/${quote.quoteId}/replay` })).json();
    expect(r.match).toBe(true);
  });

  it("rollback publishes the old rules as a new, higher version", async () => {
    const { app } = setup();
    await app.inject({ method: "POST", url: "/rulesets", payload: V1 });
    await app.inject({ method: "POST", url: "/rulesets", payload: V2 });
    const rb = await app.inject({ method: "POST", url: "/rulesets/1/rollback" });
    expect(rb.statusCode).toBe(201);
    expect(rb.json()).toMatchObject({ version: 3, copiedFrom: 1 });
    const q = (await app.inject({ method: "POST", url: "/quotes", payload: { cart: CART } })).json();
    expect(q).toMatchObject({ version: 3, total: 3600 });
    const active = (await app.inject({ method: "GET", url: "/rulesets/active" })).json();
    expect(active).toMatchObject({ version: 3, replicaVersion: 3 });
  });

  it("stores parsed rules (defaults filled) so later default changes cannot alter a version", async () => {
    const { app } = setup();
    await app.inject({ method: "POST", url: "/rulesets", payload: V1 });
    const stored = (await app.inject({ method: "GET", url: "/rulesets/1" })).json();
    expect(stored.rules[0]).toMatchObject({ priority: 0, stackable: false });
  });
});

describe("errors", () => {
  it("503 before anything is published", async () => {
    const { app } = setup();
    const res = await app.inject({ method: "POST", url: "/quotes", payload: { cart: CART } });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe("no_published_rule_set");
  });

  it("503 (not a wrong price) when customer facts cannot be read", async () => {
    const { app, facts } = setup();
    await app.inject({ method: "POST", url: "/rulesets", payload: V1 });
    facts.fail = true;
    const res = await app.inject({ method: "POST", url: "/quotes", payload: { cart: { ...CART, customerId: "c1" } } });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe("customer_facts_unavailable");
  });

  it("422 on an invalid rule set; nothing is published", async () => {
    const { app, ruleSets } = setup();
    const res = await app.inject({ method: "POST", url: "/rulesets", payload: [{ id: "A", type: "nope" }] });
    expect(res.statusCode).toBe(422);
    expect(ruleSets.pointer).toBeNull();
  });

  it("404 for unknown quote / version", async () => {
    const { app } = setup();
    expect((await app.inject({ method: "GET", url: "/quotes/00000000-0000-0000-0000-000000000000/replay" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/rulesets/7" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/rulesets/abc" })).statusCode).toBe(404);
  });
});

describe("SnapshotStore", () => {
  it("never moves backwards when a stale pointer arrives late", async () => {
    const repo = new MemoryRuleSetRepo();
    const store = new SnapshotStore(repo);
    await repo.publish(V1 as never);
    await repo.publish(V2 as never);
    await store.refresh();
    expect(store.current()?.version).toBe(2);
    repo.activeOverride = () => ({ version: 1, publishedAt: "x" }); // a slow poll that read v1
    await store.refresh();
    expect(store.current()?.version).toBe(2);
  });

  it("concurrent replays of one old version share one compile", async () => {
    const repo = new MemoryRuleSetRepo();
    let gets = 0;
    const get = repo.get.bind(repo);
    repo.get = async (v) => (gets++, get(v));
    const store = new SnapshotStore(repo);
    await repo.publish(V1 as never);
    const [a, b] = await Promise.all([store.forVersion(1), store.forVersion(1)]);
    expect(a).toBe(b);
    expect(gets).toBe(1);
  });
});

describe("diffPaths", () => {
  it("names the differing paths", () => {
    expect(diffPaths({ a: 1, b: [1, 2] }, { a: 1, b: [1, 3] })).toEqual(["$.b[1]"]);
    expect(diffPaths({ a: 1 }, { a: 1, c: 2 })).toEqual(["$.c"]);
  });
});
