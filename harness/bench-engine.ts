/**
 * Quick in-process benchmark of the pricing engine alone (no HTTP, no DB):
 * 500 random rules, random 30-line carts. Prints p50/p95/max and the worst search.
 *   npx tsx harness/bench-engine.ts [carts=500] [seed=1]
 */
import { compileRuleSet } from "../src/engine/compile.js";
import { priceCart } from "../src/engine/price.js";
import { parseRuleSet } from "../src/domain/rules.js";
import type { Cart } from "../src/domain/cart.js";

const N = Number(process.argv[2] ?? 500);
let seed = Number(process.argv[3] ?? 1);
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));

const CATS = Array.from({ length: 20 }, (_, i) => `cat${i}`);
const SKUS = Array.from({ length: 300 }, (_, i) => ({ sku: `sku${i}`, category: CATS[i % CATS.length]! }));
const target = () => (rnd() < 0.5 ? { skus: [pick(SKUS).sku, pick(SKUS).sku] } : { categories: [pick(CATS)] });
const discount = () => (rnd() < 0.6 ? { kind: "percent", bps: int(500, 4000) } : { kind: "fixed", amount: int(50, 800) });
const group = () => (rnd() < 0.3 ? { exclusivityGroup: `g${int(0, 15)}` } : {});

const raw = Array.from({ length: 500 }, (_, i) => {
  const r = rnd();
  const base = { id: `R${i}`, priority: int(0, 3), ...group() };
  if (r < 0.55) return { ...base, type: "item_discount", target: target(), discount: discount(), stackable: rnd() < 0.1 };
  if (r < 0.75) return { ...base, type: "buy_x_get_y", buy: { target: target(), qty: int(1, 3) }, get: { target: target(), qty: 1 } };
  if (r < 0.92) return { ...base, type: "bundle", items: [{ target: target(), qty: 1 }, { target: target(), qty: int(1, 2) }], price: int(500, 3000) };
  return { ...base, type: "order_threshold", minSubtotal: int(0, 40_000), discount: discount(), stackable: rnd() < 0.3 };
});
const parsed = parseRuleSet(raw);
if (!parsed.ok) throw new Error(parsed.errors.slice(0, 5).join("\n"));
const rs = compileRuleSet(parsed.value, 1);

const carts: Cart[] = Array.from({ length: N }, () => ({
  lines: Array.from({ length: 30 }, (_, i) => {
    const s = pick(SKUS);
    return { lineId: `L${i}`, sku: s.sku, category: s.category, unitPrice: int(100, 5000), qty: int(1, 3) };
  }),
}));

const times: number[] = [];
let worst = { ms: 0, nodes: 0, candidates: 0, truncated: false };
let truncatedCount = 0;
for (const cart of carts) {
  const t0 = performance.now();
  const q = priceCart(rs, cart, { pricedAt: "2026-01-01T00:00:00Z" });
  const ms = performance.now() - t0;
  times.push(ms);
  if (q.trace.search.truncated) truncatedCount++;
  if (ms > worst.ms) worst = { ms, nodes: q.trace.search.nodes, candidates: q.trace.search.candidates, truncated: q.trace.search.truncated };
}
times.sort((a, b) => a - b);
const pct = (p: number) => times[Math.min(times.length - 1, Math.floor((p / 100) * times.length))]!.toFixed(2);
console.log(`carts=${N} rules=500 lines=30`);
console.log(`p50=${pct(50)}ms p95=${pct(95)}ms p99=${pct(99)}ms max=${times.at(-1)!.toFixed(2)}ms truncated=${truncatedCount}`);
console.log("worst:", worst);
