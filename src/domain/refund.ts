import { sum, type Minor } from "./money.js";

/** How a priced line was paid for. Produced by the pricer and stored on the quote. */
export interface PricedLine {
  lineId: string;
  /** unitPrice × qty */
  gross: Minor;
  /** Savings from unit-level promotions on this line's units. */
  unitDiscount: Minor;
  /** This line's exact share of order-level discounts (from spreadExact). */
  orderDiscountShare: Minor;
}

/** What the customer actually paid for a line. */
export function netPaid(line: PricedLine): Minor {
  return line.gross - line.unitDiscount - line.orderDiscountShare;
}

/**
 * Refund for returning whole lines = what was actually paid for them, so the customer
 * gets back the line price minus the discount that line carried — never the full price
 * (spec: three 1000 lines, 1000 order discount spread 333/333/334; returning the 334
 * line refunds 1000 − 334 = 666).
 */
export function refundForReturnedLines(lines: readonly PricedLine[], returnedLineIds: readonly string[]): Minor {
  const wanted = new Set(returnedLineIds);
  const unknown = [...wanted].filter((id) => !lines.some((l) => l.lineId === id));
  if (unknown.length) throw new RangeError(`unknown lineIds: ${unknown.join(", ")}`);
  return sum(lines.filter((l) => wanted.has(l.lineId)).map(netPaid));
}
