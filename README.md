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
| 5 | Versioning, atomic publish, replay | ⏳ |
| 6 | Redemption + once-per-30-days across 2 replicas | ⏳ |
| 7 | Harness: load (p95) + invariant checker | ⏳ |
| 8 | Rule simulation + failure hardening | ⏳ |
| 9 | Final docs + packaging | ⏳ |

## Run it

Prerequisites: Docker Desktop (Compose v2).

```bash
docker compose up --build
```

- App: http://localhost:8080 (`GET /health` → `{"status":"ok","db":"up"}`)
- Postgres: `localhost:55432` (user/password/db: `pricing`) — exposed for the harness.

Stop with `Ctrl+C`, or `docker compose down` (add `-v` to wipe the database).

## API (so far)

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | 200 if the replica can reach Postgres, else 503 |
| POST | `/rulesets/validate` | Body: JSON array of rules. 200 `{valid:true}` or 422 with `path: message` errors |
| POST | `/price` | Dry run: `{ rules, cart, context? }` → lowest total, per-line allocations, trace. Nothing stored. |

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

## Golden pack

40 carts with hand-computed totals in [harness/golden/cases.ts](harness/golden/cases.ts) — every rule type, exclusivity, tie-breaks, conditions, stacking, spreads, and **10 carts where a greedy "biggest deal first" engine is wrong**. Each expected total is also checked against an exhaustive brute-force solver.

```bash
npm run golden                                        # in-process engine
npx tsx harness/golden/run.ts --url http://localhost:8080   # through the running API
```

Prints expected / engine / greedy per cart, e.g. `G15  3400  3400  4000✗  ok  spec: buy-2-get-cap vs 40% off shirts`, and exits non-zero on any mismatch. The same checks run in `npm test`, plus each cart priced 1000× (greedy-trap carts) or 50× (others) must give byte-identical JSON.

Engine micro-benchmark (no HTTP/DB): `npm run bench:engine -- [carts] [seed]`.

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

## Develop / test locally

Requires Node 22+.

```bash
npm install
npm test          # unit tests (no database needed)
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

_Filled in as stages land — see the design doc §7._

## With another week

_Filled in at the end._
