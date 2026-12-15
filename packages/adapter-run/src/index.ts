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

export class RunApiError extends Error {
  readonly category: ErrorCategory;
  readonly status: number;
  readonly fix: string;
  /** Build/startup output the server captured for a failed deploy (422 body
   *  carries up to 4000 chars) — the agent's self-repair loop needs the CAUSE
   *  in hand, because the failed record is removed server-side and cannot be
   *  fetched via `logs` afterwards (OpenClaw suite run 2026-07-05, P1). */
  readonly serverLogs?: string;
  constructor(status: number, detail: string, fix?: string, serverLogs?: string, anonymous?: boolean) {
    const category: ErrorCategory = status === 401 ? "auth" : status === 429 || status === 413 ? "quota" : "provider";
    super(`openpouch-run ${status}: ${detail}`);
    this.name = "RunApiError";
    this.status = status;
    this.category = category;
    if (serverLogs !== undefined && serverLogs.trim() !== "") this.serverLogs = serverLogs;
    this.fix = fix ?? fallbackHint(status, detail, !!anonymous);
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
    static: data.static, build: data.build, dynamic: data.dynamic, supportsExactUpdate: data.supportsExactUpdate };
}

async function readAvailability(response: Response): Promise<Availability> {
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
  return checkedAvailability(parsed);
}

export interface RunAdapter extends ProviderAdapter {
  /** A point-in-time read for new previews. Never send an account credential. */
  availability(): Promise<Availability>;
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
  listDeployments(): Promise<OwnedDeployment[]>;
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
      try {
        const body = (await res.json()) as { error?: string; fix?: string; logs?: string };
        if (typeof body.error === "string" && body.error) detail = body.error;
        if (typeof body.fix === "string" && body.fix) fix = body.fix;
        // A failed build/start 422 ships the captured output — keep it (self-repair).
        if (typeof body.logs === "string") serverLogs = body.logs;
      } catch {
        // non-JSON error body
      }
      if (init?.method === "POST" && (path === "/api/deployments" || path.endsWith("/update"))) {
        if ([401, 413, 429].includes(res.status) || (res.status === 503 && /capacity|lane (?:is )?full/i.test(detail))) {
          fix = fallbackHint(res.status, detail, !config.apiKey);
        } else if (res.status === 403 && (!fix || /drop --app|openpouch (?:delete|signup|upgrade)|higher tier|upgrade to/i.test(fix))) {
          fix = "Check the owning account, app name and existing rights. Keep the requested link and options. Do not downgrade protection, delete a link or buy a plan to retry.";
        }
      }
      throw new RunApiError(res.status, detail, fix, serverLogs, !config.apiKey);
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

    async availability() {
      // Intentionally bypass rawApi: even an authenticated adapter must not
      // attach its credential or forward to an alternate origin.
      try {
        const endpoint = new URL(base);
        if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
            endpoint.search || endpoint.hash) throw new Error();
        const res = await doFetch(`${base}/api/availability`, {
          method: "GET", credentials: "omit", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(6000),
        });
        if (res.status !== 200 || !res.ok || res.redirected) {
          await res.body?.cancel().catch(() => {});
          throw new Error();
        }
        return await readAvailability(res);
      } catch {
        // Ignore error bodies, foreign messages and the configured endpoint.
      }
      throw new Error("availability unknown");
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
      return (await api("/api/billing/checkout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ plan }),
      })) as CheckoutResult;
    },

    async whoami(): Promise<AccountStatus> {
      return (await api("/api/account")) as AccountStatus;
    },

    async listDeployments(): Promise<OwnedDeployment[]> {
      const { deployments } = (await api("/api/deployments", { redirect: "error", signal: AbortSignal.timeout(6000) })) as { deployments: OwnedDeployment[] };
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
