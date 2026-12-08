import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";

const app = buildApp({ replicaId: "t", pingDb: async () => {}, now: () => new Date("2026-08-03T10:00:00Z") });

describe("POST /price (dry run)", () => {
  it("prices the spec's greedy-is-wrong cart and returns the trace", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/price",
      payload: {
        rules: [
          { id: "X", type: "buy_x_get_y", buy: { target: { categories: ["shirts"] }, qty: 2 }, get: { target: { skus: ["cap"] }, qty: 1 } },
          { id: "Y", type: "item_discount", target: { categories: ["shirts"] }, discount: { kind: "percent", bps: 4000 } },
        ],
        cart: {
          lines: [
            { lineId: "1", sku: "shirt", category: "shirts", unitPrice: 2000, qty: 2 },
            { lineId: "2", sku: "cap", category: "hats", unitPrice: 1000, qty: 1 },
          ],
        },
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.total).toBe(3400);
    expect(body.trace.applied[0]).toMatchObject({ rule: "Y", units: ["shirt#1", "shirt#2"], saving: 1600 });
    expect(body.trace.rejected).toEqual([{ rule: "X", reason: "worse_total" }]);
  });

  it("422 on an invalid cart", async () => {
    const res = await app.inject({ method: "POST", url: "/price", payload: { rules: [], cart: { lines: [] } } });
    expect(res.statusCode).toBe(422);
    expect(res.json().errors.join()).toMatch(/lines/);
  });
});
