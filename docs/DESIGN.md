# P3 — Promotion & Pricing Engine: Design

> Status: **v1, written before engine code.** Sections marked *(planned)* describe what later stages build; this doc is updated each stage so the diagram always matches what exists.

## 1. The hard core (named up front)

| # | Hard problem | Chosen approach | Why not the obvious one |
|---|---|---|---|
| H1 | **Best-price stacking** is weighted set packing (NP-hard): pick promotion *applications* so no cart unit is used by two non-stackable promos, at most one rule per exclusivity group, maximising total saving. | **Branch-and-bound** over candidate applications, with an *admissible upper bound* (each free unit's best possible attributed saving) to prune, identical-unit collapsing to kill symmetric branches, and a node budget as a safety valve. | Greedy ("biggest saving first") is provably wrong: 2 shirts + cap, X = B2G-cap-free (save 1000), Y = 40% off shirts (save 1600). Greedy takes X → 4000; optimum is Y → 3400. |
| H2 | **Pricing must not block on the DB** and must hit p95 < 50 ms (30 lines, 500 rules, 200 rps). | Rule sets are **compiled once into an immutable in-memory snapshot** with indexes `sku → rules`, `category → rules`, plus a short list of order-level rules. A quote evaluates only rules indexed by SKUs/categories present in the cart. | Scanning 500 JSON rules per request, or querying rules per request, wastes the budget before search starts. |
| H3 | **Quote is read-only, redeem changes state.** Once-per-30-days must hold when two branches price the same customer in the same second, across replicas. | Quote only *checks* eligibility. The claim is **reserved at redeem** with one atomic conditional upsert on `offer_claims (customer_id, rule_id)` — row lock serialises the race; reservation has an `expires_at`, so an abandoned order frees itself with no cleanup job required for correctness. Loser is re-priced without the offer and the trace says why. | Reserving at quote time leaks claims for every abandoned browse; checking-then-inserting without a lock races. |
| H4 | **Exact-sum spread** of order-level discounts across lines (no lost cent; partial returns refund correctly). | **Largest-remainder** in integer minor units, weights = line net amount, ties broken to the *last* line (spec: 1000 over three equal lines → 333/333/334). Line allocations are stored on the quote. | Rounding each line independently loses or invents cents (3 × 333.33 → 999 or 1002). |
| H5 | **Versioning + replay must match.** Publish is atomic across replicas; no quote mixes versions; replay of an old quote gives the same total and trace. | Versions are immutable rows. Publish = one transaction moving an `active_version` pointer + `NOTIFY`. Each replica swaps a single reference to a fully compiled snapshot. A quote grabs the reference once at start. Quotes persist the **inputs** (cart, version, pricing time, and the customer facts used), so replay is a pure function. | Re-reading "current customer state" on replay would make replay drift (customer has since redeemed the offer). |

## 2. Assumptions (to be confirmed / defended)
- Money is integer **minor units** everywhere; percentages are **basis points** (1500 = 15%). Per-unit percent saving = `round_half_up(price × bp / 10000)`.
- Units: a line with qty 3 becomes 3 units `sku#1..#3`. Identical units (same SKU + price) are interchangeable — used only to prune symmetric branches; the trace still names concrete units.
- **Stackable** promos may share a unit with a non-stackable one; non-stackable promos use a unit at most once.
- **Exclusivity group**: at most one rule from a group applies to the whole cart.
- **Order-level spend threshold** applies after unit-level discounts, on the discounted subtotal; it is then spread to lines (H4).
- **Buy X get Y**: the cheapest eligible unit(s) in each application are free; the engine chooses which units form each application.
- **Nth visit in a month** and **once per 30 days** are *conditions* that can be attached to any rule (more general than separate rule types). Nth visit = this order is the customer's Nth confirmed order in the calendar month (UTC).
- **Tie-break** on equal totals: higher sum of priorities, then lexicographically smaller sorted list of rule IDs, then smaller unit IDs. Deterministic by construction, not by luck.
- Customer facts (visit count, open claims) are read with **one indexed lookup** per quote; rule evaluation itself never touches the DB. *(Open question — see §7.)*

### Rule JSON (built in Stage 2 — `src/domain/rules.ts`)
Four rule *types* plus *conditions* that attach to any type:

| `type` | Shape | Saving |
|---|---|---|
| `item_discount` | `target {skus?, categories?}`, `discount {percent bps \| fixed amount}` | per unit; fixed capped at unit price |
| `buy_x_get_y` | `buy {target, qty}`, `get {target, qty}` | cheapest `get.qty` units of each application free |
| `bundle` | `items [{target, qty}]`, `price` | Σ unit prices − bundle price (only if > 0) |
| `order_threshold` | `minSubtotal`, `discount` | on post-unit-discount subtotal, spread to lines |

Common fields: `id`, `priority` (default 0), `exclusivityGroup?`, `stackable` (default false), `conditions {nthVisitInMonth?, oncePerDays?, validFrom?, validTo?, branches?}`.
Validation is **strict** (unknown keys rejected — a typo must not silently change prices) and returns `path: message` errors; `POST /rulesets/validate` exposes it to marketing.

### Spread guarantees (built in Stage 2 — `src/domain/spread.ts`, property-tested)
For `spreadExact(total, weights)`: Σ parts = total exactly; parts ≥ 0; |part − exact share| < 1; if total ≤ Σ weights then part ≤ weight (a line is never discounted below zero). BigInt internally, because `total × weight` can pass 2⁵³. Refund for a returned line = gross − unit discount − its order-discount share.

## 3. Components *(planned final shape; Stage 1 has one replica + Postgres)*

```
            ┌──────────── docker compose ─────────────────────────────┐
 client ──► │ nginx (round robin)                                      │
            │   ├─► app replica 1 ┐   Fastify HTTP                     │
            │   └─► app replica 2 ┘   ├─ RuleSnapshotStore (in-memory, │
            │                         │   compiled, swapped atomically)│
            │                         ├─ Pricer (index → candidates →  │
            │                         │   branch-and-bound → spread)   │
            │                         ├─ QuoteRepo / ClaimService      │
            │                         └─ LISTEN ruleset_published      │
            │   Postgres 16  ◄────────────────────────────────────────┘│
            └──────────────────────────────────────────────────────────┘
 harness/ (outside the app): data generator, golden carts, load script, invariant checker
```

## 4. Data model *(planned)*
- `rule_sets(version PK, rules JSONB, created_at, published_at)` — immutable once written.
- `active_rule_set(id = 1 PK, version FK)` — single-row pointer; publish updates it.
- `quotes(id PK, version, priced_at, customer_id, cart JSONB, customer_facts JSONB, result JSONB)` — result holds total, line allocations and trace.
- `orders(id PK, quote_id, customer_id, status PENDING|CONFIRMED|ABANDONED, idempotency_key UNIQUE, …)`.
- `offer_claims(customer_id, rule_id, status RESERVED|CONFIRMED|RELEASED, order_id, claimed_at, expires_at, PRIMARY KEY(customer_id, rule_id))` + append-only `offer_claim_log` for audit.

## 5. Consistency model
- **Rule sets:** strongly consistent in Postgres; replicas are eventually consistent within NOTIFY latency, backed by a periodic pointer poll. Guarantee: *every quote is internally consistent with exactly one version, and records it.* Two replicas may briefly price on adjacent versions — documented, not hidden.
- **Customer limits:** linearisable per `(customer, rule)` via the row lock taken by `INSERT … ON CONFLICT DO UPDATE … WHERE <claim is free>`; a claim is free if released, expired-reserved, or confirmed > 30 days ago.
- **Quotes:** written once, never updated → replay is deterministic.

## 6. Failure modes *(initial list, extended each stage)*
| Failure | Handling |
|---|---|
| A replica misses a NOTIFY (connection blip) | Poll `active_rule_set` every few seconds; on LISTEN reconnect, re-read pointer. |
| Replica crashes after reserving a claim, before confirm | Reservation expires (`expires_at`); next claimant's conditional upsert treats it as free. |
| Postgres down | `/health` → 503 so the LB stops routing; quotes needing customer facts fail fast with a clear error; redeem never confirms without a committed claim. |
| Search blow-up on an adversarial cart | Node budget; if hit, return best-so-far and mark `search_truncated` in the trace (harness asserts it never fires on the golden pack or load set). |
| Duplicate redeem (client retry) | Idempotency key on redeem returns the original result. |

## 7. Deliberately left out / open
- Multi-currency, taxes, branch-specific price lists (rules may filter by branch; prices come in the cart).
- A rule-authoring UI — rules are JSON over the API.
- **Open:** whether the per-quote customer-facts read is acceptable as "not blocking on the DB", or whether facts should be passed in by the caller / cached. Default plan: one indexed read with a short timeout, results stored on the quote.
