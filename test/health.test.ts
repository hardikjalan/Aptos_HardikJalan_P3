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

  it("while draining: health says 503 so nothing new is routed here, and every reply closes its connection", async () => {
    let draining = false;
    const app = buildApp({ replicaId: "r1", pingDb: async () => {}, isDraining: () => draining });
    expect((await app.inject({ method: "GET", url: "/health" })).headers.connection).not.toBe("close");
    draining = true;
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ status: "draining" });
    expect(res.headers.connection).toBe("close");
  });
});
