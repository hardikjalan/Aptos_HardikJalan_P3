/**
 * Money is always an integer number of minor units (cents/paise). Never a float.
 * Percentages are basis points: 10000 bps = 100%, 1500 bps = 15%.
 */
export type Minor = number;
export type BasisPoints = number;

export const BPS_100_PERCENT = 10_000;

export function assertMinor(value: number, label = "amount"): asserts value is Minor {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer in minor units, got ${value}`);
  }
}

/**
 * `amount × bps / 10000`, rounded half up, computed in BigInt so it is exact for any
 * safe-integer amount. Half-up is the rounding rule for every percentage saving.
 * Example: 15% of 1999 = 299.85 → 300.
 */
export function percentOf(amount: Minor, bps: BasisPoints): Minor {
  assertMinor(amount);
  if (!Number.isInteger(bps) || bps < 0 || bps > BPS_100_PERCENT) {
    throw new RangeError(`bps must be an integer in [0, 10000], got ${bps}`);
  }
  const product = amount * bps;
  // Fast path: while the product is a safe integer, plain number math is exact
  // (this runs in the search's inner loop; BigInt is ~10x slower).
  if (Number.isSafeInteger(product + 5_000)) return Math.floor((product + 5_000) / 10_000);
  return Number((BigInt(amount) * BigInt(bps) + 5_000n) / 10_000n);
}

export function sum(values: readonly Minor[]): Minor {
  let total = 0;
  for (const v of values) total += v;
  if (!Number.isSafeInteger(total)) throw new RangeError("sum overflowed safe integer range");
  return total;
}
