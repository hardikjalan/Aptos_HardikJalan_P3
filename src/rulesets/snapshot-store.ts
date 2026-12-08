import { compileRuleSet, type CompiledRuleSet } from "../engine/compile.js";
import type { RuleSetRepo } from "./repo.js";

export interface Snapshot {
  version: number;
  publishedAt: string;
  compiled: CompiledRuleSet;
}

/**
 * Holds this replica's live rule set as ONE reference to an immutable compiled snapshot.
 *
 * - A quote calls current() once and prices entirely against what it got, so a publish
 *   landing mid-quote cannot mix versions inside that quote.
 * - refresh() compiles the new version fully *before* swapping the reference, so readers
 *   never see a half-built index.
 * - Versions only move forward: a slow poll that read an older pointer cannot undo a newer
 *   swap made by NOTIFY. (Rollback is therefore a new version with old rules.)
 * - Older versions are compiled on demand for replay and kept in a small LRU.
 */
export class SnapshotStore {
  private live: Snapshot | null = null;
  private readonly cache = new Map<number, Promise<CompiledRuleSet | null>>();

  constructor(
    private readonly repo: RuleSetRepo,
    private readonly opts: { cacheSize?: number; onSwap?: (from: number | null, to: number) => void } = {},
  ) {}

  current(): Snapshot | null {
    return this.live;
  }

  /** Read the pointer; if it moved forward, compile and swap. Returns the live version. */
  async refresh(): Promise<number | null> {
    const ptr = await this.repo.active();
    if (!ptr || (this.live && ptr.version <= this.live.version)) return this.live?.version ?? null;
    const compiled = await this.forVersion(ptr.version);
    if (!compiled) throw new Error(`active version ${ptr.version} has no rule set row`);
    // Re-check after the await: another refresh may have swapped to something newer meanwhile.
    if (!this.live || ptr.version > this.live.version) {
      const from = this.live?.version ?? null;
      this.live = Object.freeze({ version: ptr.version, publishedAt: ptr.publishedAt, compiled });
      this.opts.onSwap?.(from, ptr.version);
    }
    return this.live.version;
  }

  /** Compiled rule set for any stored version (replay). Concurrent callers share one compile. */
  forVersion(version: number): Promise<CompiledRuleSet | null> {
    if (this.live?.version === version) return Promise.resolve(this.live.compiled);
    let p = this.cache.get(version);
    if (p) {
      this.cache.delete(version); // re-insert: Map order doubles as LRU order
      this.cache.set(version, p);
      return p;
    }
    p = this.repo.get(version).then((stored) => (stored ? compileRuleSet(stored.rules, stored.version) : null));
    p.catch(() => this.cache.delete(version)); // don't cache failures
    this.cache.set(version, p);
    const max = this.opts.cacheSize ?? 16;
    while (this.cache.size > max) this.cache.delete(this.cache.keys().next().value!);
    return p;
  }
}
