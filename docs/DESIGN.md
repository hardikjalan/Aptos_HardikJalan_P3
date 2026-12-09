# P3 — Promotion & Pricing Engine: Design

Two pages. Full reasoning, measurements and every failure case: [DESIGN-DETAILS.md](DESIGN-DETAILS.md).

## 1. What is actually hard, and what I chose

| Problem | Choice | Why not the obvious thing |
|---|---|---|
| **Lowest total** under "one non-stackable promo per unit", exclusivity groups, stacking and spend thresholds. This is weighted set packing (NP-hard). | Exact **branch-and-bound** over rule applications, on a cart **split into independent parts** (below). Deterministic tie-break, full trace of what applied and why the rest did not. | Greedy is wrong: 2 shirts + cap, "buy 2 shirts get cap" saves 1000, "40% off shirts" saves 1600, greedy pays 4000, best is 3400. 10 of my 40 golden carts are such traps. |
| **p95 < 50 ms** with 500 rules | Rules compiled once into an immutable in-memory snapshot, indexed by SKU and category. The engine never touches the database; it runs in worker threads. | Reading or scanning rules per request spends the budget before the search starts. |
| **Atomic publish, replay matches** | Versions are immutable rows. Publish = one transaction moving a pointer + `NOTIFY`. Each replica swaps one reference to a compiled snapshot. A quote takes that reference once and stores its inputs (cart, version, time, customer facts used). | Re-reading today's customer state on replay would drift after the customer redeems. |
| **Once per 30 days across replicas** | A quote only checks. Redeem reserves with one conditional upsert on `offer_claims(customer, rule)`; the reservation expires by itself. | Check-then-insert races; reserving at quote time leaks claims on every abandoned basket. |
| **Exact-sum spread** | Largest remainder in integer minor units (1000 over three equal lines → 333/333/334). | Rounding each line loses or invents cents. |

## 2. Assumptions
Money is integer minor units, percentages basis points. A line of qty 3 is 3 units. Exclusivity group = at most one rule of the group in the whole cart. Stackable is allowed for item and order discounts only and applies to the already discounted price. Spend thresholds are judged after item-level discounts. Buy X get Y: the cheapest unit of each application is free, and the engine chooses how units are grouped. "Nth visit in a month" (confirmed orders, UTC month) and "once per N days" are *conditions* any rule can carry. Ties: higher priority, then lower id. Rules are validated strictly: an unknown key is an error, because a typo must not silently change prices.

## 3. Components

```
client ─► nginx (round robin, retries a replica that refuses a connection)
            ├─► app-1 ┐ Fastify · snapshot store (LISTEN + 2 s poll) · engine worker threads
            └─► app-2 ┘ quote / order / simulation services
                     └────────► Postgres 16 (rule versions, quotes, orders, offer claims)
harness/ (separate): generator, golden carts + brute-force oracle, load, race, chaos, invariants
```

## 4. Data model
`rule_sets(version, rules)` immutable · `active_rule_set` one-row pointer · `publish_log` · `quotes(id, version, cart, context, result)` written once · `orders(quote_id UNIQUE, idempotency_key UNIQUE, status, claim_rule_ids)` · `offer_claims(customer_id, rule_id PK, status RESERVED|CONFIRMED|RELEASED, expires_at)`. Migrations run at start-up under an advisory lock.

## 5. The search, and the mistake that shaped it
Branch-and-bound with an upper bound (each free unit at the best value any remaining deal could give it), order discounts solved exactly at each leaf, a deterministic node budget (a counter, never a clock) as a safety valve. Profiling gave three exact speed-ups (order savings in closed form, a chained bound for stackables, worker threads).

In stage 8 the new rule-simulation endpoint showed every load-test cart at total 0: **my generator was unrealistic** (stacked order discounts made everything free), which had made the search look fast. On realistic data it ran out of budget and **overcharged 15 of 30 carts**. The bound cannot see deals competing for the same units or for the same group. Instead of a cleverer bound I used structure:
- Two deals interact only if they can use the same units or share a group. Union-find splits a 30-line cart into **12–18 independent parts**, each solved exactly.
- A part that is still hard is clusters glued by a group: try each possible owner of the group, and it falls apart.
- Groups shared by order-level and item-level rules are decided first; the global search starts from the parts' joint optimum, with each part's bound capped at its proven best.

Result: 60/60 realistic carts proven optimal (0 overcharged), engine p95 ≈ 13 ms. Checked against an exhaustive solver on 6,000 random multi-part instances. Without order rules the answer is identical to a single exhaustive search, ties included. Rule sets where every rule touches every cart are one tangled part and can still hit the budget: the best price found is returned and flagged `truncated`.

## 6. Consistency model
- **Rule sets:** strongly consistent in Postgres; replicas follow within NOTIFY latency (sub-second), 2 s poll as the worst case. *Every quote is priced on exactly one version and records it.* Versions only move forward; rollback publishes old rules as a new version. I accepted a moment of the previous price on the other replica rather than block quotes during a publish.
- **Offer limits:** linearisable per (customer, rule): every claimant writes the same row and Postgres serialises them. 200 simultaneous redemptions through two replicas → exactly 1 success; losers are re-priced and the trace says why.
- **Redeem:** idempotent by key; all times are the database clock.

## 7. Failure modes (all exercised by tests or `harness/chaos.ts`)
| Failure | Behaviour |
|---|---|
| Missed NOTIFY / LISTEN drops | Poll catches up; LISTEN reconnects by itself. |
| Replica crash mid-redeem | Uncommitted → rolled back; committed but reply lost → client retries with the same key, gets the same order. nginx never resends a POST. |
| Replica stopped / killed | Drain on SIGTERM: 0 requests lost. SIGKILL: only the request in flight (1 in the drill). |
| Postgres restart | 503s a client can retry, no 500s; 524/524 redemptions succeeded on retry, none doubled. Pricing keeps the last good snapshot. |
| Customer facts unreadable | 503, never a price computed without the customer's limits. |
| Reservation lapsed and taken | Confirm returns 409 `reservation_lost`. |
| Pathological rule set | Node budget; result flagged; simulation warns before publish. |

## 8. Left out, and what I would do next
- **200 rps on this laptop.** p95 37 ms at 60 rps, no errors to 150 rps, 200 saturates a 4-core ultrabook that also runs Docker, Postgres and the load client. More cores or replicas is the lever.
- **Engine version per quote.** After my engine change, old quotes replay with the same totals but sometimes a different tie split; storing the engine version makes replay exact across releases.
- Nth-visit is checked at quote time (two simultaneous confirms could both count as visit N); the fix is the same claim pattern.
- No taxes, currencies, rule UI or scheduled publishes (`validFrom` covers scheduling); quotes are never archived.
