# harness/

Everything used to **prove** the system works, kept apart from application code (assessment rule). Nothing here is imported by `src/`.

| File | What it does | Run |
|---|---|---|
| `generate.ts` | Seeded generator: 500 rules + 30-line carts. Profiles: `realistic` (3,000 SKUs, 120 categories) and `harsh` (300 SKUs, 20 categories → ~300 relevant rules per cart). Same seed → same data. | `npm run generate -- --profile harsh --seed 3` |
| `load.ts` | Open-loop load on `POST /quotes`: fixed arrival rate, latency measured from the *due* time (no coordinated omission). Prints p50–p99, errors, per-replica split, the server's own `Server-Timing` (facts / engine / store), versions seen. `--publish-every N` publishes new versions during the run. Writes `results/load-*.json`. | `npm run load -- --rps 200 --duration 60` |
| `invariants.ts` | Reads Postgres and checks every stored quote and order: exact money sums, one published version per quote (+ replica lag), N random replays through the API, once-per-N-days never doubled, order total = quote total. | `npm run invariants` |
| `redeem-race.ts` | 200 simultaneous redemptions for one customer through nginx → 2 replicas; asserts exactly 1 success. | `npm run race` |
| `golden/` | 40 hand-computed carts; `run.ts` runs them in-process or against `--url`. | `npm run golden` |
| `brute-force.ts` | Exhaustive reference solver (oracle for golden totals and the random property test). | used by tests |
| `greedy.ts` | "Biggest deal first" baseline, to show which carts a naive engine misprices. | used by golden |
| `bench-engine.ts` | Engine only, no HTTP/DB. | `npm run bench:engine -- 500 1 harsh` |

## Full check against the running stack

```bash
docker compose up --build -d
npm run race                                   # once-per-30-days: 200 redeems → 1 success
npm run load -- --rps 60 --duration 30 --publish-every 5
npm run invariants                             # everything stored must still add up
```

Docker Desktop on Windows forwards ports through a proxy that struggles with many concurrent connections. For numbers that reflect the service rather than the proxy, run the load client inside the compose network:

```bash
npx esbuild harness/load.ts --bundle --platform=node --format=esm --outfile=harness/results/load.bundle.mjs
docker run --rm --network hardikjalan_p3_default -v "$PWD/harness/results:/r" -w /r hardikjalan_p3-app1 \
  node /r/load.bundle.mjs --url http://nginx:8080 --rps 60 --duration 30
```

(On Git Bash for Windows, prefix with `MSYS_NO_PATHCONV=1`.)
