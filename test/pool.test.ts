import { afterAll, describe, expect, it } from "vitest";
import { generateCarts, generateRules } from "../harness/generate.js";
import { GOLDEN } from "../harness/golden/cases.js";
import { contextFor } from "../harness/golden/run.js";
import { parseRuleSet, type Rule } from "../src/domain/rules.js";
import { compileRuleSet } from "../src/engine/compile.js";
import { EnginePool } from "../src/engine/pool.js";
import { priceCart } from "../src/engine/price.js";

// Each golden case becomes its own "version", so workers must keep many versions apart.
const versions = new Map<number, Rule[]>(
  GOLDEN.map((c, i) => {
    const p = parseRuleSet(c.rules);
    if (!p.ok) throw new Error(p.errors.join());
    return [i + 1, p.value];
  }),
);
let fetched = 0;
const pool = new EnginePool(2, async (v) => (fetched++, versions.get(v)!));
afterAll(() => pool.close());

describe("EnginePool (worker threads)", () => {
  it("gives byte-identical results to in-process pricing, across 40 versions, twice", async () => {
    const jobs = [...GOLDEN, ...GOLDEN].map((c, n) => {
      const v = (n % GOLDEN.length) + 1;
      return pool.price(v, c.cart, contextFor(c)).then((r) => [v, c, r] as const);
    });
    for (const [v, c, r] of await Promise.all(jobs)) {
      const local = priceCart(compileRuleSet(versions.get(v)!, v), c.cart, contextFor(c));
      expect(JSON.stringify(r)).toBe(JSON.stringify(local));
      expect(r.version).toBe(v);
    }
    // Rules are fetched only when a worker meets a version it does not hold (≤ 4 cached each).
    expect(fetched).toBeLessThanOrEqual(2 * 2 * GOLDEN.length);
  });

  it("a crashed worker fails only its in-flight calls; the pool replaces it and carries on", async () => {
    // A deliberately heavy job (harsh stress profile: one giant component) so the call is
    // still running when the worker dies.
    const heavy = parseRuleSet(generateRules(9, 500, { profile: "harsh" }));
    if (!heavy.ok) throw new Error(heavy.errors.join());
    const cart = generateCarts(9, 1, { profile: "harsh" })[0]!;
    const ctx = { pricedAt: "2026-01-01T00:00:00Z" };
    const crashy = new EnginePool(1, async () => heavy.value);
    try {
      const first = await crashy.price(1, cart, ctx); // warms the worker (rules compiled)
      const inflight = crashy.price(1, cart, ctx);
      // Kill the only worker under the call (stands in for an OOM or a native crash).
      await (crashy as unknown as { slots: { worker: { terminate(): Promise<number> } }[] }).slots[0]!.worker.terminate();
      await expect(inflight).rejects.toThrow(/exited/);
      // The replacement knows no versions; the pool re-sends the rules and prices normally.
      const again = await crashy.price(1, cart, ctx);
      expect(JSON.stringify(again)).toBe(JSON.stringify(first));
    } finally {
      await crashy.close();
    }
  });
});
