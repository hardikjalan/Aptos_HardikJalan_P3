import { assertMinor, type Minor } from "./money.js";

/**
 * Split `total` minor units across lines in proportion to `weights`, so that the parts
 * add up to `total` EXACTLY (largest-remainder / Hamilton method).
 *
 *  1. Each line gets floor(total × w_i / W).
 *  2. The cents lost to flooring (`leftover`, always < number of lines) are handed out
 *     one at a time to the lines with the largest remainder (total × w_i mod W).
 *  3. Equal remainders: the LATER line wins ("ties to the last line").
 *
 * 1000 over three equal lines → 333, 333, 334.
 *
 * Guarantees (checked by property tests):
 *  - sum(result) === total, every part ≥ 0
 *  - |part_i − exact share_i| < 1
 *  - if total ≤ sum(weights) then part_i ≤ w_i (a line never gets more discount than its value)
 *
 * Arithmetic is BigInt because total × w_i can exceed 2^53 for large orders.
 * If every weight is 0 the total is split as if all weights were equal.
 */
export function spreadExact(total: Minor, weights: readonly Minor[]): Minor[] {
  assertMinor(total, "total");
  if (weights.length === 0) {
    if (total === 0) return [];
    throw new RangeError("cannot spread a non-zero total across zero lines");
  }
  weights.forEach((w, i) => assertMinor(w, `weights[${i}]`));

  const allZero = weights.every((w) => w === 0);
  const ws = weights.map((w) => BigInt(allZero ? 1 : w));
  const W = ws.reduce((a, b) => a + b, 0n);
  const T = BigInt(total);

  const parts = ws.map((w) => (T * w) / W);
  const remainders = ws.map((w) => (T * w) % W);
  let leftover = Number(T - parts.reduce((a, b) => a + b, 0n));

  // Order: largest remainder first; on a tie the higher index (later line) first.
  const order = ws
    .map((_, i) => i)
    .sort((a, b) => {
      const ra = remainders[a]!;
      const rb = remainders[b]!;
      if (ra !== rb) return ra > rb ? -1 : 1;
      return b - a;
    });

  for (const i of order) {
    if (leftover === 0) break;
    parts[i] = parts[i]! + 1n;
    leftover--;
  }
  return parts.map(Number);
}
