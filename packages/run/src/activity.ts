import { open } from "node:fs/promises";

/**
 * Static-lane activity source for usage-based persistence (D25, design §3.3).
 *
 * Static previews are served by Caddy's wildcard `file_server` — run-d never
 * sees those requests. Instead of putting run-d into that hot path (rejected:
 * SPOF for the fastest lane), we tail Caddy's JSON access log incrementally
 * and surface which slugs received requests since the last tick.
 *
 * Fail-safe by construction: a missing/unreadable log, a rotated file, or a
 * malformed line can only ever UNDER-report activity — and the sweep treats
 * missing measurements as "never delete" (§3.5). Nothing here can take a
 * site down; the worst case is a warning mail that arrives although someone
 * did visit (healed on the next tick).
 *
 * Caddy JSON supplies Unix seconds in ts and the host in request.host.
 * Preserve the event time even on restart. Only direct subdomains of
 * baseDomain are eligible. Ignore apex and other domains.
 */
export class AccessLogActivity {
  /** Byte offset of the first UNPROCESSED byte in the log file. */
  private offset = 0;
  private warnedUnreadable = false;

  constructor(
    private readonly path: string,
    private readonly baseDomain: string,
    private readonly log: (msg: string) => void = () => {},
    /** Safety bound per tick — a runaway log never stalls the reaper. */
    private readonly maxBytesPerTick = 8 * 1024 * 1024,
  ) {}

  /** False on first observation, loss, rotation, backlog or malformed input. */
  measurementComplete = false;
  private identity: string | undefined;

  /** Retain the original slug-only interface for observers. */
  async collect(): Promise<string[]> {
    const hosts = new Set<string>();
    await this.read(Date.now(), hosts);
    return [...hosts];
  }

  /** Latest usable request per direct host, in Unix milliseconds. */
  async latest(now: number): Promise<Map<string, number>> {
    return this.read(now);
  }

  private async read(now: number, hosts?: Set<string>): Promise<Map<string, number>> {
    const stamps = new Map<string, number>();
    this.measurementComplete = false;
    let chunk: Buffer;
    let complete = true;
    let size: number;
    try {
      const fh = await open(this.path, "r");
      try {
        const info = await fh.stat();
        if (!info.isFile()) throw new Error("access log is not a regular file");
        const identity = `${info.dev}:${info.ino}`;
        if (this.identity !== identity || info.size < this.offset) {
          this.offset = 0;
          complete = false; // first observation or rotation cannot prove continuity
        }
        this.identity = identity;
        size = info.size;
        const toRead = Math.min(size - this.offset, this.maxBytesPerTick);
        const buf = Buffer.alloc(toRead);
        const { bytesRead } = await fh.read(buf, 0, toRead, this.offset);
        chunk = buf.subarray(0, bytesRead);
      } finally { await fh.close(); }
    } catch {
      this.identity = undefined; // recovery must establish a new observation window
      if (!this.warnedUnreadable) {
        this.warnedUnreadable = true;
        this.log("activity: access log unavailable; static inactivity expiry is suspended");
      }
      return stamps;
    }
    this.warnedUnreadable = false;
    if (chunk.length === 0) {
      this.measurementComplete = complete && size === this.offset;
      return stamps;
    }
    // Count bytes before decoding, so a UTF-8 boundary cannot corrupt the offset.
    const newline = chunk.lastIndexOf(10);
    if (newline < 0) {
      if (chunk.length >= this.maxBytesPerTick) this.offset += chunk.length;
      return stamps;
    }
    const text = chunk.subarray(0, newline + 1).toString("utf8");
    this.offset += newline + 1;
    complete = complete && this.offset === size;
    const suffix = `.${this.baseDomain.toLowerCase()}`;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let host: string, at: number | undefined;
      try {
        const value: unknown = JSON.parse(line);
        if (!value || typeof value !== "object" || !("request" in value) ||
            !value.request || typeof value.request !== "object" || !("host" in value.request) ||
            typeof value.request.host !== "string") { complete = false; continue; }
        host = value.request.host;
        if ("ts" in value && typeof value.ts === "number") at = Math.floor(value.ts * 1000);
      } catch { complete = false; continue; }
      const lower = host.toLowerCase().replace(/:\d+$/, "");
      if (!lower.endsWith(suffix)) continue;
      const slug = lower.slice(0, -suffix.length);
      if (!slug || slug.includes(".")) continue;
      // Legacy callers can still report a host without claiming a timed visit.
      hosts?.add(slug);
      if (at === undefined || !Number.isSafeInteger(at) || at <= 0 || at > now) { complete = false; continue; }
      stamps.set(slug, Math.max(at, stamps.get(slug) ?? 0));
    }
    this.measurementComplete = complete;
    return stamps;
  }
}
