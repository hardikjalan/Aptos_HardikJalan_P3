/** Runtime configuration, read once from the environment. */
export interface Config {
  port: number;
  host: string;
  databaseUrl: string;
  replicaId: string;
  /** Fallback poll of the active rule-set pointer (ms). NOTIFY is the fast path. */
  rulesetPollMs: number;
  /** How long a redeemed-but-unconfirmed order holds its once-per-N-days offers. */
  reservationTtlSec: number;
  /** Quotes older than this cannot be redeemed. */
  quoteTtlSec: number;
  /** Engine worker threads per replica; 0 = price on the main thread. */
  engineWorkers: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: Number(env.PORT ?? 3000),
    host: env.HOST ?? "0.0.0.0",
    databaseUrl: env.DATABASE_URL ?? "postgres://pricing:pricing@localhost:5432/pricing",
    // Shown in /health and response headers so harness runs can tell replicas apart.
    replicaId: env.REPLICA_ID ?? env.HOSTNAME ?? "local",
    rulesetPollMs: Number(env.RULESET_POLL_MS ?? 2000),
    reservationTtlSec: Number(env.RESERVATION_TTL_SEC ?? 900),
    quoteTtlSec: Number(env.QUOTE_TTL_SEC ?? 1800),
    engineWorkers: Number(env.ENGINE_WORKERS ?? 0),
  };
}
