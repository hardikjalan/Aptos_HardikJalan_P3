import pg from "pg";
import { PUBLISH_CHANNEL } from "./repo.js";
import type { SnapshotStore } from "./snapshot-store.js";

export interface ListenerOptions {
  connectionString: string;
  /** Fallback poll of the active pointer, in ms. Covers missed NOTIFYs. 0 disables. */
  pollMs: number;
  log?: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };
}

export interface PublishListener {
  stop(): Promise<void>;
}

/**
 * Keeps a SnapshotStore in step with the published version.
 *
 * Fast path: a dedicated connection LISTENs on the publish channel; each NOTIFY triggers a
 * refresh (sub-second convergence). Safety net: a poll every `pollMs` re-reads the pointer,
 * so a NOTIFY lost during a connection blip delays a replica by at most one poll interval.
 * After a reconnect we refresh immediately, since NOTIFYs sent while disconnected are gone.
 */
export function startPublishListener(store: SnapshotStore, opts: ListenerOptions): PublishListener {
  let stopped = false;
  let client: pg.Client | null = null;
  let retryTimer: NodeJS.Timeout | null = null;
  let backoff = 500;

  const refresh = (why: string) => {
    store.refresh().catch((err: Error) => opts.log?.warn({ err: err.message, why }, "rule set refresh failed"));
  };

  const connect = async () => {
    if (stopped) return;
    const c = new pg.Client({ connectionString: opts.connectionString });
    client = c;
    c.on("notification", (msg) => {
      if (msg.channel === PUBLISH_CHANNEL) refresh(`notify:${msg.payload}`);
    });
    const onLost = (err?: Error) => {
      if (stopped || client !== c) return;
      client = null;
      opts.log?.warn({ err: err?.message }, "LISTEN connection lost; reconnecting");
      c.end().catch(() => {});
      retryTimer = setTimeout(() => void connect(), backoff);
      backoff = Math.min(backoff * 2, 10_000);
    };
    c.on("error", onLost);
    c.on("end", () => onLost());
    try {
      await c.connect();
      await c.query(`LISTEN ${PUBLISH_CHANNEL}`);
      backoff = 500;
      refresh("listen-connected");
    } catch (err) {
      onLost(err as Error);
    }
  };

  void connect();
  const poll = opts.pollMs > 0 ? setInterval(() => refresh("poll"), opts.pollMs) : null;
  poll?.unref();

  return {
    async stop() {
      stopped = true;
      if (poll) clearInterval(poll);
      if (retryTimer) clearTimeout(retryTimer);
      const c = client;
      client = null;
      await c?.end().catch(() => {});
    },
  };
}
