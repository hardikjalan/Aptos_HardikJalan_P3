import { z } from "zod";
import type { CompiledRule } from "./compile.js";

export const PricingContextSchema = z.strictObject({
  pricedAt: z.iso.datetime(),
  branchId: z.string().min(1).optional(),
  customer: z
    .strictObject({
      id: z.string().min(1),
      visitsThisMonth: z.number().int().nonnegative(),
      claimedRuleIds: z.array(z.string()),
    })
    .optional(),
});

/**
 * Everything outside the cart that can change a price. It is captured ONCE per quote and
 * stored with it, so replay is a pure function of (cart, version, context) and does not
 * drift when the customer's history changes later.
 */
export interface PricingContext {
  /** ISO timestamp the quote is priced at (validity windows are checked against it). */
  pricedAt: string;
  branchId?: string;
  customer?: {
    id: string;
    /** Confirmed orders this calendar month BEFORE this one. This order is visit n+1. */
    visitsThisMonth: number;
    /** Rules this customer has an active claim on inside the rule's oncePerDays window. */
    claimedRuleIds: readonly string[];
  };
}

export type ConditionFailure =
  | "outside_validity"
  | "branch_not_eligible"
  | "customer_required"
  | "not_nth_visit"
  | "already_redeemed_in_window";

/** Returns why a rule's conditions fail for this context, or null if they pass. */
export function checkConditions(rule: CompiledRule, ctx: PricingContext): ConditionFailure | null {
  const c = rule.conditions;
  if (!c) return null;
  const at = Date.parse(ctx.pricedAt);
  if (c.validFrom && at < Date.parse(c.validFrom)) return "outside_validity";
  if (c.validTo && at >= Date.parse(c.validTo)) return "outside_validity";
  if (c.branches && (!ctx.branchId || !c.branches.includes(ctx.branchId))) return "branch_not_eligible";
  if (c.nthVisitInMonth !== undefined || c.oncePerDays !== undefined) {
    if (!ctx.customer) return "customer_required";
    if (c.nthVisitInMonth !== undefined && ctx.customer.visitsThisMonth + 1 !== c.nthVisitInMonth) return "not_nth_visit";
    if (c.oncePerDays !== undefined && ctx.customer.claimedRuleIds.includes(rule.id)) return "already_redeemed_in_window";
  }
  return null;
}
