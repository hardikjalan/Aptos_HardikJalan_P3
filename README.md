# Aptos P3 — Promotion & Pricing Engine

Prices a cart against marketing-published promotion rules and returns the **lowest valid total**, an **explanation trace**, and **exact line-level discount allocations**. Rule sets are versioned so any past quote can be replayed.

Design: [docs/DESIGN.md](docs/DESIGN.md)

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
| 8 | Rule simulation + failure hardening | ✅ (and it exposed an engine weakness, see Known limits) |
| 9 | Final docs + packaging | ⏳ |

## Run it

Prerequisites: Docker Desktop (Compose v2).

```bash
docker compose up --build
```

Starts Postgres, two app replicas (`app1`, `app2`) and nginx in front of them.

- App (through nginx, round robin): http://localhost:8080 (`GET /health` → `{"status":"ok","replica":"app-1","db":"up","ruleSetVersion":1}`). Every response has an `x-replica-id` header.
- Each replica directly: http://localhost:8081 (app-1), http://localhost:8082 (app-2).
- The schema is created automatically on start-up. Nothing is priced until a rule set is published (quotes return 503 until then).
- Postgres: `localhost:55432` (user/password/db: `pricing`) — exposed for the harness.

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
curl -X POST localhost:8080/rulesets -H "content-type: application/json" -d @rules.json
# {"version":1,"publishedAt":"...","ruleCount":2}
curl -X POST localhost:8080/quotes -H "content-type: application/json"   -d '{"cart":{"customerId":"c1","lines":[{"lineId":"1","sku":"shirt","category":"shirts","unitPrice":2000,"qty":2}]}}'
# {"quoteId":"df99...","version":1,"total":2400,...}
curl localhost:8080/quotes/<quoteId>/replay
# {"version":1,"match":true,"originalTotal":2400,"replayedTotal":2400,"differences":[],...}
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
curl -X POST localhost:8080/rulesets/validate -H "content-type: application/json" -d @rules.json
```

## Performance (measured, not assumed)

> **Correction found in stage 8.** The load/benchmark numbers below were measured with a generator that stacked several large order-level discounts, so *every* cart came out free; the search then proves the optimum almost immediately. The rule simulation report exposed this (all 500 carts at total 0). With the generator fixed (realistic discounts, ~3% order rules, few stackable), the engine is much slower and often cannot prove the best price within its node budget — see Known limits. The numbers below are kept as measured, for the record; they overstate the engine on realistic data.

Laptop: 4-core Intel i5-1035G1 (1.0 GHz base), Docker Desktop on Windows, everything (VM, Postgres, nginx, 2 replicas, load client) on the same machine. Full tool list in [harness/README.md](harness/README.md).

| What | Result |
|---|---|
| Engine only, 500 rules, 30-line carts, harsh catalogue (~300 relevant rules/cart) | p50 ~13 ms, p95 ~23 ms, 0 truncated (16 rule sets) |
| Engine only, realistic catalogue | p50 ~5 ms, p95 ~17 ms |
| HTTP, nginx → 2 replicas × 3 engine threads, 60 rps | p95 43–71 ms, 0 errors |
| HTTP, 100 rps | p95 ~100 ms |
| HTTP, 200 rps | **saturated: target not met on this machine** |
| Cost per quote | ~12–17 ms app CPU + ~4 ms Postgres → 200 rps needs ~4 dedicated cores |
| Invariants after race + load with a publish every 5 s | all hold on 2,379 quotes / 6 versions; 200/200 replays match; worst replica lag 31 ms |

```bash
npm run load -- --rps 200 --duration 60 [--profile harsh] [--publish-every 5]
npm run invariants
```

What profiling changed (details in the design doc §1a): order-level savings computed in closed form (8× faster engine), a tighter bound for chained stackable discounts, a seed pass that finds cart-wide spend discounts early, the engine moved into worker threads, and quote inserts no longer wait on WAL flush.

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

- **200 rps at p95 < 50 ms is not reached on the development laptop** (knee ~60–80 rps). By the measured cost per quote it needs about twice the CPU; scale with `ENGINE_WORKERS` and replicas.
- **The best-price search does not scale to realistic 500-rule sets yet.** On the corrected generator (`npx tsx harness/optimality-gap.ts realistic 30`), with the shipped 50,000-node budget 22 of 30 thirty-line carts hit the budget (engine p50 33 ms, p95 91 ms), and 15 of 30 were priced above the best price found with a 1,000,000-node budget — 0.31% of revenue in total, at most 34.68 on one cart. Even 1,000,000 nodes cannot prove the optimum for 13 of the 30, so the true gap is at least this. The cause is packing: bundles and buy-X-get-Y deals compete for the same units, and the search's per-unit upper bound cannot see that conflict, so it cannot prune. Truncated quotes are flagged (`trace.search.truncated: true`) and stay consistent (replay gives the same price), but they may not be the lowest. Being fixed next: split each cart into independent components (deals that share no units or groups), solve each exactly, and a packing-aware bound.
- Quote inserts are asynchronously committed: a Postgres crash can lose the last few hundred ms of quotes (orders and claims are fully durable).
- Replicas follow a publish within NOTIFY latency (sub-second); if a NOTIFY is lost, within the 2 s poll. During that window another replica can still quote the previous version (each quote records which).
- Publishes take effect immediately; there are no scheduled publishes (use `validFrom` in rules).
- Quotes are kept forever.
- Nth-visit rules are checked at quote time; two orders by one customer confirmed at the same instant could both count as visit N (once-per-30-days does not have this gap).
- A replica that dies after committing an order but before replying leaves the client with a 502; the client must retry with the same `Idempotency-Key` to get its order.

More in the design doc §7.

## With another week

_Filled in at the end._
