import { z } from "zod";

/**
 * Rule definitions as marketing publishes them (JSON). Validation is strict:
 * unknown keys are rejected so a typo like "stackabel" fails loudly instead of
 * silently changing prices.
 *
 * Money: integer minor units. Percentages: basis points (1500 = 15%).
 */

const money = z.number().int().nonnegative();
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/, "ids are 1-64 chars of [A-Za-z0-9_.:-]");

/** Which units a rule can touch: any unit whose SKU or category is listed. */
export const TargetSchema = z
  .strictObject({
    skus: z.array(z.string().min(1)).optional(),
    categories: z.array(z.string().min(1)).optional(),
  })
  .refine((t) => (t.skus?.length ?? 0) + (t.categories?.length ?? 0) > 0, {
    message: "target needs at least one sku or category",
  });

export const DiscountSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("percent"), bps: z.number().int().min(1).max(10_000) }),
  z.strictObject({ kind: z.literal("fixed"), amount: money.min(1) }),
]);

/**
 * Conditions can be attached to ANY rule type. "Nth visit in a month" and
 * "once per customer per N days" are modelled as conditions rather than separate
 * rule types, so marketing can write e.g. "3rd visit this month: 20% off coffee".
 */
export const ConditionsSchema = z.strictObject({
  /** Applies only when this order is the customer's Nth confirmed order in the calendar month (UTC). */
  nthVisitInMonth: z.number().int().min(1).max(31).optional(),
  /** Customer may redeem this rule at most once per this many days (spec: 30). */
  oncePerDays: z.number().int().min(1).max(366).optional(),
  validFrom: z.iso.datetime().optional(),
  validTo: z.iso.datetime().optional(),
  /** Restrict to these branch ids; absent = all branches. */
  branches: z.array(z.string().min(1)).min(1).optional(),
});

const base = {
  id,
  name: z.string().max(200).optional(),
  /** Higher wins tie-breaks between equally cheap combinations. */
  priority: z.number().int().default(0),
  /** At most one rule from the same group applies to a cart. */
  exclusivityGroup: z.string().min(1).optional(),
  /** Stackable rules may share a unit with a non-stackable rule. Default: not stackable. */
  stackable: z.boolean().default(false),
  conditions: ConditionsSchema.optional(),
};

const ItemDiscountRule = z.strictObject({
  ...base,
  type: z.literal("item_discount"),
  target: TargetSchema,
  /** Applied per unit; a fixed amount is capped at the unit price. */
  discount: DiscountSchema,
});

const BuyXGetYRule = z.strictObject({
  ...base,
  type: z.literal("buy_x_get_y"),
  buy: z.strictObject({ target: TargetSchema, qty: z.number().int().min(1).max(50) }),
  /** The `qty` cheapest qualifying units of each application are free. */
  get: z.strictObject({ target: TargetSchema, qty: z.number().int().min(1).max(50) }),
});

const BundleRule = z
  .strictObject({
    ...base,
    type: z.literal("bundle"),
    items: z.array(z.strictObject({ target: TargetSchema, qty: z.number().int().min(1).max(50) })).min(1),
    /** The whole bundle costs this much. Saving = sum of unit prices − price (only applied if positive). */
    price: money,
  })
  .refine((r) => r.items.reduce((n, i) => n + i.qty, 0) >= 2, {
    message: "a bundle must contain at least 2 units",
    path: ["items"],
  });

const OrderThresholdRule = z.strictObject({
  ...base,
  type: z.literal("order_threshold"),
  /** Applies when the subtotal AFTER unit-level discounts is at least this. */
  minSubtotal: money,
  /** Percent of, or fixed amount off, that subtotal (fixed is capped at the subtotal). */
  discount: DiscountSchema,
});

export const RuleSchema = z.discriminatedUnion("type", [
  ItemDiscountRule,
  BuyXGetYRule,
  BundleRule,
  OrderThresholdRule,
]);

export const RuleSetSchema = z.array(RuleSchema).superRefine((rules, ctx) => {
  const seen = new Set<string>();
  rules.forEach((r, i) => {
    if (seen.has(r.id)) ctx.addIssue({ code: "custom", path: [i, "id"], message: `duplicate rule id "${r.id}"` });
    seen.add(r.id);
    if (r.stackable && (r.type === "bundle" || r.type === "buy_x_get_y")) {
      // Stacking "free item" or bundle-price promotions on top of each other has no
      // clear business meaning; only percentage/fixed discounts may stack.
      ctx.addIssue({ code: "custom", path: [i, "stackable"], message: `${r.type} rules cannot be stackable` });
    }
    const c = r.conditions;
    if (c?.validFrom && c.validTo && c.validFrom >= c.validTo) {
      ctx.addIssue({ code: "custom", path: [i, "conditions"], message: "validFrom must be before validTo" });
    }
  });
});

export type Target = z.infer<typeof TargetSchema>;
export type Discount = z.infer<typeof DiscountSchema>;
export type Conditions = z.infer<typeof ConditionsSchema>;
export type Rule = z.infer<typeof RuleSchema>;
export type RuleType = Rule["type"];

export type ParseResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

/** Validate untrusted JSON. Errors are human-readable "path: message" strings for marketing. */
export function parseRuleSet(input: unknown): ParseResult<Rule[]> {
  const result = RuleSetSchema.safeParse(input);
  if (result.success) return { ok: true, value: result.data };
  return { ok: false, errors: formatIssues(result.error.issues) };
}

export function formatIssues(issues: readonly z.core.$ZodIssue[]): string[] {
  return issues.map((i) => `${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`);
}
