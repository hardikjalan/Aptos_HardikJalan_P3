import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { Cart } from "../domain/cart.js";
import { netPaid, refundForReturnedLines } from "../domain/refund.js";
import type { PriceResult } from "../engine/price.js";
import type { QuoteResponse, QuoteService } from "../quotes/service.js";
import type { SnapshotStore } from "../rulesets/snapshot-store.js";

export type OrderStatus = "PENDING" | "CONFIRMED" | "ABANDONED";

export interface OrderBody {
  orderId: string;
  quoteId: string;
  status: OrderStatus;
  customerId: string | null;
  total: number;
  /** once-per-N-days rules this order holds a claim on. */
  claims: string[];
  /** Claims are reserved until this time; confirm before then (or they may be taken by another order). */
  reservedUntil: string | null;
}

/** HTTP status + body. Services return these instead of throwing for expected outcomes. */
export interface Outcome<T = unknown> {
  status: number;
  body: T;
}

export interface OrderConfig {
  /** How long a reservation holds an offer for an unconfirmed order. */
  reservationTtlSec: number;
  /** Quotes older than this cannot be redeemed (prices/rules may have moved on). */
  quoteTtlSec: number;
}

interface QuoteRow {
  id: string;
  version: number;
  customer_id: string | null;
  cart: Cart;
  result: PriceResult;
  fresh: boolean;
}

/**
 * Redemption: quote → PENDING order with RESERVED claims → confirm (CONFIRMED) or cancel/expire.
 *
 * The once-per-N-days guarantee rests on ONE statement per claimed rule:
 *
 *   INSERT INTO offer_claims ... ON CONFLICT (customer_id, rule_id)
 *   DO UPDATE SET <take it> WHERE <the existing claim is free>
 *
 * The (customer_id, rule_id) primary key means every claimant, on any replica, has to go
 * through the same row. Postgres makes a second inserter wait for the first transaction to
 * finish, then evaluates the WHERE against the committed row: exactly one wins. Time is the
 * database clock (now()), so replicas with skewed clocks cannot disagree about expiry.
 */
export class OrderService {
  constructor(
    private readonly deps: {
      pool: pg.Pool;
      store: SnapshotStore;
      quotes: QuoteService;
      config: OrderConfig;
    },
  ) {}

  async redeem(quoteId: string, idempotencyKey: string): Promise<Outcome> {
    const { pool, config } = this.deps;
    const client = await pool.connect();
    const lost: string[] = [];
    let quote: QuoteRow | undefined;
    try {
      await client.query("BEGIN");
      quote = (
        await client.query<QuoteRow>(
          `SELECT id, version, customer_id, cart, result, priced_at > now() - make_interval(secs => $2) AS fresh
             FROM quotes WHERE id = $1`,
          [quoteId, config.quoteTtlSec],
        )
      ).rows[0];
      if (!quote) return await rollback(client, { status: 404, body: { error: "quote_not_found" } });

      const claims = await this.claimableRules(quote);

      // 1. Idempotency: the key is UNIQUE. A concurrent request with the same key waits here
      //    for ours to commit, then gets nothing back and returns our stored answer.
      const orderId = randomUUID();
      const ins = await client.query(
        `INSERT INTO orders (id, quote_id, customer_id, status, idempotency_key, total, result, claim_rule_ids)
         VALUES ($1, $2, $3, 'PENDING', $4, $5, '{}', $6)
         ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
        [orderId, quote.id, quote.customer_id, idempotencyKey, quote.result.total, claims.map((c) => c.ruleId)],
      );
      if (ins.rowCount === 0) {
        await client.query("ROLLBACK");
        return this.replayIdempotent(idempotencyKey, quoteId);
      }
      // Checked after the idempotency insert so a retry of a successful redeem still gets its answer.
      if (!quote.fresh) return await rollback(client, { status: 410, body: { error: "quote_expired" } });

      // 2. Claim each once-per-N-days rule (sorted, so two orders never lock rows in opposite order).
      for (const c of claims) {
        const r = await client.query(
          `INSERT INTO offer_claims (customer_id, rule_id, status, order_id, window_days, claimed_at, expires_at)
           VALUES ($1, $2, 'RESERVED', $3, $4, now(), now() + make_interval(secs => $5))
           ON CONFLICT (customer_id, rule_id) DO UPDATE
             SET status = 'RESERVED', order_id = EXCLUDED.order_id, window_days = EXCLUDED.window_days,
                 claimed_at = EXCLUDED.claimed_at, expires_at = EXCLUDED.expires_at
           WHERE offer_claims.status = 'RELEASED'
              OR (offer_claims.status = 'RESERVED'  AND offer_claims.expires_at <= now())
              OR (offer_claims.status = 'CONFIRMED' AND offer_claims.claimed_at <= now() - make_interval(days => offer_claims.window_days))
           RETURNING rule_id`,
          [quote.customer_id, c.ruleId, orderId, c.windowDays, config.reservationTtlSec],
        );
        if (r.rowCount === 0) lost.push(c.ruleId);
      }
      if (lost.length > 0) {
        await client.query("ROLLBACK"); // the order and any claims we did take vanish together
      } else {
        const body = await this.finishOrder(client, orderId);
        await client.query("COMMIT");
        return { status: 201, body };
      }
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      if ((err as { code?: string; constraint?: string }).constraint === "orders_quote_once") {
        return { status: 409, body: { error: "quote_already_redeemed" } };
      }
      throw err;
    } finally {
      client.release();
    }

    // 3. Lost a race: price the same cart again. The fresh customer facts now include the
    //    winner's claim, so the offer is rejected with already_redeemed_in_window in the trace.
    let repriced: QuoteResponse | null = null;
    try {
      repriced = await this.deps.quotes.create(quote!.cart);
    } catch {
      /* re-pricing is best-effort; the 409 itself is the answer */
    }
    return { status: 409, body: { error: "offer_already_claimed", lost, repriced } };
  }

  async get(orderId: string): Promise<OrderBody | null> {
    if (!isUuid(orderId)) return null;
    const r = await this.deps.pool.query("SELECT result, status FROM orders WHERE id = $1", [orderId]);
    const row = r.rows[0] as { result: OrderBody; status: OrderStatus } | undefined;
    return row ? { ...row.result, status: row.status } : null;
  }

  /**
   * How much to refund if the customer returns these lines of a confirmed order: what was
   * actually paid for them, i.e. the line price minus its unit discounts and minus its exact
   * share of any order-level discount, as stored on the quote. Read-only: it computes the
   * amount, it does not record a return (that belongs to a returns system).
   */
  async refundAmount(orderId: string, lineIds: readonly string[]): Promise<Outcome> {
    if (!isUuid(orderId)) return { status: 404, body: { error: "not_found" } };
    const r = await this.deps.pool.query(
      "SELECT o.status, q.result FROM orders o JOIN quotes q ON q.id = o.quote_id WHERE o.id = $1",
      [orderId],
    );
    const row = r.rows[0] as { status: OrderStatus; result: PriceResult } | undefined;
    if (!row) return { status: 404, body: { error: "not_found" } };
    if (row.status !== "CONFIRMED") return { status: 409, body: { error: "order_not_confirmed", status: row.status } };
    const lines = row.result.lines;
    const unknown = lineIds.filter((id) => !lines.some((l) => l.lineId === id));
    if (unknown.length) return { status: 422, body: { error: "unknown_line", lineIds: unknown } };
    const returned = lines.filter((l) => lineIds.includes(l.lineId));
    return {
      status: 200,
      body: {
        orderId,
        refund: refundForReturnedLines(lines, lineIds),
        lines: returned.map((l) => ({
          lineId: l.lineId,
          gross: l.gross,
          unitDiscount: l.unitDiscount,
          orderDiscountShare: l.orderDiscountShare,
          paid: netPaid(l),
        })),
      },
    };
  }

  /** Payment succeeded. Turns RESERVED claims into CONFIRMED ones; the 30-day window starts now. */
  async confirm(orderId: string): Promise<Outcome> {
    return this.transition(orderId, async (client, order) => {
      if (order.status === "CONFIRMED") return { status: 200, body: order.body };
      if (order.status === "ABANDONED") return { status: 409, body: { error: "order_abandoned" } };
      const held = await client.query(
        `UPDATE offer_claims SET status = 'CONFIRMED', claimed_at = now(), expires_at = NULL
          WHERE order_id = $1 AND status = 'RESERVED' RETURNING rule_id`,
        [orderId],
      );
      if (held.rowCount !== order.claims.length) {
        // A reservation lapsed AND someone else took it: this order cannot keep its price.
        await client.query("UPDATE offer_claims SET status = 'RELEASED' WHERE order_id = $1 AND status IN ('RESERVED','CONFIRMED')", [orderId]);
        await client.query("UPDATE orders SET status = 'ABANDONED' WHERE id = $1", [orderId]);
        return { status: 409, body: { error: "reservation_lost", orderId } };
      }
      await client.query("UPDATE orders SET status = 'CONFIRMED', confirmed_at = now() WHERE id = $1", [orderId]);
      return { status: 200, body: { ...order.body, status: "CONFIRMED", reservedUntil: null } };
    });
  }

  /** Customer walked away or payment failed: free the offers immediately instead of waiting for expiry. */
  async cancel(orderId: string): Promise<Outcome> {
    return this.transition(orderId, async (client, order) => {
      if (order.status === "CONFIRMED") return { status: 409, body: { error: "order_confirmed" } };
      if (order.status === "PENDING") {
        await client.query("UPDATE offer_claims SET status = 'RELEASED' WHERE order_id = $1 AND status = 'RESERVED'", [orderId]);
        await client.query("UPDATE orders SET status = 'ABANDONED' WHERE id = $1", [orderId]);
      }
      return { status: 200, body: { ...order.body, status: "ABANDONED", reservedUntil: null } };
    });
  }

  // ---------------------------------------------------------------------------------------

  /** Applied rules of the quote that carry a once-per-N-days limit, taken from the quote's OWN version. */
  private async claimableRules(q: QuoteRow): Promise<{ ruleId: string; windowDays: number }[]> {
    const rs = await this.deps.store.forVersion(q.version);
    if (!rs) throw new Error(`quote ${q.id} references missing version ${q.version}`);
    const applied = new Set(q.result.trace.applied.map((a) => a.rule));
    return rs.rules
      .filter((r) => applied.has(r.id) && r.conditions?.oncePerDays !== undefined)
      .map((r) => ({ ruleId: r.id, windowDays: r.conditions!.oncePerDays! }))
      .sort((a, b) => (a.ruleId < b.ruleId ? -1 : 1));
  }

  private async finishOrder(client: pg.PoolClient, orderId: string): Promise<OrderBody> {
    const r = await client.query(
      `SELECT o.id, o.quote_id, o.customer_id, o.total, o.claim_rule_ids,
              (SELECT max(expires_at) FROM offer_claims c WHERE c.order_id = o.id) AS reserved_until
         FROM orders o WHERE o.id = $1`,
      [orderId],
    );
    const o = r.rows[0];
    const body: OrderBody = {
      orderId: o.id,
      quoteId: o.quote_id,
      status: "PENDING",
      customerId: o.customer_id,
      total: Number(o.total),
      claims: o.claim_rule_ids,
      reservedUntil: o.reserved_until ? (o.reserved_until as Date).toISOString() : null,
    };
    await client.query("UPDATE orders SET result = $2 WHERE id = $1", [orderId, JSON.stringify(body)]);
    return body;
  }

  private async replayIdempotent(key: string, quoteId: string): Promise<Outcome> {
    const r = await this.deps.pool.query("SELECT quote_id, status, result FROM orders WHERE idempotency_key = $1", [key]);
    const row = r.rows[0] as { quote_id: string; status: OrderStatus; result: OrderBody } | undefined;
    if (!row) return { status: 409, body: { error: "retry" } }; // the other request rolled back; client may retry
    if (row.quote_id !== quoteId) return { status: 422, body: { error: "idempotency_key_reused", message: "key already used for another quote" } };
    return { status: 200, body: { ...row.result, status: row.status, idempotentReplay: true } };
  }

  private async transition(
    orderId: string,
    fn: (client: pg.PoolClient, order: { status: OrderStatus; claims: string[]; body: OrderBody }) => Promise<Outcome>,
  ): Promise<Outcome> {
    if (!isUuid(orderId)) return { status: 404, body: { error: "not_found" } };
    const client = await this.deps.pool.connect();
    try {
      await client.query("BEGIN");
      const r = await client.query("SELECT status, claim_rule_ids, result FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
      const row = r.rows[0] as { status: OrderStatus; claim_rule_ids: string[]; result: OrderBody } | undefined;
      if (!row) return await rollback(client, { status: 404, body: { error: "not_found" } });
      const out = await fn(client, { status: row.status, claims: row.claim_rule_ids, body: row.result });
      if (out.status < 300) {
        await client.query("UPDATE orders SET result = $2 WHERE id = $1", [orderId, JSON.stringify(out.body)]);
      }
      await client.query("COMMIT");
      return out;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
}

async function rollback<T>(client: pg.PoolClient, out: Outcome<T>): Promise<Outcome<T>> {
  await client.query("ROLLBACK");
  return out;
}

const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
