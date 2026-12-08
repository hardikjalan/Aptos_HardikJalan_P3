import type pg from "pg";

/** What the engine needs to know about a customer to evaluate Nth-visit and once-per-N-days rules. */
export interface CustomerFacts {
  id: string;
  /** Confirmed orders this calendar month (UTC) before `at`. This order would be visit n + 1. */
  visitsThisMonth: number;
  /** Rules the customer currently holds a claim on: confirmed inside the window, or reserved and not expired. */
  claimedRuleIds: string[];
}

export interface CustomerFactsRepo {
  get(customerId: string, at: string): Promise<CustomerFacts>;
}

/**
 * One round trip, both lookups served by indexes (orders_customer_confirmed, offer_claims PK).
 * Quote only READS these facts; it never reserves anything. The facts are stored on the
 * quote, so replay reuses them instead of re-reading history that has since changed.
 */
export class PgCustomerFactsRepo implements CustomerFactsRepo {
  constructor(private readonly pool: pg.Pool) {}

  async get(customerId: string, at: string): Promise<CustomerFacts> {
    const r = await this.pool.query<{ visits: number; claimed: string[] }>(
      `SELECT
         (SELECT count(*)::int FROM orders
           WHERE customer_id = $1 AND status = 'CONFIRMED'
             AND confirmed_at >= date_trunc('month', $2::timestamptz, 'UTC')
             AND confirmed_at <  $2::timestamptz) AS visits,
         (SELECT COALESCE(array_agg(rule_id ORDER BY rule_id), '{}') FROM offer_claims
           WHERE customer_id = $1
             AND (   (status = 'CONFIRMED' AND claimed_at > $2::timestamptz - make_interval(days => window_days))
                  OR (status = 'RESERVED'  AND expires_at > $2::timestamptz))) AS claimed`,
      [customerId, at],
    );
    const row = r.rows[0]!;
    return { id: customerId, visitsThisMonth: row.visits, claimedRuleIds: row.claimed };
  }
}
