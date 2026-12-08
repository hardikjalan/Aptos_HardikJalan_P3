import { describe, expect, it } from "vitest";
import { parseRuleSet } from "../src/domain/rules.js";
import { expandUnits, parseCart } from "../src/domain/cart.js";
import { buildApp } from "../src/app.js";

/** One valid example of every rule type and condition the spec asks for. */
const allTypes = [
  { id: "PCT-SHIRT", type: "item_discount", target: { categories: ["shirts"] }, discount: { kind: "percent", bps: 4000 } },
  { id: "FIX-CAP", type: "item_discount", target: { skus: ["cap"] }, discount: { kind: "fixed", amount: 200 } },
  { id: "B2G1", type: "buy_x_get_y", buy: { target: { categories: ["shirts"] }, qty: 2 }, get: { target: { skus: ["cap"] }, qty: 1 } },
  { id: "MEAL", type: "bundle", items: [{ target: { skus: ["burger"] }, qty: 1 }, { target: { categories: ["drinks"] }, qty: 1 }], price: 700 },
  { id: "SPEND50", type: "order_threshold", minSubtotal: 5000, discount: { kind: "fixed", amount: 500 } },
  { id: "VISIT3", type: "item_discount", target: { categories: ["coffee"] }, discount: { kind: "percent", bps: 2000 }, conditions: { nthVisitInMonth: 3 } },
  { id: "ONCE30", type: "order_threshold", minSubtotal: 0, discount: { kind: "percent", bps: 1000 }, conditions: { oncePerDays: 30 }, exclusivityGroup: "welcome", priority: 5 },
];

describe("parseRuleSet", () => {
  it("accepts every rule type and condition, filling defaults", () => {
    const result = parseRuleSet(allTypes);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toHaveLength(7);
    expect(result.value[0]).toMatchObject({ priority: 0, stackable: false });
    expect(result.value[6]).toMatchObject({ priority: 5, exclusivityGroup: "welcome" });
  });

  const invalid: Array<[string, unknown, RegExp]> = [
    ["percent over 100%", [{ id: "A", type: "item_discount", target: { skus: ["x"] }, discount: { kind: "percent", bps: 10_001 } }], /bps/],
    ["fractional money", [{ id: "A", type: "order_threshold", minSubtotal: 10.5, discount: { kind: "fixed", amount: 1 } }], /minSubtotal/],
    ["empty target", [{ id: "A", type: "item_discount", target: {}, discount: { kind: "fixed", amount: 1 } }], /at least one sku or category/],
    ["unknown rule type", [{ id: "A", type: "mystery" }], /type/],
    ["typo'd key", [{ id: "A", type: "item_discount", target: { skus: ["x"] }, discount: { kind: "fixed", amount: 1 }, stackabel: true }], /stackabel/],
    ["duplicate ids", [allTypes[0], allTypes[0]], /duplicate rule id/],
    ["one-unit bundle", [{ id: "A", type: "bundle", items: [{ target: { skus: ["x"] }, qty: 1 }], price: 1 }], /at least 2 units/],
    ["validFrom after validTo", [{ ...allTypes[0], conditions: { validFrom: "2026-02-01T00:00:00Z", validTo: "2026-01-01T00:00:00Z" } }], /validFrom must be before validTo/],
    ["not an array", { rules: [] }, /root/],
  ];

  it.each(invalid)("rejects %s with a readable error", (_name, input, pattern) => {
    const result = parseRuleSet(input);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join("\n")).toMatch(pattern);
  });
});

describe("cart", () => {
  it("expands lines into units numbered per SKU across the cart", () => {
    const cart = parseCart({
      lines: [
        { lineId: "1", sku: "shirt", category: "shirts", unitPrice: 2000, qty: 2 },
        { lineId: "2", sku: "cap", category: "hats", unitPrice: 1000, qty: 1 },
        { lineId: "3", sku: "shirt", category: "shirts", unitPrice: 2000, qty: 1 },
      ],
    });
    expect(cart.ok).toBe(true);
    if (!cart.ok) return;
    expect(expandUnits(cart.value).map((u) => `${u.id}@${u.lineId}`)).toEqual(["shirt#1@1", "shirt#2@1", "cap#1@2", "shirt#3@3"]);
  });

  it("rejects duplicate line ids and float prices", () => {
    const dup = parseCart({ lines: [{ lineId: "1", sku: "a", category: "c", unitPrice: 1, qty: 1 }, { lineId: "1", sku: "b", category: "c", unitPrice: 1, qty: 1 }] });
    expect(dup.ok).toBe(false);
    const float = parseCart({ lines: [{ lineId: "1", sku: "a", category: "c", unitPrice: 9.99, qty: 1 }] });
    expect(float.ok).toBe(false);
  });
});

describe("POST /rulesets/validate", () => {
  const app = buildApp({ replicaId: "t", pingDb: async () => {} });

  it("200 for a valid draft", async () => {
    const res = await app.inject({ method: "POST", url: "/rulesets/validate", payload: allTypes });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ valid: true, ruleCount: 7 });
  });

  it("422 with errors for an invalid draft", async () => {
    const res = await app.inject({ method: "POST", url: "/rulesets/validate", payload: [{ id: "A", type: "bundle" }] });
    expect(res.statusCode).toBe(422);
    expect(res.json().valid).toBe(false);
    expect(res.json().errors.length).toBeGreaterThan(0);
  });
});
