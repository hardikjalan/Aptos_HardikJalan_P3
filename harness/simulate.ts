/**
 * Try a draft rule set on recent real carts before publishing it (POST /rulesets/simulate).
 *
 *   npx tsx harness/simulate.ts --rules my-draft.json [--sample 500] [--baseline active|recorded]
 *   npx tsx harness/simulate.ts --seed 2 [--profile realistic]     (generated 500-rule draft)
 *
 * Prints the money change, carts cheaper/dearer, the rules whose effect moved most, unused draft
 * rules, engine time under the draft and any warnings. Writes nothing on the server.
 */
import { readFileSync } from "node:fs";
import { generateRules, type Profile } from "./generate.js";

const arg = (name: string, dflt: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : dflt;
};
const BASE = arg("url", "http://localhost:8080");
const file = arg("rules", "");
const rules = file
  ? (JSON.parse(readFileSync(file, "utf8")) as unknown)
  : generateRules(Number(arg("seed", "2")), 500, { conditions: true, profile: arg("profile", "realistic") as Profile });

const t0 = performance.now();
const res = await fetch(`${BASE}/rulesets/simulate`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ rules, sample: Number(arg("sample", "500")), baseline: arg("baseline", "active") }),
});
const r = (await res.json()) as any;
if (res.status !== 200) {
  console.error(`simulate failed ${res.status}:`, JSON.stringify(r, null, 2));
  process.exit(1);
}
const money = (n: number) => (n / 100).toFixed(2);
console.log(`re-priced ${r.sample.quotes} recent quotes (versions ${JSON.stringify(r.sample.versions)}) in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
console.log(`baseline: ${r.baseline.kind}${r.baseline.version ? ` v${r.baseline.version}` : ""}`);
console.log(`discount given: ${money(r.money.baselineDiscount)} → ${money(r.money.draftDiscount)} (${r.money.deltaDiscount >= 0 ? "+" : ""}${money(r.money.deltaDiscount)}, ${r.money.deltaPct ?? "n/a"}%)`);
console.log(`carts: ${r.carts.cheaper} cheaper, ${r.carts.dearer} dearer, ${r.carts.unchanged} unchanged`);
console.log(`engine under draft: p50 ${r.performance.engineMs.p50} ms, p95 ${r.performance.engineMs.p95} ms, max ${r.performance.engineMs.max} ms, ${r.performance.truncated} truncated`);
console.log(`rules moving most:`);
for (const x of r.rules.slice(0, 8))
  console.log(`  ${x.rule.padEnd(10)} ${String(x.before.carts).padStart(4)} → ${String(x.after.carts).padStart(4)} carts   saving ${money(x.before.saving)} → ${money(x.after.saving)}`);
console.log(`unused draft rules: ${r.unusedDraftRules.length}`);
for (const w of r.warnings) console.log(`WARNING: ${w}`);
