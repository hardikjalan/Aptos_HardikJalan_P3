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

/**
 * Nodes for the seed pass (see searchCore): a short first search that keeps exclusivity groups
 * free for order-level rules, to find a strong starting price early. Small next to the 50,000
 * budget; large enough to reach a first complete solution on 30-line carts.
 */
const SEED_BUDGET = 1000;

/**
 * Optional help for searchCore from the component split (see search()):
 *  - compOfClass / ustar: which independent component each class belongs to (-1: none) and an
 *    upper bound on each component's unit + stackable saving (its proven optimum, or its root
 *    bound if that search was cut short). Every solution's saving inside component j is ≤ ustar[j],
 *    so the bound can cap each component separately instead of trusting the loose per-unit sum.
 *  - seed: a full unit-level solution (the components' optima together), evaluated with the
 *    order level as the first incumbent. It is a normal incumbent: only a strictly better leaf
 *    replaces it. (Treating it as a provisional seed that an equal, canonically earlier leaf
 *    must replace forced the search through every equal-value subtree: ~10,000 nodes instead
 *    of ~360 on the worst realistic cart.)
 */
interface CoreHints {
  compOfClass: Int32Array;
  ustar: Float64Array;
  seed: { picks: Pick[]; stackPicks: CompiledRule[] };
}

interface CoreResult extends SearchResult {
  /** Upper bound on unit + stackable saving at the root (what the search could not exceed). */
  rootBound: number;
}

function searchCore(input: SearchInput, hints?: CoreHints): CoreResult {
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

  // Per-component bound (hints): Σ_j min(ustar_j, committed_j + free units of j at their best).
  const K = hints?.ustar.length ?? 0;
  const compOfCand = hints ? candidates.map((cand) => hints.compOfClass[cand.classes[0]!]!) : [];
  const compCommitted = new Float64Array(K);
  const compFree = new Float64Array(K);
  const upper = (i: number, committed: number): number => {
    if (!hints) {
      let H = committed;
      for (let c = 0; c < C; c++) H += avail[c]! * best[i * C + c]!;
      return H;
    }
    compFree.fill(0);
    let H = 0;
    for (let c = 0; c < C; c++) {
      const v = avail[c]! * best[i * C + c]!;
      const j = hints.compOfClass[c]!;
      if (j < 0) H += v;
      else compFree[j] = compFree[j]! + v;
    }
    for (let j = 0; j < K; j++) H += Math.min(hints.ustar[j]!, compCommitted[j]! + compFree[j]!);
    return H;
  };

  const dfsUnits = (i: number, saving: Minor, committed: number) => {
    if (outOfBudget()) return;
    const H = upper(i, committed);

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
      if (K) compCommitted[compOfCand[i]!] = compCommitted[compOfCand[i]!]! + t * combined[i]!;
      dfsUnits(i + 1, saving + t * cand.saving, committed + t * combined[i]!);
      if (K) compCommitted[compOfCand[i]!] = compCommitted[compOfCand[i]!]! - t * combined[i]!;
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
  if (hints) {
    // Evaluate the components' joint optimum as a leaf, exactly as the DFS would.
    picks.push(...hints.seed.picks);
    stackPicks.push(...hints.seed.stackPicks);
    for (const p of picks) lock(candidates[p.cand]!.rule);
    for (const r of stackPicks) lock(r);
    const perUnit = assignUnits(units, classes, candidates, picks).perUnit;
    let stackSav = 0;
    for (const r of stackPicks)
      for (const [u, v] of stackableSavings(r, units, perUnit)) {
        perUnit[u.index]! += v;
        stackSav += v;
      }
    const unitSav = picks.reduce((a, p) => a + p.times * candidates[p.cand]!.saving, 0);
    finishLeaf(unitSav, stackSav);
    for (const r of stackPicks) unlock(r);
    for (const p of picks) unlock(candidates[p.cand]!.rule);
    picks.length = 0;
    stackPicks.length = 0;
  }
  const rootBound = upper(0, 0);

  if (orderGroups.size > 0 && m + stackables.length > 0) {
    seeding = true;
    budget = Math.min(nodeBudget, SEED_BUDGET);
    dfsUnits(0, 0, 0);
    seeding = false;
    truncated = false;
    budget = nodeBudget;
  }
  dfsUnits(0, 0, 0);

  // The first path always reaches a leaf before the budget can trip, so incumbent is set.
  return { best: incumbent!, nodes, truncated, rootBound };
}

/**
 * Best-price search with the cart split into independent components.
 *
 * Two deals interact only if they can use the same units (share a class) or are in the same
 * exclusivity group; a stackable rule interacts with every class it matches and with its group.
 * Union-find over those links splits a cart into components that cannot affect each other's
 * unit-level saving. Measured on the realistic generator: 12–18 components per 30-line cart,
 * the largest ≤ 11 rules, so each is solved exactly in a few hundred nodes, where one search
 * over all ~35 candidates often could not finish (deals that compete for units defeat the
 * per-unit bound).
 *
 * - No order-level rules: the answer is the components' canonical optima put together. That is
 *   also the canonically first optimum of the whole cart (components are independent, so the
 *   lexicographically first combination is each component's first), so results and tie-breaks
 *   are the same as one exhaustive search would give.
 * - Order-level rules couple everything through the post-discount subtotal (thresholds) and
 *   their exclusivity groups, so the global search still decides. It starts from the joint
 *   optimum as its incumbent, visits candidates component by component, and caps each
 *   component's bound at its proven optimum: once a component's choices are made, the rest is
 *   bounded exactly and anything that cannot win is cut. Tie-break here: among equal totals
 *   the joint optimum (each component's canonical choice) is kept; otherwise the first
 *   strictly better leaf in component-then-rank order. Deterministic either way.
 * Node budget: shared; component searches spend from it first. A component that runs out
 * contributes its root bound instead of an optimum (still valid) and marks the result truncated.
 */
/** One search over the whole cart, no component split: the pre-split engine, kept for tests and diagnostics. */
export function searchWithoutSplit(input: SearchInput): SearchResult {
  const { rootBound: _, ...r } = searchCore(input);
  return r;
}

/**
 * Union-find over classes: a candidate links the classes it uses, a stackable the classes it
 * matches, and rules in the same exclusivity group link their classes. Components are numbered
 * in order of first appearance (candidates, then stackables). Stackables matching nothing: -1.
 */
function componentsOf(classes: readonly UnitClass[], cands: readonly Candidate[], stacks: readonly CompiledRule[]) {
  const parent = new Int32Array(classes.length).map((_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) x = parent[x] = parent[parent[x]!]!;
    return x;
  };
  const union = (a: number, b: number) => {
    parent[find(a)] = find(b);
  };
  const groupClass = new Map<string, number>(); // first class seen for each group
  const link = (cls: readonly number[], group: string | undefined) => {
    for (const c of cls) union(c, cls[0]!);
    if (cls.length && group) {
      const g = groupClass.get(group);
      if (g === undefined) groupClass.set(group, cls[0]!);
      else union(cls[0]!, g);
    }
  };
  for (const cand of cands) link(cand.classes, cand.rule.group);
  const stackClasses = stacks.map((r) => classes.flatMap((c, k) => (r.def.kind === "item_discount" && r.def.match(c) ? [k] : [])));
  stacks.forEach((r, k) => link(stackClasses[k]!, r.group));
  const compOfRoot = new Map<number, number>();
  const compOf = (cls: number) => {
    const root = find(cls);
    let j = compOfRoot.get(root);
    if (j === undefined) compOfRoot.set(root, (j = compOfRoot.size));
    return j;
  };
  const candComp = cands.map((cand) => compOf(cand.classes[0]!));
  const stackComp = stackClasses.map((cls) => (cls.length ? compOf(cls[0]!) : -1));
  const compOfClass = new Int32Array(classes.length).fill(-1);
  for (let c = 0; c < classes.length; c++) {
    const j = compOfRoot.get(find(c));
    if (j !== undefined) compOfClass[c] = j;
  }
  return { K: compOfRoot.size, candComp, stackComp, compOfClass };
}

interface CompSolution {
  /** Indices into the full input's candidates. */
  picks: Pick[];
  stackPicks: CompiledRule[];
  /** Unit + stackable saving of this solution. */
  saving: Minor;
  /** Upper bound on any solution of this component (= saving when not truncated). */
  bound: number;
  nodes: number;
  truncated: boolean;
}

/**
 * Nodes a component gets to finish as one search before we branch on a group's owner.
 * Measured: components that finish at all on realistic data do so in a few hundred nodes;
 * the ones that need branching run into the hundreds of thousands, so 2,000 separates them cheaply.
 */
const WHOLE_COMPONENT_TRY = 2000;

/**
 * Best unit-level solution (no order rules) for candidates `ci` and stackables `si` of the
 * full input. Independent parts are solved separately. A connected part that one search
 * cannot finish within WHOLE_COMPONENT_TRY nodes is almost always several clusters tied
 * together only by exclusivity groups (measured: 15 item discounts linked by 3 groups took
 * 460,000 nodes). Then branch on the owner of its largest group — each of its rules in rank
 * order, then "nobody" — ban the rest of the group, and recurse: the group no longer links
 * anything, so the part splits. Exact: the owner choices cover every feasible solution.
 * Easy parts never branch, so their answers and tie-breaks are the plain search's.
 */
function solveComponent(input: SearchInput, ci: number[], si: number[], budget: number, memo: Memo): CompSolution {
  // The same part comes up again under other group allocations (search()): solve it once.
  // A cached answer costs no new nodes. Truncated answers are not cached (a later, larger
  // budget might finish them).
  const key = `${ci.join(",")}|${si.join(",")}`;
  const hit = memo.get(key);
  if (hit) return { ...hit, nodes: 0 };
  const sol = solveComponentUncached(input, ci, si, budget, memo);
  if (!sol.truncated) memo.set(key, sol);
  return sol;
}

type Memo = Map<string, CompSolution>;

function solveComponentUncached(input: SearchInput, ci: number[], si: number[], budget: number, memo: Memo): CompSolution {
  const { classes, candidates, stackables } = input;
  const cands = ci.map((k) => candidates[k]!);
  const stacks = si.map((k) => stackables[k]!);
  const { K, candComp, stackComp } = componentsOf(classes, cands, stacks);

  if (K > 1) {
    const out: CompSolution = { picks: [], stackPicks: [], saving: 0, bound: 0, nodes: 0, truncated: false };
    for (let j = 0; j < K; j++) {
      const s = solveComponent(
        input,
        ci.filter((_, k) => candComp[k] === j),
        si.filter((_, k) => stackComp[k] === j),
        Math.max(1, budget - out.nodes),
        memo,
      );
      out.picks.push(...s.picks);
      out.stackPicks.push(...s.stackPicks);
      out.saving += s.saving;
      out.bound += s.bound;
      out.nodes += s.nodes;
      out.truncated ||= s.truncated;
    }
    return out;
  }

  const run = (b: number): CompSolution => {
    const r = searchCore({ ...input, candidates: cands, stackables: stacks, orderRules: [], nodeBudget: b });
    const saving = r.best.unitSaving + r.best.stackSaving;
    return {
      picks: r.best.picks.map((p) => ({ cand: ci[p.cand]!, times: p.times })),
      stackPicks: r.best.stackPicks,
      saving,
      bound: r.truncated ? Math.max(saving, Math.floor(r.rootBound + 1e-6)) : saving,
      nodes: r.nodes,
      truncated: r.truncated,
    };
  };

  // Groups that hold two or more distinct rules here (in rank order: candidates, stackables are).
  const groups = new Map<string, CompiledRule[]>();
  for (const r of [...cands.map((c) => c.rule), ...stacks]) {
    if (!r.group) continue;
    const g = groups.get(r.group) ?? [];
    if (!g.includes(r)) g.push(r);
    groups.set(r.group, g);
  }
  const branchable = [...groups].filter(([, rules]) => rules.length >= 2);
  if (branchable.length === 0) return run(budget);
  const whole = run(Math.min(budget, WHOLE_COMPONENT_TRY));
  if (!whole.truncated || whole.nodes >= budget) return whole;

  // Branch on the group with the most rules (ties: group name).
  branchable.sort(([a, x], [b, y]) => y.length - x.length || (a < b ? -1 : 1));
  const rules = [...branchable[0]![1]].sort((a, b) => a.rank - b.rank);
  let best: CompSolution | null = null;
  let nodes = whole.nodes;
  let bound = 0;
  let truncated = false;
  let explored = 0;
  const owners = [...rules, null];
  for (const owner of owners) {
    if (nodes >= budget) break; // out of budget: keep the best so far, report truncated below
    explored++;
    const banned = new Set(rules.filter((r) => r !== owner));
    const s = solveComponent(
      input,
      ci.filter((k) => !banned.has(candidates[k]!.rule)),
      si.filter((k) => !banned.has(stackables[k]!)),
      Math.max(1, budget - nodes),
      memo,
    );
    nodes += s.nodes;
    truncated ||= s.truncated;
    bound = Math.max(bound, s.bound);
    if (!best || s.saving > best.saving) best = s;
  }
  if (!best) return whole;
  if (explored < owners.length) {
    // Some owners were never tried: only the whole component's root bound still covers them.
    truncated = true;
    bound = Math.max(bound, whole.bound);
    if (whole.saving > best.saving) best = whole;
  }
  return { ...best, bound, nodes, truncated };
}

/**
 * `banned` rules are left out (search() uses it for group allocations). Arrays and indices stay
 * those of the full input, so component keys in `memo` mean the same thing in every call.
 */
function searchSplit(input: SearchInput, banned: ReadonlySet<CompiledRule> = new Set(), memo: Memo = new Map()): SearchResult {
  const { classes, candidates, stackables } = input;
  const allowedC = candidates.flatMap((c, k) => (banned.has(c.rule) ? [] : [k]));
  const allowedS = stackables.flatMap((r, k) => (banned.has(r) ? [] : [k]));
  const orderRules = input.orderRules.filter((r) => !banned.has(r));
  const { K, candComp, stackComp, compOfClass } = componentsOf(
    classes,
    allowedC.map((k) => candidates[k]!),
    allowedS.map((k) => stackables[k]!),
  );
  const subStackables = allowedS.map((k) => stackables[k]!);
  if (K === 0) {
    return searchCore({ ...input, candidates: [], stackables: subStackables, orderRules });
  }

  // Solve each component exactly, without order rules.
  let nodes = 0;
  let truncated = false;
  const ustar = new Float64Array(K);
  const seedPicks: Pick[] = [];
  const seedStack: CompiledRule[] = [];
  for (let j = 0; j < K; j++) {
    const s = solveComponent(
      input,
      allowedC.filter((_, x) => candComp[x] === j),
      allowedS.filter((_, x) => stackComp[x] === j),
      Math.max(1, input.nodeBudget - nodes),
      memo,
    );
    nodes += s.nodes;
    truncated ||= s.truncated;
    ustar[j] = s.bound;
    seedPicks.push(...s.picks);
    seedStack.push(...s.stackPicks);
  }
  seedPicks.sort((a, b) => a.cand - b.cand);
  const stackRank = new Map(stackables.map((r, k) => [r, k]));
  seedStack.sort((a, b) => stackRank.get(a)! - stackRank.get(b)!);

  if (orderRules.length === 0) {
    const unitSaving = seedPicks.reduce((a, p) => a + p.times * candidates[p.cand]!.saving, 0);
    let stackSaving = 0;
    if (seedStack.length) {
      const perUnit = assignUnits(input.units, classes, candidates, seedPicks).perUnit;
      for (const r of seedStack)
        for (const [u, v] of stackableSavings(r, input.units, perUnit)) {
          perUnit[u.index]! += v;
          stackSaving += v;
        }
    }
    return {
      best: { picks: seedPicks, stackPicks: seedStack, orderPicks: [], unitSaving, stackSaving, orderSaving: 0 },
      nodes,
      truncated,
    };
  }

  // Global search over the allowed candidates, grouped by component (rank order inside each).
  const compOfIdx = new Map(allowedC.map((k, x) => [k, candComp[x]!]));
  const order = [...allowedC].sort((a, b) => compOfIdx.get(a)! - compOfIdx.get(b)! || a - b);
  const pos = new Map(order.map((k, p) => [k, p]));
  const r = searchCore(
    {
      ...input,
      candidates: order.map((k) => candidates[k]!),
      stackables: subStackables,
      orderRules,
      nodeBudget: Math.max(1, input.nodeBudget - nodes),
    },
    { compOfClass, ustar, seed: { picks: seedPicks.map((p) => ({ cand: pos.get(p.cand)!, times: p.times })), stackPicks: seedStack } },
  );
  const picks = r.best.picks.map((p) => ({ cand: order[p.cand]!, times: p.times })).sort((a, b) => a.cand - b.cand);
  return { best: { ...r.best, picks }, nodes: nodes + r.nodes, truncated: truncated || r.truncated };
}

/** Above this many shared groups (2^k sub-searches) fall back to one split search with the group choice inside it. */
const MAX_SHARED_GROUPS = 6;

/**
 * Entry point. An exclusivity group that holds BOTH order-level rules and unit-level deals
 * couples the order level to the units in a way no per-component bound sees (the component
 * optimum assumes it keeps the group; the order rule assumes it is free), and measured, that
 * is what still blew the search up. So decide those groups first: every solution either lets
 * the unit side use group g or leaves g to the order level. For each of the 2^k allocations,
 * ban the other side's rules in each group and solve with searchSplit(); keep the best.
 * Exact (the allocations cover every feasible solution, each sub-search is exact). Ties go to
 * the first allocation in mask order, i.e. unit-level deals keep the group unless giving it to
 * the order level is strictly cheaper — deterministic and stated in the design doc.
 */
/**
 * A component with more deals than this is one big tangle (the harsh stress profile: every
 * rule touches every cart). Splitting cannot help there and branching only spends budget, so
 * such carts go straight to the single whole-cart search. Realistic carts: largest ≈ 16.
 */
const GIANT_COMPONENT = 40;

/** Carts with this few deals are solved by the single search directly: instant, and the split's bookkeeping would only add ~0.1 ms. */
const SMALL_CART_DEALS = 12;

export function search(input: SearchInput, mode: "auto" | "always" = "auto"): SearchResult {
  if (mode === "auto" && input.candidates.length + input.stackables.length <= SMALL_CART_DEALS) return searchCore(input);
  const { K, candComp, stackComp } = componentsOf(input.classes, input.candidates, input.stackables);
  const size = new Int32Array(K);
  for (const j of candComp) size[j]!++;
  for (const j of stackComp) if (j >= 0) size[j]!++;
  if (mode === "auto" && size.some((n) => n > GIANT_COMPONENT)) return searchWithoutSplit(input);

  const split = searchSplitAndAllocate(input);
  if (!split.truncated) return split;
  // Could not finish: typically one giant component (the harsh stress profile: every rule
  // touches every cart), where branching spends the budget without closing anything. Also
  // run the single whole-cart search with its own budget and keep the cheaper answer, so a
  // truncated result is never worse than the pre-split engine's. Worst case: 2 × budget.
  const whole = searchWithoutSplit(input);
  const saving = (r: SearchResult) => r.best.unitSaving + r.best.stackSaving + r.best.orderSaving;
  const best = saving(whole) > saving(split) ? whole : split;
  return { best: best.best, nodes: split.nodes + whole.nodes, truncated: true };
}

function searchSplitAndAllocate(input: SearchInput): SearchResult {
  const { candidates, stackables, orderRules } = input;
  const unitGroups = new Set<string>();
  for (const c of candidates) if (c.rule.group) unitGroups.add(c.rule.group);
  for (const r of stackables) if (r.group) unitGroups.add(r.group);
  const shared = [...new Set(orderRules.flatMap((r) => (r.group && unitGroups.has(r.group) ? [r.group] : [])))].sort();
  if (shared.length === 0 || shared.length > MAX_SHARED_GROUPS) return searchSplit(input);

  let best: SearchResult | null = null;
  let bestTotal = -1;
  let nodes = 0;
  let truncated = false;
  const memo: Memo = new Map();
  for (let mask = 0; mask < 1 << shared.length; mask++) {
    const toOrder = new Set(shared.filter((_, b) => mask & (1 << b)));
    const banned = new Set<CompiledRule>();
    for (const c of candidates) if (c.rule.group && toOrder.has(c.rule.group)) banned.add(c.rule);
    for (const x of stackables) if (x.group && toOrder.has(x.group)) banned.add(x);
    for (const x of orderRules) if (x.group && shared.includes(x.group) && !toOrder.has(x.group)) banned.add(x);
    const r = searchSplit({ ...input, nodeBudget: Math.max(1, input.nodeBudget - nodes) }, banned, memo);
    nodes += r.nodes;
    truncated ||= r.truncated;
    const total = r.best.unitSaving + r.best.stackSaving + r.best.orderSaving;
    if (total > bestTotal) {
      bestTotal = total;
      best = r;
    }
  }
  return { best: best!.best, nodes, truncated };
}
