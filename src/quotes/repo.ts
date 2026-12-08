import type pg from "pg";
import type { Cart } from "../domain/cart.js";
import type { PricingContext } from "../engine/context.js";
import type { PriceResult } from "../engine/price.js";

export interface StoredQuote {
  id: string;
  version: number;
  cart: Cart;
  context: PricingContext;
  result: PriceResult;
  replicaId: string;
}

/** Quotes are written once and never updated; that is what makes replay meaningful. */
export interface QuoteRepo {
  insert(q: StoredQuote): Promise<void>;
  get(id: string): Promise<StoredQuote | null>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PgQuoteRepo implements QuoteRepo {
  constructor(private readonly pool: pg.Pool) {}

  async insert(q: StoredQuote): Promise<void> {
    await this.pool.query(
      `INSERT INTO quotes (id, version, priced_at, customer_id, cart, context, result, total, replica_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        q.id,
        q.version,
        q.context.pricedAt,
        q.cart.customerId ?? null,
        JSON.stringify(q.cart),
        JSON.stringify(q.context),
        JSON.stringify(q.result),
        q.result.total,
        q.replicaId,
      ],
    );
  }

  async get(id: string): Promise<StoredQuote | null> {
    if (!UUID.test(id)) return null;
    const r = await this.pool.query<{ id: string; version: number; cart: Cart; context: PricingContext; result: PriceResult; replica_id: string }>(
      "SELECT id, version, cart, context, result, replica_id FROM quotes WHERE id = $1",
      [id],
    );
    const row = r.rows[0];
    return row
      ? { id: row.id, version: row.version, cart: row.cart, context: row.context, result: row.result, replicaId: row.replica_id }
      : null;
  }
}
