import type pg from "pg";
import type { Rule } from "../domain/rules.js";

export interface StoredRuleSet {
  version: number;
  rules: Rule[];
  note: string | null;
  createdAt: string;
}

export interface ActivePointer {
  version: number;
  publishedAt: string;
}

/** Postgres channel replicas LISTEN on; payload is the new version number. */
export const PUBLISH_CHANNEL = "ruleset_published";

/** Persistence for versioned rule sets. Interface so the HTTP layer can be tested without Postgres. */
export interface RuleSetRepo {
  /** Store `rules` as the next version AND make it live, atomically. */
  publish(rules: Rule[], note?: string): Promise<ActivePointer>;
  active(): Promise<ActivePointer | null>;
  get(version: number): Promise<StoredRuleSet | null>;
}

const PUBLISH_LOCK = 724_032;

export class PgRuleSetRepo implements RuleSetRepo {
  constructor(private readonly pool: pg.Pool) {}

  /**
   * One transaction: allocate version = max + 1, insert the immutable rule set, move the
   * pointer, log it, NOTIFY. Postgres delivers NOTIFY only on COMMIT, so no replica can hear
   * about a version that is not durably live, and a failed publish changes nothing.
   * The advisory lock serialises concurrent publishes so max + 1 cannot collide.
   */
  async publish(rules: Rule[], note?: string): Promise<ActivePointer> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [PUBLISH_LOCK]);
      const prev = await client.query<{ version: number }>("SELECT version FROM active_rule_set WHERE id = 1");
      const ins = await client.query<{ version: number }>(
        `INSERT INTO rule_sets (version, rules, rule_count, note)
         SELECT COALESCE(MAX(version), 0) + 1, $1::jsonb, $2, $3 FROM rule_sets
         RETURNING version`,
        [JSON.stringify(rules), rules.length, note ?? null],
      );
      const version = ins.rows[0]!.version;
      const ptr = await client.query<{ published_at: Date }>(
        `INSERT INTO active_rule_set (id, version, published_at) VALUES (1, $1, clock_timestamp())
         ON CONFLICT (id) DO UPDATE SET version = EXCLUDED.version, published_at = EXCLUDED.published_at
         RETURNING published_at`,
        [version],
      );
      const publishedAt = ptr.rows[0]!.published_at;
      await client.query("INSERT INTO publish_log (version, previous_version, published_at) VALUES ($1, $2, $3)", [
        version,
        prev.rows[0]?.version ?? null,
        publishedAt,
      ]);
      await client.query("SELECT pg_notify($1, $2)", [PUBLISH_CHANNEL, String(version)]);
      await client.query("COMMIT");
      return { version, publishedAt: publishedAt.toISOString() };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async active(): Promise<ActivePointer | null> {
    const r = await this.pool.query<{ version: number; published_at: Date }>(
      "SELECT version, published_at FROM active_rule_set WHERE id = 1",
    );
    const row = r.rows[0];
    return row ? { version: row.version, publishedAt: row.published_at.toISOString() } : null;
  }

  async get(version: number): Promise<StoredRuleSet | null> {
    const r = await this.pool.query<{ version: number; rules: Rule[]; note: string | null; created_at: Date }>(
      "SELECT version, rules, note, created_at FROM rule_sets WHERE version = $1",
      [version],
    );
    const row = r.rows[0];
    return row ? { version: row.version, rules: row.rules, note: row.note, createdAt: row.created_at.toISOString() } : null;
  }
}
