/**
 * Greedy baseline — "biggest deal first", the approach the spec says gives wrong answers.
 * Used only by the harness to show which golden carts a naive engine would misprice.
 *
 *  1. Take unit-level applications in order of largest single saving (ties: rule rank),
 *     each as many times as units allow, skipping rules whose exclusivity group is taken.
 *  2. Apply stackable item rules in rank order.
 *  3. Pick order-level rules (the same exact order-level choice the engine uses — so the
 *     baseline is, if anything, generous to greedy).
 */
import { expandUnits, type Cart } from "../src/domain/cart.js";
import { buildClasses, generateCandidates, type Candidate } from "../src/engine/candidates.js";
import type { CompiledRule, CompiledRuleSet } from "../src/engine/compile.js";
import { checkConditions, type PricingContext } from "../src/engine/context.js";
import { relevantRules } from "../src/engine/compile.js";
import { assignUnits, selectOrderRules, stackableSavings, type Pick } from "../src/engine/search.js";

export function priceGreedy(rs: CompiledRuleSet, cart: Cart, ctx: PricingContext): { total: number; rules: string[] } {
  const units = expandUnits(cart);
  const classes = buildClasses(units);
  const subtotal = units.reduce((s, u) => s + u.price, 0);
  const cands: Candidate[] = [];
  const stack: CompiledRule[] = [];
  const order: CompiledRule[] = [];
  for (const r of relevantRules(rs, units)) {
    if (checkConditions(r, ctx)) continue;
    if (r.def.kind === "order_threshold") order.push(r);
    else if (r.stackable) stack.push(r);
    else cands.push(...generateCandidates(r, classes).candidates);
  }
  cands.sort((a, b) => b.saving - a.saving || a.rule.rank - b.rule.rank);

  const avail = classes.map((c) => c.units.length);
  const owner = new Map<string, string>();
  const taken = (r: CompiledRule) => !!r.group && owner.has(r.group) && owner.get(r.group) !== r.id;
  const picks: Pick[] = [];
  const used = new Set<string>();
  let saving = 0;
  cands.forEach((c, i) => {
    if (taken(c.rule)) return;
    const t = Math.min(...c.classes.map((cl, k) => Math.floor(avail[cl]! / c.counts[k]!)));
    if (t <= 0) return;
    c.classes.forEach((cl, k) => (avail[cl]! -= t * c.counts[k]!));
    if (c.rule.group) owner.set(c.rule.group, c.rule.id);
    picks.push({ cand: i, times: t });
    used.add(c.rule.id);
    saving += t * c.saving;
  });

  const perUnit = assignUnits(units, classes, cands, picks).perUnit;
  for (const r of stack) {
    if (taken(r)) continue;
    const add = stackableSavings(r, units, perUnit);
    if (!add.length) continue;
    for (const [u, v] of add) {
      perUnit[u.index]! += v;
      saving += v;
    }
    if (r.group) owner.set(r.group, r.id);
    used.add(r.id);
  }
  const o = selectOrderRules(order, subtotal - saving, taken);
  for (const p of o.picks) used.add(p.rule.id);
  return { total: subtotal - saving - o.saving, rules: [...used].sort() };
}
