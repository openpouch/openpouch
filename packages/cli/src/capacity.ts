import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { checkedAvailability, type Availability } from "@openpouch/adapter-run";
import { readProjectFile } from "@openpouch/core";

// npm init -y adds a test stub even to a server with no dependencies. Accept
// only its inert defaults, not arbitrary package commands or install graphs.
const defaultTest = 'echo "Error: no test specified" && exit 1';
const lockName = "package-lock.json";

function sameJson(raw: string, value: unknown): boolean {
  const lf = raw.replace(/\r\n/g, "\n");
  const text = lf.endsWith("\n") ? lf.slice(0, -1) : lf;
  return text === JSON.stringify(value) || text === JSON.stringify(value, null, 2);
}

async function emptyNpmProject(root: string, metadata: ReadonlyMap<string, string>,
  raw: string, pkg: Record<string, unknown>): Promise<boolean> {
  const {name, version, license} = pkg;
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9._-]{0,213}$/.test(name) ||
      typeof version !== "string" || !/^[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}$/.test(version) ||
      ("license" in pkg && (typeof license !== "string" || !/^[A-Za-z0-9.-]{1,64}$/.test(license))) ||
      Object.keys(pkg).some(k => !["name", "version", "license", "main", "scripts", "description",
        "author", "keywords", "private", "type"].includes(k)) ||
      ("type" in pkg && pkg.type !== "commonjs" && pkg.type !== "module") ||
      ("private" in pkg && typeof pkg.private !== "boolean") ||
      ("main" in pkg && typeof pkg.main !== "string") ||
      ("scripts" in pkg && pkg.scripts === null) ||
      ("description" in pkg && typeof pkg.description !== "string") ||
      ("author" in pkg && typeof pkg.author !== "string") ||
      ("keywords" in pkg && (!Array.isArray(pkg.keywords) || pkg.keywords.some(v => typeof v !== "string"))) ||
      Buffer.byteLength(raw) !== Number(metadata.get("package.json")?.split(":")[2]) || !sameJson(raw, pkg)) return false;
  if (!metadata.has(lockName)) return true;
  const lock = await readProjectFile(join(root, lockName), 4096);
  // Compare against a literal root-only npm v3 record. No resolution, entries,
  // links, integrity fields, install hooks, duplicate keys or stale metadata.
  return !!lock && Buffer.byteLength(lock) === Number(metadata.get(lockName)?.split(":")[2]) &&
    sameJson(lock, {name, version, lockfileVersion:3, requires:true, packages:{"":{name, version, license}}});
}

/** A small, conservative subset of the hosted classifier. This only predicts
 * admission. The host checks the entire archive and enforces isolation. */
export async function selfContained(root: string, metadata: ReadonlyMap<string, string>): Promise<boolean> {
  if (!metadata.has("package.json") || metadata.size > 256) return false;
  const paths = new Set<string>();
  const dirs = new Set<string>();
  let total = 0;
  for (const [file, mark] of metadata) {
    const parts = file.split("/");
    const key = file.toLowerCase();
    const size = Number(mark.split(":")[2]);
    if (file.length > 240 || parts.length > 12 || paths.has(key) || !Number.isSafeInteger(size) || size < 0 ||
        parts.some(p => !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}$/.test(p) ||
          (file !== lockName && /^(?:node_modules|npm-shrinkwrap\.json|package-lock\.json|.*\.lock)$/i.test(p)))) return false;
    total += size;
    if (total > 4 * 1024 * 1024) return false;
    paths.add(key);
    while (parts.length > 1) { parts.pop(); dirs.add(parts.join("/").toLowerCase()); }
  }
  if (paths.size + dirs.size > 512 || [...dirs].some(n => paths.has(n))) return false;
  try {
    const raw = await readProjectFile(join(root, "package.json"), 65536);
    if (!raw) return false;
    const pkg = JSON.parse(raw);
    if (!pkg || typeof pkg !== "object" || Array.isArray(pkg) ||
        ["workspaces", "bundleDependencies", "bundledDependencies"].some(k => k in pkg)) return false;
    for (const k of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      if (k in pkg && (!pkg[k] || typeof pkg[k] !== "object" || Array.isArray(pkg[k]) || Object.keys(pkg[k]).length)) return false;
    }
    const scripts = pkg.scripts ?? {};
    if (typeof scripts !== "object" || Array.isArray(scripts) ||
        Object.keys(scripts).some(k => k !== "start" && !(k === "test" && scripts.test === defaultTest))) return false;
    if ((metadata.has(lockName) || "test" in scripts) && !await emptyNpmProject(root, metadata, raw, pkg)) return false;
    const known = ["server.js", "index.js", "app.js"].filter(k => metadata.has(k));
    const entry = typeof scripts.start === "string" && scripts.start.startsWith("node ") ? scripts.start.slice(5) :
      "start" in scripts ? undefined : pkg.main ?? (known.length === 1 ? known[0] : undefined);
    if (typeof entry !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_./-]*\.[cm]?js$/.test(entry) || !metadata.has(entry) ||
        [...metadata.keys()].some(n => n !== entry &&
          !/^(?:public\/|static\/|assets\/)|\.(?:html?|css|svg|txt|json|png|jpg|gif|webp|ico|woff2?)$/i.test(n))) return false;
    const src = await readProjectFile(join(root, entry), 262144);
    if (!src || !src.includes("createServer") || !src.includes(".listen(") || !src.includes("process.env.PORT")) return false;
    const rest = src.replace(/\brequire\s*\(\s*(['"])(?:node:)?(?:http|url|path|crypto|buffer|events|util|querystring)\1\s*\)/g, "");
    return !/\b(?:require|module|exports|import|eval|Function|fetch|WebSocket|XMLHttpRequest|Deno|Bun|globalThis|global|connect|request|get|Agent|constructor|prototype|__proto__|npm_|process(?!\.env\.PORT\b))\b|\\(?:x|u)|\[['"]/.test(rest);
  } catch { return false; }
}

export type AdmissionOptions = {
  waitForCapacitySeconds?: number;
  signal?: AbortSignal;
};

export function validWait(seconds: number, guest = false): boolean {
  return Number.isInteger(seconds) && seconds >= 1 && seconds <= (guest ? 2700 : 900);
}

export type Admission = AdmissionOptions & { candidate: () => Promise<boolean>; offerWait?: () => Promise<boolean> };
export type CapacityDecision = Availability | "cancelled" | "timeout";

const clock = {
  now: () => performance.now(),
  async pause(ms: number, signal?: AbortSignal) { await sleep(ms, undefined, { signal }); },
  jitter: () => Math.floor(Math.random() * 1001),
};

// Keep normal cadence until the next check would exceed the original
// deadline. Spend only a remaining regular poll, never the isolated budget.
// Leave at least two seconds for a response. Avoid lining up final polls.
function lastPause(remaining: number, jitter: () => number): number | undefined {
  const end = Math.floor(remaining) - 2000;
  if (end < 4000) return;
  return end - Math.floor(jitter() * Math.min(3, (end - 4000) / 1000));
}

/** Bounded, cancellable, anonymous GETs only. No queue, claim, upload or
 * retry of a mutation. A fresh ordinary check must confirm the limited lane. */
export async function nodeAdmission(read: (signal?: AbortSignal) => Promise<unknown>,
  opts: Admission, timer = clock): Promise<CapacityDecision> {
  const { waitForCapacitySeconds: seconds, signal } = opts;
  if (seconds !== undefined && !validWait(seconds, true)) throw new Error("invalid capacity wait");
  const extended = seconds !== undefined && seconds > 900;
  const until = seconds === undefined ? Infinity : timer.now() + seconds * 1000;
  let confirmingRoom = false;
  let eligible: boolean | undefined;
  let checking = false;
  let polls = 0;
  let confirmations = 0;
  let finalRead = false;
  let staggered = false;
  let followed = false;
  const short = seconds !== undefined && seconds >= 10 && seconds <= 120;
  const started = timer.now();
  const maxReads = seconds !== undefined && seconds > 300 ? 62 : 32;
  for (;;) {
    if (signal?.aborted) return "cancelled";
    const left = until - timer.now();
    if (left <= 0 || polls >= maxReads) return "timeout";
    const limit = seconds === undefined ? undefined : AbortSignal.timeout(Math.ceil(left));
    const gate = limit && signal ? AbortSignal.any([signal, limit]) : limit ?? signal;
    let state: Availability;
    try {
      polls++;
      state = checkedAvailability(await read(gate));
    } catch (e) {
      if (signal?.aborted) return "cancelled";
      if (limit?.aborted || timer.now() >= until) return "timeout";
      throw e;
    }
    if (signal?.aborted) return "cancelled";
    if (timer.now() >= until) return "timeout";
    if (!state.anonymous) return state;
    if (state.dynamic === "open") {
      if (!extended || confirmingRoom) return state;
      // A brief opening may vanish during installation. A long first-preview
      // wait requires a second ordinary observation. Never mix the two lanes.
      confirmingRoom = true;
      checking = false;
    } else {
      confirmingRoom = false;
      if (state.dynamic !== "busy" && state.dynamic !== "full") return state;
    }
    if (!confirmingRoom && state.isolatedNode === "open" && (checking || confirmations < 2) && (eligible ??= await opts.candidate())) {
      if (signal?.aborted) return "cancelled";
      if (timer.now() >= until) return "timeout";
      if (checking) return { ...state, dynamic: "open" };
      // Reserve the rest of the reads for ordinary capacity when the offer
      // repeatedly disappears. An unconfirmed alternate never permits upload.
      confirmations++;
      checking = true;
      // Concurrent clients can see the same offer. With explicit time to
      // wait, spread only the second read. No project data has been sent.
      const remaining = until - timer.now();
      const spread = short && remaining >= 6000
        ? Math.floor(timer.jitter() * (confirmations === 1 ? 1.5 : 3.5)) : 0;
      staggered = spread > 0;
      if (staggered) {
        try { await timer.pause(spread, signal); }
        catch (e) { if (signal?.aborted) return "cancelled"; throw e; }
      }
      continue;
    }
    const recheck: boolean = checking && staggered && !followed && confirmations === 1
      && (state.dynamic === "busy" || state.dynamic === "full") && until - timer.now() >= 4000;
    if (recheck) followed = true;
    checking = false;
    if (seconds === undefined) return state;
    // Space checks further apart for the extended budget. The two
    // observations cost two reads and confer no reservation.
    const cadence = timer.now() - started >= 300000 ? 20000 : 10000;
    const sustained = seconds > 2100 && cadence === 20000 ? 55000 : cadence * 2;
    let ms = recheck ? 1400 + 2 * timer.jitter()
      : (confirmingRoom ? 20000 : extended ? sustained : cadence) + timer.jitter();
    const remaining = until - timer.now();
    if (remaining <= ms) {
      // Preserve the extended two-snapshot rule. At most 30/60 normal reads.
      if (extended || finalRead || polls - confirmations >= maxReads - 2) return "timeout";
      const last = lastPause(remaining, () => timer.jitter());
      if (last === undefined) return "timeout";
      finalRead = true;
      ms = last;
    }
    try { await timer.pause(ms, signal); }
    catch (e) { if (signal?.aborted) return "cancelled"; throw e; }
  }
}

/** Prefer the authenticated route with the target's own slot and placement.
 * A specific older hosted response can only add a conservative delay to
 * the ordinary exact write. A general snapshot never authorizes a change. */
export async function revisionAdmission(read: (signal: AbortSignal) => Promise<unknown>,
  seconds: number | undefined, signal?: AbortSignal, timer = clock,
  older?: (signal: AbortSignal) => Promise<unknown>):
  Promise<"open" | "full" | "busy" | "cancelled" | "timeout" | "disabled" | "unavailable" | "unknown"> {
  if (seconds !== undefined && !validWait(seconds)) throw new Error("invalid capacity wait");
  // Without an explicit budget do a single check. Allow for the older
  // service's two 6 s HTTP reads, never a delayed poll or a repeated write.
  const started = timer.now(), until = started + (seconds ?? 12) * 1000;
  let compatible = false;
  let finalRead = false;
  for (let reads = 0; reads < 60; reads++) {
    if (signal?.aborted) return "cancelled";
    const left = until - timer.now();
    if (left <= 0) return "timeout";
    const limit = AbortSignal.timeout(Math.ceil(left));
    let state: unknown;
    const gate = signal ? AbortSignal.any([signal, limit]) : limit;
    try {
      if (compatible && older) {
        const status = checkedAvailability(await older(gate));
        // Ignore separate preview placements. Only ordinary room can end
        // the delay. The exact owner and code guards remain mandatory.
        if (status.supportsExactUpdate) state = status.dynamic;
      } else {
        state = await read(gate);
      }
    } catch { state = undefined; }
    if (signal?.aborted) return "cancelled";
    if (limit.aborted || timer.now() >= until) return "timeout";
    if (!reads && older && state === "hosted-legacy") {
      compatible = true;
      continue;
    }
    if (state === "open" || state === "disabled" || state === "unavailable") return state;
    if (state !== "busy" && state !== "full") return "unknown";
    if (seconds === undefined) return state;
    if (reads === 59) return "timeout";
    let ms = (timer.now() - started >= 300000 ? 20000 : 10000) + timer.jitter();
    const remaining = until - timer.now();
    if (remaining <= ms) {
      if (finalRead) return "timeout";
      const last = lastPause(remaining, () => timer.jitter());
      if (last === undefined) return "timeout";
      finalRead = true;
      ms = last;
    }
    try { await timer.pause(ms, signal); }
    catch { return signal?.aborted ? "cancelled" : "unknown"; }
  }
  return "timeout";
}
