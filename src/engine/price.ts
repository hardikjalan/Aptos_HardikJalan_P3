import { expandUnits, type Cart } from "../domain/cart.js";
import { sum, type Minor } from "../domain/money.js";
import { spreadExact } from "../domain/spread.js";
import type { RuleType } from "../domain/rules.js";
import { buildClasses, generateCandidates, type Candidate } from "./candidates.js";
import { relevantRules, type CompiledRule, type CompiledRuleSet } from "./compile.js";
import { checkConditions, type PricingContext } from "./context.js";
import { assignUnits, search, searchWithoutSplit, stackableSavings, type SearchInput } from "./search.js";

export interface PriceOptions {
  /** Max search nodes before returning best-so-far (flagged in the trace). */
  nodeBudget?: number;
  /** Max combinations enumerated per multi-unit rule. */
  candidateLimit?: number;
  /**
   * "auto" (default): split the cart into independent components unless it is tiny or one
   * component is a giant tangle. "always": always split (tests). "never": one search over the
   * whole cart, the pre-split engine (tests and diagnostics).
   */
  split?: "auto" | "always" | "never";
}

export interface AppliedRule {
  rule: string;
  type: RuleType;
  units: string[];
  saving: Minor;
  /** How many times the rule was applied (e.g. two bundles). */
  times: number;
}

export interface RejectedRule {
  rule: string;
  reason: string;
  /** For exclusive_with: the rule that took the group. */
  with?: string;
}

export interface QuoteLine {
  lineId: string;
  sku: string;
  qty: number;
  gross: Minor;
  /** Unit-level promotion savings on this line's units. */
  unitDiscount: Minor;
  /** This line's exact share of order-level discounts. */
  orderDiscountShare: Minor;
  net: Minor;
}

export interface PriceResult {
  version: number | null;
  subtotal: Minor;
  unitDiscount: Minor;
  orderDiscount: Minor;
  totalDiscount: Minor;
  total: Minor;
  lines: QuoteLine[];
  trace: {
    version: number | null;
    applied: AppliedRule[];
    rejected: RejectedRule[];
    search: { relevantRules: number; candidates: number; nodes: number; truncated: boolean };
  };
}

/** Safety valve, sized for latency: ~5–10 µs per node → a worst case of a few hundred ms, so one pathological cart cannot stall a replica. Hitting it sets trace.search.truncated. */
export const DEFAULT_NODE_BUDGET = 50_000;

/**
 * Price a cart against ONE compiled rule-set snapshot. Pure: no I/O, no clock, no
 * randomness — the same (rules, cart, context) always gives the same result and trace.
 */
export function priceCart(rs: CompiledRuleSet, cart: Cart, ctx: PricingContext, opts: PriceOptions = {}): PriceResult {
  const units = expandUnits(cart);
  const classes = buildClasses(units);
  const subtotal = sum(units.map((u) => u.price));

  const relevant = relevantRules(rs, units);
  const rejected = new Map<string, RejectedRule>();
  const candidates: Candidate[] = [];
  const stackables: CompiledRule[] = [];
  const orderRules: CompiledRule[] = [];
  let candidatesTruncated = false;

  for (const r of relevant) {
    const failed = checkConditions(r, ctx);
    if (failed) {
      rejected.set(r.id, { rule: r.id, reason: failed });
      continue;
    }
    if (r.def.kind === "order_threshold") orderRules.push(r);
    else if (r.stackable) stackables.push(r);
    else {
      const gen = generateCandidates(r, classes, opts.candidateLimit);
      candidatesTruncated ||= gen.truncated;
      if (gen.reason) rejected.set(r.id, { rule: r.id, reason: gen.reason });
      candidates.push(...gen.candidates);
    }
  }

  const { best, nodes, truncated } = (opts.split === "never" ? searchWithoutSplit : (i: SearchInput) => search(i, opts.split === "always" ? "always" : "auto"))({
    units,
    classes,
    candidates,
    stackables,
    orderRules,
    subtotal,
    nodeBudget: opts.nodeBudget ?? DEFAULT_NODE_BUDGET,
  });

  // ---- rebuild the winning solution on concrete units ----
  const { perUnit, apps } = assignUnits(units, classes, candidates, best.picks);
  const agg = new Map<string, { rule: CompiledRule; units: Set<number>; saving: Minor; times: number }>();
  const entry = (r: CompiledRule) => {
    let e = agg.get(r.id);
    if (!e) agg.set(r.id, (e = { rule: r, units: new Set(), saving: 0, times: 0 }));
    return e;
  };
  for (const app of apps) {
    const e = entry(app.cand.rule);
    app.units.forEach((u) => e.units.add(u.index));
    e.saving += app.cand.saving;
    e.times++;
  }
  for (const r of best.stackPicks) {
    const e = entry(r);
    for (const [u, v] of stackableSavings(r, units, perUnit)) {
      perUnit[u.index]! += v;
      e.units.add(u.index);
      e.saving += v;
    }
    e.times = 1;
  }
  for (const p of best.orderPicks) {
    const e = entry(p.rule);
    e.saving += p.saving;
    e.times = 1;
  }

  // ---- lines: unit discounts, then the order discount spread exactly ----
  const unitDiscount = best.unitSaving + best.stackSaving;
  const orderDiscount = best.orderSaving;
  const byLine = new Map<string, Minor>();
  for (const u of units) byLine.set(u.lineId, (byLine.get(u.lineId) ?? 0) + perUnit[u.index]!);
  const afterUnit = cart.lines.map((l) => l.unitPrice * l.qty - byLine.get(l.lineId)!);
  const shares = spreadExact(orderDiscount, afterUnit);
  const lines: QuoteLine[] = cart.lines.map((l, i) => {
    const gross = l.unitPrice * l.qty;
    const ud = byLine.get(l.lineId)!;
    return { lineId: l.lineId, sku: l.sku, qty: l.qty, gross, unitDiscount: ud, orderDiscountShare: shares[i]!, net: gross - ud - shares[i]! };
  });

  // ---- trace ----
  const applied: AppliedRule[] = [...agg.values()]
    .sort((a, b) => a.rule.rank - b.rule.rank)
    .map((e) => ({
      rule: e.rule.id,
      type: e.rule.type,
      units: [...e.units].sort((a, b) => a - b).map((i) => units[i]!.id),
      saving: e.saving,
      times: e.times,
    }));
  const groupWinner = new Map<string, string>();
  for (const e of agg.values()) if (e.rule.group) groupWinner.set(e.rule.group, e.rule.id);
  const baseForOrder = subtotal - unitDiscount;
  for (const r of relevant) {
    if (agg.has(r.id) || rejected.has(r.id)) continue;
    const winner = r.group ? groupWinner.get(r.group) : undefined;
    if (winner) rejected.set(r.id, { rule: r.id, reason: "exclusive_with", with: winner });
    else if (r.def.kind === "order_threshold" && baseForOrder < r.def.minSubtotal) {
      rejected.set(r.id, { rule: r.id, reason: subtotal < r.def.minSubtotal ? "below_threshold" : "below_threshold_after_discounts" });
    } else rejected.set(r.id, { rule: r.id, reason: "worse_total" });
  }
  const rank = new Map(relevant.map((r) => [r.id, r.rank]));
  const rejectedList = [...rejected.values()].sort((a, b) => rank.get(a.rule)! - rank.get(b.rule)!);

  const totalDiscount = unitDiscount + orderDiscount;
  return {
    version: rs.version,
    subtotal,
    unitDiscount,
    orderDiscount,
    totalDiscount,
    total: subtotal - totalDiscount,
    lines,
    trace: {
      version: rs.version,
      applied,
      rejected: rejectedList,
      search: { relevantRules: relevant.length, candidates: candidates.length, nodes, truncated: truncated || candidatesTruncated },
    },
  };
}
