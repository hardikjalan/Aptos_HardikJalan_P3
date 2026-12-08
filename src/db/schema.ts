/**
 * Schema migrations, kept as TypeScript strings so they ship inside the compiled app
 * (no extra files to copy into the Docker image). Applied in order by migrate.ts; an
 * applied migration is never edited, only followed by a new one.
 */
export interface Migration {
  id: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    id: "001_init",
    sql: `
-- Every published rule set, immutable once written. rules holds the PARSED rules
-- (defaults filled in), so a later change to a default cannot change an old version.
CREATE TABLE rule_sets (
  version     integer     PRIMARY KEY,
  rules       jsonb       NOT NULL,
  rule_count  integer     NOT NULL,
  note        text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Single-row pointer to the live version. Publishing = moving this pointer.
CREATE TABLE active_rule_set (
  id            smallint    PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  version       integer     NOT NULL REFERENCES rule_sets(version),
  published_at  timestamptz NOT NULL
);

-- Audit trail of pointer moves (who was live when).
CREATE TABLE publish_log (
  seq               bigserial   PRIMARY KEY,
  version           integer     NOT NULL REFERENCES rule_sets(version),
  previous_version  integer,
  published_at      timestamptz NOT NULL
);

-- A quote stores its INPUTS (cart, version, context incl. customer facts) and its result,
-- so replay is a pure re-computation. Written once, never updated.
CREATE TABLE quotes (
  id           uuid        PRIMARY KEY,
  version      integer     NOT NULL REFERENCES rule_sets(version),
  priced_at    timestamptz NOT NULL,
  customer_id  text,
  cart         jsonb       NOT NULL,
  context      jsonb       NOT NULL,
  result       jsonb       NOT NULL,
  total        bigint      NOT NULL,
  replica_id   text        NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX quotes_customer ON quotes (customer_id, priced_at);

-- Orders and per-customer offer claims. Read now (customer facts for quotes);
-- written by redemption.
CREATE TABLE orders (
  id               uuid        PRIMARY KEY,
  quote_id         uuid        NOT NULL REFERENCES quotes(id),
  customer_id      text,
  status           text        NOT NULL CHECK (status IN ('PENDING', 'CONFIRMED', 'ABANDONED')),
  idempotency_key  text        UNIQUE,
  total            bigint      NOT NULL,
  result           jsonb       NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  confirmed_at     timestamptz
);
CREATE INDEX orders_customer_confirmed ON orders (customer_id, confirmed_at) WHERE status = 'CONFIRMED';

-- One row per (customer, rule): the primary key is what makes "once per N days" safe
-- across replicas, because every claimant must take this row's lock.
CREATE TABLE offer_claims (
  customer_id  text        NOT NULL,
  rule_id      text        NOT NULL,
  status       text        NOT NULL CHECK (status IN ('RESERVED', 'CONFIRMED', 'RELEASED')),
  order_id     uuid,
  window_days  integer     NOT NULL CHECK (window_days > 0),
  claimed_at   timestamptz NOT NULL,
  expires_at   timestamptz,
  PRIMARY KEY (customer_id, rule_id)
);
`,
  },
  {
    id: "002_redemption",
    sql: `
-- A quote can be turned into at most one order.
CREATE UNIQUE INDEX orders_quote_once ON orders (quote_id);
-- Which once-per-N-days rules this order holds claims on (checked again at confirm).
ALTER TABLE orders ADD COLUMN claim_rule_ids text[] NOT NULL DEFAULT '{}';
CREATE INDEX offer_claims_order ON offer_claims (order_id);
`,
  },
  {
    id: "003_simulation",
    sql: `
-- Rule simulation samples the most recent quotes.
CREATE INDEX quotes_recent ON quotes (priced_at DESC);
`,
  },
];
