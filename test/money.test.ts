import { describe, expect, it } from "vitest";
import { percentOf, sum } from "../src/domain/money.js";

describe("percentOf (basis points, half-up)", () => {
  it("computes exact percentages in minor units", () => {
    expect(percentOf(2000, 4000)).toBe(800); // 40% of $20.00 = $8.00
    expect(percentOf(1000, 10_000)).toBe(1000);
    expect(percentOf(1000, 0)).toBe(0);
  });

  it("rounds half up", () => {
    expect(percentOf(1999, 1500)).toBe(300); // 299.85 → 300
    expect(percentOf(5, 1000)).toBe(1); // 0.5 → 1
    expect(percentOf(4, 1000)).toBe(0); // 0.4 → 0
  });

  it("is exact for large amounts (BigInt inside)", () => {
    expect(percentOf(9_007_199_254_740_991, 5000)).toBe(4_503_599_627_370_496);
  });

  it("rejects floats, negatives and out-of-range percentages", () => {
    expect(() => percentOf(10.5, 100)).toThrow(RangeError);
    expect(() => percentOf(-1, 100)).toThrow(RangeError);
    expect(() => percentOf(100, 10_001)).toThrow(RangeError);
    expect(() => percentOf(100, 12.5)).toThrow(RangeError);
  });
});

describe("sum", () => {
  it("adds integers and refuses to overflow silently", () => {
    expect(sum([1, 2, 3])).toBe(6);
    expect(() => sum([Number.MAX_SAFE_INTEGER, 1])).toThrow(RangeError);
  });
});
