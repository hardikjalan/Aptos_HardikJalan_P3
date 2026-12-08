/**
 * Exhaustive reference solver — the oracle the branch-and-bound is checked against.
 * Tries every multiplicity of every candidate, every subset of stackable rules, then the
 * exact order-level choice. No bounds, no pruning: exponential, only for small carts.
 * Returns the maximum total saving (so the best total = subtotal − result).
 */
import { expandUnits, type Cart } from "../src/domain/cart.js";
import { buildClasses, generateCandidates, type Candidate } from "../src/engine/candidates.js";
import type { CompiledRule, CompiledRuleSet } from "../src/engine/compile.js";
import { checkConditions, type PricingContext } from "../src/engine/context.js";
import { assignUnits, selectOrderRules, stackableSavings, type Pick } from "../src/engine/search.js";

export function bruteForceSaving(rs: CompiledRuleSet, cart: Cart, ctx: PricingContext): number {
  const units = expandUnits(cart);
  const classes = buildClasses(units);
  const subtotal = units.reduce((s, u) => s + u.price, 0);
  const cands: Candidate[] = [];
  const stack: CompiledRule[] = [];
  const order: CompiledRule[] = [];
  for (const r of rs.rules) {
    if (checkConditions(r, ctx)) continue;
    if (r.def.kind === "order_threshold") order.push(r);
    else if (r.stackable) stack.push(r);
    else cands.push(...generateCandidates(r, classes, 1_000_000).candidates);
  }
  const avail = classes.map((c) => c.units.length);
  const owner = new Map<string, { id: string; n: number }>();
  const taken = (r: CompiledRule) => !!r.group && owner.has(r.group) && owner.get(r.group)!.id !== r.id;
  let best = 0;
  const picks: Pick[] = [];

  const rec = (i: number, saving: number) => {
    if (i === cands.length) {
      const perUnit = assignUnits(units, classes, cands, picks).perUnit;
      for (let mask = 0; mask < 1 << stack.length; mask++) {
        const pu = [...perUnit];
        let s = 0;
        const groups = new Set(owner.keys());
        let ok = true;
        stack.forEach((r, j) => {
          if (!(mask & (1 << j))) return;
          if (r.group && groups.has(r.group)) ok = false;
          if (r.group) groups.add(r.group);
          for (const [u, v] of stackableSavings(r, units, pu)) {
            pu[u.index]! += v;
            s += v;
          }
        });
        if (!ok) continue;
        const o = selectOrderRules(order, subtotal - saving - s, (r) => !!r.group && groups.has(r.group));
        best = Math.max(best, saving + s + o.saving);
      }
      return;
    }
    const c = cands[i]!;
    const maxT = taken(c.rule) ? 0 : Math.min(...c.classes.map((cl, k) => Math.floor(avail[cl]! / c.counts[k]!)));
    rec(i + 1, saving);
    for (let t = 1; t <= maxT; t++) {
      c.classes.forEach((cl, k) => (avail[cl]! -= t * c.counts[k]!));
      if (c.rule.group) {
        const o = owner.get(c.rule.group);
        if (o) o.n++;
        else owner.set(c.rule.group, { id: c.rule.id, n: 1 });
      }
      picks.push({ cand: i, times: t });
      rec(i + 1, saving + t * c.saving);
      picks.pop();
      if (c.rule.group) {
        const o = owner.get(c.rule.group)!;
        if (--o.n === 0) owner.delete(c.rule.group);
      }
      c.classes.forEach((cl, k) => (avail[cl]! += t * c.counts[k]!));
    }
  };
  rec(0, 0);
  return best;
}
