import { mkdir } from "node:fs/promises";
import { isObject, readState, StateWriter } from "./persistence.js";
import { dirname, join } from "node:path";

/**
 * M-1 aggregate daily counters (B4 / USAGE-MONITORING backlog, staged 0.3.0).
 *
 * counters.json in the data dir holds per-UTC-day aggregate tallies — never
 * per-user, per-account or per-IP data (privacy guardrail: the weekly usage
 * monitor reads ONLY aggregates). Written atomically (temp + rename) like the
 * registry; increments are in-memory-first and persistence is chained, so a
 * counter bump can never fail a request.
 *
 * Shape: { "2026-07-15": { "deploys": {"static": 1, ...}, "signups": 3, ... } }
 */

type DayBucket = Record<string, number | Record<string, number>>;

export interface CountersOptions {
  dataDir: string;
  /** Days of history to keep (old buckets are pruned on rollover). */
  retentionDays?: number;
}

const DEFAULT_RETENTION_DAYS = 400;

export class Counters {
  private readonly file: string;
  private readonly retentionDays: number;
  private readonly writer: StateWriter;
  private available = true;
  private data: Record<string, DayBucket> = {};
  /** Serialises writes so concurrent bumps never race the temp file. */
  private writeChain: Promise<void> = Promise.resolve();
  private writeQueued = false;
  private onError?: (message: string) => void;

  constructor(opts: CountersOptions & { onError?: (message: string) => void }) {
    this.file = join(opts.dataDir, "counters.json");
    this.writer = new StateWriter(this.file);
    this.retentionDays = opts.retentionDays ?? DEFAULT_RETENTION_DAYS;
    if (!Number.isSafeInteger(this.retentionDays) || this.retentionDays < 1 || this.retentionDays > 36500) throw new Error("invalid counter retention days");
    this.onError = opts.onError;
  }

  async init(): Promise<void> {
    this.available = true;
    try {
      const parsed = await readState(this.file);
      const validCount = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
      const validName = (key: string) => /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(key) && !["constructor", "prototype", "__proto__"].includes(key);
      if (parsed !== undefined && (!isObject(parsed) || Object.entries(parsed).some(([day, bucket]) =>
        !/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) || !isObject(bucket) || Object.entries(bucket).some(([key, value]) =>
          !validName(key) || !(validCount(value) || isObject(value) && Object.entries(value).every(([sub, n]) => validName(sub) && validCount(n))))))) throw new Error("invalid counters");
      this.data = (parsed ?? {}) as Record<string, DayBucket>;
      this.prune(Date.now());
    } catch {
      this.available = false;
      this.data = {};
      this.reportError("counters unavailable; existing file preserved; repair it and restart to resume measurement");
    }
  }

  isAvailable(): boolean { return this.available; }
  private reportError(message: string): void { try { this.onError?.(message); } catch { /* telemetry cannot fail requests */ } }

  /**
   * Increment `key` (optionally nested under `sub`) in today's UTC bucket.
   * Synchronous in memory; persistence is queued and errors only logged —
   * telemetry must never break the request path.
   */
  bump(key: string, sub?: string, now: number = Date.now()): void {
    if (!this.available) return;
    if (!Number.isFinite(now) || !/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(key) || ["constructor", "prototype", "__proto__"].includes(key) || sub !== undefined && (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(sub) || ["constructor", "prototype", "__proto__"].includes(sub))) { this.reportError("invalid counter increment ignored"); return; }
    const stamp = new Date(now); if (!Number.isFinite(stamp.getTime())) { this.reportError("invalid counter timestamp ignored"); return; }
    const day = stamp.toISOString().slice(0, 10);
    if (!this.data[day]) {
      this.data[day] = {};
      this.prune(now);
    }
    const bucket = this.data[day];
    if (sub === undefined) {
      const current = bucket[key];
      bucket[key] = (typeof current === "number" ? current : 0) + 1;
    } else {
      const current = bucket[key];
      const nested: Record<string, number> = typeof current === "object" && current !== null ? current : {};
      nested[sub] = (nested[sub] ?? 0) + 1;
      bucket[key] = nested;
    }
    // A burst of refused requests must not create one fsync or one queued
    // promise per refusal. The pending snapshot includes every earlier bump.
    if (this.writeQueued) return;
    this.writeQueued = true;
    this.writeChain = this.writeChain
      .then(() => {
        this.writeQueued = false;
        return this.save();
      })
      .catch(() => this.reportError("counters persistence failed; measurement may be incomplete"));
  }

  /** Await all queued writes (tests / graceful shutdown). */
  async flush(): Promise<void> {
    await this.writeChain;
  }

  /** Read-only view (tests + the usage monitor read the file directly in prod). */
  snapshot(): Record<string, DayBucket> {
    if (!this.available) throw new Error("counter measurement unavailable");
    return JSON.parse(JSON.stringify(this.data)) as Record<string, DayBucket>;
  }

  private prune(now: number): void {
    const cutoff = new Date(now - this.retentionDays * 24 * 3_600_000).toISOString().slice(0, 10);
    for (const day of Object.keys(this.data)) if (day < cutoff) delete this.data[day];
  }

  private async save(): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    await this.writer.save(() => this.data);
  }
}
