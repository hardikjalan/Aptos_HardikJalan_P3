# harness/

The tools that **prove** the system works, kept apart from the application (nothing here is imported by `src/`). There are no external services to mock: the engine depends only on Postgres, which runs for real in Docker.

| File | What it does | Run |
|---|---|---|
| `generate.ts` | Seeded generator: 500 rules + 30-line carts. Profiles: `realistic` (3,000 SKUs, 120 categories) and `harsh` (300 SKUs, 20 categories → ~300 relevant rules per cart). Same seed → same data. | `npm run generate -- --profile harsh --seed 3` |
| `load.ts` | Open-loop load on `POST /quotes`: fixed arrival rate, latency measured from the *due* time (no coordinated omission). Prints p50–p99, errors, per-replica split, the server's own `Server-Timing` (facts / engine / store), versions seen. `--publish-every N` publishes new versions during the run. Writes `results/load-*.json`. | `npm run load -- --rps 200 --duration 60` |
| `invariants.ts` | Reads Postgres and checks every stored quote and order: money adds up exactly, each quote used one published version, 200 random replays give the same total, no once-per-N-days offer used twice, order total = quote total. Quotes with the same total but a different tie split (priced by an older engine) are a warning, not a failure; `--since <deploy time>` checks newer quotes strictly. | `npm run invariants` |
| `redeem-race.ts` | 200 simultaneous redemptions for one customer through nginx → 2 replicas; asserts exactly 1 success. | `npm run race` |
| `simulate.ts` | Runs a draft rule set through `POST /rulesets/simulate` (recent real carts, read-only) and prints money change, carts cheaper/dearer, rules moving most, unused rules, engine time, warnings. | `npm run simulate -- --rules draft.json` |
| `chaos.ts` | Failure drill: quotes + redemptions at 40/s through nginx while it stops app2, SIGKILLs app1 and restarts Postgres. Redemptions retry with the same Idempotency-Key. Fails on any 500, any key with two orders, or any redemption that never succeeds. | `npm run chaos` |
| `optimality-gap.ts` | Engine only: prices carts at several node budgets and against a 1,000,000-node reference; reports latency, truncation and how much customers would be overcharged. Before the cart-splitting fix 15 of 30 realistic carts were overcharged; now 60 of 60 are proven optimal. | `npx tsx harness/optimality-gap.ts realistic 60` |
| `golden/` | 40 hand-computed carts; `run.ts` runs them in-process or against `--url`. | `npm run golden` |
| `brute-force.ts` | Exhaustive reference solver (oracle for golden totals and the random property test). | used by tests |
| `greedy.ts` | "Biggest deal first" baseline, to show which carts a naive engine misprices. | used by golden |
| `bench-engine.ts` | Engine only, no HTTP/DB. | `npm run bench:engine -- 500 1 harsh` |

## Full check against the running stack

```bash
docker compose up --build -d
npm run race                                   # once-per-30-days: 200 redeems → 1 success
npm run load -- --rps 60 --duration 30 --publish-every 5
npm run chaos                                  # break replicas and Postgres under traffic
npm run invariants                             # everything stored must still add up
```

Note: an early version of the generator stacked several large order discounts so every cart came out free, which made the search look much faster than it was. It now produces realistic discounts.

Docker Desktop on Windows forwards ports through a proxy that struggles with many concurrent connections. For numbers that reflect the service rather than the proxy, run the load client inside the compose network:

```bash
npx esbuild harness/load.ts --bundle --platform=node --format=esm --outfile=harness/results/load.bundle.mjs
docker run --rm --network hardikjalan_p3_default -v "$PWD/harness/results:/r" -w /r hardikjalan_p3-app1 \
  node /r/load.bundle.mjs --url http://nginx:8080 --rps 60 --duration 30
```

(On Git Bash for Windows, prefix with `MSYS_NO_PATHCONV=1`.)
