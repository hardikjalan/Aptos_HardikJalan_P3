# harness/

Everything used to **prove** the engine works, kept apart from application code (assessment rule):

- `golden/` — the 40-cart golden pack with expected totals (Stage 4)
- data generator — 500 rules and 30-line carts (Stage 7)
- load script — 200 rps, reports p95 (Stage 7)
- invariant checker — exact-sum spread, determinism, no mixed versions, replay match, once-per-30-days (Stages 5–7)

Nothing here is imported by `src/`.
