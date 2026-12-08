# harness/

Everything used to **prove** the engine works, kept apart from application code (assessment rule):

- `golden/cases.ts` — the 40-cart golden pack with hand-computed totals; `golden/run.ts` runs it in-process or against `--url`
- `brute-force.ts` — exhaustive reference solver (the oracle for golden totals and the random property test)
- `greedy.ts` — "biggest deal first" baseline, to show which carts a naive engine misprices
- `redeem-race.ts` — 200 simultaneous redemptions for one customer through nginx → 2 replicas; asserts exactly 1 success (`npm run race`)
- `bench-engine.ts` — engine-only latency on 500 rules / 30-line carts
- data generator — 500 rules and 30-line carts (Stage 7)
- load script — 200 rps, reports p95 (Stage 7)
- invariant checker — exact-sum spread, determinism, no mixed versions, replay match, once-per-30-days over HTTP (later stages; the version/replay invariants already run in `npm run test:db`)

Nothing here is imported by `src/`.
