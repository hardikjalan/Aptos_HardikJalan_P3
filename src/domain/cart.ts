import { z } from "zod";
import { formatIssues, type ParseResult } from "./rules.js";
import type { Minor } from "./money.js";

export const CartLineSchema = z.strictObject({
  lineId: z.string().min(1).max(64),
  sku: z.string().min(1).max(64),
  category: z.string().min(1).max(64),
  /** Price of ONE unit, integer minor units. Capped so 100 lines × 100 units stays a safe integer (≤ 10^14). */
  unitPrice: z.number().int().nonnegative().max(10_000_000_000),
  qty: z.number().int().min(1).max(100),
});

export const CartSchema = z
  .strictObject({
    customerId: z.string().min(1).max(64).optional(),
    branchId: z.string().min(1).max(64).optional(),
    lines: z.array(CartLineSchema).min(1).max(100),
  })
  .superRefine((cart, ctx) => {
    const seen = new Set<string>();
    cart.lines.forEach((l, i) => {
      if (seen.has(l.lineId)) ctx.addIssue({ code: "custom", path: ["lines", i, "lineId"], message: "duplicate lineId" });
      seen.add(l.lineId);
    });
  });

export type CartLine = z.infer<typeof CartLineSchema>;
export type Cart = z.infer<typeof CartSchema>;

/**
 * One physical item. A promotion claims units, not lines: a line with qty 3 is three
 * units that different promotions may use. Ids are `<sku>#<n>`, numbered per SKU across
 * the cart in line order (matches the trace format "shirt#1", "shirt#2").
 */
export interface Unit {
  id: string;
  /** Position in the expanded unit list — stable, used for deterministic ordering. */
  index: number;
  lineId: string;
  sku: string;
  category: string;
  price: Minor;
}

export function expandUnits(cart: Cart): Unit[] {
  const perSku = new Map<string, number>();
  const units: Unit[] = [];
  for (const line of cart.lines) {
    for (let k = 0; k < line.qty; k++) {
      const n = (perSku.get(line.sku) ?? 0) + 1;
      perSku.set(line.sku, n);
      units.push({
        id: `${line.sku}#${n}`,
        index: units.length,
        lineId: line.lineId,
        sku: line.sku,
        category: line.category,
        price: line.unitPrice,
      });
    }
  }
  return units;
}

export function parseCart(input: unknown): ParseResult<Cart> {
  const result = CartSchema.safeParse(input);
  if (result.success) return { ok: true, value: result.data };
  return { ok: false, errors: formatIssues(result.error.issues) };
}
