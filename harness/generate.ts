/**
 * Seeded data generator: 500 rules and 30-line carts. Same seed → same data, so a load run,
 * a benchmark and a bug report can all be reproduced exactly.
 *
 *   npx tsx harness/generate.ts [--profile realistic|harsh] [--seed 1] [--rules 500] [--carts 2000] [--out harness/data]
 *
 * Two catalogue profiles (same rule-type mix, same seed handling):
 *  - "realistic" (default for the load test): 3,000 SKUs in 120 categories. A 30-line cart
 *    touches a few dozen of the 500 rules, as in a real shop where most promotions are about
 *    other products.
 *  - "harsh" (stress): 300 SKUs in 20 categories, so a 30-line cart touches most categories
 *    and ~300 of the 500 rules are relevant. Used to find the engine's limits.
 * ~10% of rules carry customer/time/branch conditions (when enabled) so the customer-facts
 * path is exercised too.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Cart } from "../src/domain/cart.js";

export function rng(seed: number) {
  let s = seed >>> 0 || 1;
  const next = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  return {
    next,
    int: (a: number, b: number) => a + Math.floor(next() * (b - a + 1)),
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!,
  };
}

export type Profile = "harsh" | "realistic";
export function catalogue(profile: Profile = "harsh") {
  const nCat = profile === "harsh" ? 20 : 120;
  const nSku = profile === "harsh" ? 300 : 3000;
  const categories = Array.from({ length: nCat }, (_, i) => `cat${i}`);
  const skus = Array.from({ length: nSku }, (_, i) => ({ sku: `sku${i}`, category: categories[i % nCat]! }));
  return { categories, skus };
}
export const BRANCHES = ["blr-01", "blr-02", "mum-01", "del-01"];

export function generateRules(seed = 1, n = 500, opts: { conditions?: boolean; profile?: Profile } = {}): unknown[] {
  const r = rng(seed);
  const { categories: CATEGORIES, skus: SKUS } = catalogue(opts.profile);
  const target = () => (r.next() < 0.5 ? { skus: [r.pick(SKUS).sku, r.pick(SKUS).sku] } : { categories: [r.pick(CATEGORIES)] });
  const discount = () => (r.next() < 0.6 ? { kind: "percent", bps: r.int(500, 3000) } : { kind: "fixed", amount: r.int(50, 600) });
  // Order-level discounts are smaller and rarely stack: several stacked 40% order discounts
  // made every generated cart free, which no shop would publish (the simulation report caught it).
  const orderDiscount = () => (r.next() < 0.6 ? { kind: "percent", bps: r.int(300, 1500) } : { kind: "fixed", amount: r.int(100, 2000) });
  const group = () => (r.next() < 0.3 ? { exclusivityGroup: `g${r.int(0, 15)}` } : {});
  const conditions = () => {
    if (!opts.conditions || r.next() >= 0.1) return {};
    const k = r.int(0, 3);
    if (k === 0) return { conditions: { oncePerDays: 30 } };
    if (k === 1) return { conditions: { nthVisitInMonth: r.int(1, 3) } };
    if (k === 2) return { conditions: { branches: [r.pick(BRANCHES)] } };
    return { conditions: { validFrom: "2026-01-01T00:00:00Z", validTo: "2027-12-31T00:00:00Z" } };
  };
  return Array.from({ length: n }, (_, i) => {
    const x = r.next();
    const base = { id: `R${i}`, priority: r.int(0, 3), ...group(), ...conditions() };
    if (x < 0.55) return { ...base, type: "item_discount", target: target(), discount: discount(), stackable: r.next() < 0.1 };
    if (x < 0.75) return { ...base, type: "buy_x_get_y", buy: { target: target(), qty: r.int(1, 3) }, get: { target: target(), qty: 1 } };
    if (x < 0.97) return { ...base, type: "bundle", items: [{ target: target(), qty: 1 }, { target: target(), qty: r.int(1, 2) }], price: r.int(3500, 9000) }; // 2–3 units averaging ~25.50 each: a modest deal, sometimes none
    return { ...base, type: "order_threshold", minSubtotal: r.int(0, 40_000), discount: orderDiscount(), stackable: r.next() < 0.15 };
  });
}

export function generateCarts(seed = 1, n = 2000, opts: { lines?: number; customers?: number; profile?: Profile } = {}): Cart[] {
  const r = rng(seed * 7919 + 17);
  const { skus: SKUS } = catalogue(opts.profile);
  const lines = opts.lines ?? 30;
  const customers = opts.customers ?? 0;
  return Array.from({ length: n }, () => ({
    ...(customers > 0 && r.next() < 0.7 ? { customerId: `cust${r.int(1, customers)}` } : {}),
    ...(customers > 0 ? { branchId: r.pick(BRANCHES) } : {}),
    lines: Array.from({ length: lines }, (_, i) => {
      const s = r.pick(SKUS);
      return { lineId: `L${i}`, sku: s.sku, category: s.category, unitPrice: r.int(100, 5000), qty: r.int(1, 3) };
    }),
  }));
}

if (import.meta.url === pathToFileURL(process.argv[1]!).href) {
  const arg = (name: string, dflt: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : dflt;
  };
  const seed = Number(arg("seed", "1"));
  const profile = arg("profile", "realistic") as Profile;
  const out = arg("out", "harness/data");
  mkdirSync(out, { recursive: true });
  const rules = generateRules(seed, Number(arg("rules", "500")), { conditions: true, profile });
  const carts = generateCarts(seed, Number(arg("carts", "2000")), { customers: 1000, profile });
  writeFileSync(join(out, "rules.json"), JSON.stringify(rules, null, 1));
  writeFileSync(join(out, "carts.json"), JSON.stringify(carts));
  console.log(`${profile}, seed ${seed}: ${rules.length} rules, ${carts.length} carts → ${out}/`);
}
