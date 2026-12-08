/** Runtime configuration, read once from the environment. */
export interface Config {
  port: number;
  host: string;
  databaseUrl: string;
  replicaId: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: Number(env.PORT ?? 3000),
    host: env.HOST ?? "0.0.0.0",
    databaseUrl: env.DATABASE_URL ?? "postgres://pricing:pricing@localhost:5432/pricing",
    // Shown in /health and response headers so harness runs can tell replicas apart.
    replicaId: env.REPLICA_ID ?? env.HOSTNAME ?? "local",
  };
}
