import type { Unit } from "../domain/cart.js";
import { percentOf, type Minor } from "../domain/money.js";
import { spreadExact } from "../domain/spread.js";
import { unitSaving, type Candidate, type UnitClass } from "./candidates.js";
import type { CompiledRule } from "./compile.js";

/**
 * Best-price search (hard core H1): branch-and-bound.
 *
 * Decision order (canonical, deterministic):
 *   1. every non-stackable unit-level CANDIDATE, in rule-rank order — "use it t times",
 *      trying the largest t first, down to 0
 *   2. every stackable item rule, in rank order — include (if it saves anything), else skip
 *   3. order-level rules — solved exactly at the leaf (see selectOrderRules)
 *
 * Bound (admissible = never underestimates the best completion of a node):
 *   H = unit-level saving reachable: committed applications valued WITH every stackable
 *       rule on top, plus for each class, free units × the best per-unit value any later
 *       candidate (or no candidate + stackables) could give them.            (≤ subtotal)
 *   L = unit-level saving already committed (the final value is somewhere in [L, H]).
 *   bound = H + order saving with thresholds judged at base S−L (most permissive) and
 *           amounts at base S−H (least) — valid because "unit saving + order saving" is
 *           non-decreasing in the unit saving once threshold eligibility is fixed.
 * A subtree is cut when its bound cannot beat the incumbent by at least 1 minor unit.
 *
 * Tie-break: a leaf replaces the incumbent only if STRICTLY better, and DFS visits leaves
 * in canonical order (higher-ranked rules first, used as many times as possible). Cutting
 * on `bound ≤ best` only removes subtrees that come later in that order, so among all
 * minimum-total solutions we return the canonically first one — deterministic by proof,
 * not by luck, and with ties pruned instead of explored.
 *
 * Node budget: a deterministic counter (never wall-clock, which would make results vary
 * between runs). If it runs out, the best solution so far is returned and flagged.
 */

export interface Pick {
  cand: number;
  times: number;
}

export interface OrderPick {
  rule: CompiledRule;
  saving: Minor;
}

export interface Solution {
  picks: Pick[];
  stackPicks: CompiledRule[];
  orderPicks: OrderPick[];
  unitSaving: Minor;
  stackSaving: Minor;
  orderSaving: Minor;
}

export interface SearchInput {
  units: readonly Unit[];
  classes: readonly UnitClass[];
  candidates: readonly Candidate[];
  stackables: readonly CompiledRule[];
  orderRules: readonly CompiledRule[];
  subtotal: Minor;
  nodeBudget: number;
}

export interface SearchResult {
  best: Solution;
  nodes: number;
  truncated: boolean;
}

export interface Application {
  cand: Candidate;
  units: Unit[];
  /** Saving attributed to each unit of `units` (same order). */
  perUnit: Minor[];
}

/**
 * How one application of a candidate attributes its saving to the units it uses, as
 * (class, saving) pairs in application-unit order (classes ascending, `counts` each):
 *  - item discount: the unit's own saving
 *  - buy-x-get-y: the free unit(s) carry the saving
 *  - bundle: the bundle saving is spread over its units in proportion to price (exact sum)
 */
export function attribution(cand: Candidate, classes: readonly UnitClass[]): Array<[number, Minor]> {
  const slots: Array<[number, Minor]> = [];
  cand.classes.forEach((c, k) => {
    for (let n = 0; n < cand.counts[k]!; n++) slots.push([c, 0]);
  });
  if (cand.rule.def.kind === "buy_x_get_y") {
    for (const fc of cand.free!) {
      // the free unit: the LAST not-yet-free slot of that class
      for (let k = slots.length - 1; k >= 0; k--) {
        if (slots[k]![0] === fc && slots[k]![1] === 0) {
          slots[k]![1] = classes[fc]!.price;
          break;
        }
      }
    }
  } else if (cand.rule.def.kind === "bundle") {
    const parts = spreadExact(cand.saving, slots.map(([c]) => classes[c]!.price));
    slots.forEach((s, k) => (s[1] = parts[k]!));
  } else {
    slots[0]![1] = cand.saving;
  }
  return slots;
}

/**
 * Turn class-level picks into concrete units: each application takes the lowest-index
 * unused units of each class it needs. Returns the saving attributed to every unit
 * (indexed by unit.index) — needed for stackable rules and for line allocations.
 */
export function assignUnits(
  units: readonly Unit[],
  classes: readonly UnitClass[],
  candidates: readonly Candidate[],
  picks: readonly Pick[],
): { perUnit: Minor[]; apps: Application[] } {
  const perUnit = new Array<Minor>(units.length).fill(0);
  const next = classes.map(() => 0);
  const apps: Application[] = [];
  for (const { cand: ci, times } of picks) {
    const cand = candidates[ci]!;
    const slots = attribution(cand, classes);
    for (let t = 0; t < times; t++) {
      const appUnits = slots.map(([c]) => classes[c]!.units[next[c]!++]!);
      const shares = slots.map(([, x]) => x);
      appUnits.forEach((u, k) => (perUnit[u.index]! += shares[k]!));
      apps.push({ cand, units: appUnits, perUnit: shares });
    }
  }
  return { perUnit, apps };
}

/** Saving of a stackable item rule on each unit's price AFTER the discounts already in `perUnit`. */
export function stackableSavings(rule: CompiledRule, units: readonly Unit[], perUnit: readonly Minor[]): Array<[Unit, Minor]> {
  const def = rule.def;
  if (def.kind !== "item_discount") throw new Error("only item_discount rules can stack");
  const out: Array<[Unit, Minor]> = [];
  for (const u of units) {
    if (!def.match(u)) continue;
    const s = unitSaving(u.price - perUnit[u.index]!, def.discount);
    if (s > 0) out.push([u, s]);
  }
  return out;
}

function orderAmount(rule: CompiledRule, base: Minor): Minor {
  const def = rule.def;
  if (def.kind !== "order_threshold") throw new Error("not an order rule");
  if (base <= 0) return 0;
  return def.discount.kind === "percent" ? percentOf(base, def.discount.bps) : Math.min(def.discount.amount, base);
}

/**
 * Exact choice of order-level rules for a post-unit-discount subtotal `base`:
 * at most one non-stackable order rule, plus stackable ones (best one per exclusivity
 * group), skipping groups already owned by another rule. All are computed on the same
 * base and capped so the order never goes below zero.
 * Options are tried in rank order with "none" last; only a strictly better total replaces.
 *
 * `amountBase` (default `base`) is for the search's upper bound only: thresholds are
 * judged at `base`, amounts and the cap at `amountBase`.
 */
export function selectOrderRules(
  orderRules: readonly CompiledRule[],
  base: Minor,
  groupTaken: (rule: CompiledRule) => boolean,
  amountBase: Minor = base,
): { saving: Minor; picks: OrderPick[] } {
  const amount = (r: CompiledRule) => orderAmount(r, amountBase);
  const eligible = orderRules.filter(
    (r) => r.def.kind === "order_threshold" && base >= r.def.minSubtotal && !groupTaken(r) && amount(r) > 0,
  );
  const nonStack = eligible.filter((r) => !r.stackable);
  const stack = eligible.filter((r) => r.stackable);
  let best: { saving: Minor; picks: OrderPick[] } | null = null;
  for (const opt of [...nonStack, null]) {
    const chosen: CompiledRule[] = opt ? [opt] : [];
    const groupBest = new Map<string, CompiledRule>();
    for (const s of stack) {
      if (!s.group) chosen.push(s);
      else if (s.group !== opt?.group) {
        const cur = groupBest.get(s.group);
        if (!cur || amount(s) > amount(cur)) groupBest.set(s.group, s);
      }
    }
    chosen.push(...groupBest.values());
    chosen.sort((a, b) => a.rank - b.rank);
    let remaining = Math.max(0, amountBase);
    const picks: OrderPick[] = [];
    for (const r of chosen) {
      const s = Math.min(amount(r), remaining);
      if (s > 0) {
        picks.push({ rule: r, saving: s });
        remaining -= s;
      }
    }
    const saving = Math.max(0, amountBase) - remaining;
    if (!best || saving > best.saving) best = { saving, picks };
  }
  return best!;
}

/**
 * The SAVING that selectOrderRules would return, without building any picks. Hot path: the
 * search calls it at every node (bound) and every leaf. Because each pick takes
 * min(amount, remaining), the capped sequential total is simply
 *   min(amountBase, amount(opt) + Σ ungrouped stackables + Σ_{groups ≠ opt's} best stackable in group)
 * maximised over opt ∈ {each eligible non-stackable, none}. Equality with selectOrderRules
 * is property-tested; group lookups use precomputed indexes and one reused typed array.
 */
export function makeOrderSaver(orderRules: readonly CompiledRule[]) {
  const groupIds = new Map<string, number>();
  const gidx = orderRules.map((r) => {
    if (!r.group) return -1;
    let g = groupIds.get(r.group);
    if (g === undefined) groupIds.set(r.group, (g = groupIds.size));
    return g;
  });
  const groupMax = new Float64Array(groupIds.size);
  return (base: Minor, groupTaken: (rule: CompiledRule) => boolean, amountBase: Minor = base): Minor => {
    const cap = Math.max(0, amountBase);
    if (orderRules.length === 0 || cap === 0) return 0;
    groupMax.fill(0);
    let ungrouped = 0;
    let bestNonStack = 0; // best of amount(opt) − (opt's group stack max), filled in below
    const eligibleNonStack: number[] = [];
    for (let i = 0; i < orderRules.length; i++) {
      const r = orderRules[i]!;
      const def = r.def;
      if (def.kind !== "order_threshold" || base < def.minSubtotal || groupTaken(r)) continue;
      const a = orderAmount(r, amountBase);
      if (a <= 0) continue;
      if (!r.stackable) eligibleNonStack.push(i, a);
      else if (gidx[i]! < 0) ungrouped += a;
      else if (a > groupMax[gidx[i]!]!) groupMax[gidx[i]!] = a;
    }
    let groups = 0;
    for (let g = 0; g < groupMax.length; g++) groups += groupMax[g]!;
    for (let k = 0; k < eligibleNonStack.length; k += 2) {
      const g = gidx[eligibleNonStack[k]!]!;
      const gain = eligibleNonStack[k + 1]! - (g >= 0 ? groupMax[g]! : 0);
      if (gain > bestNonStack) bestNonStack = gain;
    }
    return Math.min(cap, ungrouped + groups + bestNonStack);
  };
}

/** Nodes for the seed phase of search(); counted inside the overall node budget. */
export const SEED_BUDGET = 200;

export function search(input: SearchInput): SearchResult {
  const { units, classes, candidates, stackables, orderRules, subtotal: S, nodeBudget } = input;
  const C = classes.length;
  const m = candidates.length;
  const avail = classes.map((c) => c.units.length);

  // --- precomputation for the bound ---
  // Stack chain per class: saving of ALL matching stackables applied in rank order to a
  // unit whose price is already down to `y`. Applying more stackables never saves less,
  // so "all" is an upper bound for any subset the search later picks.
  const stackByClass = classes.map((c) => stackables.filter((r) => r.def.kind === "item_discount" && r.def.match(c)));
  const chain = (c: number, y: Minor): Minor => {
    let p = y;
    let saved = 0;
    for (const r of stackByClass[c]!) {
      if (r.def.kind !== "item_discount") continue;
      const d = unitSaving(p, r.def.discount);
      saved += d;
      p -= d;
    }
    return saved;
  };
  // Value of one application INCLUDING the stackables it leaves room for.
  const combined = candidates.map((cand) =>
    attribution(cand, classes).reduce((s, [c, x]) => s + x + chain(c, classes[c]!.price - x), 0),
  );
  // Per class: every (per-unit value, candidate index) that could serve a free unit of it,
  // best first, ending with the "no candidate, just the stackables" baseline (index m).
  // At node i the bound takes, per class, the first entry with index ≥ i whose rule's
  // exclusivity group is not already owned by ANOTHER rule. Skipping group-blocked
  // candidates keeps the bound valid (they can no longer apply) and makes it far tighter
  // once groups fill up; without this, carts where many rules share a few groups could
  // not be pruned at all.
  // best[i*C + c] = best per-unit value for a free unit of class c from candidates i..m-1,
  // or from no candidate at all (just the stackables on the full price).
  const best = new Float64Array((m + 1) * C);
  for (let c = 0; c < C; c++) best[m * C + c] = chain(c, classes[c]!.price);
  for (let i = m - 1; i >= 0; i--) {
    best.copyWithin(i * C, (i + 1) * C, (i + 2) * C);
    const cand = candidates[i]!;
    const perUnit = combined[i]! / cand.size;
    for (const c of cand.classes) if (perUnit > best[i * C + c]!) best[i * C + c] = perUnit;
  }

  // --- exclusivity: which rule currently owns each group, and by how many picks ---
  const owner = new Map<string, { id: string; n: number }>();
  const groupTaken = (r: CompiledRule) => {
    if (!r.group) return false;
    const o = owner.get(r.group);
    return o !== undefined && o.id !== r.id;
  };
  const lock = (r: CompiledRule) => {
    if (!r.group) return;
    const o = owner.get(r.group);
    if (o) o.n++;
    else owner.set(r.group, { id: r.id, n: 1 });
  };
  const unlock = (r: CompiledRule) => {
    if (!r.group) return;
    const o = owner.get(r.group)!;
    if (--o.n === 0) owner.delete(r.group);
  };

  let nodes = 0;
  let truncated = false;
  let incumbent: Solution | null = null;
  let bestSaving = -1;
  // Seed phase (see bottom): a short search that keeps exclusivity groups wanted by
  // order-level rules free for them. Its result only PRUNES; it is never returned unless the
  // budget runs out, so the canonical tie-break is unchanged.
  const orderGroups = new Set(orderRules.flatMap((r) => (r.group ? [r.group] : [])));
  let seeding = false;
  let incumbentIsSeed = false;
  let budget = nodeBudget;
  const banned = (r: CompiledRule) => seeding && r.group !== undefined && orderGroups.has(r.group);
  const picks: Pick[] = [];
  const stackPicks: CompiledRule[] = [];

  const outOfBudget = () => {
    if (truncated) return true;
    if (++nodes > budget && incumbent !== null) truncated = true;
    return truncated;
  };
  /** Can a completion whose unit-level saving lies in [L, H] beat the incumbent? */
  const orderSaving = makeOrderSaver(orderRules);
  const cannotBeat = (L: number, H: number) => {
    // Savings are integers, so the unit-level saving is at most floor(H). The epsilon
    // absorbs floating-point error in H (which is a sum of per-unit fractions).
    const h = Math.min(Math.floor(H + 1e-6), S);
    const order = orderRules.length ? orderSaving(S - L, groupTaken, S - h) : 0;
    // Normally cut subtrees that cannot be STRICTLY better (ties go to the earlier leaf).
    // While the incumbent is only a seed, an equal leaf earlier in canonical order must still
    // be found, so cut only subtrees that are strictly worse than the seed.
    return Math.min(h + order, S) < bestSaving + (incumbentIsSeed ? -0.5 : 0.5);
  };

  const finishLeaf = (unitSav: Minor, stackSav: Minor) => {
    const orderSav = orderSaving(S - unitSav - stackSav, groupTaken);
    const total = unitSav + stackSav + orderSav;
    if (total > bestSaving || (incumbentIsSeed && !seeding && total === bestSaving)) {
      incumbentIsSeed = seeding;
      // Only a new incumbent needs the actual picks (same choice rule, so same saving).
      const order = selectOrderRules(orderRules, S - unitSav - stackSav, groupTaken);
      bestSaving = total;
      incumbent = {
        picks: picks.map((p) => ({ ...p })),
        stackPicks: [...stackPicks],
        orderPicks: order.picks,
        unitSaving: unitSav,
        stackSaving: stackSav,
        orderSaving: order.saving,
      };
    }
  };

  const dfsStack = (j: number, unitSav: Minor, stackSav: Minor, perUnit: Minor[]) => {
    if (outOfBudget()) return;
    // Upper bound on what the remaining stackables can still add: ALL of them (whose group is
    // free) chained in rank order on the current prices. Each discount maps a price to a lower
    // one and is monotone in its input, so applying more of them never ends at a higher price:
    // the full chain saves at least as much as any subset the search could pick. It is also
    // exactly what the include-everything path (explored first) achieves, so once no spend
    // threshold can flip, the bound equals that leaf and the rest of the subtree is cut.
    let rest = 0;
    let chained: Minor[] | null = null;
    for (let k = j; k < stackables.length; k++) {
      const r = stackables[k]!;
      if (groupTaken(r)) continue;
      const add = stackableSavings(r, units, chained ?? perUnit);
      if (add.length === 0) continue;
      chained ??= [...perUnit];
      for (const [u, v] of add) {
        chained[u.index]! += v;
        rest += v;
      }
    }
    if (cannotBeat(unitSav + stackSav, unitSav + stackSav + rest)) return;
    if (j === stackables.length) return finishLeaf(unitSav, stackSav);
    const r = stackables[j]!;
    if (!groupTaken(r) && !banned(r)) {
      const add = stackableSavings(r, units, perUnit);
      const s = add.reduce((sum, [, v]) => sum + v, 0);
      if (s > 0) {
        const next = [...perUnit];
        for (const [u, v] of add) next[u.index]! += v;
        lock(r);
        stackPicks.push(r);
        dfsStack(j + 1, unitSav, stackSav + s, next);
        stackPicks.pop();
        unlock(r);
      }
    }
    dfsStack(j + 1, unitSav, stackSav, perUnit);
  };

  const dfsUnits = (i: number, saving: Minor, committed: number) => {
    if (outOfBudget()) return;
    let H = committed;
    for (let c = 0; c < C; c++) H += avail[c]! * best[i * C + c]!;

    if (cannotBeat(saving, H)) return;
    if (i === m) {
      if (stackables.length === 0) return finishLeaf(saving, 0);
      return dfsStack(0, saving, 0, assignUnits(units, classes, candidates, picks).perUnit);
    }
    const cand = candidates[i]!;
    let maxT = 0;
    if (!groupTaken(cand.rule) && !banned(cand.rule)) {
      maxT = Infinity;
      cand.classes.forEach((c, k) => (maxT = Math.min(maxT, Math.floor(avail[c]! / cand.counts[k]!))));
    }
    for (let t = maxT; t >= 1; t--) {
      cand.classes.forEach((c, k) => (avail[c]! -= t * cand.counts[k]!));
      lock(cand.rule);
      picks.push({ cand: i, times: t });
      dfsUnits(i + 1, saving + t * cand.saving, committed + t * combined[i]!);
      picks.pop();
      unlock(cand.rule);
      cand.classes.forEach((c, k) => (avail[c]! += t * cand.counts[k]!));
      if (truncated) return;
    }
    dfsUnits(i + 1, saving, committed);
  };

  // Seed: when order-level rules sit in exclusivity groups, depth-first order tends to give
  // those groups to unit-level deals first, and a big spend discount (sometimes worth the
  // whole cart) is found only after a huge detour. A short search with those groups kept free
  // for the order level gives a strong starting incumbent for pruning. Deterministic: its
  // budget is a fixed node count (measured: 200 nodes is enough to find the big order-level
  // win on the stress generator; 1,000 only made typical carts slower).
  if (orderGroups.size > 0 && m + stackables.length > 0) {
    seeding = true;
    budget = Math.min(nodeBudget, 1000);
    dfsUnits(0, 0, 0);
    seeding = false;
    truncated = false;
    budget = nodeBudget;
  }
  dfsUnits(0, 0, 0);

  // The first path always reaches a leaf before the budget can trip, so incumbent is set.
  return { best: incumbent!, nodes, truncated };
}
