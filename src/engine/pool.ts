import { Worker } from "node:worker_threads";
import type { Cart } from "../domain/cart.js";
import type { Rule } from "../domain/rules.js";
import type { PricingContext } from "./context.js";
import type { PriceResult } from "./price.js";
import type { WorkerReply, WorkerRequest } from "./worker.js";

interface Slot {
  worker: Worker;
  /** Versions this worker has compiled (it keeps the last 4; we resend rules if unsure). */
  known: number[];
  inflight: Map<number, { resolve: (r: PriceResult) => void; reject: (e: Error) => void }>;
}

/**
 * A fixed pool of engine worker threads. One replica = one Node main thread (HTTP, Postgres,
 * snapshot store) + N engine threads, so pricing uses several cores and a slow cart does not
 * block other requests' I/O.
 *
 * Each call carries the version picked by the quote; the pool sends that version's rules to a
 * worker the first time, so "one quote, one version" holds across threads too.
 */
export class EnginePool {
  private readonly slots: Slot[] = [];
  private nextId = 1;
  private closed = false;

  constructor(
    private readonly size: number,
    private readonly rulesFor: (version: number) => Promise<Rule[]>,
  ) {
    for (let i = 0; i < size; i++) this.slots.push(this.spawn());
  }

  private spawn(): Slot {
    // Compiled app: worker.js. Dev/tests run this module as .ts, so start the worker through
    // a tiny bootstrap that registers tsx in the worker thread first.
    const dev = import.meta.url.endsWith(".ts");
    const worker = new Worker(new URL(dev ? "./worker-dev.mjs" : "./worker.js", import.meta.url));
    const slot: Slot = { worker, known: [], inflight: new Map() };
    worker.on("message", (msg: WorkerReply) => {
      const p = slot.inflight.get(msg.id);
      if (!p) return;
      slot.inflight.delete(msg.id);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(msg.error));
    });
    const fail = (err: Error) => {
      for (const p of slot.inflight.values()) p.reject(err);
      slot.inflight.clear();
      if (this.closed) return;
      // Replace the dead worker; it will be re-sent rules on demand.
      const i = this.slots.indexOf(slot);
      if (i >= 0) this.slots[i] = this.spawn();
    };
    worker.on("error", fail);
    worker.on("exit", (code) => code !== 0 && fail(new Error(`engine worker exited with ${code}`)));
    return slot;
  }

  async price(version: number, cart: Cart, ctx: PricingContext): Promise<PriceResult> {
    if (this.closed) throw new Error("engine pool closed");
    // Least busy worker; ties to the lowest index (deterministic, and keeps caches warm).
    let slot = this.slots[0]!;
    for (const s of this.slots) if (s.inflight.size < slot.inflight.size) slot = s;
    try {
      return await this.send(slot, version, cart, ctx, !slot.known.includes(version));
    } catch (err) {
      // Our record of what the worker caches can drift (it evicts old versions): resend rules once.
      if (!(err as Error).message.startsWith("worker has no rule set")) throw err;
      return this.send(slot, version, cart, ctx, true);
    }
  }

  private async send(slot: Slot, version: number, cart: Cart, ctx: PricingContext, withRules: boolean): Promise<PriceResult> {
    const rules = withRules ? await this.rulesFor(version) : undefined;
    if (withRules && !slot.known.includes(version)) {
      slot.known.push(version);
      if (slot.known.length > 4) slot.known.shift();
    }
    const id = this.nextId++;
    return new Promise<PriceResult>((resolve, reject) => {
      slot.inflight.set(id, { resolve, reject });
      slot.worker.postMessage({ id, version, rules, cart, ctx } satisfies WorkerRequest);
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all(this.slots.map((s) => s.worker.terminate()));
  }
}
