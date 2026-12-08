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

## 1a. Best-price search as built (Stage 3 — `src/engine/`)

**Pipeline per quote:** expand lines → units → **classes** (identical SKU + category + price; the search counts units per class, so two identical shirts never create mirror-image branches) → **index lookup** for relevant rules → **condition filter** → **candidate generation** (every way to apply each non-stackable rule once; multi-unit combos capped per rule) → **branch-and-bound** → rebuild on concrete units → exact spreads → trace.

**Three layers, one search:** (1) non-stackable unit rules, DFS over candidates with multiplicity "use t times, largest t first"; (2) stackable item rules, include/skip; (3) order-level rules, solved *exactly* at each leaf (≤ 1 non-stackable + best stackable per group, all on the post-unit-discount subtotal). The order layer is why greedy fails a second way: a small item discount can push the cart *below* a big spend threshold — the search sees the whole total.

**Bound (the part that makes it fast):** for a node with committed unit saving L, the reachable unit saving is at most H = committed applications valued *with* all stackables on top + every free unit × the best per-unit value a later candidate could give its class. Order saving is then bounded with thresholds judged at base S−L and amounts at S−H; this is valid because unit + order saving never decreases as unit saving grows once threshold eligibility is fixed. Cut when bound < best + 1 minor unit. An earlier, looser bound (stackables and order discounts at full undiscounted value) never proved optimality on a 300-relevant-rule cart even at 50,000 nodes; this one proves it in ~400.

**Why the tie-break is exact:** leaves are visited in canonical order; a leaf replaces the incumbent only if *strictly* better; a cut removes only subtrees that cannot be strictly better and that come *after* the incumbent. So the first minimum-total leaf in canonical order is returned — and equal-total branches are pruned, not explored.

**Cost and safety valve:** worst case is exponential (weighted set packing). Guard rails: candidate cap per multi-unit rule (2,000 combos) and a **deterministic node budget** (200,000; a counter, never wall-clock, so the same cart always gets the same answer). Hitting either sets `trace.search.truncated = true` and returns the best found. Correctness is checked against an exhaustive brute-force solver on 400 random adversarial instances per test run.

**Measured (Stage 3, engine only, one core):** 500 rules, 30-line carts, a harsh generator where ~300 rules are relevant per cart: p95 25–36 ms, max ~55 ms, 0 truncated. HTTP + 2 replicas measured in Stage 7.

## 2. Assumptions (to be confirmed / defended)
- Money is integer **minor units** everywhere; percentages are **basis points** (1500 = 15%). Per-unit percent saving = `round_half_up(price × bp / 10000)`.
- Units: a line with qty 3 becomes 3 units `sku#1..#3`. Identical units (same SKU + price) are interchangeable — used only to prune symmetric branches; the trace still names concrete units.
- **Stackable** promos may share a unit with a non-stackable one; non-stackable promos use a unit at most once.
- **Exclusivity group**: at most one rule from a group applies to the whole cart.
- **Order-level spend threshold** applies after unit-level discounts, on the discounted subtotal; it is then spread to lines (H4).
- **Buy X get Y**: the cheapest eligible unit(s) in each application are free; the engine chooses which units form each application.
- **Nth visit in a month** and **once per 30 days** are *conditions* that can be attached to any rule (more general than separate rule types). Nth visit = this order is the customer's Nth confirmed order in the calendar month (UTC).
- **Tie-break** on equal totals: the *canonically first* solution — rules ranked by priority desc, then id asc, and each candidate used as many times as possible in that order. So a higher-priority rule beats a lower one, then a lower id beats a higher one (spec example). Deterministic by construction (proof in §1a), not by luck.
- **Stackable** is allowed only for `item_discount` and `order_threshold` (stacking "free item" or bundle-price deals has no clear meaning). A stackable item discount applies to the *already discounted* unit price.
- **buy X get Y, "cheapest free"** is judged inside each application; the engine chooses how to group units into applications so the customer gets the lowest valid total.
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
| Search blow-up on an adversarial cart | Deterministic node budget + per-rule combination cap; if hit, return best-so-far and set `trace.search.truncated` (harness asserts it never fires on the golden pack or load set). |
| Duplicate redeem (client retry) | Idempotency key on redeem returns the original result. |

## 6a. How correctness is shown
- **Golden pack (40 carts)** with hand-computed totals, every one also checked against an **exhaustive brute-force oracle** (`harness/brute-force.ts`) so a slip in hand math cannot bless a bug. 10 carts are traps where the **greedy baseline** (`harness/greedy.ts`, biggest deal first) is wrong — set packing, group locking, and spend thresholds lost to small item discounts.
- **Random adversarial instances:** 400 per test run, B&B must equal brute force.
- **Determinism:** each golden cart priced 1000× (traps) / 50× (others) → byte-identical JSON.
- **Money invariants on every quote:** Σ line nets = total, Σ order shares = order discount, Σ applied savings = total discount.

## 7. Deliberately left out / open
- Multi-currency, taxes, branch-specific price lists (rules may filter by branch; prices come in the cart).
- A rule-authoring UI — rules are JSON over the API.
- **Open:** whether the per-quote customer-facts read is acceptable as "not blocking on the DB", or whether facts should be passed in by the caller / cached. Default plan: one indexed read with a short timeout, results stored on the quote.
