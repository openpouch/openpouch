import type { DeploySummary, EnvVarStatus, LogLine, ProviderAdapter, ServiceSummary } from "@openpouch/core";

/**
 * Adapter for the openpouch instant lane (openpouch-run). Unlike Render/Vercel
 * (git-backed, existing services), the instant lane uploads a tarball and gets
 * an ephemeral preview back — so this adapter adds `instantDeploy` on top of the
 * standard ProviderAdapter read surface, plus the account/API-key surface (B3).
 *
 * Auth is OPTIONAL (PRD R5/R8): with no key, deploys are anonymous (deploy-then-
 * claim). With an openpouch API key, the same calls carry `Authorization:
 * Bearer <key>` and run under the account's quota tier.
 */

export type ErrorCategory = "auth" | "provider" | "quota" | "network";

/** Transport failure. The server may have acted before the connection closed. */
export class RunNetworkError extends Error {
  readonly category = "network" as const;
  readonly fix: string;
  constructor(base: string, causeCode: string) {
    let host = "configured host";
    let check = "Check your endpoint and connectivity.";
    try {
      const url = new URL(base);
      if (["https:", "http:"].includes(url.protocol) && /^[a-z0-9.:[\]-]+$/i.test(url.host)) {
        host = url.host;
        check = `Check connectivity with \`curl -sS ${url.origin}/healthz\`.`;
      }
    } catch { /* Never echo an unparsed endpoint. */ }
    super(`openpouch API unreachable (${host}): ${causeCode}`);
    this.name = "RunNetworkError";
    this.fix = `No response was confirmed. ${check} After a write the outcome is unknown. Check the original URL and openpouch list before retrying. Never create a replacement link as a fallback.`;
  }
}

/** Map a fetch rejection to a short human cause ("DNS lookup failed", "connection refused", …). */
function networkCauseCode(e: unknown): string {
  const err = e as { name?: string; cause?: { code?: string } } | undefined;
  const code = err?.cause?.code ?? err?.name;
  switch (code) {
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "DNS lookup failed";
    case "ECONNREFUSED":
      return "connection refused";
    case "ECONNRESET":
      return "connection reset";
    case "ETIMEDOUT":
    case "UND_ERR_CONNECT_TIMEOUT":
    case "AbortError":
    case "TimeoutError":
      return "connection timed out";
    case "CERT_HAS_EXPIRED":
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "ERR_TLS_CERT_ALTNAME_INVALID":
      return "TLS certificate problem";
    default:
      return "network failure";
  }
}

/** Fixed, local diagnostic vocabulary. Never classify log content or accept
 * a command from a response as a repair instruction. */
export type StartupIssue =
  | { phase: "install" | "build" }
  | { phase: "readiness"; target: "root" | "health"; reason: "status"; status: number }
  | { phase: "readiness"; target: "root" | "health"; reason: "timeout" | "unreachable" | "stopped" | "missing" | "unverified" };

export function startupIssue(value: unknown): StartupIssue | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  const row = value as Record<string, unknown>;
  if (!Object.hasOwn(row, "phase")) return;
  const { phase, target, reason, status } = row;
  const size = Object.keys(row).length;
  if (phase === "build" || phase === "install") return size === 1 ? { phase } : undefined;
  if (phase !== "readiness" || !Object.hasOwn(row, "target") || (target !== "root" && target !== "health") ||
      !Object.hasOwn(row, "reason")) return;
  if (reason === "status") {
    if (size === 4 && Object.hasOwn(row, "status") && typeof status === "number" &&
        Number.isInteger(status) && status >= 201 && status <= 599) return { phase, target, reason, status };
    return;
  }
  if (size === 3 && (reason === "timeout" || reason === "unreachable" || reason === "stopped" ||
      reason === "missing" || reason === "unverified")) return { phase, target, reason };
}

function startupHint(issue: StartupIssue): string {
  const keep = " Keep any existing URL and its --update-only target. Do not retry automatically.";
  if (issue.phase === "install") return "Check the package manifest and lockfile together in a clean local copy. Installation disables lifecycle scripts. Review dependency errors privately." + keep;
  if (issue.phase !== "readiness") return "Check the app build script, its inputs and build dependencies in a clean local copy. Review the first build error privately. Runtime settings may be unavailable during build." + keep;
  const endpoint = issue.target === "root" ? "GET /" : "GET on the configured health path";
  if (issue.reason === "status") {
    const tip = issue.status >= 500 ? "Check startup errors and required runtime settings privately." :
      issue.status === 401 || issue.status === 403 ? "Keep private routes protected. Use a harmless public readiness response without exposing private data." :
      issue.status >= 300 && issue.status < 400 ? "The probe does not follow redirects." :
      issue.status === 404 ? "Check the server route and the built output directory." :
      "Check the route and status code locally.";
    return endpoint + " returned HTTP " + issue.status + ". The root and any separate health path must each return HTTP 200. " + tip + keep;
  }
  if (issue.reason === "stopped" || issue.reason === "missing")
    return "The runtime was no longer running before readiness. Check the start command, entry file, dependencies and startup output privately." + keep;
  if (issue.reason === "timeout") return endpoint + " did not return headers before the probe deadline. Check slow initialization and external waits. Both required routes must return HTTP 200." + keep;
  if (issue.reason === "unreachable") return "No usable HTTP response from " + endpoint + ". Check the start command, listen on 0.0.0.0 using process.env.PORT, and verify both required routes locally." + keep;
  return "Startup could not be verified. Test GET / and any configured health path for HTTP 200 locally. Inspect startup output privately." + keep;
}

export class RunApiError extends Error {
  readonly category: ErrorCategory;
  readonly status: number;
  readonly fix: string;
  /** Build/startup output the server captured for a failed deploy (422 body
   *  carries up to 4000 chars) — the agent's self-repair loop needs the CAUSE
   *  in hand, because the failed record is removed server-side and cannot be
   *  fetched via `logs` afterwards (OpenClaw suite run 2026-07-05, P1). */
  readonly serverLogs?: string;
  readonly startup?: StartupIssue;
  constructor(status: number, detail: string, fix?: string, serverLogs?: string, anonymous?: boolean, issue?: StartupIssue) {
    const category: ErrorCategory = status === 401 ? "auth" : status === 429 || status === 413 ? "quota" : "provider";
    super(`openpouch-run ${status}: ${detail}`);
    this.name = "RunApiError";
    this.status = status;
    this.category = category;
    if (serverLogs !== undefined && serverLogs.trim() !== "") this.serverLogs = serverLogs;
    const startup = status === 422 ? startupIssue(issue) : undefined;
    if (startup) this.startup = startup;
    this.fix = startup ? startupHint(startup) : fix ?? fallbackHint(status, detail, !!anonymous);
  }
}

// Older hosts can suggest destructive actions for quotas or a new address
// for an owned app. Keep recovery guidance local for those responses.
function fallbackHint(status: number, detail: string, anonymous: boolean): string {
  if (status === 401) return "Check the owning account and the local key. Do not send credentials or switch accounts to recover an existing URL.";
  if (status === 413) return "Check the archive size and host limits. Review the upload selection and keep the original target.";
  if (status === 429) {
    if (/rate limit|hourly deploy|daily deploy/i.test(detail)) return "Wait for the rate window to reset. Removing a link does not reset a rate limit.";
    return anonymous
      ? "Wait and check openpouch availability. An account does not guarantee capacity. Keep the original URL and private save link."
      : "Check openpouch whoami and openpouch list. Check capacity for a new link. For a revision match the original URL and keep --update-only. Never remove another app to retry.";
  }
  if (status === 503 && /capacity|lane (?:is )?full/i.test(detail)) return "No new slot is available. Check openpouch availability later. Preserve any current link and check ownership separately. Do not delete an app or purchase a plan to retry.";
  if (/dynamic deploy failed|static build failed/i.test(detail)) return "Your app failed while building or starting. Review the diagnostic privately. For an existing URL check the original app and keep --update-only. Only retry a new upload if a new link is intended.";
  if (/no files/i.test(detail)) return "The uploaded folder contained no deployable files. Review the selected folder and the original target.";
  return "Check service status, the original address and current ownership before retrying. Do not assume a failed response left the app unchanged.";
}

/** Account status as returned by GET /api/account (whoami). */
/** B4 (staged): hosted-checkout link for a paid tier — payment stays a human moment. */
export interface CheckoutResult {
  ok: boolean;
  plan: string;
  founderPricing: boolean;
  checkoutUrl: string;
  summary: string;
  availablePlans?: string[];
}

export interface AccountStatus {
  account: { id: string; status: string; tier: string; identities: Array<{ kind: string; value: string; label?: string }>; createdAt: string };
  tier: { name: string; deploysPerHour: number; deploysPerDay: number; maxLiveDeployments: number; maxBytes: number; maxDynamic: number };
  usage: { liveDeployments: number; dynamicDeployments: number; deploysLastHour: number; deploysLastDay: number };
}

export interface SignupResult {
  accountId: string;
  message: string;
  /** Present only when the server runs with devExposeTokens (local/dogfood). */
  devVerifyToken?: string;
  devVerifyUrl?: string;
}

export interface VerifyResult {
  /** The account is active independently of whether a requested link was saved. */
  boundDeployment?: string;
  previewNotSaved?: "capacity" | "unavailable";
  key: string;
  account: AccountStatus["account"];
}

export interface InstantDeployResult {
  /** Effective idle exemption on this owned Node revision, when reported. */
  alwaysOn?: boolean;
  /** An exact replacement applied an already effective cancellation. */
  alwaysOnEnded?: true;
  id: string;
  slug: string;
  url: string;
  /** Who the deployment belongs to. Absent on run-d ≤0.3.0 (version skew: the
   *  CLI then keeps the anonymous/claim story, which is what that server does). */
  ownership?: "anonymous" | "account";
  /** "fixed" = expiresAt is a hard deadline (anonymous/claimed); "rolling-while-used"
   *  = expiresAt moves forward on every request (account-owned, D25). */
  expiryPolicy?: "fixed" | "rolling-while-used";
  /** Present only on anonymous deploys — an account-owned deploy is already
   *  saved, so there is nothing to claim (Codex F-01, 2026-07-12). */
  claimUrl?: string;
  claimToken?: string;
  /** Confirmed isolated preview. No placement is inferred from a snapshot. */
  runtimeProfile?: "isolated-node";
  updates?: "claim-then-compatible-revision";
  /** Effective runtime environment names acknowledged by the server. */
  envVarNames?: string[];
  expiresAt: string;
  status: DeploySummary["status"];
  /** static = files served by the edge; dynamic = a Node app running in a container (M2). */
  kind?: "static" | "dynamic";
  /** L12: named-app identity — redeploys with the same app update it behind a stable URL. */
  app?: string;
  /** L12: true when this deploy UPDATED the named app in place (same slug/URL). */
  updated?: boolean;
  /** Identity of the accepted code generation, absent on earlier hosts. */
  revision?: string;
  /** Effective readiness route on a successful replacement. */
  healthPath?: string;
  /** Server-confirmed mount capability; absent means an older/unverified server. */
  storage?: { volumeMounted: boolean; persistentPath?: "/data"; otherWrites: "ephemeral" };
}

/** An account's own deployment as returned by GET /api/deployments (`openpouch list`). Secret-free. */
export interface OwnedDeployment {
  id: string;
  slug: string;
  status: "live" | "expired";
  url: string;
  kind?: "static" | "dynamic";
  createdAt: string;
  expiresAt: string;
  claimed: boolean;
  /** The server implements the distinct, fail-closed update route. */
  supportsExactUpdate?: boolean;
  revision?: string;
  /** The account-scoped app name can differ from the URL slug. */
  app?: string;
  /** Optional owner-only idle exemption, independent of lifecycle state. */
  alwaysOn?: boolean;
  /** Dynamic only: container lifecycle state. */
  runtimeStatus?: string;
}

export interface RunAdapterConfig {
  /** Origin of the run-d API, e.g. "https://openpouch.sh". */
  apiBase: string;
  /** Optional openpouch API key — sent as Bearer on deploys + account calls (B3). */
  apiKey?: string;
  fetchImpl?: typeof fetch;
}

export type PreviewCapacity = "open" | "full" | "busy" | "disabled" | "unavailable";
export interface Availability {
  ok: true;
  version: 1;
  scope: "new";
  anonymous: boolean;
  static: PreviewCapacity;
  build: PreviewCapacity;
  dynamic: PreviewCapacity;
  /** Hosted ordinary placement signal. Never a URL, header or instruction. */
  isolatedNode?: "open";
  /** Protocol capability only. The owned record must also opt in. */
  supportsExactUpdate: boolean;
}

function isCapacity(value: unknown): value is PreviewCapacity {
  return value === "open" || value === "full" || value === "busy" || value === "disabled" || value === "unavailable";
}

/** The service first checks global pressure, then builds, then server slots.
 * A contradictory reply must never allow an upload. Project into a fresh object
 * so clients never echo extra HTTP response fields. */
export function checkedAvailability(value: unknown): Availability {
  const data = value as Partial<Availability> | undefined;
  if (data?.ok !== true || data.version !== 1 || data.scope !== "new" ||
      typeof data.anonymous !== "boolean" || typeof data.supportsExactUpdate !== "boolean" ||
      !isCapacity(data.static) || !isCapacity(data.build) || !isCapacity(data.dynamic) ||
      (data.build !== data.static && data.build !== "disabled") ||
      (data.dynamic !== data.build && !(data.build === "open" && data.dynamic === "full"))) {
    throw new Error("availability unknown");
  }
  return { ok: true, version: 1, scope: "new", anonymous: data.anonymous,
    static: data.static, build: data.build, dynamic: data.dynamic, supportsExactUpdate: data.supportsExactUpdate,
    ...(data.isolatedNode === "open" && data.anonymous && data.dynamic === "full" && data.build === "open" &&
        data.supportsExactUpdate ? { isolatedNode: "open" as const } : {}) };
}

async function readCapacityBody(response: Response): Promise<Record<string, unknown> | null> {
  const bytes = new Uint8Array(4096);
  let length = 0;
  for await (const chunk of streamBody(response)) {
    if (chunk.length > bytes.length - length) throw new Error();
    bytes.set(chunk, length);
    length += chunk.length;
  }
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
  const parsed: unknown = JSON.parse(raw);
  // JSON.parse alone silently lets the last occurrence win. Scan the
  // validated JSON and compare decoded property names in each object.
  const scopes: Set<string>[] = [];
  for (const [t] of raw.matchAll(/"(?:\\[\s\S]|[^"\\])*"\s*:?|[{}]/g)) {
    if (t === "{") scopes.push(new Set());
    else if (t === "}") scopes.pop();
    else if (t.endsWith(":")) {
      const field = JSON.parse(t.slice(0, -1)) as string;
      const scope = scopes.at(-1);
      if (!scope || scope.has(field)) throw new Error();
      scope.add(field);
    }
  }
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
}

async function readAvailability(response: Response, hosted: boolean): Promise<Availability> {
  // Wire data cannot set the normalized field itself. Never copy or act on text.
  const wire = await readCapacityBody(response);
  const offered = hosted && wire?.["automaticNode"] === "open" && wire["secondaryOptIn"] === "open" &&
    wire["secondaryPreviews"] === true && typeof wire["secondaryInstructions"] === "string" &&
    wire["secondaryInstructions"].trim().length > 0;
  return checkedAvailability({ ...wire, isolatedNode: offered ? "open" : undefined });
}

export interface RunAdapter extends ProviderAdapter {
  /** A point-in-time read for new previews. Never send an account credential. */
  availability(signal?: AbortSignal): Promise<Availability>;
  /** A public receipt check, never an ownership or authorization decision. */
  stillTemporary?(expected: { slug: string; url: string; expiresAt: string }, signal?: AbortSignal): Promise<boolean>;
  /** Instant-lane primitive: upload a gzipped tarball, get an ephemeral preview.
   *  `env` (optional) carries the deployed app's env vars/secrets — sent in a
   *  header, never the body/URL; values must never be logged (D7). */
  instantDeploy(tarball: Uint8Array, opts?: { projectHint?: string; env?: Record<string, string>; volume?: boolean; alwaysOn?: boolean; app?: string; updateOnly?: string; baseRevision?: string; healthPath?: string }): Promise<InstantDeployResult>;
  /** Account status for the configured key (B3). Throws RunApiError(401) without a valid key. */
  whoami(): Promise<AccountStatus>;
  /** Start an email signup → pending account + a verification link is emailed. */
  signupEmail(email: string): Promise<SignupResult>;
  /** Send an inbox-authorized key replacement link, without revealing account existence. */
  recoverEmail(email: string): Promise<{ message: string }>;
  /** Complete an email signup → activates the account, returns the first API key (once). */
  verifyEmail(accountId: string, token: string): Promise<VerifyResult>;
  /** The browser URL to start GitHub signup. */
  githubStartUrl(): string;
  /** List the account's own live deployments (B3 self-service). Throws RunApiError(401) without a valid key. */
  listDeployments(signal?: AbortSignal): Promise<OwnedDeployment[]>;
  /** Private capacity for a reviewed exact update. Does not reserve a place. */
  updateAvailability?(expected: { slug: string; url: string; revision: string; app: string }, signal?: AbortSignal): Promise<PreviewCapacity | "hosted-legacy">;
  /** Delete one of the account's own deployments by slug → frees a quota slot. Throws RunApiError(401 no key / 403 not owner / 404 unknown). */
  deleteDeployment(slug: string): Promise<{ slug: string; kind?: string }>;
  /** L13 data channel: replace a named app's /data volume with the tarball's contents (owner-only; container stop-write-restart). */
  dataPush(app: string, tarball: Uint8Array): Promise<{ app: string; files: number; restarted: boolean; warning?: string }>;
  /** L13: download a named app's /data volume as a gzipped tarball (the backup primitive). */
  dataPull(app: string): Promise<Uint8Array>;
  /** Stream a completed backup without retaining the entire archive in RAM. */
  dataPullStream(app: string): Promise<AsyncIterable<Uint8Array>>;
  /** L13: list a named app's /data volume contents — names/sizes/mtimes only. */
  dataList(app: string): Promise<{ app: string; files: Array<{ path: string; bytes: number; mtime: string }>; totalBytes: number }>;
  /** B4 (staged): mint a hosted-checkout URL for a paid tier — the human pays in the browser at the MoR. Throws RunApiError(401 no key / 400 unknown plan / 503 billing disabled). */
  createCheckout(plan: string): Promise<CheckoutResult>;
}

interface RunDeploymentDTO {
  id: string;
  slug: string;
  status: DeploySummary["status"];
  url: string;
  createdAt: string;
  expiresAt: string;
  claimed: boolean;
}

async function* streamBody(response: Response): AsyncGenerator<Uint8Array> {
  if (!response.body) throw new Error("backup response has no body");
  const reader = response.body.getReader();
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) return;
      yield next.value;
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

// An exact hosted write can be stopped on either side of the build quota.
// Bind the observation to the thrown error, not to an arbitrary message,
// response property or caller-supplied hint. Never retain identifiers here.
const observedStarts = new WeakMap<RunApiError, boolean>();
export function activeUpdateHint(error: unknown): string | undefined {
  const started = error instanceof RunApiError ? observedStarts.get(error) : undefined;
  if (started === undefined) return;
  return "The host kept the original link because a request was still active. " +
    (started ? "The build counted toward your limit. " : "No build was started or counted. ") +
    "Stop. Do not retry automatically. Let all sessions finish. Polling can pause during a live session. " +
    "Review the same link, app and current revision with the owner using openpouch list --json or openpouch_list. " +
    "Keep --update-only and the reviewed revision (MCP: openpouch_update). Never retry as a create.";
}

function reportedStart(data: unknown, path: string, init: RequestInit): boolean | undefined {
  const slug = /^\/api\/deployments\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\/update$/.exec(path)?.[1];
  if (!slug || !data || typeof data !== "object" || Array.isArray(data)) return;
  const row = data as Record<string, unknown>;
  if (Object.keys(row).sort().join(",") !== "app,error,fix,ok,updateStarted,url" ||
      row["ok"] !== false || row["error"] !== "active runtime request — drain connections before updating" ||
      row["url"] !== "https://" + slug + ".openpouch.sh" || typeof row["updateStarted"] !== "boolean") return;
  const headers = new Headers(init.headers);
  const app = headers.get("x-openpouch-app");
  if (!app || app !== row["app"] || !/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(app) ||
      !/^[a-f0-9]{32}$/.test(headers.get("x-openpouch-base-revision") ?? "")) return;
  const expected = (row["updateStarted"] ? "The build counted toward your limit. " : "No build was started or counted. ") +
    "The original link is unchanged. Do not retry automatically. Confirm all sessions have ended, then check the exact link and revision before another upload.";
  if (row["fix"] === expected) return row["updateStarted"];
}

export function createRunAdapter(config: RunAdapterConfig): RunAdapter {
  const doFetch = config.fetchImpl ?? fetch;
  const base = config.apiBase.replace(/\/$/, "");
  const authHeader: Record<string, string> = config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {};

  async function rawApi(path: string, init?: RequestInit): Promise<Response> {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        ...init,
        headers: { ...authHeader, ...(init?.headers as Record<string, string> | undefined) },
      });
    } catch (e) {
      // fetch REJECTED → the request never got an HTTP answer. Surface it as a
      // classified network error (target + cause), not a generic "fetch failed".
      throw new RunNetworkError(base, networkCauseCode(e));
    }
    if (!res.ok) {
      let detail = res.statusText;
      let fix: string | undefined;
      let serverLogs: string | undefined;
      let startup: StartupIssue | undefined;
      let counted: boolean | undefined;
      try {
        const hosted409 = res.status === 409 && init?.method === "POST" && init.redirect === "error" &&
          path.endsWith("/update") && base === "https://openpouch.sh" && !!config.apiKey &&
          config.apiKey !== "anonymous" && !res.redirected && res.url === base + path &&
          /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(res.headers.get("content-type") ?? "");
        const body = (hosted409 ? await readCapacityBody(res) : await res.json()) as { ok?: unknown; error?: string; fix?: string; logs?: string; startup?: unknown; recoveryRequired?: unknown; rolledBack?: unknown };
        if (hosted409) counted = reportedStart(body, path, init);
        if (res.status === 422 && init?.method === "POST" && path === "/api/deployments" && body?.ok === false &&
            body.recoveryRequired === undefined && body.rolledBack === undefined &&
            typeof body.error === "string" && body.error.startsWith("dynamic deploy failed: ")) {
          startup = startupIssue(body.startup);
        }
        if (typeof body.error === "string" && body.error) detail = body.error;
        if (typeof body.fix === "string" && body.fix) fix = body.fix;
        // A failed build/start 422 ships the captured output — keep it (self-repair).
        if (typeof body.logs === "string") serverLogs = body.logs;
      } catch {
        // non-JSON error body
      }
      if (init?.method === "POST" && (path === "/api/deployments" || path.endsWith("/update"))) {
        // A legacy first-deploy 422 cannot identify a failing route or HTTP
        // code. Keep the guidance helpful without inventing an observation.
        if (res.status === 422 && path === "/api/deployments" && detail.startsWith("dynamic deploy failed: ")) {
          fix = detail === "dynamic deploy failed: app did not answer HTTP in time"
            ? "The host could not verify startup. Check the start command, 0.0.0.0, process.env.PORT and HTTP 200 on GET / and any separate health path. Inspect the startup output privately. Keep any existing URL and its --update-only target. Do not retry automatically."
            : detail === "dynamic deploy failed: build failed" ? startupHint({ phase: "install" })
            : detail === "dynamic deploy failed: app build failed" ? startupHint({ phase: "build" })
            : fallbackHint(res.status, detail, !config.apiKey);
        } else if ([401, 413, 429].includes(res.status) || (res.status === 503 && /capacity|lane (?:is )?full/i.test(detail))) {
          fix = fallbackHint(res.status, detail, !config.apiKey);
        } else if (res.status === 403 && (!fix || /drop --app|openpouch (?:delete|signup|upgrade)|higher tier|upgrade to/i.test(fix))) {
          fix = "Check the owning account, app name and existing rights. Keep the requested link and options. Do not downgrade protection, delete a link or buy a plan to retry.";
        }
      }
      const failure = new RunApiError(res.status, detail, fix, serverLogs, !config.apiKey, startup);
      if (counted !== undefined) observedStarts.set(failure, counted);
      throw failure;
    }
    return res;
  }

  async function api(path: string, init?: RequestInit): Promise<unknown> {
    return (await rawApi(path, init)).json();
  }

  function dataPath(app: string): string {
    return `/api/apps/${encodeURIComponent(app)}/data`;
  }

  function toDeploy(d: RunDeploymentDTO): DeploySummary {
    return {
      id: d.id,
      status: d.status,
      createdAt: d.createdAt,
      ...(d.expiresAt !== undefined ? { expiresAt: d.expiresAt } : {}),
    };
  }

  return {
    id: "openpouch-run",
    // The box API can't be asked for runtime env vars (privacy by design) —
    // inspect must not render our empty getEnvVarNames() as "no env vars".
    envIntrospection: "unavailable",

    async stillTemporary(expected, signal) {
      // Only a coherent prior guest receipt can ask about its own public slug.
      // No request to the app itself, and no credentials, redirects or account inference.
      try {
        const { slug, url, expiresAt } = expected;
        if (base !== "https://openpouch.sh" || typeof slug !== "string" ||
            !/^[a-z0-9][a-z0-9-]{0,23}-[a-z0-9]{6}$/.test(slug) ||
            url !== `https://${slug}.openpouch.sh` || typeof expiresAt !== "string" ||
            new Date(expiresAt).toISOString() !== expiresAt || signal?.aborted) return false;
        const response = await doFetch(`${base}/api/deployments/${slug}`, {
          method: "GET", credentials: "omit", redirect: "error", cache: "no-store",
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000),
        });
        if (response.redirected || !response.ok || response.status !== 200 || signal?.aborted) {
          await response.body?.cancel().catch(() => {});
          return false;
        }
        const body = await readCapacityBody(response);
        const item = body?.deployment;
        if (!body || body.ok !== true || Object.keys(body).length !== 2 ||
            !item || typeof item !== "object" || Array.isArray(item)) return false;
        const d = item as Record<string, unknown>;
        return Object.keys(d).length === 7 && d.id === slug && d.slug === slug && d.url === url &&
          d.status === "live" && d.claimed === false && d.expiresAt === expiresAt &&
          typeof d.createdAt === "string" && new Date(d.createdAt).toISOString() === d.createdAt &&
          d.createdAt < expiresAt && !signal?.aborted;
      } catch {
        return false;
      }
    },

    async availability(signal) {
      // Intentionally bypass rawApi: even an authenticated adapter must not
      // attach its credential or forward to an alternate origin.
      try {
        const endpoint = new URL(base);
        if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
            endpoint.search || endpoint.hash) throw new Error();
        const res = await doFetch(`${base}/api/availability`, {
          method: "GET", credentials: "omit", cache: "no-store", redirect: "error",
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000),
        });
        if (res.status !== 200 || !res.ok || res.redirected) {
          await res.body?.cancel().catch(() => {});
          throw new Error();
        }
        return await readAvailability(res, base === "https://openpouch.sh");
      } catch {
        // Ignore error bodies, foreign messages and the configured endpoint.
      }
      throw new Error("availability unknown");
    },

    async updateAvailability(expected, signal) {
      // Only a configured origin. Never send a credential or revision through
      // the public availability reader, a custom path or a redirect.
      try {
        const { slug, app, revision, url } = expected;
        const endpoint = new URL(base);
        if (!config.apiKey || base !== endpoint.origin || (endpoint.protocol !== "https:" &&
            !(endpoint.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname))) ||
            typeof slug !== "string" || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(slug) ||
            typeof app !== "string" || !/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(app) ||
            typeof revision !== "string" || !/^[a-f0-9]{32}$/.test(revision) ||
            typeof url !== "string" || !url.startsWith("https://" + slug + ".") || new URL(url).origin !== url ||
            signal?.aborted) throw new Error();
        const response = await doFetch(base + "/api/deployments/" + slug + "/update-availability", {
          method: "GET", headers: { ...authHeader, "x-openpouch-app": app, "x-openpouch-base-revision": revision },
          credentials: "omit", cache: "no-store", redirect: "error",
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000),
        });
        // The older hosted controller has exact, revision-checked writes but
        // no private advisory route. Never confuse that response with a lost
        // link or an access failure. This signal is NOT admission.
        if (base === "https://openpouch.sh" && url === "https://" + slug + ".openpouch.sh" &&
            response.status === 404 && !response.ok && !response.redirected &&
            response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "application/json") {
          const missing = await readCapacityBody(response);
          if (!signal?.aborted && missing && Object.keys(missing).length === 2 &&
              missing["ok"] === false && missing["error"] === "no such route") return "hosted-legacy";
          throw new Error();
        }
        if (response.status !== 200 || !response.ok || response.redirected ||
            response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
          await response.body?.cancel().catch(() => {});
          throw new Error();
        }
        const data = await readCapacityBody(response);
        if (!data || Object.keys(data).length !== 9 || data["ok"] !== true ||
            data["version"] !== 1 || data["scope"] !== "update" || data["kind"] !== "dynamic" ||
            data["slug"] !== slug || data["app"] !== app || data["revision"] !== revision || data["url"] !== url ||
            !isCapacity(data["capacity"])) throw new Error();
        return data["capacity"];
      } catch {
        throw new Error("update availability unknown");
      }
    },

    async instantDeploy(tarball, opts) {
      const headers: Record<string, string> = { "content-type": "application/gzip" };
      if (opts?.projectHint) headers["x-openpouch-project"] = opts.projectHint;
      if (opts?.healthPath) headers["x-openpouch-health-path"] = opts.healthPath;
      if (opts?.volume) headers["x-openpouch-volume"] = "1";
      if (opts?.alwaysOn) headers["x-openpouch-always-on"] = "1";
      // L12: named-app identity — same (account, app) updates behind a stable URL.
      if (opts?.app) headers["x-openpouch-app"] = opts.app;
      // Env vars / secrets ride in a header as base64(JSON) — never the body or the
      // URL. HTTPS protects them in transit; run-d injects them into the container
      // and must never log this header (D7).
      if (opts?.env !== undefined) {
        headers["x-openpouch-env"] = Buffer.from(JSON.stringify(opts.env), "utf8").toString("base64");
      }
      // Node's fetch accepts a Uint8Array body at runtime; the DOM lib types are narrower.
      const slug = opts?.updateOnly;
      const baseRevision = opts?.baseRevision;
      if (slug === undefined && baseRevision !== undefined) {
        throw new RunApiError(400, "a revision requires an exact target");
      }
      if (slug !== undefined) {
        if (typeof baseRevision !== "string" || !/^[a-f0-9]{32}$/.test(baseRevision)) {
          throw new RunApiError(400, "review the base revision before an exact update");
        }
        headers["x-openpouch-base-revision"] = baseRevision;
        if (!config.apiKey || !opts?.app || !/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(opts.app)
          || typeof slug !== "string" || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(slug)) {
          throw new RunApiError(400, "an exact update needs a key, valid app name and slug", "Check openpouch list --json.");
        }
      }
      const path = slug === undefined ? "/api/deployments" : `/api/deployments/${slug}/update`;
      const body = (await api(path, { method: "POST", headers, body: tarball as unknown as BodyInit,
        redirect: "error" })) as InstantDeployResult;
      if (slug !== undefined && (typeof body?.revision !== "string" || !/^[a-f0-9]{32}$/.test(body.revision) ||
        body.revision === baseRevision || body.id !== slug || body.slug !== slug || body.updated !== true || body.app !== opts?.app ||
        body.ownership !== "account" || body.status !== "live" || body.claimToken !== undefined || body.claimUrl !== undefined ||
        typeof body.url !== "string" || !body.url.startsWith(`https://${slug}.`))) {
        throw new RunApiError(502, "update outcome unconfirmed", "Check the original link and openpouch list --json before retrying. Never fall back to create.");
      }
      return body;
    },

    async createCheckout(plan: string): Promise<CheckoutResult> {
      const reply = await rawApi("/api/billing/checkout", {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ plan }),
      });
      if (reply.status !== 201) {
        throw new RunApiError(502, "checkout outcome unconfirmed", "Check the account before any new checkout request.");
      }
      return (await reply.json()) as CheckoutResult;
    },

    async whoami(): Promise<AccountStatus> {
      return (await api("/api/account")) as AccountStatus;
    },

    async listDeployments(signal?: AbortSignal): Promise<OwnedDeployment[]> {
      const { deployments } = (await api("/api/deployments", { redirect: "error", cache: "no-store",
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000) })) as { deployments: OwnedDeployment[] };
      return deployments;
    },

    async deleteDeployment(slug: string): Promise<{ slug: string; kind?: string }> {
      const body = (await api(`/api/deployments/${slug}`, { method: "DELETE" })) as { slug: string; kind?: string };
      return { slug: body.slug, ...(body.kind ? { kind: body.kind } : {}) };
    },

    async dataPush(app: string, tarball: Uint8Array): Promise<{ app: string; files: number; restarted: boolean; warning?: string }> {
      // Contents are customer data (D7): they travel in the body over HTTPS and
      // are never logged on either side.
      return (await api(dataPath(app), {
        method: "PUT",
        headers: { "content-type": "application/gzip" },
        body: tarball as unknown as BodyInit,
      })) as { app: string; files: number; restarted: boolean; warning?: string };
    },

    async dataPull(app: string): Promise<Uint8Array> {
      const res = await rawApi(dataPath(app));
      const chunks: Uint8Array[] = []; let total = 0;
      for await (const chunk of streamBody(res)) {
        total += chunk.byteLength;
        if (total > 512 * 1024 * 1024) throw new Error("buffered backup exceeds 512 MiB; use dataPullStream");
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    },

    async dataPullStream(app: string): Promise<AsyncIterable<Uint8Array>> {
      return streamBody(await rawApi(dataPath(app), { signal: AbortSignal.timeout(300_000) }));
    },

    async dataList(app: string): Promise<{ app: string; files: Array<{ path: string; bytes: number; mtime: string }>; totalBytes: number }> {
      return (await api(`${dataPath(app)}?list=1`)) as {
        app: string;
        files: Array<{ path: string; bytes: number; mtime: string }>;
        totalBytes: number;
      };
    },

    async signupEmail(email: string): Promise<SignupResult> {
      return (await api("/api/accounts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email }),
      })) as SignupResult;
    },

    async recoverEmail(email: string): Promise<{ message: string }> {
      return await api("/api/accounts/recovery", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email }),
      }) as { message: string };
    },

    async verifyEmail(accountId: string, token: string): Promise<VerifyResult> {
      return (await api("/api/accounts/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ account: accountId, token }),
      })) as VerifyResult;
    },

    githubStartUrl(): string {
      return `${base}/api/auth/github/start`;
    },

    async listServices(): Promise<ServiceSummary[]> {
      // The instant lane has no "list all" surface; services are addressed by id (slug).
      return [];
    },

    async getService(serviceId: string): Promise<ServiceSummary> {
      const { deployment } = (await api(`/api/deployments/${serviceId}`)) as { deployment: RunDeploymentDTO };
      return { id: deployment.slug, name: deployment.slug, url: deployment.url };
    },

    async getRecentDeploys(serviceId: string): Promise<DeploySummary[]> {
      const { deployment } = (await api(`/api/deployments/${serviceId}`)) as { deployment: RunDeploymentDTO };
      return [toDeploy(deployment)];
    },

    async getEnvVarNames(): Promise<EnvVarStatus[]> {
      // Deliberately empty: the box never exposes env var names/values via the
      // API (the deployment GET is reachable without auth — even NAMES can leak
      // intent, e.g. STRIPE_SECRET_KEY). The names passed at deploy time are
      // recorded client-side in deploy.evidence.json (`envVarNames`) and shown
      // by `openpouch inspect` as `deployProvided`. `envIntrospection:
      // "unavailable"` (below) tells consumers this [] means "cannot look",
      // not "none exist" (OpenClaw 2026-07-05 #2).
      return [];
    },

    async getLogs(serviceId: string, opts?: { limit?: number }): Promise<LogLine[]> {
      const { logs } = (await api(`/api/deployments/${serviceId}/logs`)) as { logs: LogLine[] };
      return opts?.limit ? logs.slice(-opts.limit) : logs;
    },

    triggerDeploy(): Promise<DeploySummary> {
      // The generic Git redeploy operation has no safe mapping to a folder upload.
      throw new RunApiError(400, "Git redeploy is unavailable for instant previews", "Check the owning account and original URL. Use a known project version and --update-only on a compatible service.");
    },

    async getDeploy(_serviceId: string, deployId: string): Promise<DeploySummary> {
      const { deployment } = (await api(`/api/deployments/${deployId}`)) as { deployment: RunDeploymentDTO };
      return toDeploy(deployment);
    },
  };
}
