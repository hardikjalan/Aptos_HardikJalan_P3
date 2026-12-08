import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseRuleSet } from "../src/domain/rules.js";
import { compileRuleSet } from "../src/engine/compile.js";
import { makeOrderSaver, selectOrderRules } from "../src/engine/search.js";

// The search's hot path computes order savings with a closed form; it must equal the
// pick-building reference for every rule mix, base, threshold and taken-group pattern.
const orderRule = fc.record({
  minSubtotal: fc.integer({ min: 0, max: 20_000 }),
  pct: fc.boolean(),
  bps: fc.integer({ min: 1, max: 10_000 }),
  amount: fc.integer({ min: 1, max: 15_000 }),
  stackable: fc.boolean(),
  group: fc.option(fc.constantFrom("g1", "g2", "g3"), { nil: undefined }),
  priority: fc.integer({ min: 0, max: 3 }),
});

describe("makeOrderSaver", () => {
  it("equals selectOrderRules(...).saving", () => {
    fc.assert(
      fc.property(
        fc.array(orderRule, { maxLength: 12 }),
        fc.integer({ min: -100, max: 30_000 }),
        fc.integer({ min: 0, max: 30_000 }),
        fc.subarray(["g1", "g2", "g3"]),
        (rs, base, extra, taken) => {
          const parsed = parseRuleSet(
            rs.map((r, i) => ({
              id: `O${i}`,
              type: "order_threshold",
              minSubtotal: r.minSubtotal,
              discount: r.pct ? { kind: "percent", bps: r.bps } : { kind: "fixed", amount: r.amount },
              stackable: r.stackable,
              priority: r.priority,
              ...(r.group ? { exclusivityGroup: r.group } : {}),
            })),
          );
          if (!parsed.ok) throw new Error(parsed.errors.join());
          const rules = compileRuleSet(parsed.value).orderRules;
          const groupTaken = (r: { group?: string }) => !!r.group && taken.includes(r.group);
          const saver = makeOrderSaver(rules);
          // Both the exact form (leaf) and the split form used by the bound.
          expect(saver(base, groupTaken)).toBe(selectOrderRules(rules, base, groupTaken).saving);
          const amountBase = base - extra;
          expect(saver(base, groupTaken, amountBase)).toBe(selectOrderRules(rules, base, groupTaken, amountBase).saving);
        },
      ),
      { numRuns: 2000 },
    );
  });
});
