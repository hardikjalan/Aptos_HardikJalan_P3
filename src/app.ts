import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import { CartSchema } from "./domain/cart.js";
import { formatIssues, RuleSetSchema } from "./domain/rules.js";
import { parseRuleSet } from "./domain/rules.js";
import { compileRuleSet } from "./engine/compile.js";
import { PricingContextSchema } from "./engine/context.js";
import { priceCart } from "./engine/price.js";

/** What the HTTP layer needs from the outside world. Injected so tests run without Postgres. */
export interface AppDeps {
  replicaId: string;
  /** Resolves if the database answers, rejects otherwise. */
  pingDb: () => Promise<void>;
  /** Clock, injectable for tests. */
  now?: () => Date;
}

const DryRunSchema = z.strictObject({
  rules: RuleSetSchema,
  cart: CartSchema,
  context: PricingContextSchema.partial({ pricedAt: true }).optional(),
});

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({ logger: process.env.NODE_ENV !== "test" });
  const now = deps.now ?? (() => new Date());

  app.addHook("onSend", async (_req, reply) => {
    reply.header("x-replica-id", deps.replicaId);
  });

  // Readiness: the replica only reports healthy when it can reach Postgres,
  // so docker compose / a load balancer never routes to a replica that cannot redeem.
  app.get("/health", async (_req, reply) => {
    try {
      await deps.pingDb();
      return { status: "ok", replica: deps.replicaId, db: "up" };
    } catch (err) {
      reply.code(503);
      return { status: "degraded", replica: deps.replicaId, db: "down", error: (err as Error).message };
    }
  });

  // Lets marketing check a draft rule set before publishing it. Body: a JSON array of rules.
  app.post("/rulesets/validate", async (req, reply) => {
    const result = parseRuleSet(req.body);
    if (!result.ok) {
      reply.code(422);
      return { valid: false, errors: result.errors };
    }
    return { valid: true, ruleCount: result.value.length };
  });

  // Dry-run pricing: price a cart against rules supplied in the request. Nothing is stored.
  // (Stage 5 adds POST /quotes, which prices against the published version and records it.)
  app.post("/price", async (req, reply) => {
    const parsed = DryRunSchema.safeParse(req.body);
    if (!parsed.success) {
      reply.code(422);
      return { errors: formatIssues(parsed.error.issues) };
    }
    const { rules, cart, context } = parsed.data;
    const ctx = { pricedAt: now().toISOString(), ...context };
    return priceCart(compileRuleSet(rules), cart, ctx);
  });

  return app;
}
