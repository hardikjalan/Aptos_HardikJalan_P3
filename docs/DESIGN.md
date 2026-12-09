# Design: Promotion and Pricing Engine

## 1. The problem in one paragraph
A restaurant chain's marketing team publishes promotions (percent off, buy 2 get 1, bundles, spend thresholds, visit-based offers). For every cart, the engine must find the **lowest correct price**, explain it, and give the **same answer again months later**. Money must add up to the cent, and a once-per-30-days offer must never be used twice, even when two branches try at the same second.

## 2. The hard parts, and what I chose
| Hard part | My approach | Why not the simple way |
|---|---|---|
| **Finding the lowest price.** Each item can carry only one main promotion, so promotions compete. | An exact search over combinations that skips any branch that cannot beat the best price found so far. | "Take the biggest deal first" is wrong. 2 shirts + 1 cap: free cap saves 10, 40% off shirts saves 16. Greedy charges 40; correct is 34. |
| **Fast enough** (30 items, 500 rules) | Rules are prepared once in memory, indexed by product and category. Pricing never waits on the database. | Reading 500 rules per request wastes the time budget. |
| **Same answer later** | Rule sets are numbered versions that never change. Each quote stores its version and inputs. | Re-reading today's data would give a different answer. |
| **Once per 30 days, across servers** | Reserved when the order is placed, with one database write that only one request can win. | "Check, then write" lets two requests both pass the check. |
| **No lost cents** | Order discounts are split by largest remainder: 1000 over 3 lines = 333 / 333 / 334. | Rounding each line on its own gives 999 or 1001. |

## 3. Assumptions
- All money is in cents (whole numbers); percentages in basis points (4000 = 40%).
- One main promotion per item. "Stackable" discounts may sit on top and apply to the already-reduced price.
- An exclusivity group allows at most one of its rules in the whole cart.
- Spend thresholds are checked after item discounts.
- "Nth visit this month" and "once per 30 days" are conditions any rule can carry.
- Ties: higher priority wins, then the lower rule id.

## 4. Components
```
client ─► nginx (shares requests, skips a server that is down)
            ├─► app copy 1 ┐  live rule set held in memory · pricing engine
            └─► app copy 2 ┘  quotes · orders · rule simulation
                     └──────► Postgres (rule versions, quotes, orders, offer claims)
harness/ (separate): test data, 40 golden carts, load test, race test, failure drill, checker
```
Two app copies prove that publishing and offer limits stay correct across servers.

## 5. Data model
| Table | Holds |
|---|---|
| `rule_sets` | Every published version of the rules. Never edited. |
| `active_rule_set` | One row: which version is live. Publishing moves this pointer. |
| `quotes` | Cart, version, time, customer facts used, and the full result. Written once. |
| `orders` | An order made from a quote, its status, and an idempotency key (a retry never makes a second order). |
| `offer_claims` | One row per customer and limited offer: reserved, confirmed or released. |

## 6. How the lowest price is found
The engine lists every way each rule could apply, then searches combinations. It keeps an upper limit on what is still possible and drops a branch as soon as it cannot beat the current best. A step limit (50,000) stops runaway carts; such a result is flagged and is still the same every time.

**What changed my design.** My first test-data generator made every cart free, so the search looked fast. With realistic data it ran out of steps and overcharged half the carts. The fix: deals that touch different items and share no group cannot affect each other, so each cart is split into 12–18 small independent parts and each part is solved exactly. All 60 realistic test carts now get the proven lowest price, 95% of them in under 13 ms.

## 7. Consistency model
- **Rule versions:** publishing is one database transaction, then both servers are told. Each switches within a second (2 s at most if the message is lost). Every quote uses exactly one version and records it.
- **Offer limits:** every attempt to use an offer writes the same database row, so Postgres lets only one succeed. Tested: 200 attempts at once through both servers → exactly 1 success; the others are re-priced without the offer, with the reason in the trace.
- **Abandoned orders:** a reservation expires by itself after 15 minutes; cancelling releases it at once.

## 8. Failure modes and how each is handled
| What fails | What happens |
|---|---|
| A server misses the "new version" message | It checks every 2 s and catches up. |
| A server is stopped or crashes | nginx sends traffic to the other one. A planned stop finishes its requests first (0 lost). |
| Crash while placing an order | Unfinished: nothing is saved. Finished but the reply was lost: the client retries with the same key and gets the same order. |
| Database restarts | Requests get a "try again" error (503), never a wrong price. The drill lost no orders and made no duplicates. |
| Customer history can't be read | No price is given, rather than one that ignores the customer's limits. |
| A rule set too complex to finish | The best price found is returned and flagged; rule simulation warns marketing before publishing. |

Every row is exercised by automated tests or the failure drill (`npm run chaos`).

## 9. Left out on purpose
- **200 requests per second:** 60 per second stays under 50 ms on my 4-core laptop; 200 needs more CPU.
- **Engine version on each quote:** after an engine change, old quotes replay with the same total but may split a tie differently.
- **Nth visit** is checked at quote time only, so two orders confirmed at the same instant could both count as visit N.
- No taxes, currencies, rule-editing screen, scheduled publishing or quote archiving.

Longer reasoning and every measurement (optional): [DESIGN-DETAILS.md](DESIGN-DETAILS.md).
