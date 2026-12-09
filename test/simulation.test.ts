import { describe, expect, it } from "vitest";
import { generateCarts, generateRules } from "../harness/generate.js";
import { buildApp } from "../src/app.js";
import { parseRuleSet } from "../src/domain/rules.js";
import { compileRuleSet } from "../src/engine/compile.js";
import { priceCart } from "../src/engine/price.js";
import { QuoteService } from "../src/quotes/service.js";
import { SnapshotStore } from "../src/rulesets/snapshot-store.js";
import { simulate, type SimulationSample } from "../src/simulation/simulate.js";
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

const SHIRT10 = { id: "SHIRT10", type: "item_discount", target: { categories: ["shirts"] }, discount: { kind: "percent", bps: 1000 } };
const SHIRT40 = { id: "SHIRT40", type: "item_discount", target: { categories: ["shirts"] }, discount: { kind: "percent", bps: 4000 } };
const SHIRTS = { lines: [{ lineId: "1", sku: "shirt", category: "shirts", unitPrice: 2000, qty: 2 }] };
const PANTS = { lines: [{ lineId: "1", sku: "jeans", category: "pants", unitPrice: 3000, qty: 1 }] };

async function seed(app: ReturnType<typeof setup>["app"], rules: unknown[], carts: unknown[]) {
  expect((await app.inject({ method: "POST", url: "/rulesets", payload: rules })).statusCode).toBe(201);
  for (const cart of carts) expect((await app.inject({ method: "POST", url: "/quotes", payload: { cart } })).statusCode).toBe(201);
}

describe("POST /rulesets/simulate", () => {
  it("reports the exact money change, per cart and per rule, and stores nothing", async () => {
    const { app, quoteRepo, ruleSets } = setup();
    await seed(app, [SHIRT10], [SHIRTS, PANTS, SHIRTS]);
    const stored = quoteRepo.rows.size;

    const res = await app.inject({ method: "POST", url: "/rulesets/simulate", payload: { rules: [SHIRT40] } });
    expect(res.statusCode).toBe(200);
    const r = res.json();
    // Two shirt carts: 10% of 4000 = 400 each → 40% = 1600 each.
    expect(r.sample).toEqual({ quotes: 3, versions: { "1": 3 } });
    expect(r.baseline).toEqual({ kind: "active", version: 1 });
    expect(r.money).toMatchObject({ baselineDiscount: 800, draftDiscount: 3200, deltaDiscount: 2400, deltaPct: 300 });
    expect(r.money.draftRevenue - r.money.baselineRevenue).toBe(-2400);
    expect(r.carts).toEqual({ cheaper: 2, dearer: 0, unchanged: 1 });
    expect(r.rules).toEqual([
      { rule: "SHIRT40", before: { carts: 0, saving: 0 }, after: { carts: 2, saving: 3200 }, deltaSaving: 3200 },
      { rule: "SHIRT10", before: { carts: 2, saving: 800 }, after: { carts: 0, saving: 0 }, deltaSaving: -800 },
    ]);
    expect(r.biggestChanges).toHaveLength(2);
    expect(r.biggestChanges[0]).toMatchObject({ before: 3600, after: 2400, delta: -1200 });
    expect(r.warnings).toContain("the draft gives away 300% more discount on these carts");
    expect(r.summary).toBe(
      "3 past carts re-priced under the draft: 2 cheaper, 0 dearer, 1 unchanged. Discount given away goes from 8.00 to 32.00 (+300%). Amounts in the report are in minor units (cents).",
    );

    // A simulation is read-only: no new quotes, no new version.
    expect(quoteRepo.rows.size).toBe(stored);
    expect((await ruleSets.active())!.version).toBe(1);
  });

  it("flags draft rules no sampled cart would use", async () => {
    const { app } = setup();
    await seed(app, [SHIRT10], [SHIRTS]);
    const typo = { ...SHIRT40, id: "SHRT40", target: { categories: ["shrits"] } };
    const r = (await app.inject({ method: "POST", url: "/rulesets/simulate", payload: { rules: [SHIRT10, typo] } })).json();
    expect(r.unusedDraftRules).toEqual(["SHRT40"]);
    expect(r.warnings).toContainEqual(expect.stringMatching(/^rule SHRT40 would not apply to any of the \d+ sampled carts \(check its SKUs/));
    expect(r.money.deltaDiscount).toBe(0);
  });

  it("'active' baseline isolates the rule change; 'recorded' compares with what customers were quoted", async () => {
    const { app } = setup();
    await seed(app, [SHIRT10], [SHIRTS]); // quoted on v1: 3600
    await app.inject({ method: "POST", url: "/rulesets", payload: [SHIRT40] }); // v2 now active

    const active = (await app.inject({ method: "POST", url: "/rulesets/simulate", payload: { rules: [SHIRT40] } })).json();
    expect(active.baseline).toEqual({ kind: "active", version: 2 });
    expect(active.money.deltaDiscount).toBe(0); // draft = what is live → no change

    const recorded = (await app.inject({ method: "POST", url: "/rulesets/simulate", payload: { rules: [SHIRT40], baseline: "recorded" } })).json();
    expect(recorded.baseline).toEqual({ kind: "recorded", version: null });
    expect(recorded.money.deltaDiscount).toBe(1200);
  });

  it("re-prices with each quote's stored customer facts, not today's", async () => {
    const { app, facts } = setup();
    const ONCE = { ...SHIRT40, id: "ONCE", conditions: { oncePerDays: 30 } };
    facts.facts.set("c1", { visitsThisMonth: 0, claimedRuleIds: ["ONCE"] }); // already used it when quoted
    await seed(app, [SHIRT10], [{ ...SHIRTS, customerId: "c1" }]);
    facts.facts.set("c1", { visitsThisMonth: 0, claimedRuleIds: [] }); // claim since released

    const r = (await app.inject({ method: "POST", url: "/rulesets/simulate", payload: { rules: [ONCE] } })).json();
    expect(r.unusedDraftRules).toEqual(["ONCE"]);
    expect(r.carts).toEqual({ cheaper: 0, dearer: 1, unchanged: 0 });
  });

  it("samples only the most recent N quotes", async () => {
    const { app } = setup();
    await seed(app, [SHIRT10], [SHIRTS, SHIRTS, PANTS]);
    const r = (await app.inject({ method: "POST", url: "/rulesets/simulate", payload: { rules: [SHIRT40], sample: 1 } })).json();
    expect(r.sample.quotes).toBe(1);
    expect(r.carts).toEqual({ cheaper: 0, dearer: 0, unchanged: 1 }); // the newest was the pants cart
  });

  it("works with no quotes yet and nothing published (warns instead of failing)", async () => {
    const { app } = setup();
    const r = (await app.inject({ method: "POST", url: "/rulesets/simulate", payload: { rules: [SHIRT10] } })).json();
    expect(r.sample.quotes).toBe(0);
    expect(r.baseline.kind).toBe("recorded");
    expect(r.warnings[0]).toMatch(/no stored quotes/);
  });

  it("422 on an invalid draft or sample size", async () => {
    const { app } = setup();
    const bad = await app.inject({ method: "POST", url: "/rulesets/simulate", payload: { rules: [{ id: "X", type: "nope" }] } });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().valid).toBe(false);
    const big = await app.inject({ method: "POST", url: "/rulesets/simulate", payload: { rules: [SHIRT10], sample: 5000 } });
    expect(big.statusCode).toBe(422);
  });
});

describe("simulate() on generated data", () => {
  const parsed = parseRuleSet(generateRules(4, 40, { conditions: true, profile: "harsh" }));
  if (!parsed.ok) throw new Error(parsed.errors.join());
  const rules = parsed.value;
  const live = compileRuleSet(rules, 7);
  const samples: SimulationSample[] = generateCarts(4, 30, { lines: 8, customers: 20, profile: "harsh" }).map((cart, i) => {
    const context = { pricedAt: NOW.toISOString(), customer: cart.customerId ? { id: cart.customerId, visitsThisMonth: i % 4, claimedRuleIds: [] } : undefined };
    return { id: `q${String(i).padStart(3, "0")}`, version: 7, cart, context, result: priceCart(live, cart, context) };
  });

  it("the live rules as a draft change nothing, against either baseline", async () => {
    for (const baseline of [{ kind: "active", version: 7, compiled: live } as const, { kind: "recorded" } as const]) {
      const r = await simulate(samples, { draft: compileRuleSet(rules), draftRuleIds: rules.map((x) => x.id), baseline, engineBudgetMs: 1e9 });
      expect(r.money.deltaDiscount).toBe(0);
      expect(r.carts).toEqual({ cheaper: 0, dearer: 0, unchanged: 30 });
      expect(r.rules.every((x) => x.deltaSaving === 0)).toBe(true);
    }
  });

  it("dropping rules never lowers a total (the engine picks the best, so fewer options can only cost more)", async () => {
    const fewer = rules.filter((_, i) => i % 3 !== 0);
    const r = await simulate(samples, {
      draft: compileRuleSet(fewer),
      draftRuleIds: fewer.map((x) => x.id),
      baseline: { kind: "active", version: 7, compiled: live },
      engineBudgetMs: 1e9,
    });
    // Only valid when no search was cut short; 40 rules on 8-line carts stays well within budget.
    expect(r.performance.truncated).toBe(0);
    expect(r.carts.cheaper).toBe(0);
    expect(r.money.deltaDiscount).toBeLessThanOrEqual(0);
    expect(r.money.draftRevenue - r.money.baselineRevenue).toBe(-r.money.deltaDiscount);
  });

  it("warns when the draft's engine time is over budget", async () => {
    const r = await simulate(samples.slice(0, 3), { draft: live, draftRuleIds: [], baseline: { kind: "recorded" }, engineBudgetMs: -1 });
    expect(r.warnings.some((w) => w.includes("over the -1 ms budget"))).toBe(true);
    expect(r.performance.slowest).toHaveLength(3);
  });
});
