import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";

describe("GET /health", () => {
  it("returns 200 and the replica id when the database answers", async () => {
    const app = buildApp({ replicaId: "r1", pingDb: async () => {} });
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "ok", replica: "r1", db: "up" });
    expect(res.headers["x-replica-id"]).toBe("r1");
  });

  it("returns 503 when the database is unreachable", async () => {
    const app = buildApp({
      replicaId: "r1",
      pingDb: async () => {
        throw new Error("connection refused");
      },
    });
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ status: "degraded", db: "down" });
  });
});
