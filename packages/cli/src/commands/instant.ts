import { spawn } from "node:child_process";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { basename, join, posix, resolve, sep } from "node:path";
import { activeUpdateHint, checkedAvailability, startupIssue, type Availability, type InstantDeployResult, type PreviewCapacity, type RunAdapter } from "@openpouch/adapter-run";
import {
  appendDeployment,
  resumeCli,
  verificationCommand,
  defaultPolicy,
  readEvidence,
  inspectProjectFile,
  readProjectFile,
  EVIDENCE_FILENAME,
  DEPLOYMENT_MD_FILENAME,
  evaluateAction,
  healthcheckSchema,
  MANIFEST_FILENAME,
  POLICY_FILENAME,
  type Manifest,
} from "@openpouch/core";
import {
  ANONYMOUS_KEY,
  EXIT,
  VERSION,
  errorResult,
  isProviderApiError,
  validRevision,
  loadManifest,
  loadPolicy,
  makeAdapter,
  resolveProviderApiKey,
  runApiBase,
  runKeyPath,
  summarized,
  writeJsonFile,
  type CliContext,
  type CommandResult,
  type HealthProbeResult,
} from "../shared.js";
import { nodeAdmission, revisionAdmission, selfContained, validWait, type Admission, type AdmissionOptions } from "../capacity.js";
import { detectProject } from "../detect.js";
import { dataDurabilityNote, HTTP_502_NEXT_STEP, NO_STATUS_NEXT_STEP, humanList, instantDeploySummary, sanitizeLogMessage, tellYourUser } from "../summary.js";
import { hasProjectClaim, matchesPreview, prepareClaimStorage, projectClaimStamp } from "../claims.js";

const DEFAULT_INSTANT_SMOKE_BUDGET_MS = 15_000;
const INSTANT_SMOKE_POLL_MS = 1_500;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Default post-deploy health probe: one GET of the EXACT url given (the `/`
 *  gate passes the base url; the --health-path check passes url+path). */
async function defaultProbe(url: string): Promise<HealthProbeResult> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: "manual" });
    return { healthy: response.status === 200, status: response.status, detail: `received ${response.status}` };
  } catch (e) {
    return { healthy: false, detail: `request failed: ${(e as Error).message}` };
  }
}

/** Read the post-deploy smoke budget (ms) from env; 0 disables the check. */
function instantSmokeBudgetMs(env: Record<string, string | undefined>): number {
  const raw = env["OPENPOUCH_INSTANT_SMOKE_TIMEOUT_MS"];
  if (raw !== undefined) {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return DEFAULT_INSTANT_SMOKE_BUDGET_MS;
}

/**
 * Poll GET / until it returns 200 or the budget elapses. A dynamic container can
 * briefly 502/404 right after the runtime reports "live", so we retry; a route
 * that never comes up (e.g. an unbuilt frontend served by an Express server)
 * stays non-200 and surfaces as degraded.
 */
async function probeInstantHealth(
  probe: (url: string) => Promise<HealthProbeResult>,
  url: string,
  budgetMs: number,
): Promise<{ checked: boolean } & Partial<HealthProbeResult>> {
  if (budgetMs <= 0) return { checked: false };
  const deadline = Date.now() + budgetMs;
  let last = await probe(url);
  while (!last.healthy && Date.now() < deadline) {
    await sleep(Math.min(INSTANT_SMOKE_POLL_MS, Math.max(0, deadline - Date.now())));
    last = await probe(url);
  }
  return { checked: true, ...last };
}

// Build an explicit list of regular files. Patterns passed to tar differ
// between platforms and can misinterpret brackets in real framework paths.
const LOCAL_ONLY = new Set([
  "node_modules", ".git", ".svn", ".hg", ".git-credentials", ".gitconfig", ".gitignore",
  ".npmrc", ".yarnrc", ".yarnrc.yml", ".netrc", "_netrc", ".pypirc", ".ssh", ".aws", ".gnupg",
  ".kube", ".docker", ".openpouch", ".vercel", ".turbo", ".ds_store",
  "agents.md", "claude.md", "gemini.md", "soul.md", ".agents", ".agent", ".claude", ".codex",
  ".cursor", ".cursorrules", ".mcp.json", "mcp.json", ".vscode", ".idea", ".github", ".windsurf",
  ".clawhub", ".gemini", ".hermes", ".openclaw", ".opencode", ".pi", ".skill-lock.json", "skills-lock.json",
  "deploy.manifest.json", "deploy.policy.json", "deploy.evidence.json", "deployment.md",
]);
const ROOT_OUTPUT = new Set(["dist", "build", ".next", "coverage"]);

function isDotenvName(name: string): boolean {
  return name === ".env" || name.startsWith(".env.");
}

// Treat the documented public skill endpoint separately from installed instructions.
function localContext(entries: string[], path: string): "workspace" | "skill" | undefined {
  const names = new Set(entries.map(n => n.toLowerCase()));
  if (names.has("soul.md") || names.has("memory.md") ||
      ((names.has("user.md") || names.has("identity.md")) &&
       (names.has("memory") || names.has("agents.md") || names.has(".openclaw") ||
        (names.has("user.md") && names.has("identity.md"))))) return "workspace";
  if (names.has("skill.md") && !/^\.well-known\/skills\/[a-z0-9][a-z0-9-]*$/.test(path)) return "skill";
}

function privateBackup(name: string): boolean {
  return name.endsWith("-data.tgz") || name.startsWith(".openpouch-backup-");
}

async function selectUpload(root: string, envFile?: string) {
  // A user can select the storage directory itself, bypassing normal exclusions.
  const parts = (await realpath(root)).toLowerCase().split(sep);
  if (parts.some(privateBackup) || parts.some((p, i) => p === ".openpouch" && parts[i + 1] === "backups")) {
    throw new Error("private backup directory");
  }
  const members: string[] = [];
  const metadata = new Map<string, string>();
  const dotenv: string[] = [];
  const exclude = envFile ? await lstat(envFile) : undefined;
  if (exclude && (!exclude.isFile() || exclude.nlink !== 1)) throw new Error("unsafe env file");
  if (!(await lstat(root)).isDirectory() || LOCAL_ONLY.has(basename(root).toLowerCase())) {
    throw new Error("unsafe upload directory");
  }
  async function walk(relative: string): Promise<void> {
    const entries = await readdir(join(root, relative), { withFileTypes: true });
    const kind = localContext(entries.map(e => e.name), relative);
    if (kind === "workspace") throw new Error("private agent workspace");
    if (kind === "skill") {
      // Ignore the entire installed bundle, including references and executable scripts.
      if (/(^|\/)skills\/[^/]+$/i.test(relative)) return;
      throw new Error("unreviewed agent instructions");
    }
    for (const entry of entries) {
      const file = relative ? `${relative}/${entry.name}` : entry.name;
      const name = entry.name.toLowerCase();
      if (privateBackup(name)) throw new Error("private data backup");
      if (isDotenvName(name)) { dotenv.push(`./${file}`); continue; }
      if (LOCAL_ONLY.has(name) || (!relative && ROOT_OUTPUT.has(name)) || /^\.write-[a-f0-9]{32}$/.test(name)) continue;
      if (/[\u0000-\u001f\\\ufffd]/u.test(entry.name)) throw new Error("ambiguous path");
      const st = await lstat(join(root, file));
      if (st.isDirectory()) { await walk(file); continue; }
      if (!st.isFile() || st.nlink !== 1) throw new Error("expected an unlinked regular file");
      if (exclude && st.dev === exclude.dev && st.ino === exclude.ino) continue;
      metadata.set(file, [st.dev, st.ino, st.size, st.mode, st.mtimeMs, st.ctimeMs].join(":"));
      members.push(`./${file}`);
    }
  }
  await walk("");
  return { members, dotenv, metadata };
}

/** Retain the independent nested-dotenv regression check for both tar implementations. */
export async function collectDotenvExcludes(root: string): Promise<string[]> {
  return (await selectUpload(root)).dotenv;
}

/** Pass the list on stdin, not the command line. Never recurse, even if a
 * selected path changes type. Keep platform metadata out of the bundle. */
function buildTarball(cwd: string, members: readonly string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const tar = spawn("tar", ["-czf", "-", "--no-recursion", "--null", "-T", "-"], {
      cwd, stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, TAR_OPTIONS: "", COPYFILE_DISABLE: "1", COPY_EXTENDED_ATTRIBUTES_DISABLE: "1" },
    });
    const chunks: Buffer[] = [];
    tar.stdout.on("data", (c: Buffer) => chunks.push(c));
    tar.stderr.resume();
    tar.on("error", reject);
    tar.stdin.on("error", reject);
    tar.on("close", code => {
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error("tar did not finish"));
    });
    tar.stdin.end(members.join("\0") + "\0");
  });
}

/** Run `git <args>` in `cwd`, resolving stdout (trimmed) or undefined on any failure. */
function git(cwd: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    const p = spawn("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    p.stdout.on("data", (c: Buffer) => (out += String(c)));
    p.on("error", () => resolve(undefined)); // git not installed
    p.on("close", (code) => resolve(code === 0 ? out.trim() : undefined));
  });
}

/**
 * The git commit that honestly describes what we're deploying — or undefined.
 *
 * A bare `git rev-parse HEAD` returns the *nearest ancestor repo's* HEAD even
 * when `cwd` is an UNTRACKED subfolder of that repo. OpenClaw (2026-06-29) hit
 * exactly this: a throwaway test app sitting untracked inside a workspace repo
 * got the workspace's commit written into DEPLOYMENT.md — false audit assurance
 * (the commit has nothing to do with the deployed files). So we only trust HEAD
 * when `cwd` actually contains at least one *tracked* file. An untracked tree
 * returns undefined → DEPLOYMENT.md shows "—", which is the honest answer.
 *
 * A genuinely tracked project still records its commit even without a remote
 * (Hermes P2). Best effort throughout — missing git / non-repo → undefined.
 */
async function gitCommitForDeploy(cwd: string): Promise<string | undefined> {
  const sha = await git(cwd, ["rev-parse", "HEAD"]);
  if (sha === undefined || !/^[0-9a-f]{40}$/.test(sha)) return undefined;
  // HEAD exists — but is THIS directory part of the repo, or an untracked
  // subfolder of an ancestor repo? Require ≥1 tracked file under cwd.
  const tracked = await git(cwd, ["ls-files", "--", "."]);
  return tracked !== undefined && tracked.length > 0 ? sha : undefined;
}

type PreviewLane = "static" | "build" | "dynamic";
type StopReason = Exclude<PreviewCapacity, "open"> | "account-required" | "different-kind" | "previous-link" | "exact-required" | "unknown" | "check-owner" | "files-changed" | "cancelled" | "timeout";

/** Match the Linux host's classification order using only members selected
 * for the tarball. Never run npm or probe paths from package.json. */
async function predictLane(dir: string, members: readonly string[]): Promise<PreviewLane> {
  const has = (name: string) => members.includes("./" + name);
  if (!has("package.json")) return "static";
  const raw = await readProjectFile(join(dir, "package.json"));
  if (raw === undefined) throw new Error();
  const pkg = JSON.parse(raw) as { scripts?: Record<string, unknown>; main?: unknown };
  if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) throw new Error();
  const present = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
  if (present(pkg.scripts?.["start"])) return "dynamic";
  if (present(pkg.main)) {
    const entry = posix.normalize(pkg.main.trim());
    if (!posix.isAbsolute(entry) && entry !== ".." && !entry.startsWith("../") && has(entry)) return "dynamic";
  }
  if (["server.js","app.js","index.js","main.js","server.mjs","index.mjs","app.mjs"].some(has)) return "dynamic";
  return present(pkg.scripts?.["build"]) ? "build" : "static";
}

// undefined means there is no prior OpenPouch preview. An incomplete
// handoff (null) cannot be treated as permission to create a different URL.
type PriorPreview = { id: string; url: string; revision: string } | null | undefined;

function beforeUpload(lane: PreviewLane, reason: StopReason, canWait = false): CommandResult {
  const label = { static: "static sites", build: "static builds", dynamic: "Node.js apps" }[lane];
  const message = {
    full: "There is currently no room for new " + label + ".",
    disabled: "This host has disabled new " + label + ".",
    unavailable: "This host cannot accept new " + label + " right now.",
    busy: "This host is busy. Check again later.",
    unknown: "The host could not confirm capacity for new " + label + ".",
    "account-required": "This host requires an account for a new preview.",
    "files-changed": "The selected files or project settings changed or became unreadable during the capacity check.",
    cancelled: "The capacity check was cancelled.",
    timeout: "No opening was confirmed within the requested wait budget.",
    "different-kind": "The selected folder would change the type of the existing app.",
    "previous-link": "This project has an earlier OpenPouch preview. A plain deploy would create another URL. A name alone could replace the wrong version.",
    "exact-required": "Updating by name could remove an existing idle exemption.",
    "check-owner": "I could not confirm an existing app with this name on the account."
  }[reason];
  // This is a local capability, never advice copied from a response body.
  const optional = canWait && lane === "dynamic" && (reason === "busy" || reason === "full");
  const review = "On the original account, use openpouch list --json or openpouch_list. Match the entire URL, project and live revision. Require supportsExactUpdate. " +
    "For an authorized update keep the original settings and use --app NAME --update-only SLUG or openpouch_update with app and slug. " +
    "Only if local revision evidence is missing, review the live source with its owner first and supply --if-revision or ifRevision. " +
    "Keep history. Stop on conflict or active or unknown game sessions. Back up files first.";
  const keep = optional ? "With permission for this new preview, keep the same folder and options. A single deploy can check capacity first with --wait-for-capacity 120 or MCP waitForCapacitySeconds=120 (1 to 2700 seconds). For sustained pressure, only with approval and a long enough tool timeout, use up to 2700 seconds. Above 900, confirm ordinary capacity twice. No place is reserved. Never repeat an uncertain upload." :
    reason === "files-changed" ? "Wait for local changes to finish and review the folder again." :
    reason === "previous-link" ? "An empty list while signed out does not rule out a saved app. If saved to an account, restore that access locally. Never share keys. " +
      review + " The 7-day extension alone does not save to an account or allow updates. For a separate new URL, get approval and use a separate reviewed project folder." :
    reason === "exact-required" ? review + " Explicitly require always-on if the app must stay awake." :
    reason === "different-kind" ? "Check the original project and folder. Keep --app and --update-only." :
    reason === "check-owner" || reason === "account-required" ? "Check the owning account and the intended address before trying again." :
    "Check openpouch availability later. For an existing link, verify ownership and use --update-only.";
  const fix = (reason === "cancelled" ? "Keep the original project unchanged." : keep) + (lane === "dynamic" ? " Keep the backend with the app." : "");
  const category = reason === "account-required" ? "auth" : reason === "different-kind" || reason === "files-changed" ? "usage" : "provider";
  return summarized(category === "auth" ? EXIT.AUTH : category === "usage" ? EXIT.USAGE : EXIT.PROVIDER,
    { ok: false, error: { category, message, fix, preflight: { lane, reason, uploaded: false,
      ...(optional ? { wait: { minSeconds: 1, maxSeconds: 2700 } } : {}) } } },
    message + " No project files were uploaded. " + fix, ["openpouch deploy"]);
}

/** Only an ordinary creation or name-based deployment uses this snapshot.
 * An update at a specific URL has its own independent account/revision guard. */
async function checkNewPreview(ctx: CliContext, adapter: Partial<RunAdapter>, lane: PreviewLane,
  authenticated: boolean, app: string | undefined, admission?: Admission, requiresIdle = false, previous?: PriorPreview): Promise<CommandResult | undefined> {
  let state: Availability;
  try {
    const reader = makeAdapter(ctx, "openpouch-run", ANONYMOUS_KEY) as RunAdapter;
    const verdict = admission ? await nodeAdmission(signal => reader.availability(signal), admission)
      : checkedAvailability(await reader.availability());
    if (typeof verdict === "string") return beforeUpload(lane, verdict);
    state = verdict;
  } catch {
    return beforeUpload(lane, "unknown");
  }
  if (!authenticated && !state.anonymous) return beforeUpload(lane, "account-required");
  const capacity = state[lane];
  if (capacity === "open" && (!app || !authenticated)) return;
  if ((capacity === "full" || capacity === "open") && app && authenticated) {
    // Older servers omit idle metadata and can drop a reservation when
    // replacing by name. Check the owner even when new capacity is open.
    try {
      if (!adapter.listDeployments) return beforeUpload(lane, "check-owner");
      const owned = await adapter.listDeployments();
      const matches = owned.filter(item => item.app === app);
      const item = matches[0];
      if (previous !== undefined && (!previous || !item || item.id !== previous.id || item.slug !== previous.id ||
          item.url !== previous.url || item.revision !== previous.revision || item.supportsExactUpdate !== true)) {
        return beforeUpload(lane, "previous-link");
      }
      if (!item && capacity === "open") return;
      if (matches.length > 1) return beforeUpload(lane, "check-owner");
      if (item) {
        if (item.status !== "live" || !(Date.parse(item.expiresAt) > Date.now()) ||
            typeof item.slug !== "string" || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(item.slug) ||
            item.id !== item.slug || typeof item.url !== "string" || !item.url.startsWith("https://" + item.slug + ".") ||
            new URL(item.url).origin !== item.url || owned.some(other => other !== item &&
              (other.id === item.id || other.slug === item.slug || other.url === item.url))) {
          return beforeUpload(lane, "check-owner");
        }
        if (item.kind !== (lane === "dynamic" ? "dynamic" : "static")) return beforeUpload(lane, "different-kind");
        if (item.kind === "dynamic" && !requiresIdle && item.alwaysOn !== false) {
          return beforeUpload(lane, "exact-required");
        }
        return;
      }
    } catch {
      return beforeUpload(lane, "check-owner");
    }
  }
  if (capacity === "open") return beforeUpload(lane, "check-owner");
  return beforeUpload(lane, capacity, !!admission && admission.waitForCapacitySeconds === undefined &&
    (capacity === "busy" || capacity === "full") && !!admission.offerWait && await admission.offerWait() &&
    !admission.signal?.aborted);
}

// Extended admission is only for a new anonymous project. Check directory
// entries without following links or opening identity or account material.
async function blankGuest(ctx: CliContext, root: string, preparing = false): Promise<boolean> {
  if (!/^https:\/\/openpouch\.sh\/?$/.test(runApiBase(ctx.env)) || ctx.env["OPENPOUCH_API_KEY"]?.trim()) return false;
  const absent = async (path: string) => {
    try { await lstat(path); return false; }
    catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT"; }
  };
  if (!await absent(runKeyPath(ctx.env))) return false;
  for (const dir of new Set([resolve(ctx.cwd), root])) {
    for (const name of [MANIFEST_FILENAME, POLICY_FILENAME, EVIDENCE_FILENAME, DEPLOYMENT_MD_FILENAME]) {
      if (!await absent(join(dir, name))) return false;
    }
    if (!preparing || dir !== resolve(ctx.cwd)) {
      if (!await absent(join(dir, ".openpouch"))) return false;
    } else {
      try { if (await hasProjectClaim(dir)) return false; } catch { return false; }
    }
  }
  return true;
}

async function projectHint(cwd: string): Promise<string> {
  try {
    const pkg = JSON.parse((await readProjectFile(join(cwd, "package.json"))) ?? "{}") as { name?: string };
    if (pkg.name) return pkg.name.replace(/^@[^/]+\//, "");
  } catch {
    // no package.json — fall back to the directory name
  }
  return basename(cwd) || "joey";
}

/**
 * Heuristic for the detect-and-surface guard: does `dir` look like an UNBUILT
 * frontend source tree (deploying it as-is serves a dead page)? Signals: an
 * index.html that references a source module (Vite/CRA dev entry), or no
 * index.html but a build script + a src/ dir. Also reports build-output dirs
 * (`dist`/`build`/`out`) sitting alongside, to suggest the right target.
 */
async function unbuiltFrontendHint(dir: string, lane: PreviewLane): Promise<{ buildDirs: string[]; isUnbuilt: boolean }> {
  const buildDirs: string[] = [];
  for (const c of ["dist", "build", "out"]) {
    try {
      if ((await stat(join(dir, c))).isDirectory()) buildDirs.push(c);
    } catch {
      // not present
    }
  }
  if (lane === "dynamic") return { buildDirs, isUnbuilt: false };

  let html: string | undefined;
  try {
    html = await readProjectFile(join(dir, "index.html"));
  } catch {
    html = undefined;
  }
  // Signal A: a dev index.html pointing at source modules (e.g. <script src="/src/main.jsx">).
  const devEntry = html !== undefined && (/src=["']\/?src\//.test(html) || /\.(jsx|tsx|ts|vue|svelte)["']/.test(html));
  // Signal B: no index.html at all, but a build script + a src/ directory (unbuilt SPA).
  let noEntrySpa = false;
  if (html === undefined && lane === "build") {
    try {
      noEntrySpa = (await stat(join(dir, "src"))).isDirectory();
    } catch {
      noEntrySpa = false;
    }
  }
  return { buildDirs, isUnbuilt: devEntry || noEntrySpa };
}

/**
 * `openpouch deploy` — the instant lane (D11): zero-config anonymous ephemeral
 * preview on openpouch's own infra. No account, no provider key, no manifest
 * required. The agent deploys (preview-class, autonomous); the human claims via
 * the returned link. Writes the deployment truth back into the repo like any
 * other openpouch deploy.
 */
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_ENV_VARS = 50;
const MAX_ENV_BYTES = 4096;

/** Parse a dotenv `KEY=value` line — ignores blanks + `#` comments, strips one
 *  layer of surrounding quotes. Returns `[key, value]` or null. */
function parseDotenvLine(line: string): [string, string] | null {
  const t = line.trim();
  if (t === "" || t.startsWith("#")) return null;
  const eq = t.indexOf("=");
  if (eq <= 0) throw new Error("invalid dotenv assignment");
  let val = t.slice(eq + 1).trim();
  if (val.length >= 2 && ((val[0] === '"' && val.at(-1) === '"') || (val[0] === "'" && val.at(-1) === "'"))) {
    val = val.slice(1, -1);
  }
  return [t.slice(0, eq).trim(), val];
}

/**
 * Collect the deployed app's env vars from `--env-file` (dotenv) then `--var K=V`
 * (which override the file). Validates key syntax and a small size cap (DoS guard).
 * Returns the map or an error result. The VALUES are secrets (D7): error messages
 * here name only keys (never values), and the caller keeps values out of
 * output/logs/evidence.
 */
async function collectEnv(
  cwd: string,
  opts: { envFile?: string; vars?: string[] },
): Promise<{ env: Record<string, string> } | { error: CommandResult }> {
  const env: Record<string, string> = Object.create(null);
  if (opts.envFile !== undefined) {
    let text: string;
    try {
      const raw = await readProjectFile(resolve(cwd, opts.envFile), 1024 * 1024);
      if (raw === undefined) throw new Error();
      text = raw;
    } catch {
      return { error: errorResult(EXIT.USAGE, "usage", `env file not found: ${opts.envFile}`, "Pass an existing dotenv file, e.g. `--env-file .env`.") };
    }
    try { for (const line of text.split("\n")) {
      const kv = parseDotenvLine(line);
      if (kv) env[kv[0]] = kv[1];
    } } catch { return { error: errorResult(EXIT.USAGE, "usage", "invalid dotenv assignment", "Use one KEY=value assignment per line; blank lines and full-line comments are allowed.") }; }
  }
  for (const v of opts.vars ?? []) {
    const eq = v.indexOf("=");
    if (eq <= 0) {
      // Show only the key part (before `=`) — never the value (it may be a secret).
      return { error: errorResult(EXIT.USAGE, "usage", "invalid --var (expected KEY=value)", "Use `--var KEY=value` (the value may be empty).", "openpouch deploy --var KEY=value") };
    }
    env[v.slice(0, eq)] = v.slice(eq + 1);
  }
  const keys = Object.keys(env);
  for (const k of keys) {
    if ((env[k] ?? "").includes("\0")) return { error: errorResult(EXIT.USAGE, "usage", "env var contains a NUL character", "Use text configuration without NUL bytes.") };
    if (!ENV_KEY_RE.test(k)) {
      return { error: errorResult(EXIT.USAGE, "usage", "invalid env var name", "Env var names must be letters/digits/underscore and not start with a digit ([A-Za-z_][A-Za-z0-9_]*).") };
    }
    // PORT/HOME are set by the platform and the runtime DROPS any user value for
    // them (packages/run engine). Accepting them silently would report them as
    // "set" while the app never sees them — reject up front so the agent isn't
    // misled (R9). The app must listen on the injected PORT.
    if (k === "PORT" || k === "HOME" || k === "__proto__") {
      return {
        error: errorResult(
          EXIT.USAGE,
          "usage",
          `reserved env var name: ${k}`,
          "PORT and HOME are set by the platform and can't be overridden — the app must listen on the injected PORT. Remove it from --var/--env-file.",
        ),
      };
    }
  }
  if (keys.length > MAX_ENV_VARS) {
    return { error: errorResult(EXIT.USAGE, "usage", `too many env vars (${keys.length}); the limit is ${MAX_ENV_VARS}`, "Reduce the number of variables.") };
  }
  const bytes = keys.reduce((n, k) => n + Buffer.byteLength(k) + Buffer.byteLength(env[k] ?? "") + 2, 0);
  if (bytes > MAX_ENV_BYTES) {
    return { error: errorResult(EXIT.USAGE, "usage", `env vars too large (${bytes} bytes; the limit is ${MAX_ENV_BYTES})`, "Env vars are for config/secrets, not data — keep them small.") };
  }
  return { env };
}

// Bind the reviewed local handoff and deployment settings across an optional
// wait. No file contents or account credentials are serialized here.
interface UpdateStamp { files: string; claim: string }
async function updateFiles(cwd: string, dir: string): Promise<UpdateStamp> {
  const values: string[] = [];
  for (const root of new Set([resolve(cwd), resolve(dir)])) {
    const dirStat = await lstat(root);
    if (!dirStat.isDirectory()) throw new Error();
    values.push([dirStat.dev, dirStat.ino].join(":"));
    for (const file of [MANIFEST_FILENAME, POLICY_FILENAME, EVIDENCE_FILENAME, DEPLOYMENT_MD_FILENAME]) {
      const st = await inspectProjectFile(join(root, file));
      values.push(st ? [st.dev, st.ino, st.size, st.mode, st.mtimeMs, st.ctimeMs].join(":") : "-");
    }
    if (root !== resolve(cwd)) values.push(await projectClaimStamp(root));
  }
  return { files: JSON.stringify(values), claim: await projectClaimStamp(cwd) };
}

function updateStopped(reason: "busy" | "full" | "cancelled" | "timeout" | "disabled" | "unavailable" | "unknown" | "files-changed" | "check-owner"): CommandResult {
  const canWait = reason === "full" || reason === "busy";
  const hint = (canWait ?
    "Never retry automatically. Stop if sessions are active or unknown. Only with permission to wait, use the same exact update with --wait-for-capacity 900 or MCP waitForCapacitySeconds=900 (1 to 900 seconds). No place is reserved. " :
    reason === "files-changed" ? "Review the folder and move private backups outside every upload. " : "") +
    "Keep the original address, --app, --update-only and reviewed revision. Check the owning account and the local handoff. Never switch to a new deployment or change only the revision.";
  const message = {
    busy: "The host or this app is busy. The current version stays in place.",
    full: "There is no room for this update right now. The current version stays in place.",
    timeout: "The update check ran out of time.",
    cancelled: "The update check was cancelled.",
    disabled: "This host has disabled dynamic updates.",
    unavailable: "The host cannot currently confirm a safe update.",
    unknown: "The exact update could not be confirmed.",
    "files-changed": "The project or its settings changed during the update check.",
    "check-owner": "The account, target or reviewed revision could not be confirmed.",
  }[reason];
  const local = reason === "files-changed";
  return summarized(local ? EXIT.USAGE : EXIT.PROVIDER,
    { ok: false, error: { category: local ? "usage" : "provider", message, fix: hint,
      preflight: { lane: "dynamic", reason, uploaded: false,
        ...(canWait ? { wait: { minSeconds: 1, maxSeconds: 900 } } : {}) } } },
    message + " No files were uploaded. " + hint, ["openpouch deploy"]);
}

// Only a deployment refusal from the shared service can identify these
// limits. A full host, a rate limit and an unauthenticated request need
// different recovery steps. Keep the text local and do not send anything.
function planRefusal(
  status: number | undefined, message: string, opts?: { alwaysOn?: boolean; volume?: boolean },
): string | undefined {
  if (status === 403) {
    if (opts?.alwaysOn && message === "openpouch-run 403: always-on is not part of the free tier")
      return "This plan does not keep an idle app awake.";
    if (opts?.alwaysOn && /^openpouch-run 403: you already run \d+ always-on app\(s\); the (?:free|starter|pro) tier allows \d+$/.test(message))
      return "This account has reached its limit for apps that stay awake.";
    if (opts?.volume && message === "openpouch-run 403: persistent /data volumes are not part of the free tier")
      return "This plan does not include persistent storage at /data.";
  }
  if (status === 429) {
    if (/^openpouch-run 429: you already run \d+ dynamic app\(s\); the (?:free|starter|pro) tier allows \d+$/.test(message))
      return "This account has reached its dynamic app limit. Sleeping apps still count.";
    if (/^openpouch-run 429: you already have \d+ live deployment\(s\); the (?:free|starter|pro) tier allows \d+$/.test(message))
      return "This account has reached its live app limit.";
  }
}

// Keep the receipt distinct from billing, health and identity. Newer hosts
// can confirm the idle behavior, older ones may supply only an end marker.
function idleReceipt(
  result: InstantDeployResult, requested: boolean, previous: boolean | undefined, exact: boolean,
  authenticated: boolean, app: string | undefined, node: boolean,
): { fields: { alwaysOn?: boolean; alwaysOnEnded?: true; idleSettingUnverified?: true }; note: string } {
  const absent = { fields: {}, note: "" };
  const unknown = {
    fields: { idleSettingUnverified: true as const },
    note: " The idle setting is unconfirmed. Check the original account and link privately. Do not redeploy to check.",
  };
  if (!authenticated || result.ownership !== "account") return absent;
  const relevant = requested || previous === true;
  if (!node || result.kind !== "dynamic" || result.status !== "live" || result.app !== app ||
      !validRevision(result.revision) || typeof result.slug !== "string" ||
      !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(result.slug) || result.id !== result.slug ||
      result.claimUrl !== undefined || result.claimToken !== undefined || typeof result.url !== "string" ||
      !result.url.startsWith(`https://${result.slug}.`)) return relevant ? unknown : absent;
  try {
    if (new URL(result.url).origin !== result.url) return relevant ? unknown : absent;
  } catch { return relevant ? unknown : absent; }

  const { alwaysOn, alwaysOnEnded } = result;
  if (alwaysOn !== undefined && typeof alwaysOn !== "boolean") return unknown;
  if (alwaysOnEnded !== undefined) {
    if (alwaysOnEnded !== true || !exact || !result.updated || requested ||
        previous === false || alwaysOn === true) return unknown;
    return {
      fields: { alwaysOnEnded: true, ...(alwaysOn === false ? { alwaysOn: false } : {}) },
      note: " Always-on ended. This revision can sleep when idle and wake on a visit.",
    };
  }
  if (alwaysOn === true) return { fields: { alwaysOn }, note: " This revision will stay awake when idle." };
  if (relevant) return unknown;
  if (alwaysOn === false) return { fields: { alwaysOn }, note: " This revision can sleep when idle and wake on a visit." };
  return absent;
}

export async function instantCommand(
  ctx: CliContext,
  dir?: string,
  envOpts?: AdmissionOptions & { envFile?: string; vars?: string[]; redactSecrets?: boolean; healthPath?: string; volume?: boolean; alwaysOn?: boolean; app?: string; updateOnly?: string; ifRevision?: string },
): Promise<CommandResult> {
  // L12 `--app <name>`: a named app keeps ONE stable URL across redeploys —
  // the first deploy mints it, every later one updates behind it. Validate the
  // name up front (DNS-label-like, mirrors the server rule).
  const appName = envOpts?.app;
  const target = envOpts?.updateOnly;
  const reviewed = envOpts?.ifRevision;
  const seconds = envOpts?.waitForCapacitySeconds;
  const guestWait = seconds !== undefined && target === undefined;
  const exactWait = seconds !== undefined && target !== undefined;
  const waitUsage = () => errorResult(EXIT.USAGE, "usage", "waiting requires a fresh anonymous Node preview or an exact owned Node update",
    "Use whole seconds. New anonymous Node preview 1 to 2700. Exact owned Node update 1 to 900. Keep the original account, link and reviewed revision for an update. Omit the wait when changing environment or storage settings.");
  if (seconds !== undefined && (!validWait(seconds, guestWait) || (guestWait && (appName !== undefined || reviewed !== undefined)) ||
      envOpts?.envFile !== undefined || envOpts?.vars !== undefined || envOpts?.volume || envOpts?.alwaysOn)) return waitUsage();
  if (exactWait && envOpts?.signal?.aborted) return updateStopped("cancelled");
  if (reviewed !== undefined && (target === undefined || !validRevision(reviewed))) {
    return errorResult(EXIT.USAGE, "usage", "invalid revision guard", "Use a reviewed revision only with --update-only.");
  }
  if (target !== undefined && (!appName || typeof target !== "string" || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(target))) {
    return errorResult(EXIT.USAGE, "usage", "an exact update needs --app and a valid --update-only slug",
      "Check openpouch list --json. Use the slug alone, without a URL, domain or path.");
  }
  if (appName !== undefined && !/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(appName)) {
    return errorResult(
      EXIT.USAGE,
      "usage",
      `invalid --app name "${appName}" — use 1-40 chars of a-z, 0-9 and inner dashes`,
      "Pick a DNS-label-like name, e.g. `--app my-shop`.",
    );
  }
  // --health-path (OpenClaw 2026-07-04): a full-stack app can serve `/` while
  // its API is dead. The path is checked after the `/` gate, recorded in the
  // manifest healthcheck (so `openpouch verify` re-checks it) and in evidence.
  let healthPath = envOpts?.healthPath;
  if (healthPath !== undefined && !healthcheckSchema.safeParse({ path: healthPath }).success) return errorResult(EXIT.USAGE, "usage", "invalid health path", "Use one leading slash and no whitespace, backslash, or fragment.");
  // Optional: an account key (env/file) lifts the deploy into your tier (B3); no
  // key stays anonymous (PRD R5 — deploying needs no setup). Whether a key
  // resolved is surfaced as `authenticated` in the result (Codex 2026-07-01) so
  // the agent knows it deployed under an account vs. anonymously.
  if (guestWait && !await blankGuest(ctx, resolve(ctx.cwd, dir ?? "."))) return waitUsage();
  const resolvedKey = await resolveProviderApiKey(ctx.env, "openpouch-run");
  const authenticated = resolvedKey !== undefined && resolvedKey !== "anonymous";
  const runKey = resolvedKey ?? "anonymous";
  // L12 preflight: without a key there is no ownership to update — stop locally
  // (usage-grade) before spending an upload the server would 403 anyway.
  if (target !== undefined && !authenticated) {
    return errorResult(EXIT.AUTH, "auth", "an exact update requires the owning account",
      "Use the key for the account holding the original link. Check openpouch list --json before retrying.");
  }
  if (appName !== undefined && !authenticated) {
    return errorResult(
      EXIT.USAGE,
      "usage",
      "named apps (a stable URL across redeploys) need an account",
      "Use the owning account and check openpouch list --json first. A new account or plain deploy can produce another address.",
    );
  }
  // Bind the account origin and project state before the owning-account read.
  const ownerBase = runApiBase(ctx.env);
  const unsafeClaim = () => errorResult(EXIT.MANIFEST, "env", "private claim storage is unavailable or unsafe", "Use a writable OPENPOUCH_HOME outside this project; preserve and recover existing private state before deploying.");
  let linkStamp: UpdateStamp | undefined;
  let reviewedFiles: Awaited<ReturnType<typeof selectUpload>> | undefined;
  // Hosted exact updates should not need a flag to avoid a known rejection.
  // Never infer permission to wait or to modify runtime settings.
  const hosted = /^https:\/\/openpouch\.sh\/?$/.test(ownerBase);
  const automatic = target !== undefined && seconds === undefined && hosted &&
    envOpts?.envFile === undefined && envOpts?.vars === undefined && !envOpts?.volume && !envOpts?.alwaysOn;
  if (exactWait || automatic) {
    if (envOpts?.signal?.aborted) return updateStopped("cancelled");
    // Preserve the local state diagnostic for malformed handoffs.
    try { await projectClaimStamp(ctx.cwd); } catch { return unsafeClaim(); }
    // A configured custom path is not a trusted exact-update endpoint.
    try {
      const endpoint = new URL(ownerBase);
      if (ownerBase.replace(/\/$/, "") !== endpoint.origin || (endpoint.protocol !== "https:" &&
          !(endpoint.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)))) return waitUsage();
      const source = resolve(ctx.cwd, dir ?? ".");
      linkStamp = await updateFiles(ctx.cwd, source);
      reviewedFiles = await selectUpload(source);
    } catch { return updateStopped("files-changed"); }
    if (envOpts?.signal?.aborted) return updateStopped("cancelled");
  }
  const adapter = makeAdapter(ctx, "openpouch-run", runKey) as Partial<RunAdapter>;
  if (typeof adapter.instantDeploy !== "function") {
    return errorResult(EXIT.UNEXPECTED, "provider", "instant lane adapter unavailable", "This is an internal wiring error.");
  }

  // Resolve the public URL on the owning account before reading any project
  // secrets or sending code. The server repeats all checks under its lease.
  const checkLink = "Check openpouch list --json and the original link. Keep --update-only. Never retry as a create.";
  let expectedUrl: string | undefined;
  let expectedKind: "static" | "dynamic" | undefined;
  let baseRevision: string | undefined;
  let previousName: string | undefined;
  let previousIdle: boolean | undefined;
  let olderHosted = false;
  const conflictHint = "Keep --update-only and all history. Review the latest source with the owner and reconcile changes. Never retry by changing only the revision.";
  if (target !== undefined) {
    if (!adapter.listDeployments) return errorResult(EXIT.PROVIDER, "provider", "cannot check the requested link", checkLink);
    try {
      const owned = exactWait || automatic ? await adapter.listDeployments(envOpts?.signal) : await adapter.listDeployments();
      const matches = owned.filter((d) => d.id === target && d.slug === target && d.status === "live");
      const item = matches[0];
      if (!item || matches.length !== 1 || typeof item.url !== "string" ||
          !item.url.startsWith(`https://${target}.`) || new URL(item.url).origin !== item.url ||
          (item.app !== undefined && item.app !== appName) || owned.some((d) => d.app === appName && d.id !== target)) {
        return errorResult(EXIT.USAGE, "usage", "no unique matching owned link and app name", checkLink);
      }
      if (item.supportsExactUpdate !== true) {
        return errorResult(EXIT.PROVIDER, "provider", "this server does not confirm exact-link updates",
          "No files were uploaded. Keep --update-only and contact support about the original URL.");
      }
      if (!validRevision(item.revision)) {
        return errorResult(EXIT.PROVIDER, "provider", "server did not confirm a code revision",
          "No files were uploaded. Keep --update-only. Use a compatible server and check the owning account.");
      }
      olderHosted = hosted && item.url === "https://" + target + ".openpouch.sh" && item.kind === "dynamic" &&
        (item.runtimeStatus === "stopped" || item.runtimeStatus === "running");
      if ((exactWait || (automatic && olderHosted)) && (!(Date.parse(item.expiresAt) > Date.now()) ||
          (item.alwaysOn !== undefined && typeof item.alwaysOn !== "boolean") ||
          owned.some(d => d !== item && (d.id === target || d.slug === target || d.url === item.url)))) return updateStopped("check-owner");
      previousName = item.app;
      if (item.kind === "dynamic" && typeof item.alwaysOn === "boolean") previousIdle = item.alwaysOn;
      expectedUrl = item.url;
      expectedKind = item.kind;
      baseRevision = item.revision;
    } catch (e) {
      if (exactWait) return updateStopped(envOpts?.signal?.aborted ? "cancelled" : "check-owner");
      if (isProviderApiError(e) && e.category === "auth") return errorResult(EXIT.AUTH, "auth", e.message, checkLink);
      return errorResult(EXIT.PROVIDER, "provider", isProviderApiError(e) ? e.message : "cannot check the requested link", checkLink);
    }
  }
  // Protect evidence and policy before any upload, including a retry from
  // a different agent. A malformed history is not a blank project.
  const localFailure = () => errorResult(EXIT.MANIFEST, "manifest", "cannot safely record this deployment",
    "Check the local manifest, policy, evidence and DEPLOYMENT.md. Preserve and repair the original files first.");
  // Preserve the usual folder diagnostics before a plain preview check.
  // An exact target is resolved on the owner account before this point.
  // Optional target folder: `openpouch deploy dist` ships the built output, so an
  // agent can do `npm run build && npx openpouch deploy dist` in one flow (no cd).
  // An explicit path means the user chose deliberately — it skips the unbuilt
  // guard below (incl. `openpouch deploy .` to force the current folder).
  const explicitDir = dir !== undefined && dir !== "";
  const targetDir = explicitDir ? resolve(ctx.cwd, dir) : ctx.cwd;
  if (explicitDir) {
    try {
      if (!(await stat(targetDir)).isDirectory()) {
        return errorResult(EXIT.USAGE, "usage", `not a directory: ${dir}`, "Pass a folder to deploy, e.g. `openpouch deploy dist`.");
      }
    } catch {
      return errorResult(EXIT.USAGE, "usage", `folder not found: ${dir}`, "Pass an existing folder, e.g. `openpouch deploy dist`.");
    }
  }

  const byName = appName !== undefined && target === undefined;
  let recorded: PriorPreview;
  const plainHosted = hosted && appName === undefined && target === undefined && !guestWait;
  let temporary: { slug: string; url: string; expiresAt: string } | null | undefined;
  if (byName || plainHosted) {
    try {
      linkStamp = await updateFiles(ctx.cwd, resolve(ctx.cwd, dir ?? "."));
    } catch { return localFailure(); }
  }
  const loaded = await loadManifest(ctx.cwd);
  const policy = await loadPolicy(ctx.cwd);
  if (loaded.status === "invalid" || policy.status === "invalid") return localFailure();
  // An owner can operate several deployments. An exact slug is not evidence
  // that this checkout belongs to it. Never overwrite another handoff.
  const projectConflict = () => byName || plainHosted ? errorResult(EXIT.USAGE, "usage", "The selected folder belongs to a separate project or cannot be verified.",
    "Check for a separate project. Review that folder's policy, account, preview and revision from its root. Preserve history. No upload was sent.") :
    errorResult(EXIT.USAGE, "usage", "The local project does not match this exact update",
    "Use the intended project and match its preview and latest evidence to the owning account. Keep --update-only. Do not remove history to force a retry.");
  if (target !== undefined && loaded.status === "ok") {
    const { environments } = loaded.manifest;
    const saved = environments.preview;
    if (Object.keys(environments).length !== 1 || saved?.provider !== "openpouch-run" ||
        saved.serviceId !== target || saved.url !== expectedUrl) return projectConflict();
  }
  if (evaluateAction(policy.policy, "preview", "deploy-preview") !== "allowed" ||
      ((envOpts?.envFile !== undefined || envOpts?.vars !== undefined) &&
        evaluateAction(policy.policy, "preview", "env-write") !== "allowed")) {
    return errorResult(EXIT.POLICY, "policy", "project policy does not allow this instant preview",
      "Check the project’s preview and environment permissions. Instant uploads cannot fulfill a governed approval.");
  }
  try {
    for (const name of [MANIFEST_FILENAME, POLICY_FILENAME, EVIDENCE_FILENAME, DEPLOYMENT_MD_FILENAME]) {
      const file = await inspectProjectFile(join(ctx.cwd, name));
      if (file && name !== POLICY_FILENAME && !(file.mode & 0o222)) return localFailure();
    }
    const history = await readEvidence(ctx.cwd);
    if (plainHosted) {
      const current = loaded.status === "ok" ? loaded.manifest.environments.preview : undefined;
      const last = history.deployments.find(d => d.environment === "preview");
      if (await hasProjectClaim(ctx.cwd) || last?.provider === "openpouch-run") {
        temporary = null;
        if (loaded.status === "ok" && Object.keys(loaded.manifest.environments).length === 1 &&
            current?.provider === "openpouch-run" && last?.provider === current.provider &&
            current.serviceId === last.id && current.url && current.url === last.url &&
            last.status === "live" && last.expiresAt && !last.notes?.startsWith("named app ") &&
            !last.notes?.startsWith("account-owned instant deploy")) {
          const preview = { slug: last.id, url: current.url, expiresAt: last.expiresAt };
          if (await matchesPreview(ctx.cwd, preview)) temporary = preview;
        }
      }
    }
    if (byName) {
      const current = loaded.status === "ok" ? loaded.manifest.environments.preview : undefined;
      const last = history.deployments.find(d => d.environment === "preview");
      if (current?.provider === "openpouch-run" || last?.provider === "openpouch-run" || await hasProjectClaim(ctx.cwd)) {
        recorded = loaded.status === "ok" && Object.keys(loaded.manifest.environments).length === 1 &&
          current?.provider === "openpouch-run" && last?.provider === current.provider &&
          current.serviceId === last.id && current.url && current.url === last.url &&
          last.status === "live" && last.revision && validRevision(last.revision)
          ? { id: last.id, url: current.url, revision: last.revision }
          : null;
      }
    }
    if (target !== undefined) {
      const previous = history.deployments.find((d) => d.environment === "preview");
      if (previous && (previous.provider !== "openpouch-run" || previous.id !== target || previous.url !== expectedUrl)) {
        return projectConflict();
      }
      // Never use a fresh list result to silently bless a stale checkout.
      // An explicit choice can supply a missing base but cannot overrule one.
      if ((previous?.revision !== undefined && previous.revision !== baseRevision) ||
          (reviewed !== undefined && reviewed !== baseRevision)) {
        return errorResult(EXIT.USAGE, "usage", "the reviewed and live code revisions differ", conflictHint);
      }
      if (!previous?.revision && !reviewed) {
        return errorResult(EXIT.USAGE, "usage", "this folder has no reviewed code revision",
          "Before an upload, compare the live source with the owner. Keep --update-only. Supply the reviewed revision from openpouch list --json with --if-revision (MCP ifRevision).");
      }
    }
  } catch { return localFailure(); }

  if ((target !== undefined || byName || plainHosted) && targetDir !== resolve(ctx.cwd)) {
    // A build directory is fine. A separate project with its own truth must
    // be checked from that project's directory, including its own policy.
    try {
      for (const name of [MANIFEST_FILENAME, POLICY_FILENAME, EVIDENCE_FILENAME, DEPLOYMENT_MD_FILENAME]) {
        if (await inspectProjectFile(join(targetDir, name))) return projectConflict();
      }
      if (await hasProjectClaim(targetDir)) return projectConflict();
    } catch { return projectConflict(); }
  }

  // Compatibility flag only. Secret capabilities never enter CLI/MCP output.
  // Env vars / secrets for the deployed app (`--var K=V`, `--env-file`). Collected
  // and validated up front; the VALUES are secrets (D7) — from here on only their
  // NAMES ever surface in output/evidence, never the values.
  const collected = await collectEnv(ctx.cwd, envOpts ?? {});
  if ("error" in collected) return collected.error;
  const appEnv = collected.env;
  let envNames = Object.keys(appEnv);

  // A separate project can still initiate a migration. A recorded preview
  // must agree with the owner list before a named upload leaves this client.
  // Exact updates have already refused conflicting project state above.
  let migratingFrom: string[] = [];
  if (loaded.status === "ok") {
    const envs = Object.values(loaded.manifest.environments ?? {});
    const governedProviders = [...new Set(envs.map((e) => e.provider).filter((p) => p !== "openpouch-run"))];
    if (governedProviders.length > 0) {
      // L13/G3 — the intent fork lives in the MOMENT OF ACTION, not only in the
      // docs (field report 2026-07-16: an agent sold governance as a migration).
      // With --app this IS the migration move: deploy ONTO openpouch hosting
      // while the old host keeps running untouched as the rollback anchor.
      if (appName === undefined) {
        return errorResult(
          EXIT.USAGE,
          "usage",
          "this project already has deploy.manifest.json (a governed " + governedProviders.join("/") + " setup)",
          "Use `openpouch preview` / `openpouch prod` to deploy THERE. To MIGRATE the app onto openpouch's own hosting instead, run `openpouch deploy . --app <name>` — the " +
            governedProviders.join("/") +
            " service keeps running untouched (your rollback anchor) until you retire it. Recipe: docs/WORKFLOWS.md §10.",
        );
      }
      migratingFrom = governedProviders;
    }
    // An ordinary instant deploy may still create a fresh preview.
  }

  const exclude = envOpts?.envFile ? resolve(ctx.cwd, envOpts.envFile) : undefined;
  let selection: Awaited<ReturnType<typeof selectUpload>>;
  try {
    selection = await selectUpload(targetDir, exclude);
  } catch {
    return errorResult(EXIT.USAGE, "usage", "cannot safely select files for this upload",
      "Check access and keep agent workspaces, private skills, secrets, backups and links outside the upload. Use a separate public directory with regular files and unambiguous paths.");
  }

  // A concurrent edit during the first owner read must not silently become
  // the source snapshot that the later capacity and handoff checks trust.
  if (reviewedFiles && (reviewedFiles.metadata.size !== selection.metadata.size ||
      [...reviewedFiles.metadata].some(([file, mark]) => selection.metadata.get(file) !== mark))) {
    return updateStopped("files-changed");
  }
  const { members } = selection;
  // Use the very same list as tar so a local-only tree never consumes a deployment.
  if (!members.length) {
    return errorResult(
      EXIT.USAGE,
      "usage",
      "the directory contains no files to deploy",
      target !== undefined ? "Check the folder, keep --app and --update-only, and retry with the right project." : "Point the deploy at a folder with content — an index.html (static site) or a package.json project — e.g. `openpouch deploy dist` or `openpouch deploy .`.",
    );
  }

  let lane: PreviewLane;
  try {
    lane = await predictLane(targetDir, members);
  } catch {
    return errorResult(EXIT.USAGE, "usage", "package.json is not valid JSON object metadata or is unreadable",
      "Fix the JSON syntax in package.json and check that it is a readable, regular file containing an object.");
  }
  if (target !== undefined && expectedKind && expectedKind !== (lane === "dynamic" ? "dynamic" : "static")) {
    return beforeUpload(lane, "different-kind");
  }

  let protectedGuest = guestWait;
  const unchanged = async (preparing = false, guestCheck = protectedGuest) => {
    try {
      if (guestCheck && !await blankGuest(ctx, targetDir, preparing)) return false;
      const current = await selectUpload(targetDir, exclude);
      return (!guestCheck || !current.dotenv.length) && current.metadata.size === selection.metadata.size &&
        [...current.metadata].every(([file, mark]) => selection.metadata.get(file) === mark);
    } catch { return false; }
  };
  const unchangedRevision = async () => {
    try {
      if (!linkStamp || envOpts?.signal?.aborted || runApiBase(ctx.env) !== ownerBase ||
          await resolveProviderApiKey(ctx.env, "openpouch-run") !== runKey) return false;
      const current = await updateFiles(ctx.cwd, targetDir);
      return current.files === linkStamp.files && current.claim === linkStamp.claim && await unchanged();
    } catch { return false; }
  };
  if (byName && recorded === null) return beforeUpload(lane, "previous-link");
  // A plain upload is a fresh address. Do not fork a link that someone
  // has since saved, even if the new agent has no active local account.
  const checkTemporary = async () => {
    if (temporary === undefined) return true;
    if (!temporary || runApiBase(ctx.env) !== ownerBase || envOpts?.signal?.aborted) return false;
    try {
      const reader = makeAdapter(ctx, "openpouch-run", ANONYMOUS_KEY) as RunAdapter;
      return await reader.stillTemporary?.(temporary, envOpts?.signal) === true;
    } catch { return false; }
  };
  if (temporary !== undefined) {
    if (envOpts?.signal?.aborted) return beforeUpload(lane, "cancelled");
    if (!temporary) return beforeUpload(lane, "previous-link");
    if (!await unchangedRevision()) return beforeUpload(lane, envOpts?.signal?.aborted ? "cancelled" : "files-changed");
    if (!await checkTemporary()) return beforeUpload(lane, envOpts?.signal?.aborted ? "cancelled" : "previous-link");
  }

  // Detect-and-surface: deploying the current folder (no explicit path) should not
  // silently ship an unbuilt frontend source tree — that yields exit 0 but a dead
  // page (index.html references /src/…, assets 404/410). Point at the build output.
  if (!explicitDir) {
    const { buildDirs, isUnbuilt } = await unbuiltFrontendHint(targetDir, lane);
    if (isUnbuilt) {
      if (target !== undefined || recorded !== undefined) return errorResult(EXIT.USAGE, "usage", "verify the intended build folder for this link",
        "Choose the original full project for a server, or the built output for a static site. Specify that folder and keep --app and --update-only.");
      const hasBuild = buildDirs.length > 0;
      const fix = hasBuild
        ? `This looks like an unbuilt frontend. Deploy the build output instead: \`openpouch deploy ${buildDirs[0]}\` — or \`openpouch deploy .\` to ship this folder as-is.`
        : "This looks like an unbuilt frontend (index.html references source modules). Build first, then deploy the build folder: `npm run build`, then `openpouch deploy dist` — or `openpouch deploy .` to ship this folder as-is.";
      // R9: one unambiguous next command — the build output if we found one, else
      // `deploy .` (server-side build-on-deploy ships the source in one command).
      const suggestedCommand = hasBuild ? `openpouch deploy ${buildDirs[0]}` : "openpouch deploy .";
      return errorResult(EXIT.USAGE, "usage", "refusing to deploy what looks like unbuilt frontend source", fix, suggestedCommand);
    }
  }

  const guest = lane === "dynamic" && loaded.status === "missing" && target === undefined &&
    appName === undefined && !authenticated && envOpts?.envFile === undefined && envOpts?.vars === undefined &&
    !envOpts?.volume && !envOpts?.alwaysOn && selection.dotenv.length === 0;
  if (protectedGuest && (!guest || !await blankGuest(ctx, targetDir))) return waitUsage();
  const admission: Admission | undefined = guest ? {
    ...(seconds !== undefined ? { waitForCapacitySeconds: seconds } : {}),
    ...(envOpts?.signal ? { signal: envOpts.signal } : {}),
    offerWait: () => unchanged(false, true),
    candidate: async () => {
      if (!await blankGuest(ctx, targetDir)) return false;
      protectedGuest = true;
      return selfContained(targetDir, selection.metadata);
    },
  } : undefined;
  if (target === undefined) {
    // Never use an unused name to silently abandon a previous preview.
    const stop = await checkNewPreview(ctx, adapter, lane, authenticated, appName, admission, envOpts?.alwaysOn === true, recorded);
    if (stop) return stop;
    if (envOpts?.signal?.aborted) return beforeUpload(lane, "cancelled");
    // A consistency check on a trusted, quiet folder, not a filesystem lock.
    if (!await unchanged()) return beforeUpload(lane, "files-changed");
  }

  const checkExact = exactWait || (automatic && olderHosted);
  if (checkExact) {
    if (lane !== "dynamic" || expectedKind !== "dynamic" || !expectedUrl || !baseRevision || !target ||
        !appName) return waitUsage();
    if (!adapter.updateAvailability) return updateStopped("unknown");
    if (!await unchangedRevision()) return updateStopped(envOpts?.signal?.aborted ? "cancelled" : "files-changed");
    const link = { app: appName, revision: baseRevision, slug: target, url: expectedUrl };
    const decision = await revisionAdmission(async signal => {
      if (runApiBase(ctx.env) !== ownerBase || await resolveProviderApiKey(ctx.env, "openpouch-run") !== runKey ||
          signal.aborted) return;
      return adapter.updateAvailability!(link, signal);
    }, seconds, envOpts?.signal, undefined, olderHosted ? async signal => {
      // The hosted exact-write contract predates its per-link capacity hint.
      // Only a missing route on that host can add this optional delay. Use a
      // separate anonymous reader and never transfer identity to another app.
      if (signal.aborted || runApiBase(ctx.env) !== ownerBase ||
          await resolveProviderApiKey(ctx.env, "openpouch-run") !== runKey ||
          runApiBase(ctx.env) !== ownerBase || signal.aborted) return;
      const reader = makeAdapter(ctx, "openpouch-run", ANONYMOUS_KEY) as RunAdapter;
      return reader.availability(signal);
    } : undefined);
    if (decision !== "open" && decision !== "busy" && decision !== "full") return updateStopped(decision);
    if (!await unchangedRevision()) return updateStopped(envOpts?.signal?.aborted ? "cancelled" : "files-changed");
    if (decision !== "open") return updateStopped(decision);
  }
  let tarball: Buffer;
  try {
    tarball = await buildTarball(targetDir, members);
  } catch (e) {
    return errorResult(EXIT.UNEXPECTED, "provider", `could not package the project: ${(e as Error).message}`, "Ensure `tar` is available and the directory is readable.");
  }
  if (tarball.length === 0) {
    return errorResult(EXIT.USAGE, "usage", "nothing to deploy", "The directory appears empty after excludes.");
  }

  if (envOpts?.signal?.aborted) return beforeUpload(lane, "cancelled");
  if (protectedGuest && !await unchanged()) return beforeUpload(lane, "files-changed");
  const hint = await projectHint(ctx.cwd);
  // Detect the framework + build/start commands from the project root so the
  // recorded truth (and `openpouch inspect`) isn't `framework: null` for a Vite/
  // Next/Express app (Hermes P1). Reuses the same detector as `init`; runs on the
  // project root (ctx.cwd) where package.json lives, even when deploying a subdir.
  const detected = await detectProject(ctx.cwd);
  let saveClaim: Awaited<ReturnType<typeof prepareClaimStorage>> | undefined;
  try {
    if (!authenticated || await hasProjectClaim(ctx.cwd)) {
      if (checkExact && !await unchangedRevision()) return updateStopped(envOpts?.signal?.aborted ? "cancelled" : "files-changed");
      if (temporary && !await unchangedRevision()) return beforeUpload(lane, "files-changed");
      saveClaim = await prepareClaimStorage(ctx.cwd, ctx.env, checkExact || temporary ? linkStamp : undefined);
    }
  }
  catch { return unsafeClaim(); }
  let posting = false;
  try {
    if (checkExact) {
      // Re-read the owner after packaging. Do not copy a newer revision into
      // the update. The service repeats the same checks under its write lease.
      if (envOpts?.signal?.aborted) return updateStopped("cancelled");
      if (!await unchangedRevision()) return updateStopped("files-changed");
      try {
        const list = await adapter.listDeployments!(envOpts?.signal);
        const related = list.filter(d => d.id === target || d.slug === target || d.url === expectedUrl || d.app === appName);
        const item = related[0];
        if (!item || related.length !== 1 || item.id !== target || item.slug !== target ||
            item.url !== expectedUrl || item.app !== previousName || item.kind !== "dynamic" ||
            item.supportsExactUpdate !== true || item.status !== "live" || item.revision !== baseRevision ||
            // A wake or sleep is normal. A missing or failed hosted runtime or a
            // different idle guarantee requires a new decision before any POST.
            (olderHosted && item.runtimeStatus !== "running" && item.runtimeStatus !== "stopped") ||
            item.alwaysOn !== previousIdle ||
            !(Date.parse(item.expiresAt) > Date.now())) return updateStopped("check-owner");
      } catch { return updateStopped(envOpts?.signal?.aborted ? "cancelled" : "check-owner"); }
      if (!await unchangedRevision()) return updateStopped(envOpts?.signal?.aborted ? "cancelled" : "files-changed");
    }
    if (temporary) {
      if (envOpts?.signal?.aborted) return beforeUpload(lane, "cancelled");
      if (!await unchangedRevision()) return beforeUpload(lane, "files-changed");
      if (!await checkTemporary()) return beforeUpload(lane, envOpts?.signal?.aborted ? "cancelled" : "previous-link");
      if (!await unchangedRevision()) return beforeUpload(lane, envOpts?.signal?.aborted ? "cancelled" : "files-changed");
    }
    if (byName && !await unchangedRevision()) return beforeUpload(lane, "files-changed");
    if (protectedGuest && !await unchanged(true)) return beforeUpload(lane, "files-changed");
    if (envOpts?.signal?.aborted) return beforeUpload(lane, "cancelled");
    posting = true;
    const result = await adapter.instantDeploy(tarball, {
      projectHint: hint,
      ...(healthPath !== undefined ? { healthPath } : {}),
      ...(envNames.length > 0 || envOpts?.envFile !== undefined || envOpts?.vars !== undefined ? { env: appEnv } : {}),
      ...(envOpts?.volume ? { volume: true } : {}),
      ...(envOpts?.alwaysOn ? { alwaysOn: true } : {}),
      ...(appName !== undefined ? { app: appName } : {}),
      ...(target !== undefined ? { updateOnly: target, baseRevision } : {}),
    });
    posting = false;
    if (result?.revision !== undefined && !validRevision(result.revision)) {
      return errorResult(EXIT.PROVIDER, "provider", "deployment returned an invalid code revision", checkLink);
    }
    if (target !== undefined && (!validRevision(result?.revision) || result.revision === baseRevision ||
        result.id !== target || result.slug !== target || result.app !== appName ||
        result.url !== expectedUrl || result.status !== "live" || result.ownership !== "account" || result.updated !== true ||
        result.claimUrl !== undefined || result.claimToken !== undefined)) {
      return errorResult(EXIT.PROVIDER, "provider", "update outcome unconfirmed. No local evidence changed.", checkLink);
    }
    if (result.claimUrl !== undefined && result.claimToken !== undefined) {
      saveClaim ??= await prepareClaimStorage(ctx.cwd, ctx.env);
      await saveClaim({ slug: result.slug, url: result.url, claimUrl: result.claimUrl, claimToken: result.claimToken, expiresAt: result.expiresAt });
    }
    if (result.envVarNames !== undefined) envNames = result.envVarNames;
    // Version skew (L12): an older box ignores the app header and mints a fresh
    // URL — surface that honestly instead of implying stability.
    const appNotSupportedByServer = appName !== undefined && result.app === undefined;
    const isNamedApp = result.app !== undefined;
    const wasUpdated = result.updated === true;

    const hasBuild = detected.buildCommand !== undefined || detected.startCommand !== undefined;
    // The daemon may have kept a previous readiness route on a replacement.
    // Probe and retain the same route even from a fresh checkout. Never turn a
    // foreign or malformed reply into a probe or a command.
    if (wasUpdated && result.healthPath !== undefined) {
      if (!healthcheckSchema.safeParse({ path: result.healthPath }).success ||
          (healthPath !== undefined && result.healthPath !== healthPath)) {
        return errorResult(EXIT.PROVIDER, "provider", "server returned inconsistent readiness metadata", checkLink);
      }
      healthPath = result.healthPath;
    }
    if (wasUpdated && healthPath === undefined && loaded.status === "ok") {
      const previous = loaded.manifest.environments.preview;
      if (previous?.provider === "openpouch-run" && previous.serviceId === result.slug && previous.url === result.url) {
        healthPath = loaded.manifest.healthcheck?.path;
      }
    }
    // Write the deployment truth back into the repo (manifest + policy + evidence).
    const manifest: Manifest = {
      version: 0,
      project: { name: hint, ...(detected.framework !== undefined ? { framework: detected.framework } : {}) },
      ...(hasBuild
        ? {
            build: {
              ...(detected.buildCommand !== undefined ? { buildCommand: detected.buildCommand } : {}),
              ...(detected.startCommand !== undefined ? { startCommand: detected.startCommand } : {}),
            },
          }
        : {}),
      env: [],
      // A custom health path becomes part of the recorded truth so a later
      // `openpouch verify` re-checks it (and any agent reading the manifest
      // knows what "healthy" means for this app).
      ...(healthPath !== undefined ? { healthcheck: { path: healthPath, expectStatus: 200, timeoutMs: 10_000 } } : {}),
      environments: {
        preview: { provider: "openpouch-run", serviceId: result.slug, url: result.url },
      },
    };
    await writeJsonFile(join(ctx.cwd, MANIFEST_FILENAME), manifest);
    if (policy.status === "default") await writeJsonFile(join(ctx.cwd, POLICY_FILENAME), defaultPolicy());
    // Record the source commit ONLY when the deploy dir is genuinely tracked in
    // git — captured for a real repo even without a remote (Hermes P2), but NOT
    // for an untracked subfolder of an ancestor repo, where HEAD would be a
    // foreign commit (OpenClaw 2026-06-29: false audit assurance). See gitCommitForDeploy.
    const commit = await gitCommitForDeploy(ctx.cwd);
    // Ownership comes from the server (run-d 0.3.1+). An absent field means an
    // older server that still hands every deploy the anonymous claim story —
    // keep matching what that server actually does (version skew: the box rolls
    // before the npm publish, so this window is the safe direction).
    const owned = result.ownership === "account";
    // F-02 (Codex 2026-07-12): follow-up commands must be runnable in the
    // caller's shell. Under `npx openpouch …` no global `openpouch` binary
    // exists — npm marks that invocation style with npm_command=exec — so keep
    // the npx form the caller used; a real binary on PATH keeps the bare form.
    const bin = ctx.env["npm_command"] === "exec" ? resumeCli() : "openpouch";
    const verify = verificationCommand(bin, "preview", healthPath);

    const retry = isNamedApp
      ? "repeat the original deploy with the same project, --app and --update-only for this slug"
      : `use an exact update for the same URL or, only if a fresh URL is wanted, redeploy with \`${bin} deploy\``;
    const kind = result.kind ?? "static";
    // Deploy-health gate (P0: "deploy ok ≠ app healthy"). Two distinct failure
    // shapes the agent must not confuse with success:
    //   1. R9.10 — instantDeploy is a single POST; a dynamic app can come back
    //      still `building`/`queued` (container starting) → not reachable yet →
    //      `pending`. We don't probe; it isn't up to probe.
    //   2. P0 — a container reporting `live` only means it started, NOT that
    //      GET / returns 200 (e.g. an Express server handing back an unbuilt
    //      React `dist/` answers 404). So when it's live we probe the URL before
    //      telling the human it's shareable — otherwise an agent relays a dead
    //      link. (Continues the A2/A6 "be honest about health" line.)
    const live = result.status === "live";
    let healthStatus: "pending" | "healthy" | "degraded" | "unverified";
    let nextStep: string | undefined;
    let httpStatus: number | undefined;
    // Result of the extra --health-path probe (only when the flag was given,
    // the app is live, and the `/` gate ran + passed).
    let pathProbe: { path: string; passed: boolean; httpStatus?: number } | undefined;
    if (!live) {
      healthStatus = "pending";
      nextStep = `The app is still starting (${result.status}). Give it a few seconds, then confirm it's reachable with \`${verify}\` before sharing the URL.`;
    } else {
      const probe = ctx.probeUrl ?? defaultProbe;
      const health = await probeInstantHealth(probe, result.url, instantSmokeBudgetMs(ctx.env));
      if (!health.checked) {
        healthStatus = "unverified";
        nextStep = `Health was not checked (smoke budget 0). Run \`${verify}\` before sharing the URL.`;
      } else if (health.healthy) {
        healthStatus = "healthy";
        // The shell answers — now hold the app to its own API bar (--health-path).
        // Same probe seam as the `/` gate (tests inject it; no network). Skipped
        // when the post-deploy check is disabled (budget 0): we probe nothing in
        // that mode, so we also claim nothing.
        if (healthPath !== undefined && healthPath !== "/" && health.checked) {
          const pathResult = await probe(new URL(healthPath, result.url).toString());
          pathProbe = {
            path: healthPath,
            passed: pathResult.healthy,
            ...(pathResult.status !== undefined ? { httpStatus: pathResult.status } : {}),
          };
          if (!pathProbe.passed) {
            healthStatus = "degraded";
            httpStatus = pathProbe.httpStatus;
            const what = pathProbe.httpStatus !== undefined ? `returned ${pathProbe.httpStatus}` : "did not respond";
            nextStep = httpStatus === 502 ? HTTP_502_NEXT_STEP : httpStatus === undefined ? NO_STATUS_NEXT_STEP :
              `\`/\` answers, but the health path \`${healthPath}\` ${what} — the app shell is up while its API isn't. Inspect \`${bin} logs --env preview\`, fix the backend, ${retry}, then \`${verify}\`. Don't share the URL until it's healthy.`;
          }
        }
      } else {
        healthStatus = "degraded";
        httpStatus = health.status;
        const what = health.status !== undefined ? `returned ${health.status}` : "did not respond";
        nextStep = httpStatus === 502 ? HTTP_502_NEXT_STEP : httpStatus === undefined ? NO_STATUS_NEXT_STEP :
          `The container is live but \`/\` ${what}. Inspect \`${bin} logs --env preview\`, fix the app (e.g. build the frontend before \`start\`), ${retry}, then \`${verify}\`. Don't share the URL until it's healthy.`;
      }
    }

    // Deployment truth → evidence, recorded AFTER the health gate so the record
    // carries the observed health (OpenClaw 2026-07-04: deploy context in one
    // place — CLI version, kind, framework, build/start, health, expiry, env
    // var NAMES; values are secrets and never land here).
    await appendDeployment(ctx.cwd, {
      id: result.slug,
      ...(result.revision !== undefined ? { revision: result.revision } : {}),
      environment: "preview",
      provider: "openpouch-run",
      status: live ? "live" : "pending",
      url: result.url,
      deployedAt: new Date().toISOString(),
      ...(commit !== undefined ? { commit } : {}),
      cliVersion: VERSION,
      kind,
      ...(detected.framework !== undefined ? { framework: detected.framework } : {}),
      ...(detected.buildCommand !== undefined ? { buildCommand: detected.buildCommand } : {}),
      ...(detected.startCommand !== undefined ? { startCommand: detected.startCommand } : {}),
      healthStatus,
      expiresAt: result.expiresAt,
      ...(envNames.length > 0 ? { envVarNames: envNames } : {}),
      ...(healthPath !== undefined ? { healthPath } : {}),
      // Anonymous save links live outside the project. Only a pointer is kept locally.
      notes: isNamedApp
        ? `named app "${result.app}" — use \`--app ${result.app} --update-only ${result.slug}\` with the original project to keep this link. Back up files first. Sessions may disconnect. For games, stop if matches are active or unknown.`
        : owned
          ? `account-owned instant deploy — stays live while used; expiresAt rolls forward on each request`
          : `instant preview — expires ${result.expiresAt}; private save link stored outside the project; local pointer .openpouch/claim.json`,
    });

    // Which path failed the gate — the extra --health-path when it was the culprit, else `/`.
    const failedPath = pathProbe !== undefined && !pathProbe.passed ? pathProbe.path : "/";
    const statusLine =
      healthStatus === "pending"
        ? `  url:     ${result.url}  (status: ${result.status} — still starting)`
        : healthStatus === "degraded"
          ? `  url:     ${result.url}  (container live but ${failedPath} ${httpStatus !== undefined ? `returned ${httpStatus}` : "did not respond"} — verify before sharing)`
          : `  url:     ${result.url}`;
    const noteLines =
      healthStatus === "pending"
        ? [`  note:    still starting — the URL may error for a few seconds; re-check with \`${verify}\` before sharing it.`]
        : healthStatus === "degraded"
          ? httpStatus === 502 || httpStatus === undefined
            ? [`  note:    ${httpStatus === 502 ? HTTP_502_NEXT_STEP : NO_STATUS_NEXT_STEP}`]
            : [`  note:    started but \`${failedPath}\` isn't healthy — check \`${bin} logs --env preview\`, fix, ${retry}, then \`${verify}\`. Don't share the URL yet.`]
          : healthStatus === "unverified" ? [`  health:  not checked — run ${verify} before sharing`] : pathProbe !== undefined
            ? [`  health:  GET ${pathProbe.path} → ${pathProbe.httpStatus ?? "?"} ✓ (extra --health-path check)`]
            : [];

    // Detect-and-surface (L10): an app that writes data locally loses it on this
    // ephemeral preview — say so plainly so nobody is surprised (Render lesson).
    const storesData = detected.dataPersistence.storesData;
    const persistentData = result.storage?.volumeMounted === true && result.storage.persistentPath === "/data";
    const isolated = !authenticated && result.kind === "dynamic" && result.runtimeProfile === "isolated-node" &&
      result.updates === "claim-then-compatible-revision";
    const idle = idleReceipt(result, envOpts?.alwaysOn === true, previousIdle, target !== undefined,
      authenticated, appName, lane === "dynamic");
    const baseSummary = instantDeploySummary({
      name: hint,
      url: result.url,
      expiresAt: result.expiresAt,
      health: healthStatus,
      failedExtra: pathProbe?.passed === false,
      ...(httpStatus !== undefined ? { statusCode: httpStatus } : {}),
      claimRedacted: true,
      ...(owned ? { ownership: "account" as const } : {}),
      ...(isNamedApp ? { app: { name: result.app!, updated: wasUpdated } } : {}),
    }) + idle.note + (isolated ? " Isolated Node preview. The app is read-only, with temporary /tmp and no outbound network. Claim before a compatible same-link update." : "");

    return summarized(
      EXIT.OK,
      {
        ok: true,
        // R5: the live link is the primary, immediately shareable result — top-level.
        url: result.url,
        // Did this deploy run under an openpouch account, or anonymously? Mirrors
        // whoami's `authenticated` so the agent can tell from the deploy result
        // alone (Codex 2026-07-01). Derived from key resolution — no secret shown.
        authenticated,
        // Ownership + expiry semantics, straight from the server (0.3.1+): agents
        // read these instead of inferring the retention story (Codex F-01).
        ...(result.ownership !== undefined ? { ownership: result.ownership } : {}),
        ...(result.expiryPolicy !== undefined ? { expiryPolicy: result.expiryPolicy } : {}),
        ...(result.storage !== undefined ? { storage: result.storage } : {}),
        ...idle.fields,
        ...(isolated ? { runtimeProfile: "isolated-node", updates: "claim-then-compatible-revision" } : {}),
        // L12: explicit machine truth about the URL's lifetime across redeploys —
        // "stable" only for a named app (same slug on every update); everything
        // else mints a fresh URL per deploy (the documented instant-lane default).
        urlStability: isNamedApp ? "stable" : "fresh-per-deploy",
        ...(isNamedApp ? { app: result.app, updated: wasUpdated } : {}),
        ...(target !== undefined ? { updateOnly: target } : {}),
        ...(result.revision !== undefined ? { revision: result.revision } : {}),
        ...(appNotSupportedByServer ? { appNotSupportedByServer: true } : {}),
        // L13/G3: this deploy is a MIGRATION move — the app now runs on openpouch
        // hosting; the listed old-host services keep running untouched (rollback
        // anchor) until the human retires them. Never tell them a migration
        // happened elsewhere — THIS is the migration.
        ...(migratingFrom.length > 0 ? { migratingFrom } : {}),
        // Field-named hand-off (user feedback #1, 2026-07-15/16): free-running
        // agents trimmed the summary and the human never learned the expiry/keep
        // story — this travels under an imperative name they can't misread.
        // Only on a healthy deploy: a broken URL is not handed over (R9).
        ...(healthStatus === "healthy"
          ? {
              tellYourUser: tellYourUser({
                url: result.url,
                expiresAt: result.expiresAt,
                ...(owned ? { ownership: "account" as const } : {}),
                ...(isNamedApp ? { app: { name: result.app!, updated: wasUpdated } } : {}),
              }) + idle.note,
            }
          : {}),
        // The claim link carries a save TOKEN — it's a secret (like a password).
        // Flagged machine-readably so agents don't paste it into public reports/chats
        // (OpenClaw 2026-06-29). The shareable address is `url`, never `claimUrl`.
        // Omitted regardless of --redact-secrets. Local project state holds only a pointer.
        // Account-owned deploys have NO claim fields at all — there is nothing to
        // claim on an app that's already saved to the account (Codex F-01).
        ...(owned
          ? {}
          : {
              claimUrlRedacted: true,
              claimUrlIsPrivate: true,
            }),
        // Env vars set on the app — NAMES ONLY. The values are secrets (D7): they
        // stay in private server runtime state, never in this output/evidence.
        envVars: envNames,
        envVarsVerified: result.envVarNames !== undefined,
        // Agent signals: `pending` = not up yet; `healthStatus` = up-but-checked.
        pending: healthStatus === "pending",
        healthStatus,
        // The extra --health-path probe (full-stack API bar), when it ran.
        ...(pathProbe !== undefined ? { healthPathCheck: pathProbe } : {}),
        ...(nextStep !== undefined ? { nextStep } : {}),
        // Copy-paste follow-up commands, health-path aware — agent loops stay
        // mechanical instead of reconstructing flags (OpenClaw 2026-07-05 #4).
        nextCommands: {
          verify,
          logs: `${bin} logs --json --limit 120 --env preview`,
          inspect: `${bin} inspect --json`,
        },
        ...(storesData
          ? { dataDurability: { storesData: true, ephemeral: !persistentData, mode: persistentData ? "mixed" : result.storage ? "ephemeral" : "unverified", persistentPaths: persistentData ? ["/data"] : [], applicationWritesVerified: false, signals: detected.dataPersistence.signals } }
          : {}),
        deployment: {
          id: result.slug,
          url: result.url,
          expiresAt: result.expiresAt,
          status: result.status,
          kind,
          ...(isNamedApp ? { app: result.app } : {}),
          // Detected project shape (Hermes P1: no more silent `framework: null`).
          framework: detected.framework ?? null,
          ...(detected.buildCommand !== undefined ? { buildCommand: detected.buildCommand } : {}),
          ...(detected.startCommand !== undefined ? { startCommand: detected.startCommand } : {}),
          ...(httpStatus !== undefined ? { httpStatus } : {}),
        },
        evidence: ["deploy.manifest.json", "deploy.policy.json", "deploy.evidence.json", "DEPLOYMENT.md"],
      },
      storesData ? `${baseSummary} ${dataDurabilityNote(persistentData)}` : baseSummary,
      [
        `openpouch deploy ✓ ${hint} → ${
          isNamedApp
            ? `named app "${result.app}" ${wasUpdated ? "UPDATED behind its stable URL" : "created (this URL now stays stable across redeploys)"}`
            : owned
              ? "account-owned app"
              : "instant preview"
        }${kind === "dynamic" ? " (dynamic app — running in a container)" : ""}`,
        statusLine,
        ...(idle.note ? [`  idle:   ${idle.note}`] : []),
        ...(result.revision !== undefined ? [`  code revision: ${result.revision}`] : []),
        ...(isNamedApp && httpStatus !== 502 ? [`  revise:  use the original folder with --app ${result.app} --update-only ${result.slug}. Back up files first. Sessions may disconnect. For games, stop if matches are active or unknown.`] : []),
        ...noteLines,
        ...(appNotSupportedByServer
          ? [`  note:    the server ignored --app (older openpouch-run) — this deploy got a FRESH URL and will not update in place.`]
          : []),
        ...(migratingFrom.length > 0
          ? [`  migrate: the app now runs ON openpouch hosting; your ${migratingFrom.join("/")} service keeps running untouched (rollback anchor) until you retire it — data moves with \`openpouch data push\` (docs/WORKFLOWS.md §10).`]
          : []),
        ...(storesData ? [`  data:    ${dataDurabilityNote(persistentData)}`] : []),
        ...(envNames.length > 0 ? [`  env:     ${envNames.length} variable(s) ${result.envVarNames !== undefined ? "acknowledged by server" : "requested; effective runtime names unverified"} — ${humanList(envNames)} (values hidden)`] : []),
        owned
          ? `  expires: ${result.expiresAt} (account-owned — rolls forward while the app is used)`
          : `  expires: ${result.expiresAt} (unclaimed previews vanish after 72h)`,
        ...(owned
          ? []
          : [
              `  claim:   [redacted] — saved outside the project; pointer .openpouch/claim.json (never copy the token into chat)`,
            ]),
        `  state:   deploy.manifest.json, deploy.policy.json (${policy.status === "default" ? "created" : "preserved"}), deploy.evidence.json, DEPLOYMENT.md`,
      ],
    );
  } catch (e) {
    if (isProviderApiError(e)) {
      // A bounced empty upload is the caller's input, not a platform outage —
      // usage-grade backstop behind the local preflight above.
      const isNoFiles = (e as { status?: number }).status === 400 && /no files/i.test(e.message);
      // Older hosts can echo runtime values or terminal control sequences.
      // Scrub before the failure text reaches either a human or an MCP client.
      const privateValues = [...Object.values(appEnv), ...(authenticated ? [runKey] : [])]
        .filter(Boolean).sort((a, b) => b.length - a.length);
      const clean = (line: string) => {
        let safe = sanitizeLogMessage(line);
        for (const value of privateValues) {
          const literal = sanitizeLogMessage(value);
          if (literal) safe = safe.split(literal).join("[REDACTED]");
        }
        return safe;
      };
      const hostedRefusal = posting && authenticated &&
        (ownerBase === "https://openpouch.sh" || ownerBase === "https://openpouch.sh/") &&
        (e as { serverLogs?: unknown }).serverLogs === undefined;
      if (hostedRefusal && target !== undefined && e.status === 409 &&
          e.message === "openpouch-run 409: active runtime request — drain connections before updating") {
        const advice = activeUpdateHint(e);
        if (advice) return errorResult(EXIT.PROVIDER, e.category, clean(e.message), advice);
      }
      // The isolated worker can reject a compatible base with unsuitable new
      // source. Its 409 also contains "revision", but rebasing cannot fix it.
      if (hostedRefusal && target !== undefined && e.status === 409 &&
          e.message === "openpouch-run 409: this revision needs a different runtime") {
        return errorResult(EXIT.PROVIDER, e.category, clean(e.message),
          "Stop. Keep the existing URL and --update-only (MCP: openpouch_update). Review the project locally. " +
          "Compatibility could not be confirmed. This isolated runtime needs one self-contained Node entry " +
          "with no npm dependencies, build step or outbound network. Imports such as require('fs') are unsupported. " +
          "Do not rely on local files for persistent data. If the project needs more, contact support. " +
          "Do not remove required features, change the target or retry automatically.");
      }
      const refusal = hostedRefusal ? planRefusal(e.status, e.message, envOpts) : undefined;
      if (refusal) {
        const fix = [
          "Check openpouch whoami and openpouch list privately.",
          ...(target !== undefined ? [checkLink] : []),
          "Do not remove apps, drop required options or change plans to retry.",
          "For help, the owner can contact kontakt@openpouch.dev with the needed capability.",
          "Keep keys, links and customer data private.",
        ].join(" ");
        const message = clean(e.message);
        return summarized(EXIT.PROVIDER, { ok: false, error: { category: e.category, message, fix } },
          refusal + " " + fix, [`error [${e.category}]: ${message}`]);
      }
      let base = errorResult(isNoFiles ? EXIT.USAGE : EXIT.PROVIDER, isNoFiles ? "usage" : e.category,
        clean(e.message), target !== undefined
          ? ((e as { status?: number }).status === 409 && /revision/i.test(e.message) ? conflictHint : checkLink)
          : clean(e.fix));
      const startup = target === undefined && (e as { status?: number }).status === 422
        ? startupIssue((e as { startup?: unknown }).startup) : undefined;
      if (startup) {
        const previous = base.json as { error: Record<string, unknown> };
        base = { ...base, json: { ...base.json, error: { ...previous.error, startup } } };
      }
      // Self-repair needs the CAUSE in hand: a failed dynamic/static-build
      // deploy is removed server-side, so `logs` cannot fetch it afterwards —
      // surface the captured build/startup output right on the error
      // (OpenClaw suite run 2026-07-05, P1).
      const serverLogs = (e as { serverLogs?: string }).serverLogs;
      if (serverLogs === undefined) return base;
      const failureLogs = clean(serverLogs).split("\n").filter((l) => l.trim() !== "").slice(-40);
      const baseJson = base.json as { error: Record<string, unknown> } & Record<string, unknown>;
      return {
        ...base,
        json: { ...baseJson, error: { ...baseJson.error, failureLogs } },
        human: [...base.human, "", "server build/startup output (last lines):", ...failureLogs.map((l) => `  ${l}`)],
      };
    }
    throw e;
  }
}
