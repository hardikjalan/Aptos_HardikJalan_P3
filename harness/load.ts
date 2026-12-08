/**
 * Open-loop HTTP load test: POST /quotes at a FIXED arrival rate through nginx → 2 replicas.
 *
 *   npx tsx harness/load.ts [--url http://localhost:8080] [--rps 200] [--duration 60]
 *                           [--warmup 5] [--seed 1] [--publish-every 0] [--slo 50]
 *                           [--profile realistic|harsh]   (see generate.ts)
 *
 * - Publishes the generated 500-rule set (harness/generate.ts), then sends 30-line carts.
 * - Open loop: request i is DUE at t0 + i/rps whether or not earlier ones finished. Latency is
 *   measured from that due time, so a server stall shows up in every request it delayed
 *   (no "coordinated omission": a closed-loop client that waits would hide it).
 * - --publish-every N republishes a new version every N s during the run, to show swaps
 *   under load do not hurt latency (and, with invariants.ts, that no quote mixes versions).
 * - Prints p50/p90/p95/p99/max, error count, achieved rate, per-replica split and the server's
 *   own Server-Timing breakdown (facts / engine / store). Exits 1 if p95 > --slo or any error.
 * - Writes the full summary to harness/results/load-<time>.json.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { generateCarts, generateRules, type Profile } from "./generate.js";

const arg = (name: string, dflt: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : dflt;
};
const BASE = arg("url", "http://localhost:8080");
const RPS = Number(arg("rps", "200"));
const DURATION = Number(arg("duration", "60"));
const WARMUP = Number(arg("warmup", "5"));
const SEED = Number(arg("seed", "1"));
const PUBLISH_EVERY = Number(arg("publish-every", "0"));
const SLO = Number(arg("slo", "50"));
const PROFILE = arg("profile", "realistic") as Profile;

const rules = generateRules(SEED, 500, { conditions: true, profile: PROFILE });
const bodies = generateCarts(SEED, 3000, { customers: 1000, profile: PROFILE }).map((cart) => JSON.stringify({ cart }));

async function publish(note: string) {
  const res = await fetch(`${BASE}/rulesets`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ rules, note }),
  });
  if (res.status !== 201) throw new Error(`publish failed ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { version: number }).version;
}

interface Sample {
  due: number;
  latency: number; // from due time (includes any queueing on the client)
  service: number; // from actual send
  status: number;
  replica: string;
  version: number | null;
  timing: Record<string, number>;
}

const parseTiming = (h: string | null) =>
  Object.fromEntries((h ?? "").split(",").flatMap((p) => {
    const m = /^\s*(\w+);dur=([\d.]+)/.exec(p);
    return m ? [[m[1]!, Number(m[2])]] : [];
  }));

async function one(i: number, due: number, out: Sample[]) {
  const sent = performance.now();
  let status = 0;
  let replica = "?";
  let version: number | null = null;
  let timing: Record<string, number> = {};
  try {
    const res = await fetch(`${BASE}/quotes`, { method: "POST", headers: { "content-type": "application/json" }, body: bodies[i % bodies.length] });
    status = res.status;
    replica = res.headers.get("x-replica-id") ?? "?";
    timing = parseTiming(res.headers.get("server-timing"));
    const body = (await res.json()) as { version?: number };
    version = body.version ?? null;
  } catch {
    status = -1;
  }
  const end = performance.now();
  out.push({ due, latency: end - due, service: end - sent, status, replica, version, timing });
}

/** Fire requests at exactly `rps` for `seconds`; resolve when all have finished. */
async function run(seconds: number, out: Sample[], startIndex: number) {
  const total = Math.round(seconds * RPS);
  const t0 = performance.now();
  const inflight: Promise<void>[] = [];
  let i = 0;
  await new Promise<void>((resolve) => {
    const tick = () => {
      const now = performance.now();
      while (i < total && t0 + (i * 1000) / RPS <= now) {
        inflight.push(one(startIndex + i, t0 + (i * 1000) / RPS, out));
        i++;
      }
      if (i < total) setTimeout(tick, 1);
      else resolve();
    };
    tick();
  });
  await Promise.all(inflight);
  return (performance.now() - t0) / 1000;
}

const pct = (xs: number[], p: number) => {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
};
const f = (n: number) => (Number.isFinite(n) ? n.toFixed(1).padStart(7) : "      -");
const countBy = (xs: string[]) => xs.reduce<Record<string, number>>((m, x) => ((m[x] = (m[x] ?? 0) + 1), m), {});

// ---------------------------------------------------------------------------------------

const v0 = await publish(`load ${PROFILE} seed ${SEED}`);
console.log(`published v${v0}: ${rules.length} rules; waiting 1 s for both replicas`);
await new Promise((r) => setTimeout(r, 1000));

if (WARMUP > 0) {
  console.log(`warm-up ${WARMUP} s at ${RPS} rps (not measured)`);
  await run(WARMUP, [], 0);
}

const samples: Sample[] = [];
const versionsPublished = [v0];
const publisher = PUBLISH_EVERY > 0
  ? setInterval(() => void publish(`load republish`).then((v) => versionsPublished.push(v)), PUBLISH_EVERY * 1000)
  : null;
console.log(`measuring ${DURATION} s at ${RPS} rps → ${Math.round(DURATION * RPS)} quotes${PUBLISH_EVERY ? `, publishing every ${PUBLISH_EVERY} s` : ""}`);
const elapsed = await run(DURATION, samples, 100_000);
if (publisher) clearInterval(publisher);

const ok = samples.filter((s) => s.status === 201);
const errors = samples.length - ok.length;
const lat = ok.map((s) => s.latency);
const svc = ok.map((s) => s.service);
const timingKeys = ["facts", "engine", "store"];

const summary = {
  at: new Date().toISOString(),
  url: BASE,
  rps: RPS,
  durationS: DURATION,
  seed: SEED,
  profile: PROFILE,
  requests: samples.length,
  errors,
  statuses: countBy(samples.map((s) => String(s.status))),
  achievedRps: Number((samples.length / elapsed).toFixed(1)),
  latencyMs: Object.fromEntries([50, 90, 95, 99].map((p) => [`p${p}`, Number(pct(lat, p).toFixed(2))]).concat([["max", Number(Math.max(...lat).toFixed(2))]])),
  serviceMs: Object.fromEntries([50, 95, 99].map((p) => [`p${p}`, Number(pct(svc, p).toFixed(2))])),
  serverTimingP95Ms: Object.fromEntries(
    timingKeys.map((k) => [k, Number(pct(ok.flatMap((s) => (s.timing[k] !== undefined ? [s.timing[k]!] : [])), 95).toFixed(2))]),
  ),
  byReplica: Object.fromEntries(
    Object.entries(countBy(ok.map((s) => s.replica))).map(([r, n]) => [r, { n, p95: Number(pct(ok.filter((s) => s.replica === r).map((s) => s.latency), 95).toFixed(2)) }]),
  ),
  versionsPublished,
  versionsSeen: countBy(ok.map((s) => String(s.version))),
  slo: { p95Ms: SLO, met: pct(lat, 95) <= SLO && errors === 0 },
};

console.log(`\n${samples.length} requests in ${elapsed.toFixed(1)} s (${summary.achievedRps} rps), errors: ${errors} ${JSON.stringify(summary.statuses)}`);
console.log(`latency ms   p50${f(pct(lat, 50))}  p90${f(pct(lat, 90))}  p95${f(pct(lat, 95))}  p99${f(pct(lat, 99))}  max${f(Math.max(...lat))}`);
console.log(`server  p95  ${timingKeys.map((k) => `${k}${f(summary.serverTimingP95Ms[k]!)}`).join("  ")}`);
console.log(`replicas     ${Object.entries(summary.byReplica).map(([r, v]) => `${r}: ${v.n} (p95 ${v.p95})`).join("   ")}`);
console.log(`versions     published ${versionsPublished.join(", ")}; quotes per version ${JSON.stringify(summary.versionsSeen)}`);
console.log(`\nSLO p95 ≤ ${SLO} ms, no errors: ${summary.slo.met ? "MET" : "NOT MET"}`);

mkdirSync("harness/results", { recursive: true });
const file = `harness/results/load-${summary.at.replace(/[:.]/g, "-")}.json`;
writeFileSync(file, JSON.stringify(summary, null, 2));
console.log(`summary → ${file}`);
process.exit(summary.slo.met ? 0 : 1);
