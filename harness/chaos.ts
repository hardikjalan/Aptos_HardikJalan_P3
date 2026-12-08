/**
 * Failure drill against the running compose stack. Keeps a steady stream of quotes AND
 * redemptions going through nginx while it breaks things, and counts what clients saw.
 *
 *   docker compose up --build -d
 *   npx tsx harness/chaos.ts [--url http://localhost:8080] [--rps 40] [--phase 8]
 *
 * Phases (each --phase seconds of traffic):
 *   1. steady            nothing broken (control)
 *   2. app2 stopped      graceful SIGTERM: drains in-flight requests, nginx routes to app1
 *   3. app1 killed       SIGKILL mid-traffic: requests on it at that instant are lost
 *   4. postgres restart  both replicas lose the database for a few seconds
 *   5. recovered         everything back
 *
 * A redemption that fails is retried by the "client" with the SAME Idempotency-Key, as a real
 * till would. At the end: every redemption that eventually succeeded produced exactly one order,
 * and no response anywhere was a 500 (failures must be 502/503/504, which clients can retry).
 * Exits 1 otherwise. Run `npm run invariants` afterwards to check nothing stored is wrong.
 */
import { exec, execSync } from "node:child_process";

const arg = (name: string, dflt: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : dflt;
};
const BASE = arg("url", "http://localhost:8080");
const RPS = Number(arg("rps", "40"));
const PHASE_S = Number(arg("phase", "8"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sh = (cmd: string) => {
  console.log(`  $ ${cmd}`);
  execSync(cmd, { stdio: "ignore" });
};
/** Fire-and-forget, so traffic keeps flowing while docker acts (execSync would pause it). */
const shAsync = (cmd: string) => {
  console.log(`  $ ${cmd}   (traffic continues)`);
  exec(cmd);
};

const RULES = [
  { id: "SHIRT20", type: "item_discount", target: { categories: ["shirts"] }, discount: { kind: "percent", bps: 2000 } },
  { id: "WELCOME", type: "order_threshold", minSubtotal: 0, discount: { kind: "fixed", amount: 300 }, stackable: true, conditions: { oncePerDays: 30 } },
];
const cart = (i: number) => ({
  customerId: `chaos-${Date.now()}-${i}`,
  lines: [{ lineId: "1", sku: "shirt", category: "shirts", unitPrice: 2500, qty: 2 }],
});

type Tally = Record<string, number>;
const phases: { name: string; quotes: Tally; redeems: Tally }[] = [];
const keys: { key: string; ok: boolean; orderIds: Set<string> }[] = [];

async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  try {
    const res = await fetch(`${BASE}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  } catch {
    return { status: -1, body: {} }; // connection reset / timeout
  }
}

/** One customer journey: quote, then redeem with retries on the same key. */
async function journey(i: number, t: { quotes: Tally; redeems: Tally }) {
  const q = await post("/quotes", { cart: cart(i) });
  t.quotes[q.status] = (t.quotes[q.status] ?? 0) + 1;
  if (q.status !== 201 || i % 3 !== 0) return; // a third of quotes are redeemed
  const k = { key: `chaos-${process.pid}-${i}`, ok: false, orderIds: new Set<string>() };
  keys.push(k);
  for (let attempt = 0; attempt < 8 && !k.ok; attempt++) {
    const r = await post("/orders", { quoteId: q.body.quoteId }, { "idempotency-key": k.key });
    t.redeems[r.status] = (t.redeems[r.status] ?? 0) + 1;
    if (typeof r.body.orderId === "string") k.orderIds.add(r.body.orderId);
    if (r.status === 201 || r.status === 200) k.ok = true;
    else await sleep(500 * (attempt + 1));
  }
}

async function phase(name: string, during?: () => void) {
  const t = { quotes: {} as Tally, redeems: {} as Tally };
  phases.push({ name, ...t });
  console.log(`phase: ${name}`);
  const jobs: Promise<void>[] = [];
  const total = PHASE_S * RPS;
  for (let i = 0; i < total; i++) {
    if (i === Math.floor(total / 4)) during?.();
    jobs.push(journey(phases.length * 100_000 + i, t));
    await sleep(1000 / RPS);
  }
  await Promise.all(jobs);
}

async function waitHealthy(url: string) {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) })).status === 200) return;
    } catch {}
    await sleep(500);
  }
  throw new Error(`${url} did not become healthy`);
}

const pub = await post("/rulesets", { rules: RULES, note: "chaos drill" });
if (pub.status !== 201) throw new Error(`publish failed: ${pub.status}`);
await sleep(1000);

await phase("steady");
await phase("app2 stopped (graceful)", () => shAsync("docker compose stop -t 10 app2"));
sh("docker compose start app2");
await waitHealthy("http://localhost:8082");
await phase("app1 killed (SIGKILL)", () => shAsync("docker compose kill -s SIGKILL app1"));
sh("docker compose start app1");
await waitHealthy("http://localhost:8081");
await phase("postgres restart", () => shAsync("docker compose restart -t 5 postgres"));
await waitHealthy("http://localhost:8081");
await waitHealthy("http://localhost:8082");
await phase("recovered");

console.log("\nphase                       quotes by status            redeem attempts by status");
for (const p of phases) console.log(`${p.name.padEnd(28)}${JSON.stringify(p.quotes).padEnd(28)}${JSON.stringify(p.redeems)}`);

const fiveHundreds = phases.reduce((n, p) => n + (p.quotes["500"] ?? 0) + (p.redeems["500"] ?? 0), 0);
const doubled = keys.filter((k) => k.orderIds.size > 1);
const failed = keys.filter((k) => !k.ok);
console.log(`\nredemptions: ${keys.length}, succeeded ${keys.length - failed.length}, gave up ${failed.length}, more than one order for a key ${doubled.length}`);
console.log(`500 responses: ${fiveHundreds}`);
const steady = phases[0]!;
const steadyClean = Object.keys(steady.quotes).every((s) => s === "201");
const recoveredClean = Object.keys(phases.at(-1)!.quotes).every((s) => s === "201");
const ok = fiveHundreds === 0 && doubled.length === 0 && failed.length === 0 && steadyClean && recoveredClean;
console.log(ok ? "\nchaos drill passed" : "\nchaos drill FAILED");
process.exit(ok ? 0 : 1);
