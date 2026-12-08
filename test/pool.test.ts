import { afterAll, describe, expect, it } from "vitest";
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
});
