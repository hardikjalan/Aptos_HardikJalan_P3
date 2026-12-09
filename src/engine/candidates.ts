import type { Unit } from "../domain/cart.js";
import { percentOf, type Minor } from "../domain/money.js";
import type { Discount } from "../domain/rules.js";
import type { CompiledRule, Matcher } from "./compile.js";

/**
 * Identical units (same SKU, category and price) are interchangeable for pricing, so the
 * search works on CLASSES with counts instead of individual units. Without this, two
 * identical shirts would create two mirror-image branches for every decision.
 */
export interface UnitClass {
  idx: number;
  sku: string;
  category: string;
  price: Minor;
  /** Concrete units of this class, in cart order (used to name units in the trace). */
  units: Unit[];
}

export function buildClasses(units: readonly Unit[]): UnitClass[] {
  const byKey = new Map<string, UnitClass>();
  const classes: UnitClass[] = [];
  for (const u of units) {
    const key = `${u.sku}\u0000${u.category}\u0000${u.price}`;
    let c = byKey.get(key);
    if (!c) {
      c = { idx: classes.length, sku: u.sku, category: u.category, price: u.price, units: [] };
      byKey.set(key, c);
      classes.push(c);
    }
    c.units.push(u);
  }
  return classes;
}

/**
 * One way a non-stackable unit-level rule can be applied ONCE: it consumes `counts[k]`
 * units of class `classes[k]` and saves `saving`. The search decides how many times
 * each candidate is used.
 */
export interface Candidate {
  rule: CompiledRule;
  classes: number[];
  counts: number[];
  size: number;
  saving: Minor;
  /** Upper bound on saving per unit consumed — feeds the branch-and-bound bound. */
  share: number;
  /** buy_x_get_y only: the class of each free unit. */
  free?: number[];
}

export function unitSaving(price: Minor, d: Discount): Minor {
  return d.kind === "percent" ? percentOf(price, d.bps) : Math.min(d.amount, price);
}

/** Why a relevant rule produced no candidate. */
export type NoCandidateReason = "requirements_not_met" | "no_saving";

export interface GenerateResult {
  candidates: Candidate[];
  truncated: boolean;
  reason?: NoCandidateReason;
}

/**
 * All multisets of `k` classes drawn from `eligible` (non-decreasing class index, so each
 * multiset appears once), respecting how many units of each class are still free.
 */
function* multisets(eligible: readonly number[], k: number, avail: number[], start = 0, acc: number[] = []): Generator<number[]> {
  if (k === 0) {
    yield acc;
    return;
  }
  for (let i = start; i < eligible.length; i++) {
    const c = eligible[i]!;
    if (avail[c]! === 0) continue;
    avail[c]!--;
    acc.push(c);
    yield* multisets(eligible, k - 1, avail, i, acc);
    acc.pop();
    avail[c]!++;
  }
}

function toCandidate(rule: CompiledRule, picked: number[], saving: Minor, free?: number[]): Candidate {
  const tally = new Map<number, number>();
  for (const c of picked) tally.set(c, (tally.get(c) ?? 0) + 1);
  const classes = [...tally.keys()].sort((a, b) => a - b);
  return {
    rule,
    classes,
    counts: classes.map((c) => tally.get(c)!),
    size: picked.length,
    saving,
    share: saving / picked.length,
    ...(free ? { free } : {}),
  };
}

const keyOf = (picked: number[]) => [...picked].sort((a, b) => a - b).join(",");

/**
 * Enumerate the candidate applications of one rule against the cart's classes.
 * Multi-unit rules (bundle, buy-x-get-y) can have many combinations; enumeration stops
 * at `limit` and reports `truncated` so the trace can say so (deterministic either way).
 */
/** Most ways one multi-unit rule may be applied to one cart before enumeration stops (bounds the search). */
export const MAX_COMBOS_PER_RULE = 2000;

export function generateCandidates(rule: CompiledRule, classes: readonly UnitClass[], limit = MAX_COMBOS_PER_RULE): GenerateResult {
  const def = rule.def;
  const avail = classes.map((c) => c.units.length);
  const eligible = (m: Matcher) => classes.filter((c) => m(c)).map((c) => c.idx);

  if (def.kind === "item_discount") {
    const out: Candidate[] = [];
    for (const c of classes) {
      if (!def.match(c)) continue;
      const s = unitSaving(c.price, def.discount);
      if (s > 0) out.push(toCandidate(rule, [c.idx], s));
    }
    return { candidates: out, truncated: false, ...(out.length ? {} : { reason: "no_saving" as const }) };
  }

  if (def.kind === "buy_x_get_y") {
    // One application = buy.qty units matching `buy` + get.qty units matching `get`; the
    // get units are free. "Cheapest free": a get unit may not cost more than any buy unit
    // that could itself have been the free one (otherwise the swapped combination, which
    // is enumerated separately, is the legitimate one).
    const eb = eligible(def.buy.match);
    const eg = eligible(def.get.match);
    const best = new Map<string, Candidate>();
    let seen = 0;
    let truncated = false;
    let anyValid = false;
    // multisets() keeps the units of the combination it yields reserved in `avail`, so the
    // nested get-enumeration automatically cannot reuse a unit already used as a buy unit.
    outer: for (const buy of multisets(eb, def.buy.qty, avail)) {
      const buyPicked = [...buy];
      for (const get of multisets(eg, def.get.qty, avail)) {
        if (++seen > limit) {
          truncated = true;
          break outer;
        }
        anyValid = true;
        const minSwappable = Math.min(...buyPicked.filter((c) => def.get.match(classes[c]!)).map((c) => classes[c]!.price));
        if (get.some((c) => classes[c]!.price > minSwappable)) continue;
        const saving = get.reduce((s, c) => s + classes[c]!.price, 0);
        if (saving <= 0) continue;
        const picked = [...buyPicked, ...get];
        const key = keyOf(picked);
        const prev = best.get(key);
        if (!prev || saving > prev.saving) best.set(key, toCandidate(rule, picked, saving, [...get]));
      }
    }
    const candidates = [...best.values()];
    const reason = candidates.length ? undefined : anyValid ? ("no_saving" as const) : ("requirements_not_met" as const);
    return { candidates, truncated, ...(reason ? { reason } : {}) };
  }

  if (def.kind === "bundle") {
    const slots = def.items.map((it) => ({ eligible: eligible(it.match), qty: it.qty }));
    const best = new Map<string, Candidate>();
    let seen = 0;
    let truncated = false;
    let anyValid = false;
    const picked: number[] = [];
    const walk = (slot: number): boolean => {
      if (slot === slots.length) {
        if (++seen > limit) {
          truncated = true;
          return false;
        }
        anyValid = true;
        const full = picked.reduce((s, c) => s + classes[c]!.price, 0);
        const saving = full - def.price;
        if (saving > 0) {
          const key = keyOf(picked);
          if (!best.has(key)) best.set(key, toCandidate(rule, [...picked], saving));
        }
        return true;
      }
      const s = slots[slot]!;
      for (const combo of multisets(s.eligible, s.qty, avail)) {
        // combo's units stay reserved in `avail` while we recurse into later slots
        picked.push(...combo);
        const go = walk(slot + 1);
        picked.length -= combo.length;
        if (!go) return false;
      }
      return true;
    };
    walk(0);
    const candidates = [...best.values()];
    const reason = candidates.length ? undefined : anyValid ? ("no_saving" as const) : ("requirements_not_met" as const);
    return { candidates, truncated, ...(reason ? { reason } : {}) };
  }

  throw new Error(`generateCandidates called for ${def.kind}`);
}
