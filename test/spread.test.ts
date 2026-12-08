import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { spreadExact } from "../src/domain/spread.js";
import { refundForReturnedLines, type PricedLine } from "../src/domain/refund.js";

describe("spreadExact — worked examples", () => {
  it("spec: 1000 over three equal lines → 333, 333, 334 (tie goes to the last line)", () => {
    expect(spreadExact(1000, [1000, 1000, 1000])).toEqual([333, 333, 334]);
  });

  it("largest remainder beats position: the line with the biggest fractional share gets the cent", () => {
    // exact shares: 100×1/6=16.67, 100×2/6=33.33, 100×3/6=50 → floors 16,33,50 (=99); 16.67 has the largest fraction
    expect(spreadExact(100, [1, 2, 3])).toEqual([17, 33, 50]);
  });

  it("is proportional to weights", () => {
    expect(spreadExact(500, [3000, 1000, 1000])).toEqual([300, 100, 100]);
  });

  it("zero total → all zeros; all-zero weights → split evenly", () => {
    expect(spreadExact(0, [5, 5])).toEqual([0, 0]);
    expect(spreadExact(10, [0, 0, 0])).toEqual([3, 3, 4]);
  });

  it("handles amounts where total × weight exceeds 2^53 without losing a cent", () => {
    const parts = spreadExact(9_000_000_000_000, [3_000_000_001, 3_000_000_001, 3_000_000_001]);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(9_000_000_000_000);
  });

  it("rejects negatives, fractions and empty line lists", () => {
    expect(() => spreadExact(-1, [1])).toThrow(RangeError);
    expect(() => spreadExact(10.5, [1])).toThrow(RangeError);
    expect(() => spreadExact(10, [])).toThrow(RangeError);
    expect(spreadExact(0, [])).toEqual([]);
  });
});

/**
 * Property-based tests (Level 3 item): fast-check generates thousands of random
 * (total, weights) pairs and shrinks any failure to a minimal counter-example.
 */
describe("spreadExact — properties", () => {
  const weightsArb = fc.array(fc.integer({ min: 0, max: 5_000_000 }), { minLength: 1, maxLength: 30 });
  const totalArb = fc.integer({ min: 0, max: 50_000_000 });

  it("parts always sum EXACTLY to the total and are never negative", () => {
    fc.assert(
      fc.property(totalArb, weightsArb, (total, weights) => {
        const parts = spreadExact(total, weights);
        expect(parts).toHaveLength(weights.length);
        expect(parts.reduce((a, b) => a + b, 0)).toBe(total);
        for (const p of parts) expect(p).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: 2000 },
    );
  });

  it("each part is within one minor unit of its exact proportional share", () => {
    fc.assert(
      fc.property(totalArb, weightsArb, (total, weights) => {
        const parts = spreadExact(total, weights);
        const allZero = weights.every((w) => w === 0);
        const ws = weights.map((w) => (allZero ? 1 : w));
        const W = ws.reduce((a, b) => a + b, 0);
        parts.forEach((p, i) => {
          const exact = (total * ws[i]!) / W;
          expect(Math.abs(p - exact)).toBeLessThan(1);
        });
      }),
      { numRuns: 2000 },
    );
  });

  it("when the discount fits in the order, no line gets more discount than its own value", () => {
    fc.assert(
      fc.property(weightsArb, fc.double({ min: 0, max: 1, noNaN: true }), (weights, fraction) => {
        const W = weights.reduce((a, b) => a + b, 0);
        fc.pre(W > 0);
        const total = Math.floor(W * fraction);
        spreadExact(total, weights).forEach((p, i) => expect(p).toBeLessThanOrEqual(weights[i]!));
      }),
      { numRuns: 2000 },
    );
  });

  it("is deterministic: same input, same output", () => {
    fc.assert(
      fc.property(totalArb, weightsArb, (total, weights) => {
        expect(spreadExact(total, weights)).toEqual(spreadExact(total, [...weights]));
      }),
    );
  });

  it("refunding every line returns exactly what the customer paid in total", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: 100_000 }), { minLength: 1, maxLength: 30 }), fc.double({ min: 0, max: 1, noNaN: true }), (grosses, fraction) => {
        const orderTotal = grosses.reduce((a, b) => a + b, 0);
        const discount = Math.floor(orderTotal * fraction);
        const shares = spreadExact(discount, grosses);
        const lines: PricedLine[] = grosses.map((g, i) => ({ lineId: `L${i}`, gross: g, unitDiscount: 0, orderDiscountShare: shares[i]! }));
        expect(refundForReturnedLines(lines, lines.map((l) => l.lineId))).toBe(orderTotal - discount);
      }),
      { numRuns: 1000 },
    );
  });
});

describe("refundForReturnedLines", () => {
  const lines: PricedLine[] = [1000, 1000, 1000].map((gross, i) => ({
    lineId: `L${i + 1}`,
    gross,
    unitDiscount: 0,
    orderDiscountShare: spreadExact(1000, [1000, 1000, 1000])[i]!,
  }));

  it("spec: returning the line that carried 334 of the discount refunds 666, not 1000", () => {
    expect(refundForReturnedLines(lines, ["L3"])).toBe(666);
  });

  it("includes unit-level discounts in what was paid", () => {
    expect(refundForReturnedLines([{ lineId: "A", gross: 2000, unitDiscount: 800, orderDiscountShare: 120 }], ["A"])).toBe(1080);
  });

  it("rejects unknown line ids", () => {
    expect(() => refundForReturnedLines(lines, ["nope"])).toThrow(RangeError);
  });
});
