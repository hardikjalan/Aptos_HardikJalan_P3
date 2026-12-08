/**
 * Optimality gap: how far the engine's price is from the true best price when the search
 * budget cuts it short. Prices each cart once with a huge reference budget (the "optimum",
 * where that search itself finishes) and then at smaller budgets, and reports latency,
 * truncation, and how much customers would be overcharged in total.
 *
 *   npx tsx harness/optimality-gap.ts [realistic|harsh] [carts=30]
 */
import { generateCarts, generateRules, type Profile } from "./generate.js";
import { parseRuleSet } from "../src/domain/rules.js";
import { compileRuleSet } from "../src/engine/compile.js";
import { priceCart } from "../src/engine/price.js";
const profile = (process.argv[2] ?? "realistic") as Profile;
const budgets = [5_000, 15_000, 50_000];
const ref = 1_000_000;
const p = parseRuleSet(generateRules(1, 500, { profile })); if (!p.ok) throw 0;
const rs = compileRuleSet(p.value, 1);
const carts = generateCarts(1, Number(process.argv[3] ?? 30), { profile });
const stats = budgets.map(() => ({ ms: [] as number[], trunc: 0, worse: 0, gap: 0, maxGap: 0 }));
let refTrunc = 0, sub = 0;
for (const c of carts) {
  const best = priceCart(rs, c, { pricedAt: "2026-01-01T00:00:00Z" }, { nodeBudget: ref });
  if (best.trace.search.truncated) refTrunc++;
  sub += best.subtotal;
  budgets.forEach((b, k) => {
    const t = performance.now();
    const q = priceCart(rs, c, { pricedAt: "2026-01-01T00:00:00Z" }, { nodeBudget: b });
    stats[k]!.ms.push(performance.now() - t);
    if (q.trace.search.truncated) stats[k]!.trunc++;
    const g = q.total - best.total;
    if (g > 0) { stats[k]!.worse++; stats[k]!.gap += g; stats[k]!.maxGap = Math.max(stats[k]!.maxGap, g); }
  });
}
console.log(`${profile}: ${carts.length} carts, reference budget ${ref} (still truncated: ${refTrunc})`);
budgets.forEach((b, k) => {
  const s = stats[k]!; const ms = [...s.ms].sort((a, b) => a - b);
  console.log(`budget ${String(b).padStart(6)}: p50 ${ms[ms.length >> 1]!.toFixed(1)} ms p95 ${ms[Math.floor(ms.length * 0.95)]!.toFixed(1)} ms, truncated ${s.trunc}, priced higher than optimum ${s.worse} (total over ${(s.gap / 100).toFixed(2)}, worst ${(s.maxGap / 100).toFixed(2)}, ${(100 * s.gap / sub).toFixed(3)}% of revenue)`);
});
