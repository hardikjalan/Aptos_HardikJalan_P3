# P3 — Design details (long version)

> **Optional reading.** The design document is [DESIGN.md](DESIGN.md). This is my build log behind it: full reasoning, every measurement, and what was tried and reverted. It was written as the project grew, so it refers to build stages (stage 1 = first skeleton … stage 9 = the cart-splitting fix).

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

**Cost and safety valve:** worst case is exponential (weighted set packing). Guard rails: candidate cap per multi-unit rule (2,000 combos) and a **deterministic node budget** (50,000; a counter, never wall-clock, so the same cart always gets the same answer; sized so one bad cart costs a few hundred ms, not seconds). Hitting either sets `trace.search.truncated = true` and returns the best found. Correctness is checked against an exhaustive brute-force solver on 400 random adversarial instances per test run.

**Three speed-ups found by profiling under load (each exact; all tests unchanged):**
1. *Order savings in closed form.* 69% of engine time went to rebuilding order-rule combinations at every node just to read one number. The capped total is simply `min(base, best option + ungrouped stackables + best per group)`; picks are built only for a new incumbent. Property-tested equal to the reference on 2,000 cases. 8× faster.
2. *Chained stackable bound.* The bound added each remaining stackable at the current price, overstating chained discounts. The chain of all of them is still an upper bound (each discount maps a price to a lower one, monotonically) and equals the include-everything leaf, so whole subtrees now close.
3. *Seed incumbent.* When order rules sit in exclusivity groups, depth-first order hands those groups to unit deals first and found a cart-wide spend discount (sometimes worth the whole cart) only after a huge detour. A 200-node first pass that keeps those groups free for the order level gives a strong incumbent. It prunes only *strictly worse* subtrees until a canonical leaf of equal value replaces it, so the tie-break is unchanged.

4. *Split the cart into independent components (stage 9; this is what made it correct on realistic data).* See below.

**Component split (`search()` in `src/engine/search.ts`).** Stage 8 showed the bound above is not enough on realistic rule sets: bundles and buy-X-get-Y compete for units, and exclusivity groups add "who owns this group" choices, neither of which a per-unit bound sees. At the 50,000-node budget 15 of 30 realistic carts were priced above the optimum (0.31% of revenue). The fix uses structure instead of a cleverer bound:
- *Components.* Two deals interact only if they can use the same units or share an exclusivity group (a stackable: every class it matches). Union-find splits a 30-line cart into 12–18 independent components, the largest ≤ ~11 rules. Each is solved exactly on its own (a few hundred nodes).
- *Group-owner branching.* A component that still will not finish in 2,000 nodes is, in practice, several clusters tied only by exclusivity groups (one: 15 plain item discounts linked by 3 groups took 460,000 nodes). Branch on the owner of its largest group (each rule, or nobody), ban the rest of the group, recurse: the component falls apart. Solutions are memoised by (candidates, stackables).
- *Giant components.* A component of more than 40 deals (harsh stress profile) skips the split.
- *Order level.* Order rules couple everything through the post-discount subtotal and their groups. A group that holds both order rules and unit deals is decided first: for each of the 2^k allocations (k = such groups in this cart, typically 1–4; above 6 it falls back), ban the other side's rules and solve. Within an allocation the global search starts from the components' joint optimum and caps each component's bound at its proven optimum, so once a component is decided the rest is bounded exactly.
- *Exactness.* Every step covers all feasible solutions, so the result is the true optimum whenever nothing truncates. Checked against the brute-force oracle on 6,000 random multi-component instances (with and without order rules, thresholds, groups shared between levels), plus the 40-cart golden pack and the earlier 400 random instances.
- *Tie-break.* Without order rules the answer is identical to one exhaustive search's (property-tested: same picks, lines and trace): independent components make the canonically first optimum the combination of each component's first. With order rules: among equal totals, unit deals keep a shared group, the components' joint optimum is kept, and branching tries owners in rank order. Deterministic either way; documented, not canonical-by-proof any more in those cases.

**Measured, engine only, one thread** (4-core i5-1035G1, 1.0 GHz base; 500 rules, 30-line carts, corrected generator):

| | before split (stage 8) | after |
|---|---|---|
| Realistic, 60 carts vs a 1M-node reference | 22/30 truncated, 15/30 overcharged, p95 91 ms | 0 truncated, 0 overcharged, p95 8 ms (all proven optimal) |
| Realistic, 3 × 300 carts | — | p50 ~2–3 ms, p95 ~10–23 ms, max 26 ms, 0 truncated |
| Harsh stress (300 SKUs / 20 categories: every rule touches every cart, one giant component) | 40/40 truncated | still all truncated, p50 55–85 ms, p95 ~200 ms: a component of > 40 deals goes straight to the single whole-cart search (splitting only spends budget there); a split that truncates also runs the whole-cart search and keeps the cheaper, so it is never worse than before |

**Through HTTP** (nginx → 2 replicas × 3 engine threads → Postgres; same laptop; load client inside the Docker network; realistic profile, open loop):

| Rate | p95 | Errors |
|---|---|---|
| 30 rps | 25 ms | 0 |
| 60 rps | 37 ms | 0 |
| 100 rps | 110 ms | 0 |
| 150 rps | 633 ms (queueing) | 0 |
| 200 rps | saturated (2.4 s) | 8% timeouts |

Stage 9 engine, corrected data. Server-side p95 at 60 rps: engine 17 ms, customer facts 2 ms, quote insert 8 ms. This 4-core ultrabook also runs the Docker VM, Postgres, nginx and the load generator, and another desktop app held ~50% CPU during the runs. **The 200 rps / p95 < 50 ms target is not met on this machine**; it is met up to ~60 rps. More cores, replicas or `ENGINE_WORKERS` is the lever. I state that rather than tune the benchmark until it passes.

**Two infrastructure fixes from the load test:**
- *Engine worker pool.* The engine runs in a **worker-thread pool** per replica (`ENGINE_WORKERS`, 3 in compose), so the main thread keeps HTTP and Postgres responsive. A quote still sends its one chosen version to the worker; workers compile and cache versions, and results are tested byte-identical.
- *Async commit for quotes.* Quote inserts use `SET LOCAL synchronous_commit = off`: every insert was waiting on the WAL flush (`WALSync`) on Docker's disk. A Postgres crash can lose the last few hundred ms of quotes, which costs a 404 at redeem and a re-quote. Orders and claims stay fully durable.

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
- Customer facts (visit count, open claims) are read with **one indexed round trip** per quote (2 s statement timeout), *before* the engine runs; rule evaluation never touches the DB. Facts are stored on the quote, so replay never re-reads them.
- Visits count **confirmed** orders in the UTC calendar month before the quote time; pending or abandoned orders do not count.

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

## 3. Components (as built; `docker-compose.yml`, `deploy/nginx.conf`)

```
            ┌──────────── docker compose ─────────────────────────────┐
 client ──► │ nginx (round robin)                                      │
            │   ├─► app replica 1 ┐   Fastify HTTP                     │
            │   └─► app replica 2 ┘   ├─ RuleSnapshotStore (in-memory, │
            │                         │   compiled, swapped atomically)│
            │                         ├─ Pricer (index → candidates →  │
            │                         │   branch-and-bound → spread)   │
            │                         ├─ QuoteService / OrderService   │
            │                         └─ LISTEN ruleset_published      │
            │   Postgres 16  ◄────────────────────────────────────────┘│
            └──────────────────────────────────────────────────────────┘
 harness/ (outside the app): data generator, golden carts, load script, invariant checker
```

## 4. Data model (`src/db/schema.ts`, migration `001_init`)
- `rule_sets(version PK, rules JSONB, rule_count, note, created_at)`: immutable once written. Stores the **parsed** rules (defaults filled in), so changing a default in code can never change an old version.
- `active_rule_set(id = 1 PK, version FK, published_at)`: single-row pointer; publish moves it.
- `publish_log(seq, version, previous_version, published_at)`: audit chain of pointer moves.
- `quotes(id uuid PK, version FK, priced_at, customer_id, cart JSONB, context JSONB, result JSONB, total, replica_id)`: inputs **and** output; `context` holds pricing time, branch and the customer facts used. Written once, never updated.
- `orders(id PK, quote_id FK, customer_id, status PENDING|CONFIRMED|ABANDONED, idempotency_key UNIQUE, total, result, confirmed_at)`; partial index on confirmed orders per customer (visit count).
- `offer_claims(customer_id, rule_id, status RESERVED|CONFIRMED|RELEASED, order_id, window_days, claimed_at, expires_at, PK(customer_id, rule_id))`. Read for quotes; written by redemption.
- Migration `002_redemption`: `UNIQUE(orders.quote_id)` (a quote becomes at most one order) and `orders.claim_rule_ids` (claims to re-check at confirm).

Migrations are TypeScript strings compiled into the app, applied at start-up under a Postgres advisory lock (several replicas starting together is safe; tested).

### Publish and replay as built (`src/rulesets/`, `src/quotes/`)
- **Publish** (`POST /rulesets`): validate → one transaction: advisory lock (serialises publishers so `max + 1` cannot collide), insert version, move pointer, log, `pg_notify`. Postgres sends NOTIFY only on COMMIT, so no replica hears of a version that is not durably live, and a failed publish changes nothing (tested).
- **Replica** (`SnapshotStore`): one reference to an immutable compiled snapshot. On NOTIFY (dedicated LISTEN connection, auto-reconnect with backoff) or a 2 s poll, read the pointer; if it moved **forward**, compile fully, then swap the reference. Versions never move backwards, so a slow poll that read an old pointer cannot undo a newer swap; **rollback is therefore a new version** with old rules (`POST /rulesets/{v}/rollback`).
- **Quote** (`POST /quotes`): take the snapshot reference once → read customer facts → pure engine → store inputs + result. A publish landing while the quote waits on the DB does not touch it (tested by interleaving).
- **Replay** (`GET /quotes/{id}/replay`): load inputs, compile that version (LRU of 16 compiled versions; concurrent replays share one compile), run the engine, compare with the stored result as JSON values, report `match` and the differing paths.

### Redemption as built (`src/orders/service.ts`)
`POST /orders {quoteId}` + `Idempotency-Key` header, one transaction:
1. Load the quote (404 / 410 if older than 30 min). Claimable rules = rules **applied** in the quote that carry `oncePerDays`, read from the quote's own version.
2. Insert a PENDING order `ON CONFLICT (idempotency_key) DO NOTHING`. A concurrent request with the same key waits on the unique index, then returns the stored answer (20 simultaneous retries → 1 order, tested).
3. For each claimable rule, in id order (no deadlocks): `INSERT INTO offer_claims … ON CONFLICT (customer_id, rule_id) DO UPDATE SET <reserve for this order, expires now()+15 min> WHERE <existing claim is free> RETURNING`. No row back = lost.
4. Lost any → ROLLBACK (the order and any claims taken vanish together), re-price the cart with fresh facts (the winner's claim is now visible, so the trace shows `already_redeemed_in_window`), answer 409 with the new quote. Otherwise COMMIT, 201 PENDING with `reservedUntil`.

`POST /orders/{id}/confirm` turns this order's RESERVED claims into CONFIRMED (window starts now). If a reservation lapsed **and** another order took it, fewer rows update → the order is ABANDONED and 409 `reservation_lost`. `POST /orders/{id}/cancel` releases at once. All times are the **database clock**, so replica clock skew cannot change who wins.

**Why this is safe across replicas:** every claimant for (customer, rule), on any replica, must write the same primary-key row. Postgres makes a second inserter wait until the first transaction ends and then checks the `WHERE` against the committed row. That is a per-row serialisation point, not an application lock, so different customers never wait on each other. Measured through nginx → 2 replicas: 200 simultaneous redemptions → exactly 1 success, 199 re-priced (`harness/redeem-race.ts`, also in `npm run test:db`).

## 5. Consistency model
- **Rule sets:** strongly consistent in Postgres; replicas are eventually consistent within NOTIFY latency (measured: well under 1 s in tests), with the 2 s poll as the worst case if a NOTIFY is lost. Guarantee: *every quote is priced against exactly one version and records it.* The replica that publishes sees its own write immediately; another replica may price on the previous version for that short window. I chose this over a synchronous "all replicas acknowledged" publish because marketing publishes are rare and a few hundred ms of the old price is acceptable, while blocking quotes during a publish is not.
- **Customer limits:** linearisable per `(customer, rule)` via the row lock taken by `INSERT … ON CONFLICT DO UPDATE … WHERE <claim is free>`; a claim is free if released, expired-reserved, or confirmed > 30 days ago.
- **Quotes:** written once, never updated → replay is deterministic.

## 6. Failure modes *(initial list, extended each stage)*
| Failure | Handling |
|---|---|
| A replica misses a NOTIFY (connection blip) | Poll `active_rule_set` every few seconds; on LISTEN reconnect, re-read pointer. |
| Replica crashes after reserving a claim, before confirm | Reservation expires (`expires_at`); next claimant's conditional upsert treats it as free. No cleanup job needed (tested with a 1 s TTL). |
| Replica dies mid-request | Transaction not committed → rolled back by Postgres, nothing claimed. Committed but reply lost → the client retries with the same Idempotency-Key and gets the original order. nginx never re-sends a POST that reached a replica. |
| One replica down | nginx `max_fails=1` + `proxy_next_upstream` on connect error / 502 / 503: traffic moves to the other replica (stopped app1: 20/20 quotes OK). On restart a replica reads the active pointer before serving, so it comes back on the latest version. |
| Late confirm after reservation lapsed and was taken | Confirm updates fewer claim rows than expected → order ABANDONED, 409 `reservation_lost` (tested). |
| Postgres down / restarting / connections killed | Any DB error → 503 `database_unavailable` (one error handler; unexpected errors → 500 with nothing internal leaked). A quote that cannot be stored is not handed out (503 `quote_store_unavailable`). The pool replaces killed connections and LISTEN reconnects by itself (both tested against real Postgres). Pricing keeps using the last good snapshot while the rule-set table is unreachable. Chaos drill (Postgres restart under 40/s): 29 × 503, 0 × 500, every redemption succeeded on retry with its key. |
| Replica stopped for a deploy | SIGTERM → drain 1.5 s answering `Connection: close` (health 503) so nginx retires its keep-alive connections, then close. Before this, a graceful stop still lost 1 request on a reused connection; after, 0. SIGKILL loses only requests on that replica at that instant (1 in the drill). |
| Engine worker thread crashes | Its in-flight calls fail, the pool spawns a replacement and re-sends rules on demand (tested). |
| Hostile or broken input | Strict schemas (unknown fields rejected), 1 MB body limit, unit price capped so the largest allowed cart (100 lines × 100 units) still totals a safe integer; bad JSON 400, wrong content type 415. |
| Search blow-up | Component split (§1a) makes realistic carts small, exact problems. Deterministic node budget + per-rule combination cap remain the safety valve: if hit, return best-so-far and set `trace.search.truncated` (harsh stress rule sets only; the simulation endpoint warns about such drafts). |
| Duplicate redeem (client retry) | Idempotency key on redeem returns the original result. |
| Two publishes at once | Advisory lock in the publish transaction: consecutive versions, pointer ends on the last (20 concurrent publishes tested). |
| Slow poll returns an old pointer after a NOTIFY swap | Store only moves forward; the stale read is ignored (tested). |
| Publish while a quote is in flight | Quote holds its snapshot reference; it finishes on the version it started with and records it (tested). |
| Customer-facts read fails or times out | Quote returns 503 `customer_facts_unavailable`, never a price computed without the customer's limits. |
| No version published yet | Quotes return 503 `no_published_rule_set`; `/health` shows `ruleSetVersion: null`. |
| Two replicas start together | Migrations run under an advisory lock; one applies, the other finds nothing to do (tested). |

## 6a. How correctness is shown
- **Golden pack (40 carts)** with hand-computed totals, every one also checked against an **exhaustive brute-force oracle** (`harness/brute-force.ts`) so a slip in hand math cannot bless a bug. 10 carts are traps where the **greedy baseline** (`harness/greedy.ts`, biggest deal first) is wrong — set packing, group locking, and spend thresholds lost to small item discounts.
- **Random adversarial instances:** 400 per test run, B&B must equal brute force.
- **Determinism:** each golden cart priced 1000× (traps) / 50× (others) → byte-identical JSON.
- **Money invariants on every quote:** Σ line nets = total, Σ order shares = order discount, Σ applied savings = total discount.
- **Invariant checker over the live system** (`harness/invariants.ts`, after load + race): money adds up on every stored quote, one published version per quote, 200 random replays through nginx, once-per-N-days never doubled, order total = quote total. Last run (stage 9): all hold on 20,000 quotes; 200/200 replays of current-engine quotes match. Older quotes from the previous engine replay with identical totals; some differ in node count or tie split, which `--since` reports separately (§7: no engine version per quote yet).
- **Versions against real Postgres** (`npm run test:db`): 200 quotes on 2 replicas while 5 versions are published; each quote's total equals exactly what its own version gives (no mixing) and all 200 replays match.

## 6b. Rule simulation (`POST /rulesets/simulate`, `src/simulation/`)
Marketing's question is "what will this change do?", so a draft is re-priced on the most recent N stored quotes using each quote's **stored context** (time, branch, customer facts as of then) — the same inputs replay uses. Baseline is the live version re-priced on the same inputs, so the difference is the rule change alone (or the recorded totals, on request). Report: exact money delta, carts cheaper/dearer, per-rule before/after, rules no cart would use, engine time and truncations under the draft, warnings. Read-only; runs on the replica's main thread but yields every 5 carts so live quotes keep flowing (a big simulation should move to a worker; not done).

It paid for itself immediately: the first run on load-test data showed every cart at total 0. The generator stacked several large order discounts; with it fixed, the search's real weakness showed, and stage 9 fixed it (§1a).

## 7. Deliberately left out / open
- **Truncation on tangled rule sets.** Realistic carts are proven optimal (stage 9). When every rule touches every cart, the cart is one component and the budget can still run out. Next step there: an LP relaxation for a packing-aware bound inside a component.
- Multi-currency, taxes, branch-specific price lists (rules may filter by branch; prices come in the cart).
- A rule-authoring UI — rules are JSON over the API.
- **Replay across engine releases:** replay re-runs today's engine on stored inputs. An engine change that alters a result (e.g. a different node budget for a truncated quote) shows up as `match: false` with the differing paths, which is the intended alarm. Storing an engine version per quote, and keeping old engines runnable, would make replay exact across releases too.
- **Nth-visit is checked at quote time only.** Two orders by the same customer confirmed at the same moment could both be "visit 3". Fix if needed: treat the Nth-visit reward as a claim keyed (customer, rule, month), using the same conditional upsert.
- **Decided:** the per-quote customer-facts read stays (one indexed round trip, 2 s timeout, only when the cart has a customer). Trusting facts sent by the caller would let a client claim "first visit" every time; caching them would make once-per-30-days wrong right after a redemption. Rule evaluation itself never touches the DB.
- Quote retention/expiry: quotes are kept forever; a real system would archive them after the return window.
- Draft/scheduled publishes ("go live at 09:00"): publish is immediate; rules can use `validFrom` instead.
