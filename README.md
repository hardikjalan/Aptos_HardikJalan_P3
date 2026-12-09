# Promotion and Pricing Engine (Aptos P3)

A service that prices a restaurant cart against promotions published by marketing. It returns:
- the **lowest correct total** (not just "biggest deal first"),
- a **trace** saying which promotions were applied, which were rejected, and why,
- an **exact split** of every discount across the cart lines, so a partial return refunds the right amount.

Rule sets are versioned, so any old quote can be re-priced later and give the same answer. A "once per 30 days" offer can be used only once, even when two branches try at the same second.

**Design document (2 pages):** [docs/DESIGN.md](docs/DESIGN.md)

---

## 1. Run it

You need Docker Desktop.

```bash
docker compose up --build
```

This starts Postgres, **two copies of the app** (to prove things stay correct across servers) and nginx in front of them, sharing requests between the two.

- Open http://localhost:8080/health. It should show `"status":"ok"`. For the first few seconds nginx may answer 502 while the apps start.
- Nothing can be priced until a rule set is published (step 2).
- Stop with `Ctrl+C`. `docker compose down -v` also deletes the database.

## 2. Try it in 2 minutes

Run these from the project folder. They use the example from the assignment: 2 shirts at 20.00 and a cap at 10.00, with rule **X** "buy 2 shirts, get a cap free" and rule **Y** "40% off shirts" ([examples/rules.json](examples/rules.json), [examples/cart.json](examples/cart.json)). All amounts are in cents.

**Publish the rules:**
```bash
curl -X POST localhost:8080/rulesets -H "content-type: application/json" -d @examples/rules.json
```
```
{"version":1,"publishedAt":"...","ruleCount":2}
```

**Price the cart:**
```bash
curl -X POST localhost:8080/quotes -H "content-type: application/json" -d @examples/cart.json
```
```
{"quoteId":"df99...", "total":3400,
 "trace":{"applied":[{"rule":"Y","units":["shirt#1","shirt#2"],"saving":1600}],
          "rejected":[{"rule":"X","reason":"worse_total"}], "version":1}, ...}
```
The total is 34.00. A "biggest deal first" engine takes the free cap and charges 40.00.

**Re-price it later from what was stored** (use the `quoteId` from the previous answer):
```bash
curl localhost:8080/quotes/<quoteId>/replay
```
```
{"version":1,"match":true,"originalTotal":3400,"replayedTotal":3400,"differences":[]}
```
Publishing new rules does not change this: the replay uses the version the quote recorded.

## 3. How it is tested

| What is proven | How | Command | Result |
|---|---|---|---|
| Correct lowest price | 40 hand-checked carts; each expected total is also confirmed by trying every combination. 10 of them fool a greedy engine. | `npm run golden` | 40 of 40 correct |
| Same answer every time | Each golden cart priced repeatedly (1,000 times for the tricky ones) must give identical output | `npm test` | passes |
| Money adds up to the cent | Random tests of the discount split (1000 over 3 lines = 333 / 333 / 334); refund of the returned 334 line = 666 | `npm test` | passes |
| Search is exact | Compared with an exhaustive solver on about 1,000 random carts per run | `npm test` | passes |
| Offer used only once | 200 attempts at the same moment through both app copies | `npm run race` | 1 created, 199 refused |
| Versions and replay | Rules published every 5 s during load, then every stored quote checked and 200 replayed | `npm run load -- --rps 60 --duration 30 --publish-every 5`, then `npm run invariants` | all checks hold |
| Survives failures | Stops one app copy, kills the other and restarts Postgres while traffic flows | `npm run chaos` | no wrong prices, no lost or doubled orders |

These need Node 22 and `npm install` first. `npm test` needs no database (143 tests). `npm run test:db` runs 21 more against real Postgres (`docker compose up -d postgres` first). `race`, `load`, `chaos` and `invariants` need the full stack running.

Example output of `npm run race`:
```
  ok    exactly 1 redemption succeeded (got 1)
  ok    all 199 refused orders were re-quoted at 3600 without the WELCOME offer, and their trace says why
  ok    database: the offer is recorded as used once, by the winning order
```

## 4. How it works (short version)

1. **Rules** are JSON. Types: item or category discount (percent or fixed), buy X get Y, bundle price, spend threshold. Any rule can add conditions: Nth visit this month, once per 30 days, valid dates, branches. Rules have priorities and exclusivity groups.
2. **Publishing** saves a new numbered version in one transaction. Both app copies load it into memory within a second, so pricing never waits on the database for rules.
3. **Pricing** finds every way each rule could apply, then searches for the cheapest valid combination. Each cart is first split into small independent parts, so the search stays exact and fast (95% of realistic carts in under 13 ms).
4. **Quotes** store the cart, version, time and customer history used, so a replay is an exact re-run.
5. **Orders** reserve once-per-30-days offers with a single database write that only one request can win. Abandoned reservations expire after 15 minutes.

Details and reasons: [docs/DESIGN.md](docs/DESIGN.md).

## 5. API

| Request | What it does |
|---|---|
| `POST /rulesets` | Publish a rule set (JSON list of rules). Becomes the live version on both app copies. |
| `POST /rulesets/validate` | Check rules without publishing; lists every mistake. |
| `POST /rulesets/simulate` | "What would recent carts have cost under this draft?" Nothing is saved. |
| `GET /rulesets/active`, `GET /rulesets/{version}` | See the live version, or the rules of any version. |
| `POST /rulesets/{version}/rollback` | Publish an old version's rules again, as a new version. |
| `POST /price` | Price a cart against rules you send. Nothing is saved. |
| `POST /quotes` | Price a cart on the live rules and save the quote. |
| `GET /quotes/{id}/replay` | Re-price a saved quote on its own version and compare. |
| `POST /orders` | Place an order from a quote (header `Idempotency-Key` required). Reserves limited offers. |
| `POST /orders/{id}/confirm` and `/cancel` | Payment done (offer counted as used) / order abandoned (offer released). |
| `POST /orders/{id}/refund-amount` | Refund for returned lines, e.g. `{"lineIds":["L3"]}`. Includes each line's share of order discounts. |
| `GET /health` | Is this app copy up and connected to the database. |

Reasons a rule can be rejected in the trace: `worse_total`, `exclusive_with`, `below_threshold`, `below_threshold_after_discounts`, `requirements_not_met`, `no_saving`, `outside_validity`, `branch_not_eligible`, `customer_required`, `not_nth_visit`, `already_redeemed_in_window`.

## 6. Speed (measured on a 4-core laptop running everything)

| Test | Result |
|---|---|
| Engine alone: 500 rules, 30-item carts | half under 5 ms, 95% under 13 ms |
| Through the API, 60 requests per second | 95% under 37 ms, no errors |
| Through the API, 150 requests per second | no errors, but slow (95% under 633 ms) |
| Through the API, 200 requests per second | the laptop is overloaded: **target not met here** |

More numbers and the tools that produced them: [harness/README.md](harness/README.md).

## 7. Project layout

```
src/        the application: HTTP API, pricing engine, rule versions, quotes, orders
test/       automated tests
harness/    test data generator, golden carts, load test, race test, failure drill, checker
examples/   the sample rules and cart used above
docs/       design document
```

## 8. Known limits

- **200 requests per second within 50 ms is not reached on my laptop.** 60 per second is; the laptop also runs Docker, Postgres and the load tester. More CPU, app copies or engine threads (`ENGINE_WORKERS`) is the fix.
- **Very tangled rule sets** (every rule touching every item) can hit the search's step limit. The best price found is returned and flagged `truncated`; it is still the same every time. Realistic rule sets do not hit it.
- **Quotes don't record the engine version.** After an engine change, old quotes replay with the same total but may split a tie differently. `npm run invariants` reports these as a warning, not a failure.
- **Nth visit** is checked when the cart is priced, so two orders confirmed at the same instant could both count as visit N.
- Right after a publish, the other app copy switches within a second; in that moment it can still quote the previous version (each quote records which).
- If the database crashes, the last fraction of a second of quotes can be lost. Orders and offer claims are always saved safely.
- No taxes, currencies, rule-editing screen or scheduled publishing; quotes are never archived.

## 9. With another week

1. **Store the engine version on every quote**, so replay is exact even across engine updates.
2. **Reach 200 requests per second**: measure on a machine with dedicated cores, then add app copies and engine threads; move rule simulation off the request-handling thread.
3. **A smarter search limit for very tangled rule sets**, so they are also proven optimal.
4. **Make "Nth visit" a reserved claim**, the same way once-per-30-days works.
5. **Scheduled publishing with an approval step**: draft → simulated → approved → live at a set time.
6. **Archive old quotes** after the return window.
