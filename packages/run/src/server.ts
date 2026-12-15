import { constants, createReadStream, existsSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { randomBytes } from "node:crypto";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdir, open, readdir, rename, rm, stat, statfs } from "node:fs/promises";
import { join, relative } from "node:path";
import { AccountStore, canonicalEmail, type BillingState, type PendingClaim } from "./accounts.js";
import { decodeAppEnvironment } from "./input.js";
import { validateRunConfig } from "./config-validation.js";
import { AccessLogActivity } from "./activity.js";
import { type BillingConfig, type BillingProvider, PaddleBilling, billingConfigFromEnv } from "./billing.js";
import { Counters } from "./counters.js";
import { constantTimeEqual, parseBearer } from "./auth.js";
import { classifyUpload } from "./detect.js";
import { DockerEngine, spawnCollect, type ContainerEngine } from "./engine.js";
import { WrapperEngine } from "./engine-wrapper.js";
import { DeployFailedError, UnsafeRuntimeError, Orchestrator } from "./orchestrator.js";
import { PortPool } from "./ports.js";
import { probeHttp, probeLegacyListener, proxyRequest, proxyUpgrade } from "./proxy.js";
import { type GithubApi, githubAuthorizeUrl, githubOAuthApi } from "./github.js";
import { type Mailer, type SmtpConfig, createMailer } from "./mailer.js";
import { checkQuota, DEFAULT_ACCOUNT_TIER, resolveTier, tiersFromEnv, type TierTable } from "./quota.js";
import { CaddyAdminRouter, type CaddyRouter } from "./router.js";
import { sanitizeHint, Store, type DeploymentKind, type DeploymentRecord } from "./store.js";
import { FileTransaction, MutationLease, assertNoInterruptedTransactions, installVolume, restoreVolume, snapshotVolume } from "./transactions.js";
import { assertSafeTree, countFiles, extractTarball } from "./tar.js";

/** M2 dynamic-lane knobs (container runtime + routing). See ADR §8. */
export interface DynamicConfig {
  /** Base image, pre-pulled on the box. */
  image: string;
  /** "uid:gid" the container runs as (default = run-d's own uid so bind-mount writes work). */
  user: string;
  /** Egress-filtered docker network. */
  network: string;
  /** Host port range for published containers. */
  portMin: number;
  portMax: number;
  /** Scale-to-zero: stop a container after this idle time. */
  idleMs: number;
  healthTimeoutMs: number;
  buildTimeoutMs: number;
  /** Max concurrently running dynamic containers (RAM guard). */
  maxRunningDynamic: number;
  /** Caddy admin API origin. */
  caddyAdmin: string;
  /** @id of the managed Caddy route. */
  routeId: string;
  /** Port the app listens on inside the container (PORT env). */
  containerPort: number;
  memory: string;
  cpus: string;
  buildMemory: string;
  buildCpus: string;
  pidsLimit: number;
  /**
   * B1 privilege model. Empty (default) → drive `docker` directly (dev/tests;
   * root-equivalent, only acceptable behind the dormant flag). On the box, set
   * to the sudo-gated wrapper, e.g. "sudo /usr/local/sbin/op-docker", so run-d
   * never touches the Docker socket and cannot inject docker flags. The wrapper
   * owns the hardened profile; the values above apply only to the direct path.
   */
  dockerCmd: string;
}

export interface RunConfig {
  dataDir: string;
  port: number;
  /** Bare domain previews live under, e.g. "openpouch.sh" → <slug>.openpouch.sh. */
  baseDomain: string;
  /** Public origin for claim links, e.g. "https://openpouch.sh". */
  publicBase: string;
  maxBytes: number;
  /** Positive ceiling on the DECOMPRESSED tarball size (gzip-bomb guard). */
  maxUnpackedBytes: number;
  /** Free bytes to keep in addition to the deployment workspace. Zero disables the operator floor. */
  minFreeBytes: number;
  ratePerHour: number;
  ratePerDay: number;
  /** Global ceiling on concurrent live deployments (disk-exhaustion guard). */
  maxDeployments: number;
  /** Operator token for /api/admin/* (force takedown). Empty disables admin routes. */
  adminToken: string;
  /** Where abuse reports are reachable (shown in 410/abuse copy). */
  abuseContact: string;
  /** M2: run uploaded Node apps in containers. OFF → behaves exactly like M1 (static only). */
  dynamicEnabled: boolean;
  /** Separate, lower ceiling on dynamic deployments (each can pull a large node_modules). */
  maxDynamicDeployments: number;
  dynamic: DynamicConfig;
  /** B3 account subsystem (D16). */
  accounts: AccountConfig;
  /** B3 email delivery over SMTP. Dormant when host is empty (→ OutboxMailer spool). */
  smtp: SmtpConfig;
  /**
   * D25 usage-based persistence (staged for 0.3.0). `accessLogPath` points at
   * Caddy's JSON access log so STATIC-lane requests count as activity; empty
   * disables the tailer (fail-safe: nothing expires for lack of measurement).
   */
  persistence: {
    inactivityMs: number;
    inactivityWarnLeadMs: number;
    accessLogPath: string;
  };
  /** B4 billing (MoR). `provider: ""` keeps every billing route disabled. */
  billing: BillingConfig;
}

/** B3: account/API-key/quota subsystem (SSOT D16). */
export interface AccountConfig {
  /**
   * Key-gating switch (D16's "anonymous instant lane → key-gated"). Default OFF
   * so the agent-first flow (PRD R5) survives: no key needed to deploy. Flip ON
   * to require an API key for every deploy (abuse lever) — still agent-usable,
   * never a CAPTCHA (R8): keyless requests get a 401 with a create-a-key fix.
   */
  requireKey: boolean;
  /** Tier table (configurable via OPENPOUCH_TIERS_JSON; numbers provisional, D16). */
  tiers: TierTable;
  /** Email-verification token lifetime. */
  verifyTtlMs: number;
  /** Public origin for verification/claim links (defaults to publicBase). */
  publicBase: string;
  /** GitHub OAuth (dormant unless both client id + secret are set). */
  githubClientId: string;
  githubClientSecret: string;
  /** OAuth redirect URI registered with the GitHub app. */
  githubCallbackUrl: string;
  /**
   * DEV ONLY: include the raw email-verification token in the signup HTTP
   * response (so local/dogfood flows work without a real mailer). Never enable
   * in production — the token is a capability secret. Default OFF.
   */
  devExposeTokens: boolean;
}

/** Default container user = run-d's own uid:gid (so it can write the bind-mounted site dir). */
function selfUser(): string {
  const getuid = process.getuid;
  const getgid = process.getgid;
  if (typeof getuid === "function" && typeof getgid === "function") return `${getuid.call(process)}:${getgid.call(process)}`;
  return "";
}

export function configFromEnv(env: Record<string, string | undefined>): RunConfig {
  const baseDomain = env.OPENPOUCH_RUN_BASE_DOMAIN ?? "openpouch.sh";
  const publicBase = env.OPENPOUCH_RUN_PUBLIC_BASE ?? `https://${baseDomain}`;
  const { tiers, warning } = tiersFromEnv(env);
  if (warning) throw new Error("invalid OPENPOUCH_TIERS_JSON configuration");
  const reserve = env.OPENPOUCH_RUN_MIN_FREE_BYTES ?? "0";
  if (!/^(?:0|[1-9][0-9]*)$/.test(reserve)) throw new Error("invalid run-d configuration: minFreeBytes");
  const config: RunConfig = {
    dataDir: env.OPENPOUCH_RUN_DATA_DIR ?? "/var/openpouch",
    port: Number(env.OPENPOUCH_RUN_PORT ?? "8787"),
    baseDomain,
    publicBase,
    minFreeBytes: Number(reserve),
    maxBytes: Number(env.OPENPOUCH_RUN_MAX_BYTES ?? String(25 * 1024 * 1024)),
    maxUnpackedBytes: Number(env.OPENPOUCH_RUN_MAX_UNPACKED_BYTES ?? String(512 * 1024 * 1024)),
    ratePerHour: Number(env.OPENPOUCH_RUN_RATE_HOUR ?? "10"),
    ratePerDay: Number(env.OPENPOUCH_RUN_RATE_DAY ?? "30"),
    maxDeployments: Number(env.OPENPOUCH_RUN_MAX_DEPLOYMENTS ?? "500"),
    adminToken: env.OPENPOUCH_RUN_ADMIN_TOKEN ?? "",
    abuseContact: env.OPENPOUCH_RUN_ABUSE_CONTACT ?? "abuse@openpouch.sh",
    dynamicEnabled: env.OPENPOUCH_RUN_DYNAMIC_ENABLED === "1",
    maxDynamicDeployments: Number(env.OPENPOUCH_RUN_MAX_DYNAMIC ?? "50"),
    dynamic: {
      image: env.OPENPOUCH_RUN_IMAGE ?? "node:22-alpine",
      user: env.OPENPOUCH_RUN_CONTAINER_USER ?? selfUser(),
      network: env.OPENPOUCH_RUN_NETWORK ?? "op-egress",
      portMin: Number(env.OPENPOUCH_RUN_PORT_MIN ?? "20000"),
      portMax: Number(env.OPENPOUCH_RUN_PORT_MAX ?? "20999"),
      idleMs: Number(env.OPENPOUCH_RUN_IDLE_MS ?? String(15 * 60_000)),
      healthTimeoutMs: Number(env.OPENPOUCH_RUN_HEALTH_TIMEOUT_MS ?? "45000"),
      buildTimeoutMs: Number(env.OPENPOUCH_RUN_BUILD_TIMEOUT_MS ?? "120000"),
      maxRunningDynamic: Number(env.OPENPOUCH_RUN_MAX_RUNNING ?? "12"),
      caddyAdmin: env.OPENPOUCH_RUN_CADDY_ADMIN ?? "http://127.0.0.1:2019",
      routeId: env.OPENPOUCH_RUN_ROUTE_ID ?? "openpouch_dynamic",
      containerPort: Number(env.OPENPOUCH_RUN_CONTAINER_PORT ?? "8080"),
      memory: env.OPENPOUCH_RUN_MEM ?? "256m",
      cpus: env.OPENPOUCH_RUN_CPUS ?? "0.5",
      buildMemory: env.OPENPOUCH_RUN_BUILD_MEM ?? "512m",
      buildCpus: env.OPENPOUCH_RUN_BUILD_CPUS ?? "1",
      pidsLimit: Number(env.OPENPOUCH_RUN_PIDS ?? "128"),
      dockerCmd: env.OPENPOUCH_RUN_DOCKER_CMD ?? "",
    },
    accounts: {
      requireKey: env.OPENPOUCH_RUN_REQUIRE_KEY === "1",
      tiers,
      verifyTtlMs: Number(env.OPENPOUCH_RUN_VERIFY_TTL_MS ?? String(24 * 3_600_000)),
      publicBase: env.OPENPOUCH_RUN_ACCOUNT_PUBLIC_BASE ?? publicBase,
      githubClientId: env.OPENPOUCH_RUN_GITHUB_CLIENT_ID ?? "",
      githubClientSecret: env.OPENPOUCH_RUN_GITHUB_CLIENT_SECRET ?? "",
      githubCallbackUrl: env.OPENPOUCH_RUN_GITHUB_CALLBACK_URL ?? `${publicBase}/api/auth/github/callback`,
      devExposeTokens: env.OPENPOUCH_RUN_DEV_TOKENS === "1",
    },
    smtp: {
      host: env.OPENPOUCH_RUN_SMTP_HOST ?? "",
      port: Number(env.OPENPOUCH_RUN_SMTP_PORT ?? "587"),
      user: env.OPENPOUCH_RUN_SMTP_USER ?? "",
      pass: env.OPENPOUCH_RUN_SMTP_PASS ?? "",
      from: env.OPENPOUCH_RUN_SMTP_FROM ?? `openpouch <noreply@${baseDomain}>`,
      secure: env.OPENPOUCH_RUN_SMTP_SECURE === "1",
    },
    persistence: {
      inactivityMs: Number(env.OPENPOUCH_RUN_INACTIVITY_DAYS ?? "90") * 24 * 3_600_000,
      inactivityWarnLeadMs: Number(env.OPENPOUCH_RUN_INACTIVITY_WARN_DAYS ?? "7") * 24 * 3_600_000,
      accessLogPath: env.OPENPOUCH_RUN_ACCESS_LOG ?? "",
    },
    billing: billingConfigFromEnv(env),
  };
  validateRunConfig(config);
  return config;
}

/** In-memory per-IP sliding-window limiter. Process-local — fine for one box. */
export class RateLimiter {
  private hits = new Map<string, number[]>();
  constructor(private readonly perHour: number, private readonly perDay: number) {}
  allow(ip: string, now: number): boolean {
    const arr = (this.hits.get(ip) ?? []).filter((t) => now - t < 24 * 3_600_000);
    const lastHour = arr.filter((t) => now - t < 3_600_000).length;
    if (arr.length >= this.perDay || lastHour >= this.perHour) {
      this.hits.set(ip, arr);
      return false;
    }
    arr.push(now);
    this.hits.set(ip, arr);
    return true;
  }
  /** Drop IPs with no hits in the last 24h, so the map can't grow unbounded over
   *  the box's lifetime. Called from the periodic sweep. */
  prune(now: number): void {
    for (const [ip, arr] of this.hits) {
      if (!arr.some((t) => now - t < 24 * 3_600_000)) this.hits.delete(ip);
    }
  }
  /** Number of tracked IPs (introspection / tests). */
  get size(): number {
    return this.hits.size;
  }
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** Leave room for one extraction plus a separate static publication. This
 * conservative admission threshold is not a filesystem quota on running apps. */
function deploymentFloor(config: RunConfig): bigint {
  return config.minFreeBytes ? BigInt(config.minFreeBytes) + 2n * BigInt(config.maxUnpackedBytes) : 0n;
}

async function availableDataBytes(dir: string): Promise<bigint> {
  const disk = await statfs(dir, { bigint: true });
  return disk.bavail * disk.bsize;
}

/**
 * Necessary hosting constraints at link creation, not a reservation. Count
 * current deployments once, then add only unused slots for each subscriber
 * and the prospective buyer. Fail closed on unknown commitments. Volume bytes
 * are deliberately conservative: compare the full allowances with free space.
 */
export function hasCheckoutCapacity(config: RunConfig, deployments: DeploymentRecord[],
  commitments: Array<{ id: string; tier: string }>, freeBytes: bigint): boolean {
  const limits = config.dynamic;
  let live = deployments.length;
  let dynamic = 0;
  let warm = 0;
  let storage = deploymentFloor(config);
  const usage = new Map<string, { live: number; dynamic: number; warm: number }>();
  for (const deployment of deployments) {
    const server = deployment.kind === "dynamic";
    const pinned = server && deployment.alwaysOn === true;
    if (server) dynamic++;
    if (pinned) warm++;
    if (!deployment.accountId || deployment.shadowFor || deployment.status !== "live") continue;
    const owned = usage.get(deployment.accountId) ?? { live: 0, dynamic: 0, warm: 0 };
    owned.live++;
    if (server) owned.dynamic++;
    if (pinned) owned.warm++;
    usage.set(deployment.accountId, owned);
  }
  for (const { id, tier } of commitments) {
    if (!Object.hasOwn(config.accounts.tiers, tier)) return false;
    const plan = config.accounts.tiers[tier]!;
    if (plan.maxAlwaysOn > plan.maxDynamic || plan.maxDynamic > plan.maxLiveDeployments ||
        plan.maxBytes > config.maxBytes || (plan.maxDynamic > 0 && (!config.dynamicEnabled || !limits.maxRunningDynamic))) return false;
    const used = usage.get(id);
    live += Math.max(0, plan.maxLiveDeployments - (used?.live ?? 0));
    dynamic += Math.max(0, plan.maxDynamic - (used?.dynamic ?? 0));
    warm += Math.max(0, plan.maxAlwaysOn - (used?.warm ?? 0));
    storage += BigInt(plan.volumeMaxBytes);
  }
  return live <= config.maxDeployments && dynamic <= config.maxDynamicDeployments &&
    dynamic <= limits.portMax - limits.portMin + 1 && warm <= limits.maxRunningDynamic &&
    (warm < limits.maxRunningDynamic || dynamic <= warm) && storage <= freeBytes;
}

function storageCapability(record: DeploymentRecord) {
  const mounted = record.kind === "dynamic" && record.volumeProject !== undefined;
  return { volumeMounted: mounted, ...(mounted ? { persistentPath: "/data" as const } : {}), otherWrites: "ephemeral" as const };
}

/**
 * Constant-time check of the operator admin token. Empty configured token → the
 * admin surface is disabled (always false). A missing/array header compares as
 * empty → false. Avoids the early-exit timing oracle of a bare `!==`.
 */
function adminTokenMatches(header: string | string[] | undefined, adminToken: string): boolean {
  if (adminToken === "") return false;
  return constantTimeEqual(typeof header === "string" ? header : "", adminToken);
}

export function clientIp(req: IncomingMessage): string {
  // X-Forwarded-For is client-controllable, so the LEFT-most value is spoofable
  // ("X-Forwarded-For: 9.9.9.9" would defeat the per-IP rate limiter by rotating
  // fake IPs, and poison abuse-report attribution). run-d always sits behind our
  // own Caddy, which APPENDS the real peer as the right-most hop — so trust the
  // right-most entry, which the attacker cannot control. Direct (no-proxy) calls
  // have no XFF and fall back to the socket peer.
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.length > 0) {
    const hops = xff.split(",");
    const last = hops[hops.length - 1]!.trim();
    if (last.length > 0) return last;
  }
  return req.socket.remoteAddress ?? "unknown";
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("payload too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" });
  res.end(text);
}

/** Public view of a record — never leaks the capability tokens. */
function publicRecord(r: ReturnType<Store["get"]>, cfg: RunConfig) {
  if (!r) return null;
  return {
    id: r.id,
    slug: r.slug,
    status: r.status,
    url: `https://${r.slug}.${cfg.baseDomain}`,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
    claimed: r.claimed,
  };
}

/**
 * Owner's view for `openpouch list` (B3 self-service). Richer than publicRecord
 * (adds kind + dynamic runtimeStatus so the agent can see what's running) but,
 * like it, NEVER leaks a capability token (claim/mgmt), the accountId, or any
 * container internal (containerId/hostPort/startCmd) — D7.
 */
function ownedRecord(r: NonNullable<ReturnType<Store["get"]>>, cfg: RunConfig) {
  return {
    id: r.id,
    slug: r.slug,
    status: r.status,
    url: `https://${r.slug}.${cfg.baseDomain}`,
    kind: r.kind,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
    claimed: r.claimed,
    supportsExactUpdate: true,
    revision: r.revision,
    ...(r.runtimeStatus ? { runtimeStatus: r.runtimeStatus } : {}),
    // L12: named app — redeploys with the same --app update it behind this URL.
    ...(r.app !== undefined ? { app: r.app } : {}),
  };
}

/** Injectable collaborators (tests pass fakes; production builds the real ones). */
export interface RunServerDeps {
  /** Available data-filesystem bytes for a single admission snapshot. */
  availableBytes?: (dir: string) => Promise<bigint>;
  engine?: ContainerEngine;
  router?: CaddyRouter;
  probe?: (port: number, path?: string) => Promise<boolean>;
  log?: (msg: string) => void;
  /** B3: delivers email-verification links (default = OutboxMailer to disk). */
  mailer?: Mailer;
  /** B3: GitHub OAuth (default = real api when configured; tests pass a fake). */
  githubApi?: GithubApi;
  /** B4: MoR billing provider (default = PaddleBilling when configured; tests pass a fake). */
  billing?: BillingProvider;
  /** M-1: aggregate daily counters (default = Counters persisting to the data dir). */
  counters?: Counters;
}

export interface RunServer {
  server: Server;
  store: Store;
  /** B3: account/API-key/quota registry. */
  accounts: AccountStore;
  config: RunConfig;
  /** Present iff dynamicEnabled — owns the M2 container lifecycle. */
  orchestrator?: Orchestrator;
  /** Run one expiry sweep now (also tears down expired containers/routes). Used by the interval and tests. */
  sweep: (now?: number) => Promise<string[]>;
}

export async function createRunServer(config: RunConfig, deps: RunServerDeps = {}): Promise<RunServer> {
  validateRunConfig(config);
  await assertNoInterruptedTransactions(config.dataDir);
  const availableBytes = deps.availableBytes ?? availableDataBytes;
  async function capacity(workspace = 0n): Promise<"full" | "unavailable" | null> {
    if (!config.minFreeBytes) return null;
    try {
      const room = await availableBytes(config.dataDir);
      if (typeof room !== "bigint" || room < 0n) return "unavailable";
      const floor = deploymentFloor(config);
      const data = BigInt(config.minFreeBytes) + workspace;
      return room < (floor > data ? floor : data) ? "full" : null;
    } catch { return "unavailable"; }
  }
  // Only terminal refusals. Availability reads, authentication failures, plan
  // limits and failed starts have different meanings. Never count them here.
  function storageRefused(res: ServerResponse, scope: "deploy" | "data", pressure: "full" | "unavailable") {
    counters.bump("admissionRefused", scope + (pressure === "full" ? "Storage" : "StorageUnknown"));
    return sendJson(res, 503, { ok: false, error: "storage capacity temporarily unavailable",
      fix: "Keep your current URL and backup. Check availability later or contact support." });
  }
  const mutations = new MutationLease();
  const releases = new WeakMap<ServerResponse, () => void>();
  const store = new Store({
    dataDir: config.dataDir,
    inactivityMs: config.persistence.inactivityMs,
    inactivityWarnLeadMs: config.persistence.inactivityWarnLeadMs,
  });
  // `now` runs the one-time D25 migration: pre-feature account-owned records
  // start their activity clock at rollout, so nobody loses an app to a late meter.
  await store.init(Date.now());
  const accounts = new AccountStore({ dataDir: config.dataDir, verifyTtlMs: config.accounts.verifyTtlMs });
  await accounts.init();
  // Static-lane activity source (D25): tail Caddy's JSON access log. Dormant
  // when unconfigured — then static apps simply never age out (fail-safe).
  const staticActivity = config.persistence.accessLogPath
    ? new AccessLogActivity(config.persistence.accessLogPath, config.baseDomain, (m) => deps.log?.(m))
    : null;
  const limiter = new RateLimiter(config.ratePerHour, config.ratePerDay);

  // B3: email delivery — real SMTP mailer when a host is configured, else the disk spool.
  const mailer: Mailer = deps.mailer ?? createMailer({ smtp: config.smtp, dataDir: config.dataDir });
  // B4 billing (staged): dormant unless a provider is configured. Payment stays
  // a HUMAN moment — these routes only mint checkout URLs and consume webhooks.
  const billing: BillingProvider | null = deps.billing ?? (config.billing.provider === "paddle" ? new PaddleBilling(config.billing) : null);
  // M-1: aggregate daily tallies (never per-user/per-IP); a bump can never fail a request.
  const counters = deps.counters ?? new Counters({ dataDir: config.dataDir, onError: (m) => deps.log?.(m) });
  await counters.init();
  /** Applied webhook event ids (idempotency). Lifetime-bounded via prune below. */
  const billingEventIds = new Map<string, number>();
  const billingMutations = new MutationLease();

  // B3: GitHub OAuth is dormant unless both client id + secret are configured.
  const githubConfigured = config.accounts.githubClientId !== "" && config.accounts.githubClientSecret !== "";
  const githubApi: GithubApi | undefined =
    deps.githubApi ??
    (githubConfigured
      ? githubOAuthApi({ clientId: config.accounts.githubClientId, clientSecret: config.accounts.githubClientSecret })
      : undefined);
  /** Short-lived OAuth state tokens (CSRF guard), process-local. */
  const oauthStates = new Map<string, number>();
  const OAUTH_STATE_TTL_MS = 10 * 60_000;

  let orchestrator: Orchestrator | undefined;
  if (config.dynamicEnabled) {
    const d = config.dynamic;
    const engine =
      deps.engine ??
      (d.dockerCmd !== ""
        ? // B1: privileged wrapper owns the hardened profile (no Docker socket for run-d).
          new WrapperEngine(d.dockerCmd)
        : new DockerEngine({
            image: d.image,
            user: d.user,
            network: d.network,
            memory: d.memory,
            cpus: d.cpus,
            pidsLimit: d.pidsLimit,
            buildMemory: d.buildMemory,
            buildCpus: d.buildCpus,
            buildTimeoutMs: d.buildTimeoutMs,
            containerPort: d.containerPort,
          }));
    const router = deps.router ?? new CaddyAdminRouter({ adminBase: d.caddyAdmin, upstream: `127.0.0.1:${config.port}`, routeId: d.routeId });
    orchestrator = new Orchestrator({
      store,
      engine,
      router,
      ports: new PortPool(d.portMin, d.portMax),
      probe: deps.probe ?? probeHttp,
      legacyProbe: deps.probe ?? probeLegacyListener,
      config: { baseDomain: config.baseDomain, idleMs: d.idleMs, healthTimeoutMs: d.healthTimeoutMs, maxRunningDynamic: d.maxRunningDynamic },
      log: deps.log,
      onWake: () => counters.bump("wakes"),
      onExitCheck: (outcome) => counters.bump("runtimeExit", outcome),
    });
  }

  store.beforeRemove = async (record) => {
    if (!orchestrator || (record.kind !== "dynamic" && record.runtimeStatus === undefined)) return;
    orchestrator.setMaintenance([record.slug], true);
    try {
      await orchestrator.releaseContainer(record);
      await store.update(record.id, { runtimeStatus: "failed" });
    }
    catch (error) { orchestrator.setMaintenance([record.slug], false); throw error; }
  };

  const server = createHttpServer((req, res) => {
    handle(req, res).catch((err) => {
      const status = (err as { statusCode?: number }).statusCode ?? 500;
      if (!res.headersSent) sendJson(res, status >= 400 && status < 600 ? status : 500, { ok: false, error: status === 400 ? "invalid request" : status === 413 ? "payload too large" : "request failed; check operator diagnostics" });
      else res.destroy();
    });
  });

  // WebSocket (and other `Upgrade`) handshakes arrive on the server's `upgrade`
  // event, not the request handler — proxy them to the dynamic app's container
  // (waking it from idle if needed). Only dynamic hosts support upgrades; the
  // apex/api and static hosts get the socket closed.
  server.on("upgrade", (req, socket, head) => {
    void (async () => {
      const dynamic = orchestrator?.dynamicRecordForHost(req.headers.host);
      if (!orchestrator || !dynamic) {
        socket.destroy();
        return;
      }
      store.touchActivity(dynamic.id, Date.now()).catch(() => {});
      try {
        const port = await orchestrator.ensureRunning(dynamic, Date.now());
        const containerId = dynamic.containerId;
        if (!containerId) { socket.destroy(); return; }
        const { slug } = dynamic;
        const activity = orchestrator.trackUpgrade(slug, containerId, port);
        proxyUpgrade(req, socket, head, port, {
          onClientActivity: () => activity(Date.now()),
          onUnavailable: orchestrator.trackRefusal(dynamic, port),
        });
      } catch {
        socket.destroy();
      }
    })();
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Dynamic lane (M2): a request whose Host is a dynamic slug is reverse-proxied
    // to that app's container — waking it from idle-stop if needed. Apex/api and
    // static-slug hosts (the latter never reach run-d) fall through to the API below.
    if (orchestrator) {
      const dynamic = orchestrator.dynamicRecordForHost(req.headers.host);
      if (dynamic) {
        // D25: every dynamic request is activity — damped write, never blocks the proxy.
        store.touchActivity(dynamic.id, Date.now()).catch(() => {});
        try {
          const port = await orchestrator.ensureRunning(dynamic, Date.now());
          const refused = orchestrator.trackRefusal(dynamic, port);
          proxyRequest(req, res, port, {
            // Container went away mid-flight: same white-label 502 as a wake error.
            onUnavailable: (r, err) => {
              refused(err);
              deps.log?.(`502 ${req.headers.host ?? "?"}: ${err?.message ?? "upstream not responding"}`);
              send502Unavailable(r);
            },
          });
        } catch (err) {
          // END CUSTOMER-visible (the app's own URL, failed to wake from idle): a
          // neutral white-label page (D24 / PRD R11) — never openpouch branding nor
          // the internal error detail (D7). The agent debugs via logs/inspect, not
          // this surface, so keep the cause server-side only.
          if (res.destroyed || res.writableEnded || req.socket.destroyed) return;
          deps.log?.(`502 ${req.headers.host ?? "?"}: ${(err as Error).message}`);
          send502Unavailable(res);
        }
        return;
      }
    }

    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";
    const mutatesDeployment = (path.startsWith("/api/deployments") && method !== "GET")
      || /^\/api\/apps\/[^/]+\/data$/.test(path)
      || (method === "POST" && ["/api/admin/takedown", "/api/accounts/bind", "/api/accounts/verify"].includes(path));
    if (mutatesDeployment) {
      const release = mutations.acquire();
      if (!release) {
        res.setHeader("retry-after", "2");
        return sendJson(res, mutations.recoveryRequired ? 503 : 409, { ok: false,
          error: mutations.recoveryRequired ? "operator recovery required" : "another deployment or data operation is in progress",
          fix: "Retry after the current operation completes; an operator must resolve any interrupted transaction." });
      }
      releases.set(res, release);
      try { return await handleApi(req, res, url, path, method); } finally { release(); releases.delete(res); }
    }
    return handleApi(req, res, url, path, method);
  }

  // Evaluate the saved preview again at confirmation, under the deployment lease.
  // Saving an existing link consumes an owned slot, but no upload or deploy rate.
  async function savePreview(claim: PendingClaim, owner: { id: string; tier: string; status: string }) {
    const now = Date.now();
    const id = claim.deploymentId;
    const record = store.get(id);
    if (!record || owner.status !== "active" || !store.canClaim(id, claim.claimToken, now)) {
      return { ok: false as const, reason: "unavailable" as const };
    }
    const tier = Object.hasOwn(config.accounts.tiers, owner.tier) ? config.accounts.tiers[owner.tier] : undefined;
    const used = store.countOwned(owner.id);
    if (!tier || used.live >= tier.maxLiveDeployments || (record.kind === "dynamic" && used.dynamic >= tier.maxDynamic)) {
      return { ok: false as const, reason: "capacity" as const };
    }
    const result = await store.bindToAccount(id, owner.id, now, claim.claimToken);
    if (!result.ok) return { ok: false as const, reason: "unavailable" as const };
    counters.bump("claims", "account");
    return result;
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL, path: string, method: string): Promise<void> {
    if (method === "GET" && path === "/healthz") return sendJson(res, 200, { ok: true, service: "openpouch-run" });

    if (method === "GET" && path === "/api/availability") {
      // Only reveal coarse capacity on the API. Existing applications route
      // before this handler and may own an identically named path.
      const host = req.headers.host?.split(":")[0]?.toLowerCase();
      if (!isApexHost(req.headers.host, config.baseDomain) && host !== `api.${config.baseDomain.toLowerCase()}` && host !== "localhost" && host !== "127.0.0.1") {
        return sendUnavailable(res, 404, "Site unavailable", "This site is no longer available.");
      }
      const pressure = await capacity();
      const records = store.list();
      const servers = records.filter(r => r.kind === "dynamic");
      // A stopped server still occupies a deployment slot and a port. A build
      // producing static files does not need a persistent server seat.
      const blocked = mutations.recoveryRequired ? "unavailable" : mutations.inProgress ? "busy" : null;
      const files = blocked ?? pressure ?? (records.length < config.maxDeployments ? "open" : "full");
      const build = config.dynamicEnabled ? files : "disabled";
      const serverRoom = dynamicConstraint(servers) === undefined;
      // Only the public, credential-free snapshot on the hosted apex is
      // readable by our first-party preview guide. Never mirror an arbitrary
      // Origin or set CORS at the server or proxy level.
      if (config.baseDomain === "openpouch.sh" && config.publicBase === "https://openpouch.sh" &&
          req.headers.host === "openpouch.sh" && req.url === "/api/availability") {
        res.setHeader("Vary", "Origin");
        if (req.headers.origin === "https://openpouch.dev" &&
            req.headers.authorization === undefined && req.headers.cookie === undefined &&
            req.headers["proxy-authorization"] === undefined) {
          res.setHeader("Access-Control-Allow-Origin", "https://openpouch.dev");
        }
      }
      return sendJson(res, 200, {
        ok: true, version: 1, scope: "new", anonymous: !config.accounts.requireKey,
        static: files, build, dynamic: build === "open" && !serverRoom ? "full" : build,
        supportsExactUpdate: true,
      });
    }

    if (method === "GET" && path === "/") {
      // The apex landing (openpouch.sh) is a USER surface — full "built for
      // agents" branding is correct there. But a <slug> subdomain reaching here
      // means an expired/unknown preview fell through the dynamic lane above: to
      // the END CUSTOMER the site is simply gone, so serve a neutral white-label
      // page, never openpouch branding (D24 / PRD R11).
      return isApexHost(req.headers.host, config.baseDomain)
        ? sendHtml(res, 200, landingBody(config), "openpouch 🦘")
        : sendUnavailable(res, 404, "Site unavailable", "This site is no longer available.");
    }

    if (method === "POST" && path === "/api/deployments") return createDeployment(req, res);
    // A distinct route keeps old servers from ignoring an update-only header
    // and creating a second URL. This route shares the deployment mutation lease.
    const target = /^\/api\/deployments\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\/update$/.exec(path);
    if (method === "POST" && target) return createDeployment(req, res, target[1]!);

    // List the caller's OWN deployments (B3 self-service — `openpouch list`).
    // Key-required: the box can only attribute a deployment to an account, so an
    // anonymous caller has no "owned" set. Returns the secret-free owned view —
    // a key only ever sees its own account's records (no cross-account list).
    if (method === "GET" && path === "/api/deployments") {
      const auth = accounts.resolveKey(parseBearer(req.headers.authorization), Date.now());
      if (!auth) return sendJson(res, 401, unauthorized());
      return sendJson(res, 200, { ok: true, deployments: store.listOwned(auth.account.id).map((r) => ownedRecord(r, config)) });
    }

    const depMatch = /^\/api\/deployments\/([a-z0-9-]+)(\/logs)?$/.exec(path);
    if (depMatch) {
      const id = depMatch[1]!;
      const isLogs = depMatch[2] === "/logs";
      if (method === "GET" && isLogs) {
        const r = store.get(id);
        if (!r) return sendJson(res, 404, { ok: false, error: "not found" });
        // Multi-tenancy: a deployment owned by an ACCOUNT exposes its captured
        // install/build/app output only to that account's key. A non-owning key —
        // or no key — gets 404 (never leak another account's logs, nor reveal that
        // the slug is keyed). Anonymous deployments have no owner to check and
        // their slug is already public, so their logs stay readable (M1 design).
        if (r.accountId) {
          const auth = accounts.resolveKey(parseBearer(req.headers.authorization), Date.now());
          if (!auth || auth.account.id !== r.accountId) return sendJson(res, 404, { ok: false, error: "not found" });
        }
        return sendJson(res, 200, { ok: true, logs: r.events });
      }
      if (method === "GET") {
        const r = store.get(id);
        if (!r) return sendJson(res, 404, { ok: false, error: "not found" });
        return sendJson(res, 200, { ok: true, deployment: publicRecord(r, config) });
      }
      if (method === "DELETE") {
        // Two ownership proofs (B3): a valid account key deletes its OWN
        // deployment (owner-checked in store.remove); otherwise the claim/mgmt
        // token (the deploy-then-claim flow). When a key resolves, ONLY the
        // owner-checked path runs — never a fallthrough that could delete another
        // account's (or an anonymous) record.
        const auth = accounts.resolveKey(parseBearer(req.headers.authorization), Date.now());
        const body = auth ? null : await readJsonBody(req);
        const result = auth
          ? await store.remove(id, { accountId: auth.account.id })
          : await store.remove(id, { mgmtToken: asString(body?.mgmtToken), claimToken: asString(body?.claimToken) });
        if (!result.ok) {
          const fix =
            result.reason === "not-owner"
              ? "That deployment isn't on your account — run `openpouch list` to see your own apps."
              : result.reason === "bad-token"
                ? "This deployment is claimed; deleting it needs its management token (or delete it from your own account with `openpouch delete`)."
                : "No deployment by that name — run `openpouch list` to see the exact names.";
          return sendJson(res, result.reason === "not-found" ? 404 : 403, { ok: false, error: result.reason, fix });
        }
        if (orchestrator) await orchestrator.onRemoved([result.record], Date.now());
        return sendJson(res, 200, { ok: true, slug: result.record.slug, kind: result.record.kind });
      }
    }

    // L13: the data channel — an agent moves REAL data into/out of a named
    // app's /data volume (the missing piece for autonomous migrations, and the
    // backup primitive). Owner-key-gated; contents are customer data (D7):
    // never logged, events carry only counts/sizes.
    const dataMatch = /^\/api\/apps\/([a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?)\/data$/.exec(path);
    if (dataMatch) {
      const appName = dataMatch[1]!;
      const auth = accounts.resolveKey(parseBearer(req.headers.authorization), Date.now());
      if (!auth) return sendJson(res, 401, unauthorized());
      const record = store.findApp(auth.account.id, appName);
      // 404 for unknown AND not-owned alike — never reveal foreign app names (logs-route pattern).
      if (!record) return sendJson(res, 404, { ok: false, error: "no app by that name on your account", fix: "Run `openpouch list` to see your apps; create one with `openpouch deploy . --app <name>`." });
      if (!record.volumeProject) {
        return sendJson(res, 400, {
          ok: false,
          error: `app "${appName}" has no /data volume`,
          fix: "Redeploy it with a volume first: `openpouch deploy . --app " + appName + " --volume` (paid tiers).",
        });
      }
      const volumeDir = orchestrator ? await orchestrator.ensureVolumeDir(record) : undefined;
      if (!volumeDir) return sendJson(res, 503, { ok: false, error: "volumes are not available on this instance" });

      if (method !== "GET" && method !== "PUT") return sendJson(res, 405, { ok: false, error: "method not allowed" });
      const isList = method === "GET" && url.searchParams.get("list") === "1";
      let body: Buffer | undefined;
      if (method === "PUT") {
        const tier = resolveTier(config.accounts.tiers, auth.account.tier);
        if (tier.volumeMaxBytes <= 0) return sendJson(res, 403, { ok: false, error: "this account no longer has volume write capacity", fix: "Check the owning account with openpouch whoami. Existing data remains readable. Arrange an authorized backup before any changes." });
        const volumeWork = 2n * BigInt(tier.volumeMaxBytes);
        const entryPressure = await capacity(volumeWork);
        if (entryPressure) return storageRefused(res, "data", entryPressure);
        body = await readBody(req, config.maxBytes);
        if (body.length === 0) return sendJson(res, 400, { ok: false, error: "empty data archive" });
        const finalPressure = await capacity(volumeWork);
        if (finalPressure) return storageRefused(res, "data", finalPressure);
      }
      const group = maintenanceGroup(record);
      if (body && !group.wasRunning) {
        return sendJson(res, 409, { ok: false, error: "data replacement needs a running target to validate the restart",
          fix: "Check the exact app URL and verify it is running before authorizing a new push. No files were replaced." });
      }
      const transaction = await FileTransaction.begin(store.dataDir, {
        operation: method === "PUT" ? "data-push" : isList ? "data-list" : "data-pull",
        slug: record.slug, volumeKey: `${record.accountId}/${record.volumeProject}`, record: structuredClone(record),
      });
      const backup = transaction.path("previous-volume");
      const incoming = transaction.path("incoming");
      const archive = transaction.path("download");
      let backupReady = false;
      let changed = false;
      let entered = false;
      let listing: Array<{ path: string; bytes: number; mtime: string }> = [];
      let fileCount = 0;
      try {
        if (body) {
          await mkdir(incoming, { mode: 0o700 });
          try {
            await extractTarball(body, incoming, { maxUnpackedBytes: resolveTier(config.accounts.tiers, auth.account.tier).volumeMaxBytes, privateFiles: true });
            fileCount = await countFiles(incoming);
          } catch {
            await transaction.discard();
            return sendJson(res, 400, { ok: false, error: "invalid or oversized data archive; existing data is unchanged" });
          }
        }
        entered = true;
        await group.enter();
        await transaction.phase("quiesced");
        await assertSafeTree(volumeDir);
        if (body) {
          await snapshotVolume(volumeDir, backup);
          backupReady = true;
          await transaction.phase("volume-backed-up", { volumeBackedUp: true });
          changed = true;
          await installVolume(incoming, volumeDir);
          await transaction.phase("volume-replaced");
        } else if (isList) {
          const walk = async (dir: string): Promise<void> => {
            for (const entry of await readdir(dir, { withFileTypes: true })) {
              const full = join(dir, entry.name);
              if (entry.isDirectory()) await walk(full);
              else if (entry.isFile()) {
                if (listing.length >= 100_000) throw new Error("inventory too large; use data pull");
                const info = await stat(full);
                listing.push({ path: relative(volumeDir, full), bytes: info.size, mtime: info.mtime.toISOString() });
              }
            }
          };
          await walk(volumeDir);
          listing.sort((a, b) => a.path.localeCompare(b.path));
        } else {
          const file = await open(archive, "wx", 0o600); await file.close();
          const tar = await spawnCollect("tar", ["-czf", archive, "-C", volumeDir, "."], { timeoutMs: 120_000 });
          if (tar.code !== 0) throw new Error("backup archive could not be completed");
        }
        await group.resume(changed);
        await store.appendEvent(record.id, body ? `data push (${body.length} bytes compressed) — committed after health check` : isList ? "data inventory (cold snapshot)" : "data pull (cold snapshot)", Date.now());
        await transaction.commit();
      } catch (error) {
        let recovered = false;
        try {
          // A failed health probe followed by an unconfirmed stop may
          // leave a writer on the new volume. Keep the backup isolated.
          if (error instanceof UnsafeRuntimeError) throw error;
          if (changed) await group.enter();
          if (changed && backupReady) await restoreVolume(backup, volumeDir);
          if (entered) await group.resume();
          if (changed) await store.appendEvent(record.id, "data push failed — previous data restored", Date.now());
          await transaction.commit();
          await transaction.discard();
          recovered = true;
        } catch {
          mutations.recoveryRequired = true;
          await transaction.phase("recovery-required").catch(() => {});
        }
        if (recovered) group.release();
        return sendJson(res, recovered ? 422 : 503, { ok: false,
          error: recovered ? "data operation failed; previous data and runtime state restored" : "data operation failed; operator recovery required",
          rolledBack: recovered && changed, recoveryRequired: !recovered });
      }
      group.release();
      counters.bump("data", body ? "push" : isList ? "ls" : "pull");
      try {
        if (body || isList) {
          await transaction.discard();
          releases.get(res)?.();
          return sendJson(res, 200, body ? { ok: true, app: appName, files: fileCount, restarted: group.wasRunning }
            : { ok: true, app: appName, files: listing, totalBytes: listing.reduce((n, file) => n + file.bytes, 0) });
        }
        // The archive is complete and immutable and writers have resumed. A slow
        // download must not hold the deployment mutation lease.
        releases.get(res)?.();
        res.writeHead(200, { "content-type": "application/gzip", "content-length": (await stat(archive)).size,
          "cache-control": "no-store", "x-content-type-options": "nosniff" });
        await pipeline(createReadStream(archive), res);
      } finally {
        if (!body && !isList) await transaction.discard();
      }
      return;
    }

    const claimMatch = /^\/api\/deployments\/([a-z0-9-]+)\/claim$/.exec(path);
    if (claimMatch && method === "POST") {
      const id = claimMatch[1]!;
      const body = await readJsonBody(req);
      const result = await store.claim(id, asString(body?.token) ?? "", Date.now());
      if (!result.ok) {
        const status = result.reason === "not-found" ? 404 : result.reason === "already-claimed" ? 409 : 403;
        return sendJson(res, status, { ok: false, error: result.reason });
      }
      counters.bump("claims", "token");
      return sendJson(res, 200, {
        ok: true,
        expiresAt: result.record.expiresAt,
        mgmtToken: result.record.mgmtToken,
      });
    }

    // Abuse report — anyone can flag a preview; appended to reports.jsonl.
    if (method === "POST" && path === "/api/report") {
      if (!limiter.allow(clientIp(req), Date.now())) return sendJson(res, 429, { ok: false, error: "rate limit exceeded" });
      const body = await readJsonBody(req);
      const slug = asString(body?.slug);
      if (!slug || !/^[a-z0-9-]{1,100}$/.test(slug)) return sendJson(res, 400, { ok: false, error: "invalid slug" });
      const entry = {
        at: new Date().toISOString(),
        slug,
        reason: asString(body?.reason)?.slice(0, 500) ?? "",
        reporter: asString(body?.email)?.slice(0, 200) ?? "",
        ip: clientIp(req),
      };
      const reportFile = await open(join(config.dataDir, "reports.jsonl"), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      try {
        const info = await reportFile.stat();
        if (!info.isFile() || info.nlink !== 1) throw new Error("unsafe report file");
        await reportFile.chmod(0o600);
        await reportFile.appendFile(`${JSON.stringify(entry)}\n`, "utf8");
        await reportFile.sync();
      } finally { await reportFile.close(); }
      return sendJson(res, 200, { ok: true, message: `report received — abuse contact: ${config.abuseContact}` });
    }

    // Operator force-takedown. Token-gated; also blocked from the public edge in Caddy.
    if (method === "POST" && path === "/api/admin/takedown") {
      if (!adminTokenMatches(req.headers["x-admin-token"], config.adminToken)) {
        return sendJson(res, 403, { ok: false, error: "forbidden" });
      }
      const body = await readJsonBody(req);
      const slug = asString(body?.slug);
      if (!slug) return sendJson(res, 400, { ok: false, error: "missing slug" });
      const result = await store.remove(slug, { force: true });
      if (result.ok && orchestrator) await orchestrator.onRemoved([result.record], Date.now());
      return sendJson(res, result.ok ? 200 : 404, result.ok ? { ok: true, slug } : { ok: false, error: "not-found" });
    }

    // ── B4: billing surface (staged for 0.3.0; dormant without a provider).
    // Payment is a HUMAN moment (D13, approve/claim class): the agent gets a
    // checkout URL to hand over; the signed webhook flips the tier.

    // Mint a hosted-checkout URL for a paid tier. Key-auth: the account that
    // pays is the account that upgrades. Founder cohort (policy 2026-07-06):
    // accounts created before the GA date check out at launch prices.
    if (method === "POST" && path === "/api/billing/checkout") {
      if (!billing) return sendJson(res, 503, { ok: false, error: "billing not enabled", fix: "Self-service billing is not live yet — capacity tiers are announced at https://openpouch.dev/#pricing." });
      const auth = accounts.resolveKey(parseBearer(req.headers.authorization), Date.now());
      if (!auth) return sendJson(res, 401, unauthorized());
      if (auth.account.billing?.subscriptionId && auth.account.billing.status !== "cancelled") return sendJson(res, 409, { ok: false, error: "an existing subscription is already linked", fix: "Manage the existing subscription through billing support; do not purchase a second subscription for this account." });
      const body = await readJsonBody(req);
      const plan = asString(body?.plan);
      const available = Object.keys(config.billing.prices).sort();
      if (!plan || !Object.hasOwn(config.billing.prices, plan)) {
        return sendJson(res, 400, { ok: false, error: "unknown plan", fix: `Pass one of: ${available.join(", ")}.`, availablePlans: available });
      }
      // A paused storefront must still accept signed lifecycle events, including
      // cancellations and payments for links that already existed.
      const unavailable = () => sendJson(res, 503, { ok: false, error: "new checkout links are temporarily unavailable",
        fix: "Do not buy another plan to work around this. Contact support about capacity or an existing purchase." });
      if (config.billing.checkoutPaused || mutations.recoveryRequired) return unavailable();
      const disk = await statfs(config.dataDir, { bigint: true }).catch(() => undefined);
      if (!disk) return unavailable();
      // Re-read after the asynchronous request and disk checks.
      const buyer = accounts.resolveKey(parseBearer(req.headers.authorization), Date.now());
      if (!buyer || buyer.account.id !== auth.account.id) return sendJson(res, 401, unauthorized());
      if (buyer.account.billing && buyer.account.billing.status !== "cancelled") {
        return sendJson(res, 409, { ok: false, error: "an existing subscription is already linked" });
      }
      const current = accounts.capacityTiers();
      if (!current) return unavailable();
      // An existing manual grant will be replaced by the purchased tier.
      const plans = current.filter((p) => p.id !== buyer.account.id);
      plans.push({ id: buyer.account.id, tier: plan });
      if (mutations.recoveryRequired || !hasCheckoutCapacity(config, store.list(), plans, disk.bavail * disk.bsize)) return unavailable();
      const founderPricing =
        config.billing.gaDate !== "" &&
        Date.parse(auth.account.createdAt) < Date.parse(config.billing.gaDate) &&
        Object.hasOwn(config.billing.founderPrices, plan);
      const priceId = founderPricing ? config.billing.founderPrices[plan]! : config.billing.prices[plan]!;
      try {
        const checkout = await billing.createCheckout({ accountId: auth.account.id, tier: plan, priceId, founderPricing });
        counters.bump("checkouts");
        return sendJson(res, 201, {
          ok: true,
          plan,
          founderPricing,
          checkoutUrl: checkout.checkoutUrl,
          summary: `Checkout link for the ${plan} plan${founderPricing ? " (founder pricing)" : ""}: hand this URL to the human who pays — payment happens in the browser at our Merchant of Record, never through an agent. The tier updates automatically after payment; verify with \`openpouch whoami\`.`,
        });
      } catch (err) {
        deps.log?.("billing checkout failed");
        return sendJson(res, 502, { ok: false, error: "checkout could not be created", fix: "Try again shortly; if it persists, the billing provider may be misconfigured." });
      }
    }

    // MoR webhook. The signature IS the gate (HMAC over ts:rawBody, constant
    // time, small replay window) — no rate limiter here so legit retries never
    // get dropped. Answers 200 for events we deliberately ignore, so the MoR
    // stops retrying; details stay server-side (D7).
    if (method === "POST" && path === "/api/billing/webhook") {
      if (!billing) return sendJson(res, 503, { ok: false, error: "billing not enabled" });
      const nowHook = Date.now();
      const raw = (await readBody(req, 256 * 1024)).toString("utf8");
      const sigHeader = typeof req.headers["paddle-signature"] === "string" ? (req.headers["paddle-signature"] as string) : undefined;
      const event = billing.verifyWebhook(raw, sigHeader, nowHook);
      if (!event) return sendJson(res, 403, { ok: false, error: "invalid signature" });
      if (billingEventIds.has(event.eventId)) return sendJson(res, 200, { ok: true, duplicate: true });
      if (!event.type.startsWith("subscription.")) return sendJson(res, 200, { ok: true, ignored: "event type" });
      if (!event.subscriptionId) return sendJson(res, 200, { ok: true, ignored: "no subscription reference" });
      const releaseBilling = billingMutations.acquire();
      if (!releaseBilling) { res.setHeader("retry-after", "2"); return sendJson(res, 503, { ok: false, error: "billing state busy; retry" }); }
      try {
      // Existing provider subscription IDs are authoritative, including legacy subscriptions without new proof.
      const linked = accounts.findBySubscription(event.subscriptionId);
      const account = linked ?? (event.accountId ? accounts.getAccount(event.accountId) : undefined);
      if (!account || account.status !== "active") return sendJson(res, 200, { ok: true, ignored: "no verified account binding" });
      if (!linked && account.billing?.subscriptionId && account.billing.subscriptionId !== event.subscriptionId && account.billing.status !== "cancelled") return sendJson(res, 200, { ok: true, ignored: "different active subscription" });
      if (account.billing?.appliedEventIds?.includes(event.eventId)) return sendJson(res, 200, { ok: true, duplicate: true });
      const lastApplied = account.billing?.lastEventAt;
      if (lastApplied && Date.parse(event.occurredAt) < Date.parse(lastApplied)) {
        return sendJson(res, 200, { ok: true, ignored: "stale event" });
      }
      const cancelled = event.type === "subscription.canceled" || event.status === "canceled";
      const pastDue = event.status === "past_due";
      if (!cancelled && !pastDue && event.status !== "active") return sendJson(res, 200, { ok: true, ignored: "non-active subscription status" });
      if (!linked && (cancelled || pastDue)) return sendJson(res, 200, { ok: true, ignored: "subscription not previously active" });
      if (!cancelled && !pastDue && (!event.tier || !Object.hasOwn(config.accounts.tiers, event.tier))) return sendJson(res, 200, { ok: true, ignored: "unknown or ambiguous price" });
      if (!cancelled && !pastDue && event.founderPricing && !(config.billing.gaDate && Date.parse(account.createdAt) < Date.parse(config.billing.gaDate))) return sendJson(res, 200, { ok: true, ignored: "account is not eligible for founder pricing" });
      const state: BillingState = {
        provider: config.billing.provider || "paddle",
        customerId: event.customerId,
        subscriptionId: event.subscriptionId,
        plan: cancelled ? undefined : (event.tier ?? account.billing?.plan),
        status: cancelled ? "cancelled" : pastDue ? "past_due" : "active",
        renewsAt: event.renewsAt,
        founderPricing: event.founderPricing ?? account.billing?.founderPricing,
        lastEventAt: event.occurredAt,
        appliedEventIds: [...(account.billing?.appliedEventIds ?? []), event.eventId].slice(-256),
      };
      // Tier rules (§4.4): cancelled → back to free, NON-destructively (apps and
      // volumes stay; only new work above free limits hits the honest 429).
      // past_due → tier unchanged (the MoR runs dunning). active → the paid tier.
      const tier = cancelled ? DEFAULT_ACCOUNT_TIER : pastDue ? undefined : event.tier;
      await accounts.applyBilling(account.id, tier, state);
      billingEventIds.set(event.eventId, nowHook);
      if (cancelled) counters.bump("cancels");
      else if (tier) counters.bump("upgrades");
      deps.log?.(`billing: ${event.type} → account ${account.id} tier=${tier ?? "(unchanged)"} status=${state.status}`);
      return sendJson(res, 200, { ok: true });
      } finally { releaseBilling(); }
    }

    // ── B3: account + API-key surface. Every route is agent-usable — no human
    // check, no CAPTCHA (PRD R8). The account anchor is email OR GitHub (D16);
    // the API key is the agent's headless credential.

    // Email signup → pending account + a verification link (delivered by the mailer).
    // Claim-page account path (D25): an optional `claim: {id, token}` ties that
    // deployment to the account once the human proves the inbox. The claim token
    // doubles as the ownership proof here (constant-time checked); for an email
    // that ALREADY has an account we send a one-time bind-confirm mail instead —
    // the response is identical in both cases, so this path never becomes an
    // account-enumeration oracle.
    if (method === "POST" && path === "/api/accounts") {
      const now = Date.now();
      if (!limiter.allow(clientIp(req), now)) return sendJson(res, 429, { ok: false, error: "rate limit exceeded" });
      const body = await readJsonBody(req);
      const email = asString(body?.email);
      if (!email) return sendJson(res, 400, { ok: false, error: "missing email" });

      let claim: PendingClaim | undefined;
      const rawClaim = body?.claim;
      if (rawClaim !== undefined) {
        const claimId = asString((rawClaim as Record<string, unknown>)?.id);
        const claimToken = asString((rawClaim as Record<string, unknown>)?.token);
        if (!claimId || !claimToken || !store.canClaim(claimId, claimToken, Date.now())) {
          return sendJson(res, 400, { ok: false, error: "invalid-claim",
            fix: "Check the original save link and openpouch list. Contact support if you still need this address." });
        }
        claim = { deploymentId: claimId, claimToken };
      }

      const created = await accounts.createPendingEmail(email, now, claim);
      if (!created.ok) {
        if (created.reason === "exists" && claim) {
          // Existing account: stage a mail-confirmed bind. Same response shape as
          // the signup branch below (anti-enumeration).
          const bind = await accounts.createBindRequest(email, claim, now);
          if (bind.ok) {
            const confirmUrl = `${config.accounts.publicBase}/api/accounts/bind?account=${bind.account.id}&token=${bind.token}`;
            const slug = store.get(claim.deploymentId)?.slug ?? claim.deploymentId;
            await mailer.sendBindConfirm({ to: canonicalEmail(email), slug, appUrl: `https://${slug}.${config.baseDomain}`, confirmUrl });
          }
          return sendJson(res, 201, { ok: true, message: "check your email and confirm the original address. Saving requires an available app slot and a valid preview." });
        }
        return sendJson(res, created.reason === "invalid-email" ? 400 : 409, { ok: false, error: created.reason });
      }
      counters.bump("signups");
      const verifyUrl = `${config.accounts.publicBase}/api/accounts/verify?account=${created.account.id}&token=${created.token}`;
      await mailer.sendVerification({ to: email, verifyUrl, accountId: created.account.id,
        ...(claim ? { previewHost: `${claim.deploymentId}.${config.baseDomain}` } : {}) });
      if (claim) {
        return sendJson(res, 201, { ok: true, message: "check your email and confirm the original address. Saving requires an available app slot and a valid preview." });
      }
      return sendJson(res, 201, {
        ok: true,
        accountId: created.account.id,
        message: "check your email for a verification link to activate the account and receive your API key",
        ...(config.accounts.devExposeTokens ? { devVerifyToken: created.token, devVerifyUrl: verifyUrl } : {}),
      });
    }

    // Recovery requests never reveal whether an email is registered. Existing
    // keys remain valid until the inbox token is explicitly confirmed by POST.
    if (method === "POST" && path === "/api/accounts/recovery") {
      if (!limiter.allow(clientIp(req), Date.now())) return sendJson(res, 429, { ok: false, error: "rate limit exceeded" });
      const body = await readJsonBody(req);
      const email = asString(body?.email);
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return sendJson(res, 400, { ok: false, error: "invalid email" });
      const pending = await accounts.createRecoveryRequest(email, Date.now());
      if (pending) {
        await mailer.sendVerification({ to: canonicalEmail(email), accountId: pending.account.id, purpose: "recovery",
          verifyUrl: `${config.accounts.publicBase}/api/accounts/recovery?account=${pending.account.id}&token=${pending.token}` });
      }
      return sendJson(res, 202, { ok: true, message: "If this email belongs to an active account, a recovery link has been sent. Confirming it replaces all existing account keys." });
    }
    if (method === "GET" && (path === "/api/accounts/verify" || path === "/api/accounts/recovery" || path === "/api/accounts/bind")) {
      const recovery = path.endsWith("/recovery");
      const bind = path.endsWith("/bind");
      return sendHtml(res, 200, emailActionBody(bind ? "Save this app" : recovery ? "Replace account keys" : "Activate your account",
        bind ? "/api/accounts/bind" : "/api/accounts/verify", url.searchParams.get("account") ?? "", url.searchParams.get("token") ?? "",
        recovery ? "This replaces every existing API key for this account. Your apps and data are kept." : "Opening this page does not change your account. Confirm below, or let your agent complete the same action by POST."));
    }

    // Verify/recover by explicit POST only. JSON is the agent flow; the inert
    // email landing page submits a form requesting the HTML result.
    if (path === "/api/accounts/verify" && method === "POST") {
      const body = await readActionBody(req);
      const html = body?.responseFormat === "html";
      const acctId = asString(body?.account) ?? "";
      const token = asString(body?.token) ?? "";
      const nowVerify = Date.now();
      const result = await accounts.verifyEmail(acctId, token, nowVerify);
      if (!result.ok) {
        const status = result.reason === "not-found" ? 404 : result.reason === "already-active" ? 409 : 403;
        if (html) return sendHtml(res, status, `<h1>openpouch 🦘</h1><p class="err">Verification failed: ${result.reason}.</p><p>For a lost key, request a recovery email with <code>openpouch signup --email &lt;your-email&gt; --recover</code>.</p>`);
        return sendJson(res, status, { ok: false, error: result.reason });
      }
      if (!result.recovered) counters.bump("activations");
      // Claim-page signup (D25): tie the deferred deployment to the fresh account.
      // Honest on failure — the preview may have expired while the mail sat unread.
      const saved = result.claim ? await savePreview(result.claim, result.account) : undefined;
      const note = !saved ? "" : saved.ok ? savedPreviewBody(saved.record, config) : unsavedPreviewBody(saved.reason);
      if (html) return sendHtml(res, 200, keyIssuedBody(result.key, result.recovered ? "Account access recovered — previous keys revoked" : "Account activated") + note, "openpouch — account access");
      return sendJson(res, 200, { ok: true, key: result.key, account: accounts.view(result.account),
        ...(result.recovered ? { recovered: true } : {}),
        ...(!saved ? {} : saved.ok ? { boundDeployment: saved.record.slug } : { previewNotSaved: saved.reason }) });
    }

    // Mail-confirmed bind (D25 claim-page path for an EXISTING account): the
    // one-time inbox token, confirmed by POST after the inert GET landing page.
    if (method === "POST" && path === "/api/accounts/bind") {
      const body = await readActionBody(req);
      const acctId = asString(body?.account) ?? "";
      const token = asString(body?.token) ?? "";
      const nowBind = Date.now();
      const confirmed = await accounts.confirmBind(acctId, token, nowBind);
      if (!confirmed.ok) {
        return sendHtml(res, confirmed.reason === "not-found" ? 404 : 403, `<h1>openpouch 🦘</h1><p class="err">This link is invalid, spent, or expired.</p><p class="muted">Check the original address in your account with <code>openpouch list</code> before trying to save it again.</p>`);
      }
      const bound = await savePreview(confirmed.claim, confirmed.account);
      if (!bound.ok) return sendHtml(res, bound.reason === "capacity" ? 429 : 410,
        `<h1>openpouch 🦘</h1>${unsavedPreviewBody(bound.reason)}`, "openpouch — check your preview");
      return sendHtml(res, 200, `<h1>openpouch 🦘</h1>${savedPreviewBody(bound.record, config)}`, "openpouch — app saved");
    }

    // GitHub OAuth start → redirect to GitHub (503 dormant unless configured).
    if (method === "GET" && path === "/api/auth/github/start") {
      if (!githubApi || !githubConfigured) return sendJson(res, 503, { ok: false, error: "github login not configured" });
      const nowStart = Date.now();
      // Unauthenticated endpoint → rate-limit it (per IP) so it can't be hammered
      // to inflate the in-memory state map; also drop already-expired states now.
      if (!limiter.allow(clientIp(req), nowStart)) return sendJson(res, 429, { ok: false, error: "rate limit exceeded — try later" });
      for (const [s, exp] of oauthStates) if (exp <= nowStart) oauthStates.delete(s);
      const state = randomBytes(16).toString("hex");
      oauthStates.set(state, nowStart + OAUTH_STATE_TTL_MS);
      res.writeHead(302, { location: githubAuthorizeUrl(config.accounts.githubClientId, config.accounts.githubCallbackUrl, state) });
      res.end();
      return;
    }

    // GitHub OAuth callback → exchange code, link/create the account, show the key.
    if (method === "GET" && path === "/api/auth/github/callback") {
      if (!githubApi) return sendJson(res, 503, { ok: false, error: "github login not configured" });
      const state = url.searchParams.get("state") ?? "";
      const exp = oauthStates.get(state);
      if (exp === undefined || exp < Date.now()) return sendHtml(res, 403, `<h1>openpouch 🦘</h1><p class="err">Invalid or expired login state — start again.</p>`);
      oauthStates.delete(state);
      const code = url.searchParams.get("code") ?? "";
      if (!code) return sendHtml(res, 400, `<h1>openpouch 🦘</h1><p class="err">Missing code.</p>`);
      let identity;
      try {
        identity = await githubApi.exchangeCode(code);
      } catch (e) {
        return sendHtml(res, 502, `<h1>openpouch 🦘</h1><p class="err">GitHub sign-in failed: ${escapeHtml((e as Error).message)}</p>`);
      }
      const { key } = await accounts.linkOrCreateGithub(identity.id, identity.login, Date.now());
      return sendHtml(res, 200, keyIssuedBody(key, `Signed in as ${escapeHtml(identity.login)}`), "openpouch — signed in");
    }

    // Account status (whoami): tier, limits, current usage.
    if (method === "GET" && path === "/api/account") {
      const auth = accounts.resolveKey(parseBearer(req.headers.authorization), Date.now());
      if (!auth) return sendJson(res, 401, unauthorized());
      const tier = resolveTier(config.accounts.tiers, auth.account.tier);
      const owned = store.countOwned(auth.account.id);
      const deploys = accounts.usageWindows(auth.account.id, Date.now());
      const nowMs = Date.now();
      return sendJson(res, 200, {
        ok: true,
        account: accounts.view(auth.account),
        tier,
        usage: {
          liveDeployments: owned.live,
          dynamicDeployments: owned.dynamic,
          deploysLastHour: deploys.filter((t) => nowMs - t < 3_600_000).length,
          deploysLastDay: deploys.length,
        },
      });
    }

    // Mint an additional API key (shown once).
    if (method === "POST" && path === "/api/keys") {
      const auth = accounts.resolveKey(parseBearer(req.headers.authorization), Date.now());
      if (!auth) return sendJson(res, 401, unauthorized());
      const body = await readJsonBody(req);
      const minted = await accounts.mintKey(auth.account.id, asString(body?.label), Date.now());
      if (!minted.ok) return sendJson(res, 400, { ok: false, error: minted.reason });
      return sendJson(res, 201, { ok: true, key: minted.key, keyId: minted.keyId });
    }

    // List keys (never the secret).
    if (method === "GET" && path === "/api/keys") {
      const auth = accounts.resolveKey(parseBearer(req.headers.authorization), Date.now());
      if (!auth) return sendJson(res, 401, unauthorized());
      return sendJson(res, 200, { ok: true, keys: accounts.listKeys(auth.account.id) });
    }

    // Revoke a key by its public id.
    const keyMatch = /^\/api\/keys\/([0-9a-f]+)$/.exec(path);
    if (keyMatch && method === "DELETE") {
      const auth = accounts.resolveKey(parseBearer(req.headers.authorization), Date.now());
      if (!auth) return sendJson(res, 401, unauthorized());
      const result = await accounts.revokeKey(auth.account.id, keyMatch[1]!);
      return sendJson(res, result.ok ? 200 : 404, result.ok ? { ok: true } : { ok: false, error: "not-found" });
    }

    // Operator: set an account's tier or status (tier management + abuse suspend).
    const adminAcct = /^\/api\/admin\/accounts\/([a-z0-9_]+)\/(tier|status)$/.exec(path);
    if (adminAcct && method === "POST") {
      if (!adminTokenMatches(req.headers["x-admin-token"], config.adminToken)) {
        return sendJson(res, 403, { ok: false, error: "forbidden" });
      }
      const acctId = adminAcct[1]!;
      const body = await readJsonBody(req);
      if (adminAcct[2] === "tier") {
        const tier = asString(body?.tier);
        if (!tier || !Object.hasOwn(config.accounts.tiers, tier)) return sendJson(res, 400, { ok: false, error: "unknown tier" });
        const r = await accounts.setTier(acctId, tier);
        return sendJson(res, r.ok ? 200 : 404, r.ok ? { ok: true, accountId: acctId, tier } : { ok: false, error: "not-found" });
      }
      const status = asString(body?.status);
      if (status !== "active" && status !== "suspended") return sendJson(res, 400, { ok: false, error: "status must be active|suspended" });
      const r = await accounts.setStatus(acctId, status);
      return sendJson(res, r.ok ? 200 : 404, r.ok ? { ok: true, accountId: acctId, status } : { ok: false, error: "not-found" });
    }

    // Claim landing page (apex is proxied here by Caddy).
    const claimPage = /^\/claim\/([a-z0-9-]+)$/.exec(path);
    if (claimPage && method === "GET") {
      const r = store.get(claimPage[1]!);
      if (!r || r.shadowFor !== undefined || r.status !== "live" || (r.accountId === undefined && !(Date.parse(r.expiresAt) > Date.now()))) {
        return sendHtml(res, 404, `<h1>openpouch 🦘</h1><p>This preview is unavailable. Check the original address and your account before publishing again.</p>`);
      }
      return sendHtml(res, 200, claimBody(r, config), "Claim your openpouch preview");
    }

    return sendJson(res, 404, { ok: false, error: "no such route" });
  }

  /** Same inclusive port and protected-runtime limits as the public read.
   * The original app releases its own slot and port during a replacement. */
  function dynamicConstraint(others: DeploymentRecord[]): "dynamic" | "ports" | "pinned" | undefined {
    if (others.length >= config.maxDynamicDeployments) return "dynamic";
    const d = config.dynamic;
    if (others.length >= d.portMax - d.portMin + 1) return "ports";
    if (others.filter(r => r.alwaysOn).length >= d.maxRunningDynamic) return "pinned";
    return undefined;
  }

  async function createDeployment(req: IncomingMessage, res: ServerResponse, targetSlug?: string): Promise<void> {
    const now = Date.now();
    const ip = clientIp(req);

    // B3: an API key (if present) lifts the caller into its account tier. No
    // Authorization header = the anonymous tier, bounded by the per-IP limiter +
    // global caps below — deploying still needs no setup (PRD R5).
    const bearer = parseBearer(req.headers.authorization);
    const auth = bearer ? accounts.resolveKey(bearer, now) : null;
    // A credential was presented but doesn't resolve (invalid / revoked /
    // suspended account) → 401, never a silent downgrade to anonymous.
    if (bearer && !auth) {
      return sendJson(res, 401, {
        ok: false,
        error: "invalid, revoked, or suspended API key",
        fix: "Check OPENPOUCH_API_KEY / ~/.openpouch/openpouch-run.key, or run `openpouch signup` for a new key.",
      });
    }
    // `requireKey` (default off) can gate the whole lane behind a key (abuse
    // lever); even then it is a 401 with a create-a-key fix, never a CAPTCHA (R8).
    if (targetSlug !== undefined && !auth) return sendJson(res, 401, unauthorized());
    const baseRevision = req.headers["x-openpouch-base-revision"];
    if (targetSlug === undefined && baseRevision !== undefined) {
      return sendJson(res, 400, { ok: false, error: "a base revision requires the exact update route" });
    }
    if (config.accounts.requireKey && !auth) {
      return sendJson(res, 401, {
        ok: false,
        error: "an API key is required on this instance",
        fix: "Create one: POST /api/accounts (email) or GET /api/auth/github/start, then send Authorization: Bearer <key>.",
      });
    }
    const entryPressure = await capacity();
    if (entryPressure) return storageRefused(res, "deploy", entryPressure);
    if (!auth && !limiter.allow(ip, now)) {
      return sendJson(res, 429, { ok: false, error: "rate limit exceeded — try later" });
    }
    let body: Buffer;
    try {
      body = await readBody(req, config.maxBytes);
    } catch (err) {
      return sendJson(res, (err as { statusCode?: number }).statusCode ?? 400, {
        ok: false,
        error: (err as Error).message,
      });
    }
    if (body.length === 0) return sendJson(res, 400, { ok: false, error: "empty body — send a gzipped tarball" });

    const hintHeader = req.headers["x-openpouch-project"];
    const hint = typeof hintHeader === "string" ? hintHeader : undefined;
    const healthHeader = req.headers["x-openpouch-health-path"];
    const healthPath = typeof healthHeader === "string" ? healthHeader : undefined;
    if (healthPath !== undefined && (!healthPath.startsWith("/") || healthPath.startsWith("//") || /[\s#\\]/.test(healthPath) || Buffer.byteLength(healthPath) > 2048)) {
      return sendJson(res, 400, { ok: false, error: "invalid health path; use a local absolute path without whitespace or fragments" });
    }
    const appEnv = decodeAppEnvironment(req.headers["x-openpouch-env"]); // env vars for a dynamic app (D7: values never logged)
    // L10/always-on flags (staged 0.3.0) — both are PAID capabilities, enforced below.
    const wantsVolume = req.headers["x-openpouch-volume"] === "1";
    let wantsAlwaysOn = req.headers["x-openpouch-always-on"] === "1";

    // L12: named-app identity — a redeploy of the same (account, app) UPDATES the
    // existing record behind its stable slug/URL instead of minting a fresh one.
    // Owned-only: without a key there is no provable ownership to overwrite.
    const appHeader = req.headers["x-openpouch-app"];
    const appName = typeof appHeader === "string" && appHeader.length > 0 ? appHeader : undefined;
    if (appName !== undefined && !/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(appName)) {
      return sendJson(res, 400, {
        ok: false,
        error: `invalid app name "${appName.slice(0, 60)}" — use 1-40 chars of a-z, 0-9 and inner dashes`,
        fix: "Pick a DNS-label-like name, e.g. --app my-shop.",
      });
    }
    if (appName !== undefined && !auth) {
      return sendJson(res, 403, {
        ok: false,
        error: "named apps (a stable URL across redeploys) need an account",
        fix: "Sign in to the owning account and verify the original URL. Use openpouch signup only for a new account. Keep --app and use --update-only for a revision.",
      });
    }

    let existingApp = auth && appName !== undefined ? store.findApp(auth.account.id, appName) : undefined;
    if (targetSlug !== undefined) {
      if (!auth) return sendJson(res, 401, unauthorized());
      if (!appName) return sendJson(res, 400, { ok: false, error: "update requires an app name" });
      const owned = store.listOwned(auth.account.id);
      const target = owned.find((r) => r.id === targetSlug && r.slug === targetSlug);
      if (!target || !(Date.parse(target.expiresAt) > Date.now())) {
        return sendJson(res, 404, { ok: false, error: "no live deployment with this slug on your account",
          fix: "Check openpouch list --json. Keep --update-only to avoid creating a different URL." });
      }
      if ((target.app !== undefined && target.app !== appName) || owned.some((r) => r.app === appName && r.id !== target.id)) {
        return sendJson(res, 409, { ok: false, error: "app name and target slug conflict",
          fix: "Keep the existing name for a named app. For an unnamed link use an unused name on this account." });
      }
      if (wantsVolume && !target.volumeProject) {
        return sendJson(res, 409, { ok: false, error: "targeted updates cannot attach new storage",
          fix: "Check server state and back up any data first. Preserve the existing storage configuration." });
      }
      // Serialized with code replacement, including ordinary name-based updates.
      // An old archive cannot replace a revision accepted since the owner's GET.
      if (typeof baseRevision !== "string" || !/^[a-f0-9]{32}$/.test(baseRevision)) {
        return sendJson(res, 400, { ok: false, error: "a valid base revision is required",
          fix: "Review the current revision in openpouch list --json and the source it represents." });
      }
      if (target.revision !== baseRevision) {
        return sendJson(res, 409, { ok: false, code: "revision_conflict", error: "the live revision changed",
          fix: "Stop and reconcile the latest source with the owner. Never retry by changing only the revision or removing --update-only." });
      }
      wantsAlwaysOn ||= target.alwaysOn === true;
      existingApp = target;
    }

    // Accounted for like the dynamic and per-owner limits below. A replacement
    // takes no new persistent slot. Its temporary build still needs disk space.
    if (store.list().length - (existingApp ? 1 : 0) >= config.maxDeployments) {
      counters.bump("admissionRefused", "global");
      return sendJson(res, 503, { ok: false, error: "instant lane at capacity — try again later",
        fix: "Keep existing links. Check availability before another upload. For an owned revision verify the exact target and current version." });
    }

    const finalPressure = await capacity();
    if (finalPressure) return storageRefused(res, "deploy", finalPressure);
    // Extract into a temp dir first, then atomically move to the slug dir.
    const tmpDir = join(store.stagingDir, `upload-${randomBytes(8).toString("hex")}`);
    await mkdir(tmpDir, { recursive: true });
    let fileCount: number;
    try {
      await extractTarball(body, tmpDir, { maxUnpackedBytes: config.maxUnpackedBytes });
      fileCount = await countFiles(tmpDir);
    } catch (err) {
      await rm(tmpDir, { recursive: true, force: true });
      return sendJson(res, 400, { ok: false, error: `extract failed: ${(err as Error).message}` });
    }
    if (fileCount === 0) {
      await rm(tmpDir, { recursive: true, force: true });
      return sendJson(res, 400, { ok: false, error: "tarball contained no files" });
    }

    // Disabled execution is not permission to publish server/build source as files.
    let classification: Awaited<ReturnType<typeof classifyUpload>>;
    try { classification = await classifyUpload(tmpDir); }
    catch {
      await rm(tmpDir, { recursive: true, force: true });
      return sendJson(res, 400, { ok: false, error: "invalid or unreadable package.json", fix: "Upload valid source or a completed static output directory." });
    }
    if (!config.dynamicEnabled && classification.kind !== "static") {
      await rm(tmpDir, { recursive: true, force: true });
      return sendJson(res, 503, { ok: false, error: "this upload requires a build or dynamic runtime, which is disabled", fix: "Upload a completed static build, or use an instance with the dynamic lane enabled." });
    }
    const isDynamic = classification.kind === "dynamic";
    if (!isDynamic && Object.keys(appEnv ?? {}).length > 0) {
      await rm(tmpDir, { recursive: true, force: true });
      return sendJson(res, 400, { ok: false, error: "runtime environment variables require a dynamic app", fix: "Build static assets locally with the required public build configuration; never place private runtime secrets in public assets." });
    }

    if (targetSlug !== undefined && existingApp?.kind !== (isDynamic ? "dynamic" : "static")) {
      await rm(tmpDir, { recursive: true, force: true });
      return sendJson(res, 409, { ok: false, error: "targeted updates cannot change the app kind",
        fix: "Check the folder and start script. An existing server needs the complete server project." });
    }

    // B3: per-account quota for keyed deploys (rate, concurrency, size). Anonymous
    // traffic is bounded by the per-IP limiter (above) + the global caps (below).
    if (auth) {
      const owned = store.countOwned(auth.account.id);
      const verdict = checkQuota(
        resolveTier(config.accounts.tiers, auth.account.tier),
        {
          recentDeploys: accounts.usageWindows(auth.account.id, now),
          // L12 update: the slot being replaced doesn't count — net live count is
          // unchanged (the transient shadow never counts anywhere).
          liveCount: owned.live - (existingApp !== undefined ? 1 : 0),
          dynamicCount: owned.dynamic - (existingApp?.kind === "dynamic" ? 1 : 0),
        },
        { now, bytes: body.length, dynamic: isDynamic },
      );
      if (!verdict.ok) {
        counters.bump("quota429", verdict.reason);
        await rm(tmpDir, { recursive: true, force: true });
        return sendJson(res, verdict.status, { ok: false, error: verdict.message, fix: verdict.fix, reason: verdict.reason });
      }
    }

    // L10/always-on gates (staged 0.3.0): honest, agent-readable denials (R8) —
    // these are OPERATING-CLASS capabilities, sold by paid tiers (D25/D11).
    if (wantsVolume || wantsAlwaysOn) {
      const deny = async (error: string, fix: string) => {
        await rm(tmpDir, { recursive: true, force: true });
        sendJson(res, 403, { ok: false, error, fix });
      };
      if (!auth) {
        return deny("volumes and always-on need an account with a paid plan", "Check ownership and plan rights with openpouch whoami. Stop if the required option is unavailable.");
      }
      const tier = resolveTier(config.accounts.tiers, auth.account.tier);
      if (wantsVolume && (tier.volumeMaxBytes <= 0 || !isDynamic)) {
        return deny(
          tier.volumeMaxBytes <= 0 ? `persistent /data volumes are not part of the ${tier.name} tier` : "volumes only apply to dynamic (server) apps",
          tier.volumeMaxBytes <= 0 ? "Check your plan rights with openpouch whoami. Do not change plans or omit required options to retry." : "Deploy a Node app (with a server entry) to use /data.",
        );
      }
      if (wantsAlwaysOn) {
        if (!isDynamic) return deny("always-on only applies to dynamic (server) apps", "Static sites are always served; no container to keep warm.");
        if (tier.maxAlwaysOn <= 0) return deny(`always-on is not part of the ${tier.name} tier`, "Check your plan rights with openpouch whoami. Do not change plans or omit required options to retry.");
        // L12: an update of an app that is already always-on must not count itself.
        const ownedAlwaysOn = store.listOwned(auth.account.id).filter((r) => r.alwaysOn === true && r.id !== existingApp?.id).length;
        if (ownedAlwaysOn >= tier.maxAlwaysOn) {
          return deny(
            `you already run ${ownedAlwaysOn} always-on app(s); the ${tier.name} tier allows ${tier.maxAlwaysOn}`,
            "Check openpouch list and your always-on limit. Do not change another app or remove an existing guarantee to retry.",
          );
        }
      }
    }

    // Dynamic deployments get their own, lower ceiling (each can pull a large
    // node_modules). An update replacing an already-dynamic app is net zero.
    const blocked = isDynamic && dynamicConstraint(store.list().filter(r => r.kind === "dynamic" && r.id !== existingApp?.id));
    if (blocked) {
      await rm(tmpDir, { recursive: true, force: true });
      counters.bump("admissionRefused", blocked);
      return sendJson(res, 503, { ok: false, error: "dynamic lane at capacity — try again later",
        fix: "Keep the server with its frontend. Check availability later. Do not retry as a static site or create a substitute URL." });
    }

    // A static-build upload is served as files once built → its record kind is "static".
    const recordKind = classification.kind === "dynamic" ? "dynamic" : "static";

    // L12 UPDATE PATH: build + health-check the new content on a short-lived
    // internal shadow record — the live app keeps serving untouched until the
    // new version has PROVEN itself, then the content swaps behind the same URL.
    if (existingApp !== undefined && auth && appName !== undefined) {
      return updateNamedApp(res, {
        existing: existingApp,
        appName,
        accountId: auth.account.id,
        tmpDir,
        classification,
        recordKind,
        bytes: body.length,
        fileCount,
        appEnv,
        healthPath,
        wantsVolume,
        wantsAlwaysOn,
        now,
      });
    }

    if (targetSlug !== undefined) throw new Error("targeted update lost its target");
    const record = await store.create({
      hint: appName ?? hint,
      bytes: body.length,
      fileCount,
      now,
      kind: recordKind,
      ...(auth ? { accountId: auth.account.id } : {}),
      ...(wantsVolume && auth ? { volumeProject: appName ?? sanitizeHint(hint) } : {}),
      ...(wantsAlwaysOn && auth ? { alwaysOn: true } : {}),
      ...(appName !== undefined && auth ? { app: appName } : {}),
    });
    if (healthPath !== undefined) await store.update(record.id, { healthPath });
    if (auth) await accounts.recordDeploy(auth.account.id, now);
    counters.bump("deploys", recordKind);
    counters.bump("deploys", auth ? "keyed" : "anon");
    await rename(tmpDir, store.siteDir(record.slug));

    // A failed first publication has no accepted predecessor. Only discard
    // private state after teardown and removal have succeeded. Retain recovery
    // material if the container, registry or private cleanup is uncertain.
    const rejectFirst = async (lane: "dynamic" | "build" | "static", error: unknown): Promise<void> => {
      try {
        const removed = await store.remove(record.id, { force: true });
        if (!removed.ok) throw new Error("initial publication was not removed");
        if (orchestrator && lane === "dynamic") await orchestrator.discardRuntime(record.slug);
        if (orchestrator && lane === "build") orchestrator.setMaintenance([record.slug], false);
      } catch {
        mutations.recoveryRequired = true;
        counters.bump("rejectedFirst", "recovery");
        return sendJson(res, 503, { ok: false, error: "initial deployment cleanup requires operator recovery",
          recoveryRequired: true, fix: "Stop and contact support. Do not retry with a different name." });
      }
      counters.bump("rejectedFirst", lane);
      if (lane === "static") {
        return sendJson(res, 422, { ok: false, error: "static publication failed; no files were accepted for public serving" });
      }
      const reason = error instanceof DeployFailedError ? error.message : "deployment could not be completed";
      const logs = error instanceof DeployFailedError ? error.logs.slice(0, 4000) : "";
      const action = lane === "dynamic" ? "dynamic deploy" : "static build";
      return sendJson(res, 422, { ok: false, error: `${action} failed: ${reason}`, logs });
    };

    if (classification.kind === "dynamic" && orchestrator) {
      try {
        await orchestrator.deployDynamic(record, classification, store.siteDir(record.slug), appEnv);
      } catch (err) { return rejectFirst("dynamic", err); }
    } else if (classification.kind === "static-build" && orchestrator) {
      // Unbuilt static SPA: build it, then serve the build output as files (L9).
      try {
        await orchestrator.buildStatic(record, classification, store.siteDir(record.slug));
      } catch (err) { return rejectFirst("build", err); }
    }

    if (record.kind === "static") {
      try { await store.publishStatic(record.slug); }
      catch (err) { return rejectFirst("static", err); }
    }

    // All lanes converge here only once the app is actually servable (dynamic
    // container healthy / static build done / plain files renamed into place) —
    // the event log must not claim "live" any earlier (Codex OP-002, 2026-07-13).
    await store.appendEvent(record.id, "status: live", Date.now());
    counters.bump("publishedFirst", recordKind);

    // Ownership decides the retention story ONCE, server-side (Codex F-01,
    // 2026-07-12): an account-owned deploy is already saved — a claim link on
    // it is meaningless and its expiry rolls with use, so the response must
    // not tell the anonymous 72h/claim story.
    const owned = record.accountId !== undefined;
    return sendJson(res, 201, {
      ok: true,
      id: record.id,
      slug: record.slug,
      revision: record.revision,
      url: `https://${record.slug}.${config.baseDomain}`,
      ownership: owned ? "account" : "anonymous",
      expiryPolicy: owned ? "rolling-while-used" : "fixed",
      ...(owned
        ? {}
        : {
            claimUrl: `${config.publicBase}/claim/${record.id}?token=${record.claimToken}`,
            claimToken: record.claimToken,
          }),
      expiresAt: record.expiresAt,
      status: record.status,
      kind: record.kind,
      storage: storageCapability(record),
      envVarNames: record.kind === "dynamic" ? Object.keys(appEnv ?? {}).sort() : [],
      ...(record.app !== undefined ? { app: record.app, updated: false } : {}),
    });
  }

  /**
   * L12: build a shadow before replacing a named app behind its stable URL.
   * The transaction stops all volume writers, snapshots code/public/env/data,
   * and accepts the new runtime only after root + custom health return 200.
   * A failed acceptance restores the previous generation or quarantines the
   * app when safety is uncertain. Cold updates can interrupt availability.
   */
  async function updateNamedApp(
    res: ServerResponse,
    u: {
      existing: NonNullable<ReturnType<Store["get"]>>;
      appName: string;
      accountId: string;
      tmpDir: string;
      classification: { kind: "static" } | Awaited<ReturnType<typeof classifyUpload>>;
      recordKind: DeploymentKind;
      bytes: number;
      fileCount: number;
      appEnv?: Record<string, string>;
      healthPath?: string;
      wantsVolume: boolean;
      wantsAlwaysOn: boolean;
      now: number;
    },
  ): Promise<void> {
    const { existing } = u;
    if (!orchestrator && existing.kind === "dynamic") {
      await rm(u.tmpDir, { recursive: true, force: true });
      return sendJson(res, 503, { ok: false, error: "dynamic runtime unavailable; existing app was left untouched" });
    }
    const appName = u.appName;
    const appUrl = `https://${existing.slug}.${config.baseDomain}`;
    const oldSnapshot = structuredClone(existing);
    let oldEnv: Record<string, string> | undefined;
    try { oldEnv = existing.kind === "dynamic" && orchestrator ? await orchestrator.getRuntimeEnv(existing) : {}; }
    catch {
      if (existing.runtimeStatus !== "failed" || u.appEnv === undefined) {
        await rm(u.tmpDir, { recursive: true, force: true });
        return sendJson(res, 422, { ok: false, error: "previous runtime configuration is unavailable; restore it before updating", app: appName, url: appUrl });
      }
    }
    const nextEnv = u.appEnv ?? oldEnv ?? {};
    const volumeProject = existing.volumeProject ?? (u.wantsVolume ? appName : undefined);
    const volumeRecord = { ...existing, ...(volumeProject !== undefined ? { volumeProject } : {}) };
    const group = maintenanceGroup(volumeRecord);
    const transaction = await FileTransaction.begin(store.dataDir, {
      operation: "app-update", slug: existing.slug, record: oldSnapshot, previousEnv: oldEnv,
      volumeKey: volumeProject ? `${u.accountId}/${volumeProject}` : undefined,
    });
    const oldDir = transaction.path("previous-site");
    const backup = transaction.path("previous-volume");
    const appDir = store.siteDir(existing.slug);
    const publication = store.publicSiteDir(existing.slug);
    const previousPublic = transaction.path("previous-public");
    let stagedPublic: string | undefined;
    let oldPublicMoved = false;
    let newPublicInstalled = false;
    let shadow: DeploymentRecord | undefined;
    let volumeDir: string | undefined;
    let volumeBackedUp = false;
    let oldMoved = false;
    let newMoved = false;
    let oldRemoved = false;
    let entered = false;
    let started: { containerId: string; hostPort: number; readyMs: number } | undefined;
    try {
      await store.appendEvent(existing.id, `update accepted (${u.fileCount} files, ${u.bytes} bytes, ${u.recordKind})`, u.now);
      // Build only: an unaccepted version must never execute against live data.
      shadow = await store.create({ hint: appName, bytes: u.bytes, fileCount: u.fileCount, now: u.now,
        kind: u.recordKind, accountId: u.accountId, shadowFor: existing.id });
      await store.update(shadow.id, { healthPath: u.healthPath ?? existing.healthPath });
      await transaction.phase("building", { shadow: shadow.slug });
      await accounts.recordDeploy(u.accountId, u.now);
      await rename(u.tmpDir, store.siteDir(shadow.slug));
      if (u.classification.kind === "dynamic" && orchestrator) {
        await orchestrator.deployDynamic(shadow, u.classification, store.siteDir(shadow.slug), nextEnv, true);
      } else if (u.classification.kind === "static-build" && orchestrator) {
        await orchestrator.buildStatic(shadow, u.classification, store.siteDir(shadow.slug));
      }
      await transaction.phase("built");
      entered = true;
      await group.enter();
      volumeDir = await orchestrator?.ensureVolumeDir(volumeRecord);
      if (volumeDir) {
        await snapshotVolume(volumeDir, backup);
        volumeBackedUp = true;
      }
      await transaction.phase("quiesced", { volumeBackedUp });
      if (oldSnapshot.kind === "dynamic" && orchestrator) {
        await orchestrator.releaseContainer(oldSnapshot);
        oldRemoved = true;
      }
      await rename(appDir, oldDir);
      oldMoved = true;
      await transaction.phase("old-site-moved");
      await rename(store.siteDir(shadow.slug), appDir);
      newMoved = true;
      await transaction.phase("new-site-installed");
      if (u.recordKind === "dynamic" && orchestrator) {
        started = await orchestrator.startFreshContainer(existing.slug, {
          startCmd: shadow.startCmd ?? "npm start", env: nextEnv,
          volumeRecord: { ...volumeRecord, kind: "dynamic", readiness: "http-200", alwaysOn: u.wantsAlwaysOn, healthPath: shadow.healthPath },
        });
      }
      if (u.recordKind === "static") stagedPublic = await store.stagePublication(existing.slug);
      await transaction.phase("publication-ready", { hadPublic: existsSync(publication) });
      if (existsSync(publication)) { await rename(publication, previousPublic); oldPublicMoved = true; }
      if (stagedPublic) { await rename(stagedPublic, publication); newPublicInstalled = true; }
      await transaction.phase("publication-installed");
      await store.update(existing.id, {
        app: appName, kind: u.recordKind, bytes: u.bytes, fileCount: u.fileCount, volumeProject,
        revision: randomBytes(16).toString("hex"),
        alwaysOn: u.recordKind === "dynamic" && u.wantsAlwaysOn,
        containerId: started?.containerId, hostPort: started?.hostPort,
        runtimeStatus: started ? "running" : undefined,
        readiness: started ? "http-200" : undefined,
        startCmd: started ? shadow.startCmd : undefined, healthPath: started ? shadow.healthPath : undefined,
      });
      await group.resume();
      await orchestrator?.syncRoutes();
      await store.appendEvents(existing.id, shadow.events.slice(2).map((event) => event.message), Date.now());
      await store.appendEvent(existing.id, "updated → live (code, data and runtime accepted)", Date.now());
      await store.touchActivity(existing.id, Date.now());
      await transaction.commit();
    } catch (error) {
      const failLogs = error instanceof DeployFailedError ? error.logs : "";
      let restored = false;
      try {
        if (error instanceof UnsafeRuntimeError) throw error;
        // Stop every resumed writer again before touching the rollback snapshot.
        if (started && orchestrator) {
          await orchestrator.releaseContainer({ ...volumeRecord, ...started });
          await store.update(existing.id, { runtimeStatus: "stopped" });
        }
        if (newMoved) await group.enter();
        if (newPublicInstalled) await rm(publication, { recursive: true, force: true });
        if (oldPublicMoved) await rename(previousPublic, publication);
        if (stagedPublic) await rm(stagedPublic, { recursive: true, force: true });
        if (oldMoved) {
          if (newMoved) await rm(appDir, { recursive: true, force: true });
          await rename(oldDir, appDir);
        }
        if (volumeBackedUp && volumeDir) await restoreVolume(backup, volumeDir);
        await store.restoreRecord({ ...oldSnapshot,
          ...(entered && oldSnapshot.kind === "dynamic" && oldSnapshot.runtimeStatus !== "failed" ? { runtimeStatus: "stopped" as const } : {}) });
        if (oldRemoved && oldSnapshot.kind === "dynamic" && oldSnapshot.runtimeStatus !== "failed" && orchestrator) {
          if (!oldEnv || !oldSnapshot.startCmd) throw new Error("previous runtime cannot be reconstructed");
          const back = await orchestrator.startFreshContainer(existing.slug, { startCmd: oldSnapshot.startCmd, env: oldEnv, volumeRecord: oldSnapshot, restoringPrevious: true });
          await store.update(existing.id, { containerId: back.containerId, hostPort: back.hostPort, runtimeStatus: "running" });
          if (oldSnapshot.runtimeStatus !== "running") await orchestrator.stopContainer(store.get(existing.id)!, Date.now());
        }
        if (entered) await group.resume();
        await orchestrator?.syncRoutes();
        if (shadow) await store.appendEvents(existing.id, shadow.events.slice(2).map((event) => event.message), Date.now());
        await store.appendEvent(existing.id, entered ? "update failed — previous code, data and runtime restored" : "update failed — the previous version is still live", Date.now());
        await transaction.commit();
        restored = true;
      } catch {
        mutations.recoveryRequired = true;
        await transaction.phase("recovery-required").catch(() => {});
      }
      if (restored) {
        group.release();
        if (shadow) { await store.remove(shadow.id, { force: true }); await orchestrator?.discardRuntime(shadow.slug); }
        await rm(u.tmpDir, { recursive: true, force: true });
        await transaction.discard();
      }
      return sendJson(res, restored ? 422 : 503, { ok: false,
        error: restored ? (entered ? "app update failed — previous code, data and runtime restored" : "app update failed — the previous version is still live") : "app update failed; operator recovery required",
        logs: failLogs.slice(0, 4000), app: appName, url: appUrl, rolledBack: restored && entered, recoveryRequired: !restored });
    }
    group.release();
    // Commit is durable before cleanup. A cleanup interruption cannot roll back
    // accepted data; startup may finish deleting a committed transaction.
    if (shadow) { await store.remove(shadow.id, { force: true }); await orchestrator?.discardRuntime(shadow.slug); }
    if (u.recordKind === "static") await orchestrator?.discardRuntime(existing.slug);
    await transaction.discard();
    counters.bump("updates", u.recordKind); counters.bump("updates", "keyed");
    if (oldSnapshot.app === undefined) counters.bump("namedExisting", u.recordKind);
    const fresh = store.get(existing.id)!;
    return sendJson(res, 201, { ok: true, id: fresh.id, slug: fresh.slug, url: appUrl, revision: fresh.revision,
      ownership: "account", expiryPolicy: "rolling-while-used", expiresAt: fresh.expiresAt,
      ...(fresh.healthPath !== undefined ? { healthPath: fresh.healthPath } : {}),
      status: "live", kind: u.recordKind, app: appName, updated: true, storage: storageCapability(fresh), envVarNames: u.recordKind === "dynamic" ? Object.keys(nextEnv).sort() : [] });
  }

  /** Stop all containers sharing the volume, including legacy unnamed deploys.
   * The global mutation lease excludes updates/deletes; maintenance excludes
   * proxy wakes and capacity/idle eviction while files are being copied. */
  function maintenanceGroup(record: DeploymentRecord) {
    const records = store.list().filter((candidate) => candidate.id === record.id ||
      (record.volumeProject !== undefined && candidate.accountId === record.accountId && candidate.volumeProject === record.volumeProject));
    const running = records.filter((candidate) => candidate.kind === "dynamic" && candidate.runtimeStatus === "running").map((candidate) => candidate.id);
    const slugs = records.map((candidate) => candidate.slug);
    return {
      wasRunning: running.includes(record.id),
      async enter() {
        orchestrator?.setMaintenance(slugs, true);
        for (const candidate of records) {
          const current = store.get(candidate.id);
          if (current) await orchestrator?.stopContainer(current, Date.now());
        }
      },
      async resume(validateData = false) {
        for (const id of running) {
          const current = store.get(id);
          if (current?.kind === "dynamic" && orchestrator) await orchestrator.ensureRunning(current, Date.now(), validateData ? "validate-data" : "resume");
        }
      },
      release() { orchestrator?.setMaintenance(slugs, false); },
    };
  }

  async function readActionBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
    if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/x-www-form-urlencoded") return readJsonBody(req);
    try { return Object.fromEntries(new URLSearchParams((await readBody(req, 64 * 1024)).toString("utf8"))); }
    catch { return null; }
  }

  async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
    try {
      const raw = await readBody(req, 64 * 1024);
      if (raw.length === 0) return null;
      const parsed = JSON.parse(raw.toString("utf8"));
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  return {
    server,
    store,
    accounts,
    config,
    orchestrator,
    sweep: async (now = Date.now()): Promise<string[]> => {
      const release = mutations.acquire();
      if (!release) return [];
      try {
      // D25 order matters: ingest static-lane activity BEFORE judging inactivity,
      // so a visit that already happened can never lose to the reaper.
      if (staticActivity) {
        for (const [slug, at] of await staticActivity.latest(now)) await store.observeStatic(slug, at, now);
      }
      const { removed, warned } = await store.sweep(now, { staticActivityMeasured: staticActivity?.measurementComplete ?? false });
      for (const r of removed) counters.bump("expiries", r.accountId ? "inactive90d" : r.claimed ? "claimed7d" : "anon", now);
      if (orchestrator) await orchestrator.onRemoved(removed, now);
      for (const record of warned) {
        const account = record.accountId ? accounts.getAccount(record.accountId) : undefined;
        const email = account?.identities.find((i) => i.kind === "email")?.value;
        if (!email) continue; // github-only account: no mail channel — list/inspect still show expiresAt (R2/R3)
        await mailer
          .sendInactivityWarning({ to: email, slug: record.slug, appUrl: `https://${record.slug}.${config.baseDomain}`, expiresAt: record.expiresAt })
          .then(async () => {
            await store.markInactivityWarned(record.id, record.expiresAt, now);
            counters.bump("inactivityWarnMails", undefined, now);
          })
          .catch((e) => deps.log?.(`inactivity warning mail for ${record.slug} failed: ${(e as Error).message}`));
      }
      // Bound the in-memory maps over the box's lifetime (cheap, runs every 5 min).
      limiter.prune(now);
      for (const [state, exp] of oauthStates) if (exp <= now) oauthStates.delete(state);
      for (const [id, seen] of billingEventIds) if (now - seen > 48 * 3_600_000) billingEventIds.delete(id);
      return removed.map((r) => r.slug);
      } finally { release(); }
    },
  };
}

const STYLE = `
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;font:16px/1.6 ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;
  color:#1a1a2e;background:#faf8f5;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:2rem}
@media(prefers-color-scheme:dark){body{color:#ece8f0;background:#15131c}code,pre{background:#241f30!important}}
.card{max-width:42rem;width:100%}
h1{font-size:2rem;margin:0 0 .25rem}
.tag{color:#8a7fa8;font-size:.95rem;margin:0 0 1.5rem}
pre{background:#efe9e2;padding:1rem 1.25rem;border-radius:.6rem;overflow:auto;font-size:.95rem}
pre.check{white-space:pre-wrap;overflow-wrap:anywhere;user-select:all}
pre.key{white-space:pre-wrap;word-break:break-all;user-select:all;-webkit-user-select:all}
code{background:#efe9e2;padding:.1rem .35rem;border-radius:.3rem;font-size:.9em}
pre code{background:none;padding:0}
a{color:#6c4ad6;font-weight:600}
.muted{color:#8a7fa8;font-size:.9rem}
button{font:inherit;font-weight:600;background:#6c4ad6;color:#fff;border:0;border-radius:.5rem;padding:.6rem 1.2rem;cursor:pointer}
button:disabled{opacity:.5;cursor:default}
.card{min-width:0;overflow-wrap:anywhere}
input[type=email]{font:inherit;padding:.55rem .8rem;border-radius:.5rem;border:1px solid #82798c;width:100%;margin:.3rem 0 .7rem}
code{overflow-wrap:anywhere}
.muted,.tag{color:#655c76}
.ok{color:#216437;font-weight:600}.err{color:#a12727;font-weight:600}
@media(max-width:32rem){body{padding:1.1rem}h1{font-size:1.75rem}}
@media(prefers-color-scheme:dark){.muted,.tag{color:#c6bbd1}.ok{color:#91dca8}.err{color:#ffafac}a{color:#c4b8ff}}
`;

function pageShell(title: string, inner: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${title}</title><style>${STYLE}</style></head><body><div class="card">${inner}</div></body></html>`;
}

function landingBody(cfg: RunConfig): string {
  const signup = cfg.accounts.requireKey
    ? "An account key is required to deploy on this host."
    : "A new preview can start without an account. Anonymous previews normally expire after 72 hours. Keep the private save link out of chat.";
  const runtime = cfg.dynamicEnabled
    ? "Choose static files, a supported build or a Node.js server."
    : "Upload prebuilt static files. Node.js is disabled on this host.";
  return `<h1>OpenPouch 🦘</h1>
<p class="tag">Share a public preview from your own project folder.</p>
<h2>Need a new link?</h2>
<p>${runtime} ${signup}</p>
<p>Check <a href="/api/availability">current capacity</a> without uploading a file. With a compatible CLI pointed at this host, run</p>
<pre class="check"><code>openpouch availability --json</code></pre>
<p>Use the <a href="https://github.com/openpouch/openpouch/blob/main/docs/HARNESSES.md#use-the-050-release" rel="noreferrer">0.5.0 installation guide</a> for the CLI and MCP server. The 0.4.0 client predates this command.</p>
<p>Continue only if the relevant lane is open and the project is safe to share publicly. A check does not reserve a place. Review private files and get permission before uploading. Verify the app before sharing the link.</p>
<h2>Already shared the link?</h2>
<p>Use <code>openpouch list --json</code> on the owning account. Match the exact URL and check <code>supportsExactUpdate</code>. Use <code>--update-only</code> only with a compatible client and a backup. A new deploy can change the address.</p>
<p class="muted">If the link or update option is missing, stop and contact support. Never send a key or private save link.</p>
<p><a href="https://github.com/openpouch/openpouch">OpenPouch source and setup</a></p>`;
}

/** Only show link-specific instructions after the inbox and preview proofs passed. */
function savedPreviewBody(record: DeploymentRecord, cfg: RunConfig): string {
  const host = escapeHtml(`${record.slug}.${cfg.baseDomain}`);
  const slug = escapeHtml(record.slug);
  return `<p class="ok"><strong>${host}</strong> is tied to your account.</p>
<h2>Keep this address for the next revision</h2>
<ol><li>On your own computer, run <code>openpouch list --json</code> with the owning account. Match the full address above and check for <code>supportsExactUpdate</code> set to <code>true</code>.</li>
<li>Use the current app name. If the link has no name yet, pick an unused one. Back up files first. A change can interrupt sessions and replace server files.</li>
<li>Match the listed <code>revision</code> with the last preview from this project. If there is no local revision, review the current source with its owner before supplying <code>--if-revision</code>. If revisions disagree, stop and reconcile the changes.</li>
<li>Only after reviewing the complete project, use <code>--app</code> with that name and <code>--update-only ${slug}</code> on a compatible CLI, or ask your agent to use <code>openpouch_update</code>. Verify the same address after the change.</li></ol>
<p class="muted">Missing the link or the update option? Stop and contact support. A fresh deploy can create another URL. Keep keys and private links out of chat.</p>`;
}

function unsavedPreviewBody(reason: "unavailable" | "capacity"): string {
  const detail = reason === "capacity"
    ? "The account has no available slot for this preview. Check your limits and retry from the original save link while it is still valid."
    : "The original save link is no longer available. Check the original address in your account.";
  return `<p class="err">This request did not save the preview.</p><p>${detail} Run <code>openpouch list</code> or contact support before publishing again. A new upload can create a different URL.</p>`;
}

function claimBody(record: NonNullable<ReturnType<Store["get"]>>, cfg: RunConfig): string {
  const url = `https://${record.slug}.${cfg.baseDomain}`;
  if (record.claimed || record.accountId !== undefined) {
    const accountNote = record.accountId
      ? `<p class="ok">Tied to an account.</p><p>To keep this address for a revision, find it in <code>openpouch list</code> on the owning account first. Contact support if it is missing.</p>`
      : `<p class="ok">✓ Already claimed.</p><p class="muted">Expires ${record.expiresAt}.</p>`;
    return `<h1>openpouch 🦘</h1><p>Preview <a href="${url}">${record.slug}.${cfg.baseDomain}</a></p>
${accountNote}`;
  }
  // Two ways to keep it (D25). Token comes from the ?token= query param:
  //   1. account path — email → verify/bind mail → tied to the account, usage-based life
  //   2. quick claim  — the M1 token claim, fixed 7 days, no account
  return `<h1>Keep this preview 🦘</h1>
<p>Preview <a href="${url}">${record.slug}.${cfg.baseDomain}</a></p>
<h2 style="font-size:1.1rem;margin:1.2rem 0 .2rem">Keep it live with a free account</h2>
<p class="muted">Choose this if you plan to update the same address. Saving uses an available app slot. The usual inactivity window is ${cfg.persistence.inactivityMs / 86_400_000} days. Check the address in your account after confirming.</p>
<form id="save"><label for="em">Account email</label><input id="em" type="email" placeholder="you@example.com" autocomplete="email" required><button id="ab" type="submit" disabled>Keep it live</button></form>
<h2 style="font-size:1.1rem;margin:1.2rem 0 .2rem">Or just keep it 7 days</h2>
<p class="muted">Choose once. This option uses your save link without adding the preview to an account. It cannot be used for account updates. Keep the private management token for deletion.</p>
<p><button id="b" type="button" disabled>Claim for 7 days</button></p>
<p id="out" class="muted" role="status" aria-live="polite"></p>
<noscript>Enable JavaScript to save this preview. Keep the full save link private.</noscript>
<script>
var out=document.getElementById('out'), email=document.getElementById('em');
var accountButton=document.getElementById('ab'), quickButton=document.getElementById('b');
var token=new URLSearchParams(location.search).get('token');
function busy(value){accountButton.disabled=value;quickButton.disabled=value;email.disabled=value}
function message(text,kind){out.textContent=text;out.className=kind}
busy(!token);if(!token){message('Open the original private save link to continue.','err')}
document.getElementById('save').addEventListener('submit',function(e){e.preventDefault();save(true)});
quickButton.addEventListener('click',function(){save(false)});
async function save(account){
  if(!token || accountButton.disabled)return;
  var em=email.value.trim();
  if(account && !em){message('Enter your email first.','err');return}
  busy(true);message(account?'Sending…':'Claiming…','muted');
  var path=account?'/api/accounts':'/api/deployments/${record.id}/claim';
  var body=account?{email:em,claim:{id:'${record.id}',token:token}}:{token:token};
  try{
    var r=await fetch('${cfg.publicBase}'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),redirect:'error'});
    var d=await r.json();
    if(!r.ok||!d.ok){
      message((d.error||'Could not save this preview.')+(d.fix?' — '+d.fix:''),'err');busy(false);return
    }
    if(account){message('Check your inbox and confirm the email to save this link. Then check the address in openpouch list.','ok');return}
    message('Claimed until '+d.expiresAt+'. Save this private management token now. Do not share it. ','ok');
    var code=document.createElement('code');code.textContent=d.mgmtToken;out.appendChild(code)
  }catch(e){message('The result is unknown. Check your inbox and the original link before trying again.','err');busy(false)}
}
</script>`;
}

/** Standard 401 body for the account routes — agent-readable, with a fix (R8). */
function unauthorized() {
  return {
    ok: false,
    error: "invalid or missing API key",
    fix: "Send Authorization: Bearer <key>. Create one via POST /api/accounts (email) or GET /api/auth/github/start.",
  };
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/**
 * The "here is your key, shown once" page body (email verify + GitHub callback).
 * The key is shown exactly once, so the surface must make it trivially copyable —
 * especially on mobile / in-app mail browsers, where a horizontally-scrolling
 * `<pre>` truncates the key and can't be selected. So: the key box WRAPS
 * (`pre.key`, `user-select:all` = one tap selects the whole key) and a Copy
 * button uses the async clipboard API with a select-the-node fallback. The button
 * reads the key from the DOM (`textContent`) rather than an inlined JS literal, so
 * no secret is interpolated into script.
 */
function keyIssuedBody(key: string, heading: string): string {
  return `<h1>openpouch 🦘</h1>
<p class="ok">✓ ${heading}.</p>
<p>Your API key — <strong>save it now, it is shown only once</strong>:</p>
<pre class="key"><code id="opkey">${escapeHtml(key)}</code></pre>
<p><button type="button" id="copy">Copy key</button> <span id="copied" class="ok" hidden>✓ Copied to clipboard</span></p>
<p class="muted">Store it privately in <code>~/.openpouch/openpouch-run.key</code> (chmod 600) or set <code>OPENPOUCH_API_KEY</code> locally. Keep it out of chat, source files and shared screens.</p>
<script>
(function(){
  var btn=document.getElementById('copy'),code=document.getElementById('opkey'),ok=document.getElementById('copied');
  if(!btn||!code)return;
  function flash(){if(ok)ok.hidden=false;btn.textContent='Copied';}
  function selectKey(){try{var r=document.createRange();r.selectNodeContents(code);var s=window.getSelection();s.removeAllRanges();s.addRange(r);}catch(e){}}
  btn.addEventListener('click',function(){
    var t=code.textContent||'';
    if(navigator.clipboard&&navigator.clipboard.writeText){
      navigator.clipboard.writeText(t).then(flash,function(){selectKey();try{document.execCommand('copy');flash();}catch(e){}});
    }else{selectKey();try{document.execCommand('copy');flash();}catch(e){}}
  });
})();
</script>`;
}

function sendHtml(res: ServerResponse, status: number, bodyInner: string, title = "openpouch"): void {
  const doc = pageShell(title, bodyInner);
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "x-content-type-options": "nosniff" });
  res.end(doc);
}

/** True when the inbound Host is the bare apex (e.g. openpouch.sh / www.openpouch.sh)
 *  — a USER-facing surface — rather than a <slug>.openpouch.sh preview host that
 *  an END CUSTOMER opens. Used to decide branded landing vs. white-label page. */
function isApexHost(host: string | undefined, baseDomain: string): boolean {
  if (!host) return false;
  const h = host.split(":")[0]!.toLowerCase();
  const base = baseDomain.toLowerCase();
  return h === base || h === `www.${base}`;
}

/** A neutral, white-label page for END CUSTOMER-visible failures (an expired
 *  preview, or the app's container being down). It must read like any generic web
 *  server's error page: NO openpouch/agent branding, NO brand colours, NO internal
 *  error detail (D7), and NO `noindex` that would reveal the site is temporary
 *  (D24 / PRD R11). The running app is reverse-proxied and never passes through
 *  here, so it keeps its own headers untouched. */
function unavailablePage(heading: string, detail: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${heading}</title>
<style>html{font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#fff;color:#1a1a1a}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;text-align:center}
main{padding:2rem;max-width:30rem}h1{font-size:1.5rem;font-weight:600;margin:0 0 .5rem}
p{margin:0;color:#555;line-height:1.5}</style></head>
<body><main><h1>${heading}</h1><p>${detail}</p></main></body></html>`;
}

function sendUnavailable(res: ServerResponse, status: number, heading: string, detail: string): void {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "x-content-type-options": "nosniff" });
  res.end(unavailablePage(heading, detail));
}

/** END CUSTOMER-visible 502 (D24 / PRD R11): neutral, white-label, no internal
 *  detail. Both failure paths — a failed idle-wake and an unreachable container
 *  (proxy `onUnavailable`) — funnel here so the surface stays identical. */
function send502Unavailable(res: ServerResponse): void {
  sendUnavailable(res, 502, "Site temporarily unavailable", "This site is temporarily unavailable. Please try again in a few moments.");
}


/** An inert GET surface. No automatic fetch, token consumption or key issuance. */
function emailActionBody(title: string, action: string, account: string, token: string, explanation: string): string {
  return `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(explanation)}</p>
<form method="post" action="${escapeHtml(action)}">
<input type="hidden" name="account" value="${escapeHtml(account)}">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<input type="hidden" name="responseFormat" value="html">
<button type="submit">${escapeHtml(title)}</button></form>`;
}
