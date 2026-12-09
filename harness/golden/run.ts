/**
 * Golden-pack runner. Prices all 40 carts and compares with the hand-computed totals,
 * the exhaustive brute-force oracle, and the greedy baseline.
 *
 *   npx tsx harness/golden/run.ts                         # in-process engine
 *   npx tsx harness/golden/run.ts --url http://localhost:8080   # through the live API
 *
 * Exits non-zero if any cart is wrong.
 */
import { parseRuleSet } from "../../src/domain/rules.js";
import { compileRuleSet } from "../../src/engine/compile.js";
import type { PricingContext } from "../../src/engine/context.js";
import { priceCart, type PriceResult } from "../../src/engine/price.js";
import { bruteForceSaving } from "../brute-force.js";
import { priceGreedy } from "../greedy.js";
import { GOLDEN, type GoldenCase } from "./cases.js";

export const PRICED_AT = "2026-08-03T10:00:00Z";

export function contextFor(c: GoldenCase): PricingContext {
  return { pricedAt: PRICED_AT, ...c.context };
}

export function compiledFor(c: GoldenCase) {
  const parsed = parseRuleSet(c.rules);
  if (!parsed.ok) throw new Error(`${c.id}: invalid rules\n${parsed.errors.join("\n")}`);
  return compileRuleSet(parsed.value, 1);
}

export interface GoldenRow {
  id: string;
  title: string;
  expected: number;
  engine: number;
  bruteForce: number;
  greedy: number;
  greedyWrong: boolean;
  problems: string[];
}

/** Check one priced result against everything the golden case asserts. */
export function checkCase(c: GoldenCase, q: PriceResult): GoldenRow {
  const rs = compiledFor(c);
  const ctx = contextFor(c);
  const problems: string[] = [];
  const bruteForce = q.subtotal - bruteForceSaving(rs, c.cart, ctx);
  const greedy = priceGreedy(rs, c.cart, ctx).total;
  if (q.total !== c.expectedTotal) problems.push(`total ${q.total} ≠ expected ${c.expectedTotal}`);
  if (bruteForce !== c.expectedTotal) problems.push(`hand-computed ${c.expectedTotal} ≠ brute force ${bruteForce}`);
  if (c.expectApplied) {
    const got = q.trace.applied.map((a) => a.rule).sort();
    if (got.join() !== [...c.expectApplied].sort().join()) problems.push(`applied [${got}] ≠ expected [${c.expectApplied}]`);
  }
  if (c.expectShares && q.lines.map((l) => l.orderDiscountShare).join() !== c.expectShares.join()) {
    problems.push(`shares [${q.lines.map((l) => l.orderDiscountShare)}] ≠ [${c.expectShares}]`);
  }
  if ((greedy !== c.expectedTotal) !== Boolean(c.greedyWrong)) problems.push(`greedyWrong flag wrong (greedy=${greedy})`);
  // money invariants
  if (q.lines.reduce((s, l) => s + l.net, 0) !== q.total) problems.push("Σ line net ≠ total");
  if (q.lines.reduce((s, l) => s + l.orderDiscountShare, 0) !== q.orderDiscount) problems.push("Σ order shares ≠ order discount");
  if (q.trace.applied.reduce((s, a) => s + a.saving, 0) !== q.totalDiscount) problems.push("Σ applied savings ≠ total discount");
  if (q.trace.search.truncated) problems.push("search truncated");
  return { id: c.id, title: c.title, expected: c.expectedTotal, engine: q.total, bruteForce, greedy, greedyWrong: greedy !== c.expectedTotal, problems };
}

async function priceViaApi(url: string, c: GoldenCase): Promise<PriceResult> {
  const res = await fetch(`${url}/price`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ rules: c.rules, cart: c.cart, context: contextFor(c) }),
  });
  if (!res.ok) throw new Error(`${c.id}: HTTP ${res.status} ${await res.text()}`);
  return (await res.json()) as PriceResult;
}

async function main() {
  const urlArg = process.argv.indexOf("--url");
  const url = urlArg > 0 ? process.argv[urlArg + 1] : undefined;
  const rows: GoldenRow[] = [];
  for (const c of GOLDEN) {
    const q = url ? await priceViaApi(url, c) : priceCart(compiledFor(c), c.cart, contextFor(c));
    rows.push(checkCase(c, q));
  }
  const pad = (s: string | number, n: number) => String(s).padEnd(n);
  console.log(`Golden pack: 40 carts with hand-checked totals, ${url ? `priced via ${url}` : "priced by the engine in-process"}`);
  console.log(`Amounts are in minor units (cents). "greedy" = a naive engine that always takes the biggest deal first;`);
  console.log(`✗ marks carts where greedy gets the price wrong. "ok" = the engine's total equals the expected total.\n`);
  console.log(`${pad("id", 5)}${pad("expected", 10)}${pad("engine", 9)}${pad("greedy", 9)}${pad("", 5)}what the cart tests`);
  for (const r of rows) {
    const mark = r.problems.length ? "FAIL" : "ok";
    const g = r.greedyWrong ? `${r.greedy}✗` : String(r.greedy);
    console.log(`${pad(r.id, 5)}${pad(r.expected, 10)}${pad(r.engine, 9)}${pad(g, 9)}${pad(mark, 5)}${r.title}`);
    for (const p of r.problems) console.log(`      ↳ ${p}`);
  }
  const failed = rows.filter((r) => r.problems.length);
  const greedyWrong = rows.filter((r) => r.greedyWrong).length;
  console.log(`\n${rows.length - failed.length} of ${rows.length} carts priced correctly by the engine · greedy would get ${greedyWrong} of them wrong (✗)`);
  process.exit(failed.length ? 1 : 0);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop()!)) {
  await main();
}
