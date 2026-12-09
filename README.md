# Promotion and Pricing Engine (Aptos P3)

A service that prices a restaurant cart against promotions published by marketing. It returns:
- the **lowest correct total** (not just "biggest deal first"),
- a **trace** saying which promotions were applied, which were rejected, and why,
- an **exact split** of every discount across the cart lines, so a partial return refunds the right amount.

Rule sets are versioned, so any old quote can be re-priced later and give the same answer. A "once per 30 days" offer can be used only once, even when two branches try at the same second.

**Design document:** [docs/DESIGN.md](docs/DESIGN.md)

---

## 1. Run it

You need Docker Desktop.

```bash
docker compose up --build
```

This starts Postgres, **two copies of the app** (to prove things stay correct across servers) and nginx in front of them, sharing requests between the two.

- Open http://localhost:8080/health in a browser. It should show `"status":"ok"`. For the first few seconds nginx may answer 502 while the apps start.
- Nothing can be priced until a rule set is published (step 2).
- Stop with `Ctrl+C`. `docker compose down -v` also deletes the database.

## 2. Try it in 2 minutes

Run these from the project folder. They use the example from the assignment: 2 shirts at 20.00 and a cap at 10.00, with rule **X** "buy 2 shirts, get a cap free" and rule **Y** "40% off shirts" ([examples/rules.json](examples/rules.json), [examples/cart.json](examples/cart.json)). All amounts are in cents.

The commands below are for macOS, Linux or Git Bash. **On Windows PowerShell**, use the block at the end of this section instead (in PowerShell, plain `curl` means something else).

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

**The same three steps in Windows PowerShell** (paste all lines at once):
```powershell
Invoke-RestMethod http://localhost:8080/rulesets -Method Post -ContentType application/json -InFile examples/rules.json
$q = Invoke-RestMethod http://localhost:8080/quotes -Method Post -ContentType application/json -InFile examples/cart.json
"total: $($q.total)"; $q.trace | ConvertTo-Json -Depth 5
Invoke-RestMethod "http://localhost:8080/quotes/$($q.quoteId)/replay" | Select-Object version, match, originalTotal, replayedTotal
```
This prints `total: 3400`, the trace (rule Y applied, rule X rejected as `worse_total`) and `match: True`.

The `npm run ...` commands in the next section work the same in every terminal.

## 3. How it is tested

- **Correct lowest price:** 40 hand-checked carts, each also confirmed by trying every combination; 10 of them fool a greedy engine. Run `npm run golden`: 40 of 40 correct.
- **Same answer every time:** the tricky carts are priced 1,000 times each and must give identical output (`npm test`).
- **Money adds up to the cent:** random tests of the discount split, plus the assignment's example: 1000 over three lines is 333, 333, 334, and returning the 334 line refunds 666 (`npm test`).
- **Search is exact:** compared with a try-everything solver on about 1,000 random carts per run (`npm test`).
- **Offer used only once:** 200 attempts at the same moment through both app copies. Run `npm run race`: 1 created, 199 refused.
- **Versions and replay:** rules re-published every 5 seconds under load, then every stored quote checked and 200 replayed. Run `npm run load -- --rps 60 --duration 30 --publish-every 5`, then `npm run invariants`: all checks hold.
- **Survives failures:** one app copy stopped, the other killed and Postgres restarted while traffic flows. Run `npm run chaos`: no wrong prices, no lost or doubled orders.

Setup: Node 22, then `npm install`. `npm test` runs 143 tests with no database. `npm run test:db` runs 21 more on real Postgres (`docker compose up -d postgres` first). The race, load, chaos and invariants commands need the full stack running.

Example output of `npm run race`:
```
  ok    exactly 1 redemption succeeded (got 1)
  ok    all 199 refused orders were re-quoted at 3600 without the WELCOME offer, and their trace says why
  ok    database: the offer is recorded as used once, by the winning order
```

## 4. How it works (short version)

1. **Rules** are JSON. Types: item or category discount (percent or fixed), buy X get Y, bundle price, spend threshold. Any rule can add conditions: Nth visit this month, once per 30 days, valid dates, branches. Rules have priorities and exclusivity groups.
2. **Publishing** saves a new numbered version in one transaction. Both app copies load it into memory within a second, so pricing never waits on the database for rules.
3. **Pricing** finds every way each rule could apply, then searches for the cheapest valid combination. Each cart is first split into small independent parts, so the search stays exact and fast.
4. **Quotes** store the cart, version, time and customer history used, so a replay is an exact re-run.
5. **Orders** reserve once-per-30-days offers with a single database write that only one request can win. Abandoned reservations expire after 15 minutes.

Details and reasons: [docs/DESIGN.md](docs/DESIGN.md).

## 5. API

Rules:
- `POST /rulesets` publishes a rule set; it becomes live on both app copies.
- `POST /rulesets/validate` checks rules without publishing and lists every mistake.
- `POST /rulesets/simulate` answers "what would recent carts have cost under this draft?" without saving anything.
- `GET /rulesets/active` and `GET /rulesets/{version}` show the live version or any old one.
- `POST /rulesets/{version}/rollback` publishes an old version's rules again, as a new version.

Pricing:
- `POST /price` prices a cart against rules you send, without saving.
- `POST /quotes` prices a cart on the live rules and saves the quote.
- `GET /quotes/{id}/replay` re-prices a saved quote on its own version and compares.

Orders:
- `POST /orders` places an order from a quote (needs an `Idempotency-Key` header) and reserves limited offers.
- `POST /orders/{id}/confirm` marks it paid; `POST /orders/{id}/cancel` abandons it and releases offers.
- `POST /orders/{id}/refund-amount` with `{"lineIds":["L3"]}` gives the refund for returned lines, including their share of order discounts.

`GET /health` shows whether an app copy is up and connected to the database.

## 6. Speed

Measured on a 4-core laptop that also runs Docker, Postgres and the load tester:
- **Engine alone** (500 rules, 30-item carts): half of carts under 5 ms, 95% under 13 ms.
- **Through the API at 60 requests per second:** 95% under 37 ms, no errors.
- **At 150 per second:** no errors, but slow (95% under 633 ms).
- **At 200 per second:** the laptop is overloaded, so the target is **not met here**.

More detail on the test tools: [harness/README.md](harness/README.md).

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
