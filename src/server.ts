import pg from "pg";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { PgCustomerFactsRepo } from "./customers/facts.js";
import { migrate } from "./db/migrate.js";
import { EnginePool } from "./engine/pool.js";
import { OrderService } from "./orders/service.js";
import { PgQuoteRepo } from "./quotes/repo.js";
import { QuoteService } from "./quotes/service.js";
import { startPublishListener } from "./rulesets/listener.js";
import { PgRuleSetRepo } from "./rulesets/repo.js";
import { SnapshotStore } from "./rulesets/snapshot-store.js";

const config = loadConfig();
// Short timeouts: a slow database must fail a quote fast, not pile requests up behind it.
const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 10,
  connectionTimeoutMillis: 2000,
  statement_timeout: 2000,
});
pool.on("error", (err) => console.error("idle pg client error", err.message));

// Wait for Postgres (it may still be starting), then migrate. Advisory lock inside makes
// concurrent replica start-ups safe.
for (let attempt = 1; ; attempt++) {
  try {
    await migrate(pool);
    break;
  } catch (err) {
    if (attempt >= 30) throw err;
    console.error(`migrate attempt ${attempt} failed: ${(err as Error).message}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

const ruleSets = new PgRuleSetRepo(pool);
const store = new SnapshotStore(ruleSets, {
  onSwap: (from, to) => app.log.info({ from, to }, "rule set swapped"),
});
const engine =
  config.engineWorkers > 0
    ? new EnginePool(config.engineWorkers, async (v) => {
        const stored = await ruleSets.get(v);
        if (!stored) throw new Error(`rule set v${v} not found`);
        return stored.rules;
      })
    : null;
const quotes = new QuoteService({
  store,
  quotes: new PgQuoteRepo(pool),
  facts: new PgCustomerFactsRepo(pool),
  replicaId: config.replicaId,
  now: () => new Date(),
  ...(engine ? { pricer: (v, cart, ctx) => engine.price(v, cart, ctx) } : {}),
});

const orders = new OrderService({
  pool,
  store,
  quotes,
  config: { reservationTtlSec: config.reservationTtlSec, quoteTtlSec: config.quoteTtlSec },
});

let draining = false;
const app = buildApp({
  replicaId: config.replicaId,
  isDraining: () => draining,
  pingDb: async () => {
    await pool.query("SELECT 1");
  },
  pricing: { ruleSets, store, quotes, orders },
});

await store.refresh();
const listener = startPublishListener(store, {
  connectionString: config.databaseUrl,
  pollMs: config.rulesetPollMs,
  log: app.log,
});

/** How long a stopping replica keeps serving with "Connection: close" before it closes. */
const DRAIN_MS = 1500;

async function shutdown(signal: string): Promise<void> {
  if (draining) return;
  // Drain first: nginx keeps idle keep-alive connections to us and may send a request on one
  // just as we close it (seen as a 502 in the chaos drill). Answering with Connection: close
  // for a moment makes nginx retire those connections while we are still serving.
  draining = true;
  app.log.info({ signal, drainMs: DRAIN_MS }, "draining");
  await new Promise((r) => setTimeout(r, DRAIN_MS));
  await app.close();
  await listener.stop();
  await engine?.close();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await app.listen({ port: config.port, host: config.host });
