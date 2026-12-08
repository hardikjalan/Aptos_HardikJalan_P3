import type { Conditions, Discount, Rule, RuleType, Target } from "../domain/rules.js";

/**
 * A rule set is compiled ONCE (per version) into an immutable structure:
 *  - every target becomes a Set-based matcher (O(1) per unit instead of array scans)
 *  - unit-level rules are indexed by every SKU and category they mention, so a quote
 *    only looks at rules that can possibly touch its cart (H2: don't evaluate 500 rules)
 *  - rules get a canonical `rank` (priority desc, id asc) that drives deterministic
 *    search order and tie-breaks.
 */

export interface UnitLike {
  sku: string;
  category: string;
}
export type Matcher = (u: UnitLike) => boolean;

export type CompiledDef =
  | { kind: "item_discount"; match: Matcher; discount: Discount }
  | { kind: "buy_x_get_y"; buy: { match: Matcher; qty: number }; get: { match: Matcher; qty: number } }
  | { kind: "bundle"; items: Array<{ match: Matcher; qty: number }>; price: number }
  | { kind: "order_threshold"; minSubtotal: number; discount: Discount };

export interface CompiledRule {
  id: string;
  type: RuleType;
  priority: number;
  group: string | undefined;
  stackable: boolean;
  conditions: Conditions | undefined;
  /** Canonical position: priority desc, then id asc. Lower rank = preferred on ties. */
  rank: number;
  def: CompiledDef;
}

export interface CompiledRuleSet {
  version: number | null;
  /** All rules in rank order. */
  rules: readonly CompiledRule[];
  bySku: ReadonlyMap<string, readonly CompiledRule[]>;
  byCategory: ReadonlyMap<string, readonly CompiledRule[]>;
  /** Order-level rules apply to every cart, so they are not indexed. */
  orderRules: readonly CompiledRule[];
}

function matcher(t: Target): Matcher {
  const skus = new Set(t.skus ?? []);
  const cats = new Set(t.categories ?? []);
  return (u) => skus.has(u.sku) || cats.has(u.category);
}

function targetsOf(rule: Rule): Target[] {
  switch (rule.type) {
    case "item_discount":
      return [rule.target];
    case "buy_x_get_y":
      return [rule.buy.target, rule.get.target];
    case "bundle":
      return rule.items.map((i) => i.target);
    case "order_threshold":
      return [];
  }
}

function compileDef(rule: Rule): CompiledDef {
  switch (rule.type) {
    case "item_discount":
      return { kind: "item_discount", match: matcher(rule.target), discount: rule.discount };
    case "buy_x_get_y":
      return {
        kind: "buy_x_get_y",
        buy: { match: matcher(rule.buy.target), qty: rule.buy.qty },
        get: { match: matcher(rule.get.target), qty: rule.get.qty },
      };
    case "bundle":
      return { kind: "bundle", items: rule.items.map((i) => ({ match: matcher(i.target), qty: i.qty })), price: rule.price };
    case "order_threshold":
      return { kind: "order_threshold", minSubtotal: rule.minSubtotal, discount: rule.discount };
  }
}

export function compareRank(a: { priority: number; id: string }, b: { priority: number; id: string }): number {
  if (a.priority !== b.priority) return b.priority - a.priority;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function compileRuleSet(rules: readonly Rule[], version: number | null = null): CompiledRuleSet {
  const sorted = [...rules].sort(compareRank);
  const compiled: CompiledRule[] = sorted.map((r, rank) => ({
    id: r.id,
    type: r.type,
    priority: r.priority,
    group: r.exclusivityGroup,
    stackable: r.stackable,
    conditions: r.conditions,
    rank,
    def: compileDef(r),
  }));

  const bySku = new Map<string, CompiledRule[]>();
  const byCategory = new Map<string, CompiledRule[]>();
  const add = (map: Map<string, CompiledRule[]>, key: string, rule: CompiledRule) => {
    const list = map.get(key);
    if (!list) map.set(key, [rule]);
    else if (list[list.length - 1] !== rule) list.push(rule); // rules are added in rank order, so this dedupes
  };
  compiled.forEach((c, i) => {
    for (const t of targetsOf(sorted[i]!)) {
      for (const s of t.skus ?? []) add(bySku, s, c);
      for (const cat of t.categories ?? []) add(byCategory, cat, c);
    }
  });

  return Object.freeze({
    version,
    rules: compiled,
    bySku,
    byCategory,
    orderRules: compiled.filter((c) => c.def.kind === "order_threshold"),
  });
}

/** Rules that could touch these units (via the index) plus all order-level rules, in rank order. */
export function relevantRules(rs: CompiledRuleSet, units: readonly UnitLike[]): CompiledRule[] {
  const found = new Set<CompiledRule>(rs.orderRules);
  const skus = new Set(units.map((u) => u.sku));
  const cats = new Set(units.map((u) => u.category));
  for (const s of skus) for (const r of rs.bySku.get(s) ?? []) found.add(r);
  for (const c of cats) for (const r of rs.byCategory.get(c) ?? []) found.add(r);
  return [...found].sort((a, b) => a.rank - b.rank);
}
