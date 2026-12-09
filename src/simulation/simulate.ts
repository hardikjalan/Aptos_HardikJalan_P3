import type { Cart } from "../domain/cart.js";
import type { CompiledRuleSet } from "../engine/compile.js";
import type { PricingContext } from "../engine/context.js";
import { priceCart, type PriceResult } from "../engine/price.js";

/** A past quote: what was priced, when, for whom, and what it came to. */
export interface SimulationSample {
  id: string;
  version: number;
  cart: Cart;
  context: PricingContext;
  result: PriceResult;
}

interface RuleUse {
  carts: number;
  saving: number;
}

export interface SimulationReport {
  /** One plain sentence for a person: what the draft would have done to these carts. */
  summary: string;
  sample: { quotes: number; versions: Record<string, number> };
  baseline: { kind: "active" | "recorded"; version: number | null };
  money: {
    baselineDiscount: number;
    draftDiscount: number;
    deltaDiscount: number;
    /** Change in discount given away, relative to the baseline (null when baseline gave none). */
    deltaPct: number | null;
    baselineRevenue: number;
    draftRevenue: number;
  };
  carts: { cheaper: number; dearer: number; unchanged: number };
  /** Per rule, how many carts used it and what it saved, before vs after; biggest change first. */
  rules: { rule: string; before: RuleUse; after: RuleUse; deltaSaving: number }[];
  /** Draft rules that no sampled cart would use (typo in a target? wrong window?). */
  unusedDraftRules: string[];
  biggestChanges: { quoteId: string; before: number; after: number; delta: number }[];
  performance: {
    engineMs: { p50: number; p95: number; max: number };
    truncated: number;
    slowest: { quoteId: string; ms: number; nodes: number; relevantRules: number }[];
  };
  warnings: string[];
}

export interface SimulateOptions {
  draft: CompiledRuleSet;
  draftRuleIds: readonly string[];
  baseline: { kind: "active"; version: number; compiled: CompiledRuleSet } | { kind: "recorded" };
  /** Engine-time budget per cart; a draft whose p95 exceeds it gets a warning. */
  engineBudgetMs: number;
  /** Yield to the event loop after this many carts so live quotes on this replica keep flowing. */
  yieldEvery?: number;
}

const pct = (xs: number[], p: number) => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
};
const r2 = (n: number) => Math.round(n * 100) / 100;

function uses(result: PriceResult, into: Map<string, RuleUse>) {
  for (const a of result.trace.applied) {
    const u = into.get(a.rule) ?? { carts: 0, saving: 0 };
    u.carts++;
    u.saving += a.saving;
    into.set(a.rule, u);
  }
}

/**
 * "What would these past carts have cost under the draft?" Re-prices each stored quote's cart
 * with its stored context (same time, branch, customer visits and claims) against the draft,
 * and compares with a baseline: by default the currently active version re-priced on the same
 * inputs, so the difference is purely the rule change, not drift between old versions.
 *
 * Pure apart from timing; nothing is written. Money figures are exact integers.
 */
export async function simulate(samples: readonly SimulationSample[], o: SimulateOptions): Promise<SimulationReport> {
  const before = new Map<string, RuleUse>();
  const after = new Map<string, RuleUse>();
  const versions: Record<string, number> = {};
  const changes: SimulationReport["biggestChanges"] = [];
  const timing: { quoteId: string; ms: number; nodes: number; relevantRules: number }[] = [];
  let baselineDiscount = 0;
  let draftDiscount = 0;
  let baselineRevenue = 0;
  let draftRevenue = 0;
  let truncated = 0;
  const carts = { cheaper: 0, dearer: 0, unchanged: 0 };
  const yieldEvery = o.yieldEvery ?? 5;

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    versions[s.version] = (versions[s.version] ?? 0) + 1;
    const base = o.baseline.kind === "active" ? priceCart(o.baseline.compiled, s.cart, s.context) : s.result;
    const t0 = performance.now();
    const next = priceCart(o.draft, s.cart, s.context);
    const ms = performance.now() - t0;

    uses(base, before);
    uses(next, after);
    baselineDiscount += base.totalDiscount;
    draftDiscount += next.totalDiscount;
    baselineRevenue += base.total;
    draftRevenue += next.total;
    if (next.total < base.total) carts.cheaper++;
    else if (next.total > base.total) carts.dearer++;
    else carts.unchanged++;
    if (next.total !== base.total) changes.push({ quoteId: s.id, before: base.total, after: next.total, delta: next.total - base.total });
    if (next.trace.search.truncated) truncated++;
    timing.push({ quoteId: s.id, ms, nodes: next.trace.search.nodes, relevantRules: next.trace.search.relevantRules });

    if ((i + 1) % yieldEvery === 0) await new Promise((r) => setImmediate(r));
  }

  const ruleIds = [...new Set([...before.keys(), ...after.keys()])];
  const zero: RuleUse = { carts: 0, saving: 0 };
  const rules = ruleIds
    .map((rule) => {
      const b = before.get(rule) ?? zero;
      const a = after.get(rule) ?? zero;
      return { rule, before: b, after: a, deltaSaving: a.saving - b.saving };
    })
    .sort((x, y) => Math.abs(y.deltaSaving) - Math.abs(x.deltaSaving) || (x.rule < y.rule ? -1 : 1))
    .slice(0, 50);
  const unusedDraftRules = o.draftRuleIds.filter((id) => !after.has(id)).sort();
  const ms = timing.map((t) => t.ms);
  const deltaDiscount = draftDiscount - baselineDiscount;

  const report: SimulationReport = {
    summary: "",
    sample: { quotes: samples.length, versions },
    baseline: { kind: o.baseline.kind, version: o.baseline.kind === "active" ? o.baseline.version : null },
    money: {
      baselineDiscount,
      draftDiscount,
      deltaDiscount,
      deltaPct: baselineDiscount ? r2((deltaDiscount / baselineDiscount) * 100) : null,
      baselineRevenue,
      draftRevenue,
    },
    carts,
    rules,
    unusedDraftRules,
    biggestChanges: changes
      .sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta) || (x.quoteId < y.quoteId ? -1 : 1))
      .slice(0, 10),
    performance: {
      engineMs: { p50: r2(pct(ms, 50)), p95: r2(pct(ms, 95)), max: r2(Math.max(0, ...ms)) },
      truncated,
      slowest: [...timing].sort((a, b) => b.ms - a.ms).slice(0, 5).map((t) => ({ ...t, ms: r2(t.ms) })),
    },
    warnings: [],
  };

  const money = (minor: number) => (minor / 100).toFixed(2);
  const m = report.money;
  report.summary =
    samples.length === 0
      ? "No stored quotes to compare against yet; price some carts first."
      : `${samples.length} past carts re-priced under the draft: ${report.carts.cheaper} cheaper, ${report.carts.dearer} dearer, ${report.carts.unchanged} unchanged. ` +
        `Discount given away goes from ${money(m.baselineDiscount)} to ${money(m.draftDiscount)}` +
        (m.deltaPct === null ? "." : ` (${m.deltaPct >= 0 ? "+" : ""}${m.deltaPct}%).`) +
        ` Amounts in the report are in minor units (cents).`;

  const w = report.warnings;
  if (samples.length === 0) w.push("no stored quotes to simulate against; nothing was compared");
  if (truncated > 0)
    w.push(`${truncated} of ${samples.length} carts hit the search budget under the draft: their prices may not be the lowest, and pricing is slow`);
  if (report.performance.engineMs.p95 > o.engineBudgetMs)
    w.push(`draft engine p95 ${report.performance.engineMs.p95} ms is over the ${o.engineBudgetMs} ms budget (many overlapping rules in few exclusivity groups is the usual cause)`);
  if (report.money.deltaPct !== null && Math.abs(report.money.deltaPct) >= 20)
    w.push(`the draft gives away ${Math.abs(report.money.deltaPct)}% ${report.money.deltaPct > 0 ? "more" : "less"} discount on these carts`);
  for (const id of unusedDraftRules)
    w.push(`rule ${id} would not apply to any of the ${samples.length} sampled carts (check its SKUs, categories, dates or branches)`);
  return report;
}
