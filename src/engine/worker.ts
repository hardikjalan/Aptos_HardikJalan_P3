/**
 * Engine worker thread: prices carts so the replica's main thread stays free for HTTP and
 * Postgres. Holds its own compiled rule sets, keyed by version (compiled structures cannot be
 * shared between threads). The main thread sends the rules the first time it asks this worker
 * for a version, so a worker never prices against anything but the version it was told.
 */
import { parentPort } from "node:worker_threads";
import type { Cart } from "../domain/cart.js";
import type { Rule } from "../domain/rules.js";
import { compileRuleSet, type CompiledRuleSet } from "./compile.js";
import type { PricingContext } from "./context.js";
import { priceCart } from "./price.js";

export type WorkerRequest = { id: number; version: number; rules?: Rule[]; cart: Cart; ctx: PricingContext };
export type WorkerReply = { id: number; ok: true; result: ReturnType<typeof priceCart>; ms: number } | { id: number; ok: false; error: string };

const MAX_VERSIONS = 4;
const compiled = new Map<number, CompiledRuleSet>();

parentPort!.on("message", (msg: WorkerRequest) => {
  try {
    if (msg.rules) {
      compiled.delete(msg.version); // re-insert as newest
      compiled.set(msg.version, compileRuleSet(msg.rules, msg.version));
      while (compiled.size > MAX_VERSIONS) compiled.delete(compiled.keys().next().value!);
    }
    const rs = compiled.get(msg.version);
    if (!rs) throw new Error(`worker has no rule set v${msg.version}`);
    const t0 = performance.now();
    const result = priceCart(rs, msg.cart, msg.ctx);
    parentPort!.postMessage({ id: msg.id, ok: true, result, ms: performance.now() - t0 } satisfies WorkerReply);
  } catch (err) {
    parentPort!.postMessage({ id: msg.id, ok: false, error: (err as Error).message } satisfies WorkerReply);
  }
});
