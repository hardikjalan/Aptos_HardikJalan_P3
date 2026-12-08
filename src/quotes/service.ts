import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { CustomerFactsRepo } from "../customers/facts.js";
import type { Cart } from "../domain/cart.js";
import type { PricingContext } from "../engine/context.js";
import { priceCart, type PriceResult } from "../engine/price.js";
import type { SnapshotStore } from "../rulesets/snapshot-store.js";
import type { QuoteRepo, StoredQuote } from "./repo.js";

export class ServiceUnavailable extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export interface QuoteResponse extends PriceResult {
  quoteId: string;
  pricedAt: string;
}

/** Where a quote's time went (ms), for the Server-Timing header and the load harness. */
export interface QuoteTimings {
  facts?: number;
  engine?: number;
  store?: number;
}

export interface ReplayResponse {
  quoteId: string;
  version: number;
  match: boolean;
  originalTotal: number;
  replayedTotal: number;
  /** JSON paths that differ (empty when match). */
  differences: string[];
  replayed: PriceResult;
}

/**
 * Quote = (one snapshot) + (customer facts read once) + pure engine, then store the inputs.
 * Replay = load inputs + compile that version + pure engine, then compare.
 */
export class QuoteService {
  constructor(
    private readonly deps: {
      store: SnapshotStore;
      quotes: QuoteRepo;
      facts: CustomerFactsRepo;
      replicaId: string;
      now: () => Date;
      /** Where the engine runs. Default: in-process. The server passes the worker pool. */
      pricer?: (version: number, cart: Cart, ctx: PricingContext) => Promise<PriceResult>;
    },
  ) {}

  async create(cart: Cart, timings: QuoteTimings = {}): Promise<QuoteResponse> {
    // Grab the reference ONCE: everything below prices against this version, even if a
    // publish swaps the store while we await the customer facts.
    const snap = this.deps.store.current();
    if (!snap) throw new ServiceUnavailable("no_published_rule_set", "no rule set has been published yet");

    const pricedAt = this.deps.now().toISOString();
    let customer: PricingContext["customer"];
    if (cart.customerId) {
      try {
        const t = performance.now();
        customer = await this.deps.facts.get(cart.customerId, pricedAt);
        timings.facts = performance.now() - t;
      } catch (err) {
        throw new ServiceUnavailable("customer_facts_unavailable", (err as Error).message);
      }
    }
    const context: PricingContext = { pricedAt, ...(cart.branchId ? { branchId: cart.branchId } : {}), ...(customer ? { customer } : {}) };
    const t0 = performance.now();
    const result = this.deps.pricer
      ? await this.deps.pricer(snap.version, cart, context)
      : priceCart(snap.compiled, cart, context);
    timings.engine = performance.now() - t0;
    const quote: StoredQuote = { id: randomUUID(), version: snap.version, cart, context, result, replicaId: this.deps.replicaId };
    const t1 = performance.now();
    try {
      await this.deps.quotes.insert(quote);
    } catch (err) {
      // Fail closed: a quote we could not store cannot be redeemed or replayed, so do not hand it out.
      throw new ServiceUnavailable("quote_store_unavailable", (err as Error).message);
    }
    timings.store = performance.now() - t1;
    return { quoteId: quote.id, pricedAt, ...result };
  }

  async get(id: string): Promise<StoredQuote | null> {
    return this.deps.quotes.get(id);
  }

  recent(limit: number): Promise<StoredQuote[]> {
    return this.deps.quotes.recent(limit);
  }

  async replay(id: string): Promise<ReplayResponse | null> {
    const q = await this.deps.quotes.get(id);
    if (!q) return null;
    const rs = await this.deps.store.forVersion(q.version);
    if (!rs) throw new Error(`quote ${id} references missing rule set version ${q.version}`);
    const replayed = priceCart(rs, q.cart, q.context);
    // Compare as JSON values: the stored result went through JSONB (key order not kept,
    // undefined fields dropped), so normalise the fresh one the same way.
    const fresh = JSON.parse(JSON.stringify(replayed)) as PriceResult;
    const differences = isDeepStrictEqual(q.result, fresh) ? [] : diffPaths(q.result, fresh);
    return {
      quoteId: q.id,
      version: q.version,
      match: differences.length === 0,
      originalTotal: q.result.total,
      replayedTotal: replayed.total,
      differences,
      replayed,
    };
  }
}

/** First few JSON paths where two values differ — enough to debug a replay mismatch. */
export function diffPaths(a: unknown, b: unknown, path = "$", out: string[] = [], limit = 20): string[] {
  if (out.length >= limit) return out;
  if (a === b) return out;
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
  if (!isObj(a) || !isObj(b) || Array.isArray(a) !== Array.isArray(b)) {
    out.push(path);
    return out;
  }
  if (Array.isArray(a) && Array.isArray(b) && a.length !== b.length) out.push(`${path}.length`);
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of [...keys].sort()) diffPaths(a[k], b[k], Array.isArray(a) ? `${path}[${k}]` : `${path}.${k}`, out, limit);
  return out;
}
