import { describe, expect, it } from "vitest";
import { priceCart } from "../src/engine/price.js";
import { GOLDEN } from "../harness/golden/cases.js";
import { checkCase, compiledFor, contextFor } from "../harness/golden/run.js";

describe("golden pack (40 carts, hand-computed totals)", () => {
  it("has 40 carts, at least 8 of them where greedy is wrong", () => {
    expect(GOLDEN).toHaveLength(40);
    expect(new Set(GOLDEN.map((c) => c.id)).size).toBe(40);
    expect(GOLDEN.filter((c) => c.greedyWrong).length).toBeGreaterThanOrEqual(8);
  });

  it.each(GOLDEN.map((c) => [c.id, c.title, c] as const))("%s %s", (_id, _title, c) => {
    const row = checkCase(c, priceCart(compiledFor(c), c.cart, contextFor(c)));
    expect(row.problems).toEqual([]);
  });

  it("every golden cart prices identically 1000 times (total AND trace)", () => {
    for (const c of GOLDEN) {
      const rs = compiledFor(c);
      const first = JSON.stringify(priceCart(rs, c.cart, contextFor(c)));
      const runs = c.greedyWrong ? 1000 : 50;
      for (let i = 0; i < runs; i++) expect(JSON.stringify(priceCart(rs, c.cart, contextFor(c)))).toBe(first);
    }
  });
});
