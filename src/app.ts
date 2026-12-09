import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import { CartSchema } from "./domain/cart.js";
import { formatIssues, RuleSetSchema } from "./domain/rules.js";
import { parseRuleSet } from "./domain/rules.js";
import { compileRuleSet } from "./engine/compile.js";
import { PricingContextSchema } from "./engine/context.js";
import { priceCart } from "./engine/price.js";
import { ServiceUnavailable, type QuoteService, type QuoteTimings } from "./quotes/service.js";
import type { OrderService } from "./orders/service.js";
import type { RuleSetRepo } from "./rulesets/repo.js";
import type { SnapshotStore } from "./rulesets/snapshot-store.js";
import { simulate } from "./simulation/simulate.js";

/** What the HTTP layer needs from the outside world. Injected so tests run without Postgres. */
export interface AppDeps {
  replicaId: string;
  /** Resolves if the database answers, rejects otherwise. */
  pingDb: () => Promise<void>;
  /** Clock, injectable for tests. */
  now?: () => Date;
  /** True once SIGTERM arrived: keep serving, but tell nginx to stop reusing connections. */
  isDraining?: () => boolean;
  /** Versioned rule sets + quotes. Absent in pure-engine tests; those routes are then not registered. */
  pricing?: {
    ruleSets: RuleSetRepo;
    store: SnapshotStore;
    quotes: QuoteService;
    /** Redemption needs real Postgres transactions; absent in in-memory tests. */
    orders?: OrderService;
  };
}

const PublishSchema = z.strictObject({ rules: z.unknown(), note: z.string().max(500).optional() });
const QuoteRequestSchema = z.strictObject({ cart: CartSchema });
const RedeemSchema = z.strictObject({ quoteId: z.uuid() });
const RefundSchema = z.strictObject({ lineIds: z.array(z.string().min(1)).min(1).max(100) });
const IdempotencyKey = z.string().min(8).max(200);
const VersionParam = z.coerce.number().int().positive();

const SimulateSchema = z.strictObject({
  rules: z.unknown(),
  /** How many of the most recent stored quotes to re-price. */
  sample: z.number().int().min(1).max(2000).default(200),
  /** Compare against the active version re-priced on the same inputs, or the totals customers were actually quoted. */
  baseline: z.enum(["active", "recorded"]).default("active"),
});

/** Engine time a draft may take per cart before the simulation warns (the p95 < 50 ms target, all-in). */
const ENGINE_BUDGET_MS = 25;

/** Postgres is down, restarting or too slow: say so with a 503 the balancer and client understand. */
const DB_DOWN_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENOTFOUND", "57P01", "57P02", "57P03", "57014", "08000", "08001", "08003", "08006"]);
export function isDbUnavailable(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  return (
    (typeof e?.code === "string" && DB_DOWN_CODES.has(e.code)) ||
    /Connection terminated|timeout exceeded when trying to connect|Client has encountered a connection error/i.test(e?.message ?? "")
  );
}

const DryRunSchema = z.strictObject({
  rules: RuleSetSchema,
  cart: CartSchema,
  context: PricingContextSchema.partial({ pricedAt: true }).optional(),
});

/** 1 MB: a 500-rule set is ~150 KB and a 100-line cart ~15 KB; anything bigger is a mistake or abuse. */
const MAX_BODY_BYTES = 1024 * 1024;

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({ logger: process.env.NODE_ENV !== "test", bodyLimit: MAX_BODY_BYTES });
  const now = deps.now ?? (() => new Date());

  // One place that turns failures into answers a client can act on, without leaking internals.
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ServiceUnavailable) {
      reply.code(503).send({ error: err.code, message: err.message });
      return;
    }
    if (isDbUnavailable(err)) {
      req.log.warn({ err }, "database unavailable");
      reply.code(503).send({ error: "database_unavailable", message: "the database is unreachable; retry shortly" });
      return;
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status < 500) {
      // Fastify's own client errors: bad JSON (400), body too large (413), wrong content type (415).
      reply.code(status).send({ error: (err as { code?: string }).code ?? "bad_request", message: (err as Error).message });
      return;
    }
    req.log.error({ err }, "unhandled error");
    reply.code(500).send({ error: "internal_error" });
  });

  app.addHook("onSend", async (_req, reply) => {
    reply.header("x-replica-id", deps.replicaId);
    if (deps.isDraining?.()) reply.header("connection", "close");
  });

  // Readiness: the replica only reports healthy when it can reach Postgres,
  // so docker compose / a load balancer never routes to a replica that cannot redeem.
  app.get("/health", async (_req, reply) => {
    if (deps.isDraining?.()) {
      reply.code(503);
      return { status: "draining", replica: deps.replicaId };
    }
    try {
      await deps.pingDb();
      return { status: "ok", replica: deps.replicaId, db: "up", ruleSetVersion: deps.pricing?.store.current()?.version ?? null };
    } catch (err) {
      reply.code(503);
      return {
        status: "degraded",
        replica: deps.replicaId,
        db: "down",
        ruleSetVersion: deps.pricing?.store.current()?.version ?? null,
        error: (err as Error).message,
      };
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
  // POST /quotes is the real path: published version, customer facts, stored for replay.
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

  if (deps.pricing) registerPricingRoutes(app, deps.pricing);
  return app;
}

function registerPricingRoutes(app: FastifyInstance, p: NonNullable<AppDeps["pricing"]>): void {
  // Publish a new version. Body: a rules array, or { rules, note }. Validated first; the
  // version number, pointer move and NOTIFY happen in one transaction.
  app.post("/rulesets", async (req, reply) => {
    const body = Array.isArray(req.body) ? { rules: req.body } : PublishSchema.safeParse(req.body).data;
    if (!body) {
      reply.code(422);
      return { errors: ["body: expected a rules array or { rules, note }"] };
    }
    const parsed = parseRuleSet(body.rules);
    if (!parsed.ok) {
      reply.code(422);
      return { valid: false, errors: parsed.errors };
    }
    const ptr = await p.ruleSets.publish(parsed.value, body.note);
    // Read-your-writes on this replica; the others follow via NOTIFY (or the poll).
    await p.store.refresh();
    reply.code(201);
    return { ...ptr, ruleCount: parsed.value.length };
  });

  // Rule simulation: re-price recent real carts under a DRAFT rule set and report what changes
  // (money, which carts, which rules, engine time) before anyone publishes it. Nothing is stored.
  app.post("/rulesets/simulate", async (req, reply) => {
    const body = SimulateSchema.safeParse(req.body);
    if (!body.success) {
      reply.code(422);
      return { errors: formatIssues(body.error.issues) };
    }
    const parsed = parseRuleSet(body.data.rules);
    if (!parsed.ok) {
      reply.code(422);
      return { valid: false, errors: parsed.errors };
    }
    const live = p.store.current();
    const samples = await p.quotes.recent(body.data.sample);
    return simulate(samples, {
      draft: compileRuleSet(parsed.value),
      draftRuleIds: parsed.value.map((r) => r.id),
      baseline: body.data.baseline === "active" && live ? { kind: "active", version: live.version, compiled: live.compiled } : { kind: "recorded" },
      engineBudgetMs: ENGINE_BUDGET_MS,
    });
  });

  app.get("/rulesets/active", async (_req, reply) => {
    const ptr = await p.ruleSets.active();
    if (!ptr) {
      reply.code(404);
      return { error: "no_published_rule_set" };
    }
    return { ...ptr, replicaVersion: p.store.current()?.version ?? null };
  });

  app.get<{ Params: { version: string } }>("/rulesets/:version", async (req, reply) => {
    const v = VersionParam.safeParse(req.params.version);
    const stored = v.success ? await p.ruleSets.get(v.data) : null;
    if (!stored) {
      reply.code(404);
      return { error: "not_found" };
    }
    return stored;
  });

  // Rollback = publish the old rules again as a NEW version, so versions only move forward
  // and every replica's "never go backwards" guard keeps working.
  app.post<{ Params: { version: string } }>("/rulesets/:version/rollback", async (req, reply) => {
    const v = VersionParam.safeParse(req.params.version);
    const stored = v.success ? await p.ruleSets.get(v.data) : null;
    if (!stored) {
      reply.code(404);
      return { error: "not_found" };
    }
    const ptr = await p.ruleSets.publish(stored.rules, `rollback to v${stored.version}`);
    await p.store.refresh();
    reply.code(201);
    return { ...ptr, ruleCount: stored.rules.length, copiedFrom: stored.version };
  });

  app.post("/quotes", async (req, reply) => {
    const parsed = QuoteRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      reply.code(422);
      return { errors: formatIssues(parsed.error.issues) };
    }
    const timings: QuoteTimings = {};
    const quote = await p.quotes.create(parsed.data.cart, timings);
    reply.header(
      "server-timing",
      Object.entries(timings)
        .map(([k, v]) => `${k};dur=${v.toFixed(2)}`)
        .join(", "),
    );
    reply.code(201);
    return quote;
  });

  app.get<{ Params: { id: string } }>("/quotes/:id", async (req, reply) => {
    const q = await p.quotes.get(req.params.id);
    if (!q) {
      reply.code(404);
      return { error: "not_found" };
    }
    return { quoteId: q.id, ...q.result, cart: q.cart, context: q.context, replicaId: q.replicaId };
  });

  if (p.orders) registerOrderRoutes(app, p.orders);

  app.get<{ Params: { id: string } }>("/quotes/:id/replay", async (req, reply) => {
    const r = await p.quotes.replay(req.params.id);
    if (!r) {
      reply.code(404);
      return { error: "not_found" };
    }
    return r;
  });
}

function registerOrderRoutes(app: FastifyInstance, orders: OrderService): void {
  // Redeem a quote. Idempotency-Key header is required: a client retry (timeout, double
  // click) must return the first answer, never create a second order or a second claim.
  app.post("/orders", async (req, reply) => {
    const key = IdempotencyKey.safeParse(req.headers["idempotency-key"]);
    const body = RedeemSchema.safeParse(req.body);
    if (!key.success || !body.success) {
      reply.code(422);
      return {
        errors: [
          ...(key.success ? [] : ["Idempotency-Key header: required, 8-200 chars"]),
          ...(body.success ? [] : formatIssues(body.error.issues)),
        ],
      };
    }
    const out = await orders.redeem(body.data.quoteId, key.data);
    reply.code(out.status);
    return out.body;
  });

  app.get<{ Params: { id: string } }>("/orders/:id", async (req, reply) => {
    const o = await orders.get(req.params.id);
    if (!o) {
      reply.code(404);
      return { error: "not_found" };
    }
    return o;
  });

  app.post<{ Params: { id: string } }>("/orders/:id/confirm", async (req, reply) => {
    const out = await orders.confirm(req.params.id);
    reply.code(out.status);
    return out.body;
  });

  // Partial return: what to refund for these lines (read-only; see OrderService.refundAmount).
  app.post<{ Params: { id: string } }>("/orders/:id/refund-amount", async (req, reply) => {
    const body = RefundSchema.safeParse(req.body);
    if (!body.success) {
      reply.code(422);
      return { errors: formatIssues(body.error.issues) };
    }
    const out = await orders.refundAmount(req.params.id, body.data.lineIds);
    reply.code(out.status);
    return out.body;
  });

  app.post<{ Params: { id: string } }>("/orders/:id/cancel", async (req, reply) => {
    const out = await orders.cancel(req.params.id);
    reply.code(out.status);
    return out.body;
  });
}
