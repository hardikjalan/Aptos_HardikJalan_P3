/**
 * Golden pack: 40 carts with HAND-COMPUTED expected totals (math in each comment).
 * Money in minor units. `greedyWrong: true` marks carts where "biggest deal first"
 * gives a worse price — the spec asks for at least eight of these.
 *
 * Expected totals are written by hand, NOT copied from engine output; the golden test
 * also checks every one against the exhaustive brute-force solver, so a slip in the
 * hand math fails loudly instead of silently blessing a bug.
 */
import type { Cart } from "../../src/domain/cart.js";
import type { PricingContext } from "../../src/engine/context.js";

export interface GoldenCase {
  id: string;
  title: string;
  rules: unknown[];
  cart: Cart;
  context?: Partial<PricingContext>;
  expectedTotal: number;
  /** Rule ids the optimal answer must apply (checked when given). */
  expectApplied?: string[];
  /** Order-discount share per line (checked when given). */
  expectShares?: number[];
  greedyWrong?: boolean;
}

const L = (lineId: string, sku: string, category: string, unitPrice: number, qty = 1) => ({ lineId, sku, category, unitPrice, qty });
const pct = (bps: number) => ({ kind: "percent", bps });
const off = (amount: number) => ({ kind: "fixed", amount });
const item = (id: string, target: object, discount: object, extra: object = {}) => ({ id, type: "item_discount", target, discount, ...extra });
const bxgy = (id: string, buy: object, buyQty: number, get: object, getQty: number, extra: object = {}) => ({ id, type: "buy_x_get_y", buy: { target: buy, qty: buyQty }, get: { target: get, qty: getQty }, ...extra });
const bundle = (id: string, items: Array<[object, number]>, price: number, extra: object = {}) => ({ id, type: "bundle", items: items.map(([target, qty]) => ({ target, qty })), price, ...extra });
const order = (id: string, minSubtotal: number, discount: object, extra: object = {}) => ({ id, type: "order_threshold", minSubtotal, discount, ...extra });
const sku = (...skus: string[]) => ({ skus });
const cat = (...categories: string[]) => ({ categories });
const customer = (visitsThisMonth: number, claimedRuleIds: string[] = []) => ({ customer: { id: "c1", visitsThisMonth, claimedRuleIds } });

export const GOLDEN: GoldenCase[] = [
  // ───────────── A. each rule type on its own ─────────────
  {
    id: "G01", title: "item percent on a SKU",
    rules: [item("TEA10", sku("tea"), pct(1000))],
    cart: { lines: [L("1", "tea", "drinks", 1000, 2)] },
    expectedTotal: 1800, // 2×1000 − 2×100
  },
  {
    id: "G02", title: "fixed discount is capped at the unit price",
    rules: [item("GUM500", sku("gum"), off(500))],
    cart: { lines: [L("1", "gum", "candy", 300), L("2", "soda", "drinks", 200)] },
    expectedTotal: 200, // gum 300 − min(500,300) = 0; soda 200
  },
  {
    id: "G03", title: "category percent rounds half up per unit",
    rules: [item("SNACK15", cat("snacks"), pct(1500))],
    cart: { lines: [L("1", "chips", "snacks", 1999)] },
    expectedTotal: 1699, // 15% of 1999 = 299.85 → 300
  },
  {
    id: "G04", title: "buy 2 shirts get a cap free",
    rules: [bxgy("B2CAP", cat("shirts"), 2, sku("cap"), 1)],
    cart: { lines: [L("1", "shirt", "shirts", 2000, 2), L("2", "cap", "hats", 1000)] },
    expectedTotal: 4000, // 5000 − cap 1000
  },
  {
    id: "G05", title: "buy 2 get 1 in one category: cheapest of the three is free",
    rules: [bxgy("B2G1", cat("shirts"), 2, cat("shirts"), 1)],
    cart: { lines: [L("1", "s1", "shirts", 3000), L("2", "s2", "shirts", 2000), L("3", "s3", "shirts", 1000)] },
    expectedTotal: 5000, // 6000 − 1000 (cheapest)
  },
  {
    id: "G06", title: "meal bundle; an extra item stays full price",
    rules: [bundle("MEAL", [[sku("burger"), 1], [cat("drinks"), 1]], 700)],
    cart: { lines: [L("1", "burger", "food", 500), L("2", "cola", "drinks", 300), L("3", "fries", "food", 250)] },
    expectedTotal: 950, // bundle 700 + fries 250
  },
  {
    id: "G07", title: "order threshold, fixed amount",
    rules: [order("SPEND50", 5000, off(500))],
    cart: { lines: [L("1", "a", "c", 6000)] },
    expectedTotal: 5500,
  },
  {
    id: "G08", title: "order threshold just missed",
    rules: [order("SPEND50PCT", 5000, pct(1000))],
    cart: { lines: [L("1", "a", "c", 4999)] },
    expectedTotal: 4999, // 4999 < 5000 → no discount
  },

  // ───────────── B. exclusivity, priority, tie-breaks ─────────────
  {
    id: "G09", title: "exclusivity group: the better of P (10%) and Q (15%)",
    rules: [item("P", cat("food"), pct(1000), { exclusivityGroup: "g" }), item("Q", cat("food"), pct(1500), { exclusivityGroup: "g" })],
    cart: { lines: [L("1", "pizza", "food", 2000)] },
    expectedTotal: 1700, expectApplied: ["Q"],
  },
  {
    id: "G10", title: "equal savings: higher priority wins",
    rules: [item("A", sku("tea"), off(200)), item("B", sku("tea"), off(200), { priority: 5 })],
    cart: { lines: [L("1", "tea", "drinks", 1000)] },
    expectedTotal: 800, expectApplied: ["B"],
  },
  {
    id: "G11", title: "equal savings and priority: lower rule id wins",
    rules: [item("B", sku("tea"), off(200)), item("A", sku("tea"), off(200))],
    cart: { lines: [L("1", "tea", "drinks", 1000)] },
    expectedTotal: 800, expectApplied: ["A"],
  },
  {
    id: "G12", title: "one non-stackable promotion per unit",
    rules: [item("A30", sku("shirt"), pct(3000)), item("B20", sku("shirt"), pct(2000))],
    cart: { lines: [L("1", "shirt", "shirts", 2000)] },
    expectedTotal: 1400, expectApplied: ["A30"],
  },
  {
    id: "G13", title: "exclusivity across rule types",
    // g: MEAL (save 100) vs COLA50 (save 150). BURGER10 (50) is ungrouped but needs the burger.
    // MEAL alone → 700. COLA50 + BURGER10 → 800 − 200 = 600.
    rules: [
      bundle("MEAL", [[sku("burger"), 1], [sku("cola"), 1]], 700, { exclusivityGroup: "g" }),
      item("COLA50", sku("cola"), pct(5000), { exclusivityGroup: "g" }),
      item("BURGER10", sku("burger"), pct(1000)),
    ],
    cart: { lines: [L("1", "burger", "food", 500), L("2", "cola", "drinks", 300)] },
    expectedTotal: 600, expectApplied: ["BURGER10", "COLA50"],
  },
  {
    id: "G14", title: "item rule vs order rule in the same group",
    // SHOES20 saves 1000; ORDER10 saves 600 of 6000. Same group → best is SHOES20.
    rules: [item("SHOES20", cat("shoes"), pct(2000), { exclusivityGroup: "g" }), order("ORDER10", 0, pct(1000), { exclusivityGroup: "g" })],
    cart: { lines: [L("1", "runner", "shoes", 5000), L("2", "sock", "socks", 1000)] },
    expectedTotal: 5000, expectApplied: ["SHOES20"],
  },

  // ───────────── C. carts where greedy is WRONG ─────────────
  {
    id: "G15", title: "spec: buy-2-get-cap vs 40% off shirts", greedyWrong: true,
    // greedy takes X (1000) first → 4000. Optimal Y on both shirts: 1600 → 3400.
    rules: [bxgy("X", cat("shirts"), 2, sku("cap"), 1), item("Y", cat("shirts"), pct(4000))],
    cart: { lines: [L("1", "shirt", "shirts", 2000, 2), L("2", "cap", "hats", 1000)] },
    expectedTotal: 3400, expectApplied: ["Y"],
  },
  {
    id: "G16", title: "item discount would drop the cart below a spend threshold", greedyWrong: true,
    // greedy: I (−100) → 4900 < 5000 → O lost → 4900. Optimal: skip I, O −1000 → 4000.
    rules: [item("I", sku("b"), pct(1000)), order("O", 5000, off(1000))],
    cart: { lines: [L("1", "a", "c", 4000), L("2", "b", "c", 1000)] },
    expectedTotal: 4000, expectApplied: ["O"],
  },
  {
    id: "G17", title: "two single-item deals beat one bundle", greedyWrong: true,
    // bundle saves 500; 30% A + 30% B save 300 + 300 = 600 → 1400.
    rules: [bundle("AB", [[sku("a"), 1], [sku("b"), 1]], 1500), item("A30", sku("a"), pct(3000)), item("B30", sku("b"), pct(3000))],
    cart: { lines: [L("1", "a", "c", 1000), L("2", "b", "c", 1000)] },
    expectedTotal: 1400, expectApplied: ["A30", "B30"],
  },
  {
    id: "G18", title: "buy-coffee-get-muffin blocks two better singles", greedyWrong: true,
    // BXGY saves 600 (muffin). COFFEE50 500 + MUFFIN25 150 = 650 → 1600 − 650 = 950.
    rules: [bxgy("CM", sku("coffee"), 1, sku("muffin"), 1), item("COFFEE50", sku("coffee"), pct(5000)), item("MUFFIN25", sku("muffin"), pct(2500))],
    cart: { lines: [L("1", "coffee", "drinks", 1000), L("2", "muffin", "bakery", 600)] },
    expectedTotal: 950,
  },
  {
    id: "G19", title: "set packing: two medium bundles beat one big one", greedyWrong: true,
    // X {b,c} saves 900 but blocks Y {a,b} and Z {c,d} (600 each). Optimal Y+Z = 1200 → 2800.
    rules: [
      bundle("X", [[sku("b"), 1], [sku("c"), 1]], 1100),
      bundle("Y", [[sku("a"), 1], [sku("b"), 1]], 1400),
      bundle("Z", [[sku("c"), 1], [sku("d"), 1]], 1400),
    ],
    cart: { lines: [L("1", "a", "k", 1000), L("2", "b", "k", 1000), L("3", "c", "k", 1000), L("4", "d", "k", 1000)] },
    expectedTotal: 2800, expectApplied: ["Y", "Z"],
  },
  {
    id: "G20", title: "40% on three shirts beats buy-2-get-1", greedyWrong: true,
    // B2G1 saves 2000; 40% × 3 = 2400 → 6000 − 2400 = 3600.
    rules: [bxgy("B2G1", cat("shirts"), 2, cat("shirts"), 1), item("S40", cat("shirts"), pct(4000))],
    cart: { lines: [L("1", "shirt", "shirts", 2000, 3)] },
    expectedTotal: 3600, expectApplied: ["S40"],
  },
  {
    id: "G21", title: "percent threshold lost by a small item discount", greedyWrong: true,
    // with C20 (−120): 9980 < 10000 → 9980. Without: 15% of 10100 = 1515 → 8585.
    rules: [item("C20", sku("cable"), pct(2000)), order("BIG15", 10000, pct(1500))],
    cart: { lines: [L("1", "tv", "tv", 9500), L("2", "cable", "acc", 600)] },
    expectedTotal: 8585, expectApplied: ["BIG15"],
  },
  {
    id: "G22", title: "the biggest single deal locks a group with a better wide deal", greedyWrong: true,
    // A: 50% shoes = 2000 (biggest single). B: 30% on shoes + shirt = 1200 + 900 = 2100. Same group.
    rules: [item("A", sku("shoe"), pct(5000), { exclusivityGroup: "g" }), item("B", cat("apparel"), pct(3000), { exclusivityGroup: "g" })],
    cart: { lines: [L("1", "shoe", "apparel", 4000), L("2", "shirt", "apparel", 3000)] },
    expectedTotal: 4900, expectApplied: ["B"],
  },
  {
    id: "G23", title: "grouped bundle beats each single but not the ungrouped pair", greedyWrong: true,
    // g: COMBO {burger,fries} saves 250; BURGER30 saves 180. Ungrouped FRIES50 saves 200.
    // greedy: COMBO 250 → 750. Optimal BURGER30 + FRIES50 = 380 → 620.
    rules: [
      bundle("COMBO", [[sku("burger"), 1], [sku("fries"), 1]], 750, { exclusivityGroup: "g" }),
      item("BURGER30", sku("burger"), pct(3000), { exclusivityGroup: "g" }),
      item("FRIES50", sku("fries"), pct(5000)),
    ],
    cart: { lines: [L("1", "burger", "food", 600), L("2", "fries", "food", 400)] },
    expectedTotal: 620, expectApplied: ["BURGER30", "FRIES50"],
  },
  {
    id: "G24", title: "a chain of overlapping deals", greedyWrong: true,
    // P {a,b} saves 900 → c alone → 2100. Optimal: A60 on a (600) + S {b,c} (700) = 1300 → 1700.
    rules: [bundle("P", [[sku("a"), 1], [sku("b"), 1]], 1100), bundle("S", [[sku("b"), 1], [sku("c"), 1]], 1300), item("A60", sku("a"), pct(6000)), item("B60", sku("b"), pct(6000))],
    cart: { lines: [L("1", "a", "k", 1000), L("2", "b", "k", 1000), L("3", "c", "k", 1000)] },
    expectedTotal: 1700, expectApplied: ["A60", "S"],
  },

  // ───────────── D. customer and time conditions ─────────────
  {
    id: "G25", title: "3rd visit this month: 20% off coffee",
    rules: [item("V3", cat("coffee"), pct(2000), { conditions: { nthVisitInMonth: 3 } })],
    cart: { customerId: "c1", lines: [L("1", "latte", "coffee", 500)] }, context: customer(2),
    expectedTotal: 400,
  },
  {
    id: "G26", title: "4th visit: the 3rd-visit offer does not apply",
    rules: [item("V3", cat("coffee"), pct(2000), { conditions: { nthVisitInMonth: 3 } })],
    cart: { customerId: "c1", lines: [L("1", "latte", "coffee", 500)] }, context: customer(3),
    expectedTotal: 500,
  },
  {
    id: "G27", title: "once per 30 days, not yet claimed",
    rules: [order("WELCOME", 0, pct(1000), { conditions: { oncePerDays: 30 } })],
    cart: { customerId: "c1", lines: [L("1", "a", "c", 3000)] }, context: customer(0),
    expectedTotal: 2700,
  },
  {
    id: "G28", title: "once per 30 days, already claimed",
    rules: [order("WELCOME", 0, pct(1000), { conditions: { oncePerDays: 30 } })],
    cart: { customerId: "c1", lines: [L("1", "a", "c", 3000)] }, context: customer(0, ["WELCOME"]),
    expectedTotal: 3000,
  },
  {
    id: "G29", title: "expired promotion is ignored",
    rules: [item("SUMMER", sku("a"), pct(5000), { conditions: { validTo: "2026-08-01T00:00:00Z" } })],
    cart: { lines: [L("1", "a", "c", 1000)] },
    expectedTotal: 1000,
  },
  {
    id: "G30", title: "branch-only promotion at another branch; the general one applies",
    rules: [item("B4ONLY", sku("a"), pct(5000), { conditions: { branches: ["b4"] } }), item("ALL5", sku("a"), pct(500))],
    cart: { branchId: "b9", lines: [L("1", "a", "c", 1000)] }, context: { branchId: "b9" },
    expectedTotal: 950, expectApplied: ["ALL5"],
  },
  {
    id: "G31", title: "customer-only offer on an anonymous cart",
    rules: [item("V1", cat("coffee"), pct(2000), { conditions: { nthVisitInMonth: 1 } })],
    cart: { lines: [L("1", "latte", "coffee", 500)] },
    expectedTotal: 500,
  },

  // ───────────── E. stacking, spreading, edge cases ─────────────
  {
    id: "G32", title: "stackable 10% on the already-discounted price",
    rules: [item("S40", sku("shirt"), pct(4000)), item("EXTRA10", sku("shirt"), pct(1000), { stackable: true })],
    cart: { lines: [L("1", "shirt", "shirts", 2000)] },
    expectedTotal: 1080, // 2000 → 1200 → −120
  },
  {
    id: "G33", title: "stackable member discount across discounted and full-price units",
    // shirt 2000 → 1200 → 1080; hat 1000 → 900.
    rules: [item("S40", sku("shirt"), pct(4000)), item("MEMBER10", cat("apparel"), pct(1000), { stackable: true })],
    cart: { lines: [L("1", "shirt", "apparel", 2000), L("2", "hat", "apparel", 1000)] },
    expectedTotal: 1980,
  },
  {
    id: "G34", title: "order discount spread 333/333/334",
    rules: [order("TEN", 0, off(1000))],
    cart: { lines: [L("a", "x", "c", 1000), L("b", "y", "c", 1000), L("c", "z", "c", 1000)] },
    expectedTotal: 2000, expectShares: [333, 333, 334],
  },
  {
    id: "G35", title: "order percent applies after item discounts",
    // a 2000 −50% → 1000; base 2000; 10% → 200 → 1800.
    rules: [item("A50", sku("a"), pct(5000)), order("ORD10", 0, pct(1000))],
    cart: { lines: [L("1", "a", "c", 2000), L("2", "b", "c", 1000)] },
    expectedTotal: 1800, expectShares: [100, 100],
  },
  {
    id: "G36", title: "bundle priced above its items is never applied",
    rules: [bundle("BAD", [[sku("a"), 1], [sku("b"), 1]], 900)],
    cart: { lines: [L("1", "a", "c", 500), L("2", "b", "c", 300)] },
    expectedTotal: 800,
  },
  {
    id: "G37", title: "buy-2-get-1 with too few shirts does nothing",
    rules: [bxgy("B2CAP", cat("shirts"), 2, sku("cap"), 1)],
    cart: { lines: [L("1", "shirt", "shirts", 2000), L("2", "cap", "hats", 1000)] },
    expectedTotal: 3000,
  },
  {
    id: "G38", title: "a bundle applied twice",
    // 3 burgers + 2 colas = 2100; two meals 1400 + burger 500 = 1900.
    rules: [bundle("MEAL", [[sku("burger"), 1], [sku("cola"), 1]], 700)],
    cart: { lines: [L("1", "burger", "food", 500, 3), L("2", "cola", "drinks", 300, 2)] },
    expectedTotal: 1900,
  },
  {
    id: "G39", title: "a non-stackable and a stackable order discount together",
    // base 4000: 500 + 5% (200) = 700 → 3300.
    rules: [order("O500", 0, off(500)), order("O5", 0, pct(500), { stackable: true })],
    cart: { lines: [L("1", "a", "c", 4000)] },
    expectedTotal: 3300, expectApplied: ["O5", "O500"],
  },
  {
    id: "G40", title: "two non-stackable order discounts: only the better one",
    // 10% of 3500 = 350 vs 400 off → 3100.
    rules: [order("O10", 0, pct(1000)), order("O400", 3000, off(400))],
    cart: { lines: [L("1", "a", "c", 3500)] },
    expectedTotal: 3100, expectApplied: ["O400"],
  },
];
