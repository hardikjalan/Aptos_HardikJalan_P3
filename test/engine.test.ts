import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { expandUnits, type Cart } from "../src/domain/cart.js";
import { parseRuleSet, type Rule } from "../src/domain/rules.js";
import { buildClasses, generateCandidates, type Candidate } from "../src/engine/candidates.js";
import { compileRuleSet, relevantRules, type CompiledRule } from "../src/engine/compile.js";
import type { PricingContext } from "../src/engine/context.js";
import { priceCart } from "../src/engine/price.js";
import { assignUnits, selectOrderRules, stackableSavings, type Pick } from "../src/engine/search.js";

const CTX: PricingContext = { pricedAt: "2026-08-03T10:00:00Z" };

function rules(input: unknown[]): Rule[] {
  const r = parseRuleSet(input);
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.value;
}
const line = (lineId: string, sku: string, category: string, unitPrice: number, qty = 1) => ({ lineId, sku, category, unitPrice, qty });
const price = (rs: unknown[], cart: Cart, ctx: PricingContext = CTX) => priceCart(compileRuleSet(rules(rs), 12), cart, ctx);

describe("spec worked examples", () => {
  const shirtsAndCap: Cart = { lines: [line("1", "shirt", "shirts", 2000, 2), line("2", "cap", "hats", 1000)] };
  const X = { id: "X", type: "buy_x_get_y", buy: { target: { categories: ["shirts"] }, qty: 2 }, get: { target: { skus: ["cap"] }, qty: 1 } };
  const Y = { id: "Y", type: "item_discount", target: { categories: ["shirts"] }, discount: { kind: "percent", bps: 4000 } };

  it("greedy is wrong: 40% off both shirts (3400) beats buy-2-get-cap (4000)", () => {
    const q = price([X, Y], shirtsAndCap);
    expect(q.subtotal).toBe(5000);
    expect(q.total).toBe(3400);
    expect(q.trace.applied).toEqual([{ rule: "Y", type: "item_discount", units: ["shirt#1", "shirt#2"], saving: 1600, times: 2 }]);
    expect(q.trace.rejected).toEqual([{ rule: "X", reason: "worse_total" }]);
    expect(q.trace.version).toBe(12);
  });

  it("exclusivity group: only the cheaper of P (10%) and Q (15%) applies; the other is traced", () => {
    const cart: Cart = { lines: [line("1", "pizza", "food", 2000)] };
    const P = { id: "P", type: "item_discount", target: { categories: ["food"] }, discount: { kind: "percent", bps: 1000 }, exclusivityGroup: "g" };
    const Q = { ...P, id: "Q", discount: { kind: "percent", bps: 1500 } };
    const q = price([P, Q], cart);
    expect(q.total).toBe(1700);
    expect(q.trace.applied.map((a) => a.rule)).toEqual(["Q"]);
    expect(q.trace.rejected).toEqual([{ rule: "P", reason: "exclusive_with", with: "Q" }]);
  });

  it("tie-break: equal totals → higher priority wins, then lower id; 1000 runs give identical results", () => {
    const cart: Cart = { lines: [line("1", "tea", "drinks", 1000)] };
    const A = { id: "A", type: "item_discount", target: { skus: ["tea"] }, discount: { kind: "fixed", amount: 200 } };
    const B = { ...A, id: "B" };
    const C = { ...A, id: "C", priority: 3 };
    expect(price([A, B], cart).trace.applied[0]!.rule).toBe("A");
    expect(price([A, B, C], cart).trace.applied[0]!.rule).toBe("C");

    const compiled = compileRuleSet(rules([B, C, A]), 1);
    const first = JSON.stringify(priceCart(compiled, cart, CTX));
    for (let i = 0; i < 1000; i++) expect(JSON.stringify(priceCart(compiled, cart, CTX))).toBe(first);
  });

  it("exact spread: 1000 order discount over three 1000 lines → 333/333/334", () => {
    const cart: Cart = { lines: [line("a", "x", "c", 1000), line("b", "y", "c", 1000), line("c", "z", "c", 1000)] };
    const q = price([{ id: "O", type: "order_threshold", minSubtotal: 0, discount: { kind: "fixed", amount: 1000 } }], cart);
    expect(q.lines.map((l) => l.orderDiscountShare)).toEqual([333, 333, 334]);
    expect(q.total).toBe(2000);
  });
});

describe("rule semantics", () => {
  it("skips a small item discount that would drop the order below a big threshold", () => {
    const cart: Cart = { lines: [line("1", "a", "c", 4000), line("2", "b", "c", 1000)] };
    const item = { id: "I", type: "item_discount", target: { skus: ["b"] }, discount: { kind: "percent", bps: 1000 } };
    const order = { id: "O", type: "order_threshold", minSubtotal: 5000, discount: { kind: "fixed", amount: 1000 } };
    const q = price([item, order], cart);
    expect(q.total).toBe(4000); // greedy would take I (−100) and lose O: 4900
    expect(q.trace.applied.map((a) => a.rule)).toEqual(["O"]);
    expect(q.trace.rejected).toEqual([{ rule: "I", reason: "worse_total" }]);
  });

  it("traces why an order threshold failed", () => {
    const cart: Cart = { lines: [line("1", "a", "c", 3000)] };
    const big = { id: "BIG", type: "order_threshold", minSubtotal: 5000, discount: { kind: "fixed", amount: 500 } };
    expect(price([big], cart).trace.rejected).toEqual([{ rule: "BIG", reason: "below_threshold" }]);
    const item = { id: "I", type: "item_discount", target: { skus: ["a"] }, discount: { kind: "percent", bps: 5000 } };
    const edge = { ...big, minSubtotal: 2000, discount: { kind: "fixed", amount: 100 } };
    expect(price([item, edge], cart).trace.rejected).toEqual([{ rule: "BIG", reason: "below_threshold_after_discounts" }]);
  });

  it("buy 2 get 1 in one category: the cheapest of the three is free", () => {
    const cart: Cart = { lines: [line("1", "s1", "shirts", 3000), line("2", "s2", "shirts", 2000), line("3", "s3", "shirts", 1000)] };
    const r = { id: "B2G1", type: "buy_x_get_y", buy: { target: { categories: ["shirts"] }, qty: 2 }, get: { target: { categories: ["shirts"] }, qty: 1 } };
    const q = price([r], cart);
    expect(q.total).toBe(5000);
    expect(q.lines.find((l) => l.lineId === "3")!.unitDiscount).toBe(1000);
  });

  it("bundle vs a better single-item discount on the same unit", () => {
    const cart: Cart = { lines: [line("1", "burger", "food", 500), line("2", "cola", "drinks", 300)] };
    const meal = { id: "MEAL", type: "bundle", items: [{ target: { skus: ["burger"] }, qty: 1 }, { target: { categories: ["drinks"] }, qty: 1 }], price: 700 };
    expect(price([meal], cart).total).toBe(700);
    const halfDrinks = { id: "HALF", type: "item_discount", target: { categories: ["drinks"] }, discount: { kind: "percent", bps: 5000 } };
    const q = price([meal, halfDrinks], cart);
    expect(q.total).toBe(650);
    expect(q.trace.rejected).toEqual([{ rule: "MEAL", reason: "worse_total" }]);
  });

  it("bundle saving is spread over its units exactly", () => {
    const cart: Cart = { lines: [line("1", "a", "c", 333), line("2", "b", "c", 667)] };
    const q = price([{ id: "BN", type: "bundle", items: [{ target: { skus: ["a"] }, qty: 1 }, { target: { skus: ["b"] }, qty: 1 }], price: 900 }], cart);
    expect(q.lines.map((l) => l.unitDiscount)).toEqual([33, 67]);
  });

  it("a stackable discount applies on top, on the already-discounted price", () => {
    const cart: Cart = { lines: [line("1", "shirt", "shirts", 2000)] };
    const base = { id: "B", type: "item_discount", target: { skus: ["shirt"] }, discount: { kind: "percent", bps: 4000 } };
    const extra = { id: "S", type: "item_discount", target: { skus: ["shirt"] }, discount: { kind: "percent", bps: 1000 }, stackable: true };
    const q = price([base, extra], cart);
    expect(q.total).toBe(1080); // 2000 → 1200 → −120
    expect(q.trace.applied.map((a) => [a.rule, a.saving])).toEqual([["B", 800], ["S", 120]]);
  });

  it("one unit is used by at most one non-stackable promotion", () => {
    const cart: Cart = { lines: [line("1", "shirt", "shirts", 2000)] };
    const a = { id: "A", type: "item_discount", target: { skus: ["shirt"] }, discount: { kind: "percent", bps: 3000 } };
    const b = { id: "B", type: "item_discount", target: { skus: ["shirt"] }, discount: { kind: "percent", bps: 2000 } };
    expect(price([a, b], cart).total).toBe(1400);
  });
});

describe("conditions", () => {
  const cart: Cart = { customerId: "c1", lines: [line("1", "latte", "coffee", 500)] };
  const third = { id: "V3", type: "item_discount", target: { categories: ["coffee"] }, discount: { kind: "percent", bps: 2000 }, conditions: { nthVisitInMonth: 3 } };
  const once = { id: "W", type: "item_discount", target: { categories: ["coffee"] }, discount: { kind: "fixed", amount: 100 }, conditions: { oncePerDays: 30 } };

  it("Nth visit applies only on that visit", () => {
    expect(price([third], cart, { ...CTX, customer: { id: "c1", visitsThisMonth: 2, claimedRuleIds: [] } }).total).toBe(400);
    expect(price([third], cart, { ...CTX, customer: { id: "c1", visitsThisMonth: 3, claimedRuleIds: [] } }).trace.rejected).toEqual([{ rule: "V3", reason: "not_nth_visit" }]);
    expect(price([third], cart).trace.rejected).toEqual([{ rule: "V3", reason: "customer_required" }]);
  });

  it("once-per-30-days rule is rejected while the customer holds a claim", () => {
    expect(price([once], cart, { ...CTX, customer: { id: "c1", visitsThisMonth: 0, claimedRuleIds: ["W"] } }).trace.rejected).toEqual([
      { rule: "W", reason: "already_redeemed_in_window" },
    ]);
  });

  it("validity window and branch filter", () => {
    const windowed = { ...once, id: "T", conditions: { validFrom: "2026-09-01T00:00:00Z" } };
    expect(price([windowed], cart).trace.rejected).toEqual([{ rule: "T", reason: "outside_validity" }]);
    const branch = { ...once, id: "BR", conditions: { branches: ["b4"] } };
    expect(price([branch], { ...cart, branchId: "b9" }, { ...CTX, branchId: "b9" }).trace.rejected).toEqual([{ rule: "BR", reason: "branch_not_eligible" }]);
  });
});

describe("index", () => {
  it("only rules touching the cart's SKUs/categories (plus order rules) are considered", () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ id: `R${i}`, type: "item_discount", target: { skus: [`sku${i}`] }, discount: { kind: "fixed", amount: 1 } }));
    const rs = compileRuleSet(rules([...many, { id: "ORD", type: "order_threshold", minSubtotal: 0, discount: { kind: "fixed", amount: 1 } }]));
    const units = expandUnits({ lines: [line("1", "sku7", "c", 100), line("2", "sku42", "c", 100)] });
    expect(relevantRules(rs, units).map((r) => r.id).sort()).toEqual(["ORD", "R42", "R7"]);
  });
});

// ---------------------------------------------------------------------------
// The search must equal EXHAUSTIVE enumeration. Brute force below tries every
// multiplicity of every candidate, every subset of stackables, then the exact order
// choice — no bounds, no pruning. Random small instances, compared on total saving.
// ---------------------------------------------------------------------------
function bruteForceSaving(compiledRules: CompiledRule[], cart: Cart): number {
  const units = expandUnits(cart);
  const classes = buildClasses(units);
  const subtotal = units.reduce((s, u) => s + u.price, 0);
  const cands: Candidate[] = [];
  const stack: CompiledRule[] = [];
  const order: CompiledRule[] = [];
  for (const r of compiledRules) {
    if (r.def.kind === "order_threshold") order.push(r);
    else if (r.stackable) stack.push(r);
    else cands.push(...generateCandidates(r, classes, 1_000_000).candidates);
  }
  const avail = classes.map((c) => c.units.length);
  const owner = new Map<string, string>();
  const taken = (r: CompiledRule) => !!r.group && owner.has(r.group) && owner.get(r.group) !== r.id;
  let best = 0;
  const picks: Pick[] = [];
  const rec = (i: number, saving: number) => {
    if (i === cands.length) {
      const perUnit = assignUnits(units, classes, cands, picks).perUnit;
      const subsets = 1 << stack.length;
      for (let mask = 0; mask < subsets; mask++) {
        const pu = [...perUnit];
        let s = 0;
        const added: string[] = [];
        let ok = true;
        stack.forEach((r, j) => {
          if (!(mask & (1 << j))) return;
          if (taken(r) || (r.group && added.some((g) => g === r.group))) ok = false;
          for (const [u, v] of stackableSavings(r, units, pu)) {
            pu[u.index]! += v;
            s += v;
          }
          if (r.group) added.push(r.group);
        });
        if (!ok) continue;
        const groupsNow = new Set([...owner.keys(), ...added]);
        const o = selectOrderRules(order, subtotal - saving - s, (r) => !!r.group && groupsNow.has(r.group));
        best = Math.max(best, saving + s + o.saving);
      }
      return;
    }
    const c = cands[i]!;
    let maxT = taken(c.rule) ? 0 : Math.min(...c.classes.map((cl, k) => Math.floor(avail[cl]! / c.counts[k]!)));
    for (let t = 0; t <= maxT; t++) {
      if (t > 0) {
        c.classes.forEach((cl, k) => (avail[cl]! -= t * c.counts[k]!));
        if (c.rule.group && !owner.has(c.rule.group)) owner.set(c.rule.group, c.rule.id);
        picks.push({ cand: i, times: t });
      }
      const ownedHere = t > 0 && c.rule.group && owner.get(c.rule.group) === c.rule.id && !picks.slice(0, -1).some((p) => cands[p.cand]!.rule.id === c.rule.id);
      rec(i + 1, saving + t * c.saving);
      if (t > 0) {
        picks.pop();
        if (ownedHere) owner.delete(c.rule.group!);
        c.classes.forEach((cl, k) => (avail[cl]! += t * c.counts[k]!));
      }
    }
  };
  rec(0, 0);
  return best;
}

describe("branch-and-bound equals exhaustive search (random adversarial instances)", () => {
  const skus = [
    { sku: "s1", category: "A" },
    { sku: "s2", category: "A" },
    { sku: "s3", category: "B" },
    { sku: "s4", category: "C" },
  ];
  const target = fc.oneof(fc.record({ skus: fc.subarray(skus.map((s) => s.sku), { minLength: 1 }) }), fc.record({ categories: fc.subarray(["A", "B", "C"], { minLength: 1 }) }));
  const discount = fc.oneof(
    fc.record({ kind: fc.constant("percent"), bps: fc.integer({ min: 500, max: 6000 }) }),
    fc.record({ kind: fc.constant("fixed"), amount: fc.integer({ min: 50, max: 1500 }) }),
  );
  const group = fc.option(fc.constantFrom("g1", "g2"), { nil: undefined });
  const ruleArb = fc.oneof(
    fc.record({ type: fc.constant("item_discount"), target, discount, exclusivityGroup: group, stackable: fc.boolean(), priority: fc.integer({ min: 0, max: 2 }) }),
    fc.record({ type: fc.constant("buy_x_get_y"), buy: fc.record({ target, qty: fc.integer({ min: 1, max: 2 }) }), get: fc.record({ target, qty: fc.constant(1) }), exclusivityGroup: group }),
    fc.record({ type: fc.constant("bundle"), items: fc.array(fc.record({ target, qty: fc.integer({ min: 1, max: 2 }) }), { minLength: 1, maxLength: 2 }), price: fc.integer({ min: 100, max: 3000 }), exclusivityGroup: group }),
    fc.record({ type: fc.constant("order_threshold"), minSubtotal: fc.integer({ min: 0, max: 6000 }), discount, exclusivityGroup: group, stackable: fc.boolean() }),
  );
  const cartArb = fc.array(fc.record({ s: fc.constantFrom(...skus), price: fc.integer({ min: 100, max: 3000 }), qty: fc.integer({ min: 1, max: 3 }) }), { minLength: 1, maxLength: 4 });

  it("finds the true optimum, and its totals add up", () => {
    fc.assert(
      fc.property(fc.array(ruleArb, { minLength: 1, maxLength: 5 }), cartArb, (rawRules, rawLines) => {
        const parsed = parseRuleSet(
          rawRules
            .map((r, i) => Object.fromEntries(Object.entries({ id: `R${i}`, ...r }).filter(([, v]) => v !== undefined)))
            .filter((r) => !(r.items && (r.items as Array<{ qty: number }>).reduce((n, it) => n + it.qty, 0) < 2)),
        );
        fc.pre(parsed.ok);
        if (!parsed.ok) return;
        const cart: Cart = { lines: rawLines.map((l, i) => line(`L${i}`, l.s.sku, l.s.category, l.price, l.qty)) };
        const rs = compileRuleSet(parsed.value);
        const q = priceCart(rs, cart, CTX);
        expect(q.trace.search.truncated).toBe(false);
        expect(q.totalDiscount).toBe(bruteForceSaving([...rs.rules], cart));
        // money invariants on every quote
        expect(q.lines.reduce((s, l) => s + l.net, 0)).toBe(q.total);
        expect(q.lines.reduce((s, l) => s + l.orderDiscountShare, 0)).toBe(q.orderDiscount);
        expect(q.lines.reduce((s, l) => s + l.unitDiscount, 0)).toBe(q.unitDiscount);
        expect(q.trace.applied.reduce((s, a) => s + a.saving, 0)).toBe(q.totalDiscount);
        for (const l of q.lines) expect(l.net).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: 400 },
    );
  });
});
