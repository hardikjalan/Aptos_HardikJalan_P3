import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bruteForceSaving } from "../harness/brute-force.js";
import { generateCarts, generateRules } from "../harness/generate.js";
import type { Cart } from "../src/domain/cart.js";
import { parseRuleSet } from "../src/domain/rules.js";
import { compileRuleSet } from "../src/engine/compile.js";
import type { PricingContext } from "../src/engine/context.js";
import { priceCart, type PriceResult } from "../src/engine/price.js";

const CTX: PricingContext = { pricedAt: "2026-08-03T10:00:00Z" };
/** Everything except the search statistics (node counts differ by design). */
const answer = (q: PriceResult) => JSON.stringify({ ...q, trace: { ...q.trace, search: null } });

// Carts that fall apart into several independent components: 8 SKUs in 4 categories, rules
// that mostly target one or two SKUs, three exclusivity groups, and order-level rules that
// couple everything through thresholds and groups.
const skus = Array.from({ length: 8 }, (_, i) => ({ sku: `s${i}`, category: `C${i % 4}` }));
const target = fc.oneof(
  { weight: 3, arbitrary: fc.record({ skus: fc.subarray(skus.map((s) => s.sku), { minLength: 1, maxLength: 2 }) }) },
  { weight: 1, arbitrary: fc.record({ categories: fc.subarray(["C0", "C1", "C2", "C3"], { minLength: 1, maxLength: 1 }) }) },
);
const discount = fc.oneof(
  fc.record({ kind: fc.constant("percent"), bps: fc.integer({ min: 500, max: 5000 }) }),
  fc.record({ kind: fc.constant("fixed"), amount: fc.integer({ min: 50, max: 1500 }) }),
);
const group = fc.option(fc.constantFrom("g1", "g2", "g3"), { nil: undefined, freq: 2 });
const unitRule = fc.oneof(
  fc.record({ type: fc.constant("item_discount"), target, discount, exclusivityGroup: group, stackable: fc.boolean(), priority: fc.integer({ min: 0, max: 2 }) }),
  fc.record({ type: fc.constant("buy_x_get_y"), buy: fc.record({ target, qty: fc.integer({ min: 1, max: 2 }) }), get: fc.record({ target, qty: fc.constant(1) }), exclusivityGroup: group }),
  fc.record({ type: fc.constant("bundle"), items: fc.tuple(fc.record({ target, qty: fc.constant(1) }), fc.record({ target, qty: fc.integer({ min: 1, max: 2 }) })).map((t) => [...t]), price: fc.integer({ min: 100, max: 4000 }), exclusivityGroup: group }),
);
const orderRule = fc.record({ type: fc.constant("order_threshold"), minSubtotal: fc.integer({ min: 0, max: 12_000 }), discount, exclusivityGroup: group, stackable: fc.boolean() });
const cartArb = fc.array(fc.record({ s: fc.constantFrom(...skus), price: fc.integer({ min: 100, max: 3000 }), qty: fc.integer({ min: 1, max: 2 }) }), { minLength: 2, maxLength: 6 });

function build(raw: Record<string, unknown>[]) {
  const parsed = parseRuleSet(raw.map((r, i) => Object.fromEntries(Object.entries({ id: `R${i}`, ...r }).filter(([, v]) => v !== undefined))));
  return parsed.ok ? compileRuleSet(parsed.value) : null;
}
const cartOf = (lines: { s: { sku: string; category: string }; price: number; qty: number }[]): Cart => ({
  lines: lines.map((l, i) => ({ lineId: `L${i}`, sku: l.s.sku, category: l.s.category, unitPrice: l.price, qty: l.qty })),
});

describe("component split", () => {
  it("unit-level rules only: identical answer (picks, tie-breaks, lines, trace) to one search over the whole cart, and optimal", () => {
    fc.assert(
      fc.property(fc.array(unitRule, { minLength: 2, maxLength: 7 }), cartArb, (raw, lines) => {
        const rs = build(raw);
        fc.pre(rs !== null);
        const cart = cartOf(lines);
        const split = priceCart(rs!, cart, CTX, { split: "always" });
        const whole = priceCart(rs!, cart, CTX, { split: "never" });
        expect(split.trace.search.truncated).toBe(false);
        expect(answer(split)).toBe(answer(whole));
        expect(split.totalDiscount).toBe(bruteForceSaving(rs!, cart, CTX));
      }),
      { numRuns: Number(process.env.SPLIT_RUNS ?? 300) },
    );
  });

  it("with order-level rules (thresholds, groups shared with unit deals): still the true optimum", () => {
    fc.assert(
      fc.property(fc.array(unitRule, { minLength: 2, maxLength: 6 }), fc.array(orderRule, { minLength: 1, maxLength: 3 }), cartArb, (u, o, lines) => {
        const rs = build([...u, ...o]);
        fc.pre(rs !== null);
        const cart = cartOf(lines);
        const q = priceCart(rs!, cart, CTX, { split: "always" });
        expect(q.trace.search.truncated).toBe(false);
        expect(q.totalDiscount).toBe(bruteForceSaving(rs!, cart, CTX));
        expect(q.total).toBe(priceCart(rs!, cart, CTX, { split: "never" }).total);
        expect(q.lines.reduce((s, l) => s + l.net, 0)).toBe(q.total);
        // deterministic
        expect(answer(priceCart(rs!, cart, CTX, { split: "always" }))).toBe(answer(q));
      }),
      { numRuns: Number(process.env.SPLIT_RUNS ?? 300) },
    );
  });

  it("on the realistic 500-rule generator, 30-line carts finish within budget and never price above the unsplit search", () => {
    const parsed = parseRuleSet(generateRules(1, 500, { profile: "realistic" }));
    if (!parsed.ok) throw new Error(parsed.errors.join());
    const rs = compileRuleSet(parsed.value, 1);
    for (const cart of generateCarts(1, 15, { profile: "realistic" })) {
      const q = priceCart(rs, cart, CTX);
      expect(q.trace.search.truncated).toBe(false);
      expect(q.total).toBeLessThanOrEqual(priceCart(rs, cart, CTX, { split: "never" }).total);
    }
  });
});
