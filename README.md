# Aptos P3 — Promotion & Pricing Engine

Prices a cart against marketing-published promotion rules and returns the **lowest valid total**, an **explanation trace**, and **exact line-level discount allocations**. Rule sets are versioned so any past quote can be replayed.

Design (2 pages): [docs/DESIGN.md](docs/DESIGN.md) · full reasoning, measurements and failure table: [docs/DESIGN-DETAILS.md](docs/DESIGN-DETAILS.md)

## Status

| Stage | Scope | State |
|---|---|---|
| 1 | Skeleton, Docker, design v1 | ✅ |
| 2 | Rule model, money, exact-sum spread | ✅ |
| 3 | Best-price branch-and-bound + trace | ✅ |
| 4 | All rule types + 40-cart golden pack | ✅ |
| 5 | Versioning, atomic publish, replay | ✅ |
| 6 | Redemption + once-per-30-days across 2 replicas | ✅ |
| 7 | Harness: load (p95) + invariant checker | ✅ (200 rps target not met on this laptop, see Performance) |
| 8 | Rule simulation + failure hardening | ✅ (and it exposed an engine weakness) |
| 9 | Engine fix: split carts into independent components | ✅ (realistic carts proven optimal; 60 rps p95 37 ms) |
| 10 | Final docs + packaging | ✅ |

## Run it

Prerequisites: Docker Desktop (Compose v2).

```bash
docker compose up --build
```

Starts Postgres, two app replicas (`app1`, `app2`) and nginx in front of them.

- App (through nginx, round robin): http://localhost:8080 (`GET /health` → `{"status":"ok","replica":"app-1","db":"up","ruleSetVersion":1}`). Every response has an `x-replica-id` header.
- Each replica directly: http://localhost:8081 (app-1), http://localhost:8082 (app-2).
- nginx may answer 502 for the first few seconds while the replicas start.
- The schema is created automatically on start-up. Nothing is priced until a rule set is published (quotes return 503 until then).
- Postgres: `localhost:55432` (user/password/db: `pricing`) — exposed for the harness.

Example rules and cart for the walkthrough below are in [`examples/`](examples) (run the commands from the project folder).

Stop with `Ctrl+C`, or `docker compose down` (add `-v` to wipe the database).

## API

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | 200 if the replica can reach Postgres, else 503 |
| POST | `/rulesets/validate` | Body: JSON array of rules. 200 `{valid:true}` or 422 with `path: message` errors |
| POST | `/price` | Dry run: `{ rules, cart, context? }` → lowest total, per-line allocations, trace. Nothing stored. |
| POST | `/rulesets` | Publish: rules array or `{ rules, note }` → 201 `{ version, publishedAt }`. Atomic; all replicas follow. |
| GET | `/rulesets/active` | Live version in the DB and on this replica |
| GET | `/rulesets/{version}` | The stored rules of any version |
| POST | `/rulesets/{version}/rollback` | Re-publish an old version's rules as a new version |
| POST | `/quotes` | `{ cart }` → priced on the live version, stored; returns `quoteId` + the same body as `/price` |
| GET | `/quotes/{id}` | Stored quote: inputs (cart, context incl. customer facts) and result |
| POST | `/orders` | Redeem: `{ quoteId }` + header `Idempotency-Key` → 201 PENDING order with reserved offers; 409 `offer_already_claimed` + `repriced` quote if another order got the offer first |
| GET | `/orders/{id}` | Order status |
| POST | `/orders/{id}/confirm` | Payment done → CONFIRMED; the 30-day window starts. 409 `reservation_lost` if the reservation lapsed and was taken |
| POST | `/orders/{id}/refund-amount` | Partial return: `{ lineIds }` → refund for those lines of a CONFIRMED order = what was paid for them, including each line's exact share of order discounts (spec: 1000 over three lines → returning the 334 line refunds 666). Read-only; 409 if not confirmed, 422 unknown line |
| POST | `/orders/{id}/cancel` | Abandon → offers released immediately (otherwise they free themselves after 15 min) |
| POST | `/rulesets/simulate` | Draft rules re-priced on recent real carts: `{ rules, sample?, baseline? }` → money change, carts cheaper/dearer, per-rule effect, unused rules, engine time, warnings. Nothing stored. |
| GET | `/quotes/{id}/replay` | Re-price from the stored inputs on the quote's version → `{ match, originalTotal, replayedTotal, differences, replayed }` |

Example `/price` response (spec "greedy is wrong" cart):

```json
{
  "subtotal": 5000, "totalDiscount": 1600, "total": 3400,
  "lines": [
    { "lineId": "1", "gross": 4000, "unitDiscount": 1600, "orderDiscountShare": 0, "net": 2400 },
    { "lineId": "2", "gross": 1000, "unitDiscount": 0, "orderDiscountShare": 0, "net": 1000 }
  ],
  "trace": {
    "applied": [{ "rule": "Y", "type": "item_discount", "units": ["shirt#1", "shirt#2"], "saving": 1600, "times": 2 }],
    "rejected": [{ "rule": "X", "reason": "worse_total" }],
    "search": { "relevantRules": 2, "candidates": 2, "nodes": 7, "truncated": false }
  }
}
```

Rejection reasons: `worse_total`, `exclusive_with` (+ `with`), `below_threshold`, `below_threshold_after_discounts`, `requirements_not_met`, `no_saving`, `outside_validity`, `branch_not_eligible`, `customer_required`, `not_nth_visit`, `already_redeemed_in_window`.

### Publish, quote, replay

```bash
curl -X POST localhost:8080/rulesets -H "content-type: application/json" -d @examples/rules.json
# {"version":1,"publishedAt":"...","ruleCount":2}
curl -X POST localhost:8080/quotes -H "content-type: application/json" -d @examples/cart.json
# {"quoteId":"df99...","version":1,"total":3400,...}   (greedy would take the free cap and charge 4000)
curl localhost:8080/quotes/<quoteId>/replay
# {"version":1,"match":true,"originalTotal":3400,"replayedTotal":3400,"differences":[],...}
```

Publishing a new version afterwards does not change the replay of an old quote: it re-prices on the version and customer facts the quote recorded.

### Once per 30 days, across both replicas

```bash
npm run race        # needs the stack running; 200 quotes → 200 simultaneous redeems via nginx
```

```
  ok    200 quotes created, all priced WITH the offer (3100)
        200 redemptions in 1510 ms; statuses {"201":1,"409":199}
        served by: {"app-2":100,"app-1":100}
  ok    exactly 1 redemption succeeded (got 1)
  ok    every loser re-priced at 3600 with WELCOME → already_redeemed_in_window in the trace
  ok    Postgres: one CONFIRMED claim, owned by the winner
```

Stop a replica (`docker compose stop app1`) and traffic keeps flowing through the other; start it again and it comes back on the latest rule set version.

### Try a rule change before publishing it

```bash
npx tsx harness/simulate.ts --rules my-draft.json --sample 500
# re-priced 500 recent quotes (versions {"12":500}) in 10.1 s
# discount given: … → … (-1864.56, -61.93%)
# carts: 0 cheaper, 200 dearer, 0 unchanged
# engine under draft: p50 5.31 ms, p95 37.91 ms, max 336.15 ms, 6 truncated
# WARNING: draft engine p95 37.91 ms is over the 25 ms budget …
# WARNING: 483 draft rule(s) would not apply to any sampled cart
```

Each stored quote is re-priced with **its own stored context** (time, branch, the customer's visit count and claims at that moment) under the draft, and compared with the live version on the same inputs (`baseline: "active"`, so the difference is only the rule change) or with what customers were actually quoted (`"recorded"`). It warns about slow drafts, searches cut short, big swings in discount, and rules no cart would use (a typo in a category usually shows up here).

### When things break

`npx tsx harness/chaos.ts` keeps quotes and redemptions flowing through nginx (40/s) while it stops a replica, SIGKILLs the other, and restarts Postgres. Measured:

| Phase | Quotes | Redeem attempts |
|---|---|---|
| steady | 320 × 201 | 106 × 201 |
| app2 stopped (graceful, drains 1.5 s first) | 320 × 201 | 107 × 201 |
| app1 SIGKILLed | 319 × 201, 1 × 502 (the request on it at that instant) | 107 × 201 |
| Postgres restart | 291 × 201, 29 × 503 | 97 × 201 (retried with the same key) |
| recovered | 320 × 201 | 107 × 201 |

524 redemptions, all eventually succeeded, none produced two orders, no 500s; `npm run invariants` holds afterwards. Database errors anywhere become `503 database_unavailable` (quotes: `quote_store_unavailable` — a quote that cannot be stored is not handed out); unexpected errors become `500 {"error":"internal_error"}` with nothing internal leaked; bad JSON 400, wrong content type 415, bodies over 1 MB 413.

## Golden pack

40 carts with hand-computed totals in [harness/golden/cases.ts](harness/golden/cases.ts) — every rule type, exclusivity, tie-breaks, conditions, stacking, spreads, and **10 carts where a greedy "biggest deal first" engine is wrong**. Each expected total is also checked against an exhaustive brute-force solver.

```bash
npm run golden                                        # in-process engine
npx tsx harness/golden/run.ts --url http://localhost:8080   # through the running API
```

Prints expected / engine / greedy per cart, e.g. `G15  3400  3400  4000✗  ok  spec: buy-2-get-cap vs 40% off shirts`, and exits non-zero on any mismatch. The same checks run in `npm test`, plus each cart priced 1000× (greedy-trap carts) or 50× (others) must give byte-identical JSON.

Engine micro-benchmark (no HTTP/DB): `npm run bench:engine -- [carts] [seed] [harsh|realistic]`.

Example rule set (all money in minor units, percentages in basis points):

```json
[
  { "id": "Y", "type": "item_discount", "target": { "categories": ["shirts"] }, "discount": { "kind": "percent", "bps": 4000 } },
  { "id": "X", "type": "buy_x_get_y", "buy": { "target": { "categories": ["shirts"] }, "qty": 2 }, "get": { "target": { "skus": ["cap"] }, "qty": 1 } },
  { "id": "SPEND50", "type": "order_threshold", "minSubtotal": 5000, "discount": { "kind": "fixed", "amount": 500 }, "conditions": { "oncePerDays": 30 } }
]
```

```bash
curl -X POST localhost:8080/rulesets/validate -H "content-type: application/json" -d @examples/rules.json
```

## Performance (measured, not assumed)

> **History.** Until stage 8 the load generator stacked several large order discounts, so every cart came out free and the search looked far faster than it was. With realistic data the stage-8 engine often ran out of budget and overcharged (15/30 carts, 0.31% of revenue). Stage 9 fixed the engine (cart split into independent components, design doc §1a). All rows below are re-measured on the corrected data with the stage-9 engine.

Laptop: 4-core Intel i5-1035G1 (1.0 GHz base), Docker Desktop on Windows, everything (VM, Postgres, nginx, 2 replicas, load client) on the same machine. Full tool list in [harness/README.md](harness/README.md).

| What | Result |
|---|---|
| Engine only, realistic catalogue (3,000 SKUs / 120 categories), 500 rules, 30-line carts, 900 carts | p50 3–5 ms, p95 ~13 ms, max 46 ms, **0 truncated** |
| Best price, realistic, vs a 1,000,000-node reference (`harness/optimality-gap.ts`) | **60/60 carts proven optimal, 0 overcharged** (stage 8: 15/30 overcharged) |
| Engine only, harsh stress catalogue (300 SKUs / 20 categories: every rule touches every cart) | p50 55–85 ms, p95 ~200 ms, all truncated (best found, flagged) |
| HTTP, nginx → 2 replicas × 3 engine threads, 30 rps | p50 14 ms, **p95 25 ms**, 0 errors |
| HTTP, 60 rps | p50 14 ms, **p95 37 ms**, p99 81 ms, 0 errors |
| HTTP, 100 rps | p50 19 ms, p95 110 ms, 0 errors |
| HTTP, 150 rps | p50 52 ms, p95 633 ms, 0 errors (queueing) |
| HTTP, 200 rps | **saturated on this machine** (p95 2.4 s, 8% client timeouts): target not met here |
| Invariants after all of the above | all hold on 20,000 quotes; 200/200 replays of current-engine quotes match; replica lag 0 ms |

Load runs used the in-network client (harness/README.md) while another desktop app kept the laptop's CPU at ~50% with the stack idle; the knee would sit higher on a quiet or larger machine. Older quotes priced by the stage-8 engine replay with the **same total** in all 200 sampled; 192 differ in search node count or in how a tie is split, which is why quotes should record an engine version (Known limits).

```bash
npm run load -- --rps 200 --duration 60 [--profile harsh] [--publish-every 5]
npm run invariants
```

What changed the numbers (details in the design doc §1a): order-level savings computed in closed form (8× faster engine), a tighter bound for chained stackable discounts, the engine moved into worker threads, quote inserts no longer wait on WAL flush, and — the big one — the cart split into independent components, each solved exactly.

## Develop / test locally

Requires Node 22+.

```bash
npm install
npm test          # unit + API tests (no database needed)
docker compose up -d postgres
npm run test:db   # integration tests on real Postgres (own database pricing_test)
npm run build     # type-check + compile
```

## Repository layout

```
src/        application code (HTTP, pricing engine, persistence)
test/       automated tests (vitest)
harness/    data generator, golden carts, load script, invariant checker — kept apart from the app
docs/       design document
```

## Known limits

- **200 rps at p95 < 50 ms is not reached on the development laptop.** It holds p95 < 50 ms up to ~60 rps and serves 150 rps without errors; 200 rps saturates this 4-core ultrabook, which also runs Docker, Postgres, nginx and the load client. Scale with `ENGINE_WORKERS` and replicas.
- **Replay across engine releases.** Replay runs today's engine; quotes do not yet record which engine priced them, so after an engine change old quotes can replay with a different tie split or node count (totals were identical in every sampled case). `npm run invariants -- --since <deploy time>` checks the current engine's quotes strictly and reports older ones separately.
- **Harsh rule sets still truncate.** When every rule touches every cart (the stress profile: 500 rules over 20 categories) the cart is one tangled component; the search returns the best price it finds within 50,000 nodes and sets `trace.search.truncated: true` (the result is still deterministic and replays identically). Realistic carts split into 12–18 small components and are all proven optimal. `POST /rulesets/simulate` warns marketing when a draft makes carts truncate.
- **Tie-breaks with order-level rules** are deterministic but no longer "canonical by proof": among equal totals, unit deals keep a group shared with an order rule, and each component's own canonical choice is kept. Without order-level rules the answer is identical to an exhaustive search's (property-tested).
- Quote inserts are asynchronously committed: a Postgres crash can lose the last few hundred ms of quotes (orders and claims are fully durable).
- Replicas follow a publish within NOTIFY latency (sub-second); if a NOTIFY is lost, within the 2 s poll. During that window another replica can still quote the previous version (each quote records which).
- Publishes take effect immediately; there are no scheduled publishes (use `validFrom` in rules).
- Quotes are kept forever.
- Nth-visit rules are checked at quote time; two orders by one customer confirmed at the same instant could both count as visit N (once-per-30-days does not have this gap).
- A replica that dies after committing an order but before replying leaves the client with a 502; the client must retry with the same `Idempotency-Key` to get its order.

More in [docs/DESIGN-DETAILS.md](docs/DESIGN-DETAILS.md) §7.

## With another week

In order of value:

1. **Record the engine version on every quote** and keep the previous engine runnable for replay. Today replay is exact for quotes from the current engine only; after my stage-9 engine change, old quotes kept their totals but some split ties differently. A version column plus a small engine registry closes this.
2. **Packing-aware bound inside a component** (an LP relaxation of the set-packing problem, solved incrementally). This is what tangled rule sets need; realistic carts are already proven optimal, so it matters only for rule sets where every rule touches every cart.
3. **Reach 200 rps.** Measure on a machine with dedicated cores, then scale `ENGINE_WORKERS` and replicas; cache customer facts per request burst only if the DB read becomes the bottleneck (it is 2 ms p95 today). Move rule simulation into the worker pool too, so a large simulation never shares the HTTP thread.
4. **Nth-visit as a claim**, keyed (customer, rule, month), with the same conditional upsert as once-per-30-days, so two simultaneous confirms cannot both be "visit 3".
5. **Scheduled publishes and an approval step** (draft → simulated → approved → live at a time), building on the simulation report.
6. **Quote retention**: archive quotes after the return window; keep orders and claims.
7. Contract tests for the HTTP API and an OpenAPI document generated from the zod schemas.
