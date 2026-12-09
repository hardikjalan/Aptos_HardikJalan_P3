/**
 * Quick in-process benchmark of the pricing engine alone (no HTTP, no DB):
 * 500 random rules, random 30-line carts. Prints p50/p95/max and the worst search.
 *   npx tsx harness/bench-engine.ts [carts=500] [seed=1] [harsh|realistic]
 */
import { compileRuleSet } from "../src/engine/compile.js";
import { priceCart } from "../src/engine/price.js";
import { parseRuleSet } from "../src/domain/rules.js";
import type { Cart } from "../src/domain/cart.js";
import { generateCarts, generateRules, type Profile } from "./generate.js";

const N = Number(process.argv[2] ?? 500);
const seed = Number(process.argv[3] ?? 1);
const profile = (process.argv[4] ?? "harsh") as Profile;

// Same generator as the load test (harness/generate.ts), without customer conditions.
const parsed = parseRuleSet(generateRules(seed, 500, { profile }));
if (!parsed.ok) throw new Error(parsed.errors.slice(0, 5).join("; "));
const rs = compileRuleSet(parsed.value, 1);
const carts: Cart[] = generateCarts(seed, N, { profile });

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
console.log(`carts=${N} rules=500 lines=30 profile=${profile}`);
console.log(`p50=${pct(50)}ms p95=${pct(95)}ms p99=${pct(99)}ms max=${times.at(-1)!.toFixed(2)}ms truncated=${truncatedCount}`);
console.log(`(engine time per cart, no HTTP or database; "truncated" = carts where the search hit its step budget and returned the best price found)`);
console.log(`slowest cart: ${worst.ms.toFixed(1)} ms, ${worst.nodes} search steps, ${worst.candidates} candidate deal applications${worst.truncated ? ", truncated" : ""}`);
