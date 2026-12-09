# Design: Promotion and Pricing Engine

## 1. The problem
Marketing publishes promotions; for every cart the engine must find the lowest correct price, explain it, and give the same answer months later. Discounts must add up to the cent, and a "once per 30 days" offer must never be used twice, even by two branches in the same second.

## 2. The hard parts and my choices

**Finding the lowest price.** Each item can carry only one main promotion, so promotions compete. Taking the biggest deal first fails: for two shirts and a cap, "free cap" saves 10 but "40% off shirts" saves 16, so greedy charges 40 instead of 34. I use an exact search (section 6).

**Speed.** Each published version is loaded into memory once, indexed by product and category, so a cart only looks at rules that can touch it and pricing never waits on the database.

**Same answer later.** Rule sets are numbered versions that are never edited. Each quote stores its cart, version, time and the customer history used, so a replay is an exact re-run.

**Once per 30 days across servers.** The offer is reserved when the order is placed, by one database write that only one request can win. "Check, then write" would let two requests both pass.

**No lost cents.** Order discounts are split across lines by largest remainder: 1000 over three equal lines is 333, 333, 334, and returning the 334 line refunds 666.

## 3. Assumptions
- Money is in cents (whole numbers). Percentages are in basis points: 4000 means 40%.
- "Stackable" discounts may sit on top of a main promotion and apply to the already-reduced price.
- An exclusivity group allows at most one of its rules in the whole cart.
- Spend thresholds are checked after item discounts.
- "Nth visit this month" and "once per 30 days" are conditions that any rule can carry.
- On equal totals, the higher priority wins, then the lower rule id.

## 4. Components
```
client ─► nginx (shares requests, skips a server that is down)
            ├─► app copy 1 ┐  live rules in memory · pricing engine
            └─► app copy 2 ┘  quotes · orders · rule simulation
                     └──────► Postgres (rule versions, quotes, orders, offer claims)
harness/ (separate): test data, golden carts, load test, race test, failure drill, checker
```

## 5. Data model
- **rule_sets:** every published version of the rules, never edited.
- **active_rule_set:** a single row naming the live version. Publishing moves it.
- **quotes:** the cart, version, time, customer history used and the full result. Written once.
- **orders:** an order made from a quote, its status, and an idempotency key so a retry never creates a second order.
- **offer_claims:** one row per customer and limited offer, marked reserved, confirmed or released.

## 6. How the search stays exact and fast
The engine lists every way each rule could apply, then searches the combinations, skipping any branch that cannot beat the best price so far. A 50,000-step limit guards against extreme rule sets; if hit, the best price found is returned and flagged. The limit counts steps, not time, so the answer never varies.

My first test data made every cart free and hid a weakness: on realistic data the search ran out of steps and overcharged half the carts. The fix: deals that touch different items and share no group cannot affect each other, so each cart is split into 12 to 18 small parts, each solved exactly. All 60 realistic test carts now get the proven lowest price, 95% in under 13 ms.

## 7. Consistency model
- **Rule versions:** a publish is one database transaction; both servers are then notified and switch within a second (two at most if a notice is lost). Every quote uses exactly one version and records it. Versions only move forward; a rollback republishes old rules as a new version.
- **Offer limits:** every attempt writes the same database row, so Postgres lets exactly one win. Tested: 200 simultaneous attempts through both servers, one success; the rest were re-priced without the offer, with the reason in the trace.
- **Abandoned orders:** a reservation expires by itself after 15 minutes; cancelling releases it at once.

## 8. Failure modes and how each is handled
- **A server misses a "new version" notice:** it also checks every two seconds.
- **A server stops or crashes:** nginx sends traffic to the other. A planned stop finishes open requests first.
- **A crash while placing an order:** if unfinished, nothing is saved; if finished but the reply was lost, a retry with the same key returns the same order.
- **The database restarts:** requests get a "try again" error, never a wrong price; the drill lost or duplicated no orders.
- **Customer history can't be read:** no price is given, rather than one that ignores the customer's limits.
- **A rule set too complex to finish:** the best price found is returned and flagged; rule simulation warns before publishing.

Each case is covered by automated tests or the failure drill (`npm run chaos`).

## 9. Left out on purpose
- **200 requests per second:** my 4-core laptop handles 60 per second within 50 ms; 200 needs more CPU or app copies.
- **Engine version on each quote:** after an engine change, an old quote replays with the same total but may split a tie differently.
- **Nth visit** is checked at pricing time only, so two orders confirmed at the same instant could both count as visit N.
- **Quote durability:** quotes are saved without waiting for the disk, so a database crash can lose the last fraction of a second of quotes. Orders and claims are always saved safely.
- No taxes, currencies, rule-editing screen, scheduled publishing or quote archiving.
