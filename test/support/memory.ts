import type { CustomerFacts, CustomerFactsRepo } from "../../src/customers/facts.js";
import type { Rule } from "../../src/domain/rules.js";
import type { QuoteRepo, StoredQuote } from "../../src/quotes/repo.js";
import type { ActivePointer, RuleSetRepo, StoredRuleSet } from "../../src/rulesets/repo.js";

/** In-memory stand-ins so HTTP/service behaviour is tested without Postgres. Round-trip through JSON like JSONB does. */
const roundTrip = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export class MemoryRuleSetRepo implements RuleSetRepo {
  versions = new Map<number, StoredRuleSet>();
  pointer: ActivePointer | null = null;
  /** Lets a test serve a stale pointer to simulate a slow poll. */
  activeOverride: (() => ActivePointer | null) | null = null;

  async publish(rules: Rule[], note?: string): Promise<ActivePointer> {
    const version = this.versions.size + 1;
    const at = new Date(Date.UTC(2026, 7, 3, 9, 0, version)).toISOString();
    this.versions.set(version, { version, rules: roundTrip(rules), note: note ?? null, createdAt: at });
    this.pointer = { version, publishedAt: at };
    return this.pointer;
  }
  async active() {
    return this.activeOverride ? this.activeOverride() : this.pointer;
  }
  async get(version: number) {
    return this.versions.get(version) ?? null;
  }
}

export class MemoryQuoteRepo implements QuoteRepo {
  rows = new Map<string, StoredQuote>();
  async insert(q: StoredQuote) {
    if (this.failInsert) throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
    this.rows.set(q.id, roundTrip(q));
  }
  async get(id: string) {
    return this.rows.get(id) ?? null;
  }
  async recent(limit: number) {
    return [...this.rows.values()].reverse().slice(0, limit);
  }
  /** Makes insert() throw, like a database that has gone away. */
  failInsert = false;
}

export class MemoryFacts implements CustomerFactsRepo {
  facts = new Map<string, Omit<CustomerFacts, "id">>();
  /** Optional gate: get() waits on it (to interleave a publish mid-quote). */
  gate: Promise<void> | null = null;
  fail = false;
  async get(customerId: string): Promise<CustomerFacts> {
    if (this.gate) await this.gate;
    if (this.fail) throw new Error("db timeout");
    const f = this.facts.get(customerId) ?? { visitsThisMonth: 0, claimedRuleIds: [] };
    return { id: customerId, ...f };
  }
}
