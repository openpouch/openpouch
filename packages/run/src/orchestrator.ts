import { randomBytes } from "node:crypto";
import { lstat, mkdir, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { DynamicPlan, StaticBuildPlan } from "./detect.js";
import type { ContainerEngine } from "./engine.js";
import type { PortPool } from "./ports.js";
import type { CaddyRouter } from "./router.js";
import type { DeploymentRecord, Store } from "./store.js";
import { RuntimeEnv } from "./runtime-env.js";
import { assertProjectTree, makeWorldReadable } from "./tar.js";

/** Thrown when a dynamic deploy cannot be built/started; carries app logs. */
export class DeployFailedError extends Error {
  constructor(
    message: string,
    readonly logs: string,
  ) {
    super(message);
    this.name = "DeployFailedError";
  }
}

/** Cleanup could not prove that an unaccepted process stopped. Callers must
 * preserve rollback data and quarantine the operation, never restore under it. */
export class UnsafeRuntimeError extends Error {
  readonly recoveryRequired = true;
  constructor() { super("runtime cleanup failed; operator recovery required"); }
}

/** Per-phase cap on captured stdout/stderr lines persisted to the event log. */
const MAX_CAPTURED_LINES = 80;
/** Hard cap per captured line (a single npm/build line can be pathologically long). */
const MAX_LINE_CHARS = 2000;

export interface OrchestratorConfig {
  baseDomain: string;
  /** Stop a running container after this long without a request (scale-to-zero). */
  idleMs: number;
  /** How long to wait for an app to answer HTTP after start/wake. */
  healthTimeoutMs: number;
  /** Max concurrently running dynamic containers (RAM guard); LRU-evicted past this. */
  maxRunningDynamic: number;
}

// Refused connections are only a hint. Limit engine checks and crash restarts to
// one per app per interval, including a failed health check after a restart.
const EXIT_CHECK_INTERVAL_MS = 30_000;
export type ExitCheck = "running" | "stopped" | "missing" | "unknown" | "recovered" | "failed";

export interface OrchestratorDeps {
  store: Store;
  engine: ContainerEngine;
  router: CaddyRouter;
  ports: PortPool;
  /** Returns true when 127.0.0.1:<port> answers HTTP. Injected for tests. */
  probe: (port: number, path?: string) => Promise<boolean>;
  legacyProbe?: (port: number) => Promise<boolean>;
  config: OrchestratorConfig;
  log?: (msg: string) => void;
  /**
   * Time source for deploy-phase event timestamps (default Date.now; injected
   * for tests). Deploy events used to reuse the request's arrival time for
   * EVERY phase, so `openpouch logs` showed install/build/app milliseconds
   * apart while the real phases took seconds (OpenClaw 2026-07-04) — each
   * event now stamps the moment it actually happened.
   */
  clock?: () => number;
  /** M-1: called once per scale-to-zero wake (aggregate counter; never per-user data). */
  onWake?: () => void;
  onExitCheck?: (outcome: ExitCheck) => void;
}

/**
 * Owns the dynamic-app (M2) lifecycle: build → run → route, idle-stop with
 * on-demand wake (scale-to-zero), expiry teardown, and boot reconciliation.
 * The HTTP layer (server.ts) calls into this; the container engine and Caddy
 * router are injected so the whole machine is testable without Docker/Caddy.
 */
export class Orchestrator {
  private readonly store: Store;
  private readonly engine: ContainerEngine;
  private readonly router: CaddyRouter;
  private readonly ports: PortPool;
  private readonly probe: (port: number, path?: string) => Promise<boolean>;
  private readonly legacyProbe: (port: number) => Promise<boolean>;
  private readonly cfg: OrchestratorConfig;
  private readonly log: (msg: string) => void;
  private readonly clock: () => number;
  private readonly onWake: () => void;
  /** In-memory last-request timestamps (idle tracking); reset on boot. */
  private readonly lastSeen = new Map<string, number>();
  readonly runtimeEnv: RuntimeEnv;
  private runtimeChain: Promise<unknown> = Promise.resolve();
  private readonly running = new Map<string, DeploymentRecord>();
  private readonly maintenance = new Set<string>();
  private readonly generations = new Map<string, symbol>();
  private readonly refused = new Map<string, symbol>();
  private readonly nextCheck = new Map<string, number>();
  private readonly unconfirmed = new Set<string>();
  private readonly retryWakeAfter = new Map<string, number>();
  // A failed stop after a rejected wake leaves a potential /data writer.
  // Reserve its slot and demand a successful stop/remove before reusing it.
  private readonly uncertain = new Set<string>();
  private readonly onExitCheck: (outcome: ExitCheck) => void;

  private markRunning(slug: string, record: DeploymentRecord): void {
    this.running.set(slug, record);
    this.refused.delete(slug);
    this.unconfirmed.delete(slug);
    this.generations.set(slug, Symbol());
  }

  private forgetRunning(slug: string): void {
    this.running.delete(slug);
    this.nextCheck.delete(slug);
    this.uncertain.delete(slug);
    this.refused.delete(slug);
    this.unconfirmed.delete(slug);
    this.generations.delete(slug);
  }
  private readonly environments = new Map<string, Record<string, string>>();

  private redact(slug: string, text: string): string {
    const values = Object.values(this.environments.get(slug) ?? {}).filter(Boolean).sort((a, b) => b.length - a.length);
    for (const value of values) text = text.split(value).join("[REDACTED]");
    return text;
  }

  private withRuntimeLock<T>(action: () => Promise<T>): Promise<T> {
    const next = this.runtimeChain.then(action);
    this.runtimeChain = next.catch(() => {});
    return next;
  }

  /** The caller holds its app/volume mutation lease before entering maintenance. */
  setMaintenance(slugs: string[], enabled: boolean): void {
    for (const slug of slugs) enabled ? this.maintenance.add(slug) : this.maintenance.delete(slug);
  }
  isMaintenance(slug: string): boolean { return this.maintenance.has(slug); }

  constructor(deps: OrchestratorDeps) {
    this.store = deps.store;
    this.runtimeEnv = new RuntimeEnv(deps.store.dataDir);
    this.engine = deps.engine;
    this.router = deps.router;
    this.ports = deps.ports;
    this.probe = deps.probe;
    this.legacyProbe = deps.legacyProbe ?? deps.probe;
    this.cfg = deps.config;
    this.log = deps.log ?? (() => {});
    this.clock = deps.clock ?? Date.now;
    this.onWake = deps.onWake ?? (() => {});
    this.onExitCheck = deps.onExitCheck ?? (() => {});
  }

  async getRuntimeEnv(record: DeploymentRecord): Promise<Record<string, string>> {
    if (await this.runtimeEnv.exists(record.slug)) {
      const env = await this.runtimeEnv.load(record.slug); this.environments.set(record.slug, env); return env;
    }
    // First upgrade of a legacy container: recover privately from Docker while
    // it still exists. A missing container without a snapshot fails closed.
    if (!record.containerId || !this.engine.environment) return this.runtimeEnv.load(record.slug);
    const env = await this.engine.environment(record.containerId);
    await this.runtimeEnv.save(record.slug, env);
    this.environments.set(record.slug, env);
    return env;
  }

  hostname(slug: string): string {
    return `${slug}.${this.cfg.baseDomain}`;
  }

  /** Resolve an inbound Host header to a dynamic record, or undefined. */
  dynamicRecordForHost(host: string | undefined): DeploymentRecord | undefined {
    if (!host) return undefined;
    const hostname = host.toLowerCase().replace(/:\d+$/, "");
    const suffix = `.${this.cfg.baseDomain.toLowerCase()}`;
    if (!hostname.endsWith(suffix)) return undefined;
    const label = hostname.slice(0, -suffix.length);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(label)) return undefined;
    const rec = this.store.get(label);
    return rec?.kind === "dynamic" && rec.status === "live" && rec.shadowFor === undefined ? rec : undefined;
  }

  /**
   * Full deploy of a freshly extracted dynamic upload. Throws DeployFailedError on failure (caller removes the record/dir).
   *
   * Event timestamps: every phase event/output stamps `this.clock()` AT THAT
   * MOMENT (not the request's arrival time), and each phase's milestone event
   * carries its real duration — so `openpouch logs` timing is diagnosable
   * (OpenClaw 2026-07-04). Captured phase OUTPUT lines share the phase-END
   * timestamp: that is when the block became observable (the engine returns
   * install/build output in one piece), which is the honest per-line time we have.
   */
  async deployDynamic(record: DeploymentRecord, plan: DynamicPlan, siteDir: string, env?: Record<string, string>, buildOnly = false): Promise<void> {
    const slug = record.slug;
    this.environments.set(slug, env ?? {});
    // A shadow build never starts an HTTP server. The final replacement can
    // reuse the old port after quiescing its owner, even at full occupancy.
    const port = buildOnly ? undefined : this.ports.allocate();
    let containerId: string | undefined;
    try {
      await this.store.update(slug, { hostPort: port, runtimeStatus: "building", startCmd: plan.startCmd });
      const installCmd = plan.hasLockfile ? "npm ci --ignore-scripts" : "npm install --ignore-scripts --no-audit --no-fund";
      await this.store.appendEvent(slug, `building (${plan.reason}; ${installCmd})`, this.clock());
      const installStart = this.clock();
      const build = await this.engine.build({ slug, siteDir, installCmd });
      const installEnd = this.clock();
      // Capture install stdout+stderr even on success — a self-repairing agent
      // needs to see *why* a deploy is broken (e.g. an install warning, or that
      // no frontend build ran), not just "build ok". Previously discarded here.
      await this.recordOutput(slug, "install", build.logs, installEnd);
      if (!build.ok) throw new DeployFailedError("build failed", build.logs);
      await this.store.appendEvent(slug, `dependencies installed (took ${installEnd - installStart} ms)`, installEnd);

      // Build-on-deploy (PRD L9): run the app's build script after install so a
      // server-side framework app (e.g. Express serving a Vite/React build) has
      // its assets before it starts — the root cause of "deploy ok but / 404".
      if (plan.buildCmd !== undefined) {
        await this.store.appendEvent(slug, `building app (${plan.buildCmd})`, this.clock());
        const buildStart = this.clock();
        const built = await this.engine.buildApp({ slug, siteDir, buildCmd: plan.buildCmd });
        const buildEnd = this.clock();
        await this.recordOutput(slug, "build", built.logs, buildEnd);
        if (!built.ok) throw new DeployFailedError("app build failed", built.logs);
        await this.store.appendEvent(slug, `app build ok (took ${buildEnd - buildStart} ms)`, buildEnd);
      }

      if (port === undefined) return;
      await this.runtimeEnv.save(slug, env ?? {});
      await this.withRuntimeLock(async () => {
      await this.enforceRunningCap(this.clock());
      const startAt = this.clock();
      const volumeDir = await this.ensureVolumeDir(record);
      containerId = await this.engine.create({
        slug,
        siteDir,
        startCmd: plan.startCmd,
        hostPort: port,
        ...(env ? { env } : {}),
        ...(volumeDir ? { volumeDir, volumeKey: `${record.accountId}/${record.volumeProject}` } : {}),
      });
      await this.store.update(slug, { containerId });
      await this.engine.start(containerId);
      this.markRunning(slug, record);

      if (!(await this.waitHealthy(port, record.healthPath))) {
        const appLogs = await this.engine.logs(containerId).catch(() => "");
        await this.recordOutput(slug, "app", appLogs, this.clock()); // surface the crash via `openpouch logs`
        throw new DeployFailedError("app did not answer HTTP in time", appLogs);
      }

      const readyAt = this.clock();
      this.lastSeen.set(slug, readyAt);
      await this.store.update(slug, { runtimeStatus: "running" });
      await this.store.appendEvent(slug, `live (container ${containerId.slice(0, 12)}, port ${port}, ready in ${readyAt - startAt} ms)`, readyAt);
      // Record the app's startup stdout+stderr so the agent can read what the
      // server logged on boot (e.g. "listening on 3000", or a runtime warning).
      await this.recordOutput(slug, "app", await this.engine.logs(containerId).catch(() => ""), this.clock());
      await this.syncRoutes();
      this.log(`deployed dynamic ${slug} on port ${port}`);
      });
    } catch (err) {
      if (containerId) {
        try { await this.engine.remove(containerId); }
        catch { this.markRunning(slug, { ...record, containerId, hostPort: port }); throw new UnsafeRuntimeError(); }
      }
      this.forgetRunning(slug);
      if (port !== undefined) this.ports.release(port);
      await this.store.update(slug, { runtimeStatus: "failed" });
      const failed = err instanceof DeployFailedError ? err : new DeployFailedError((err as Error).message, "");
      await this.store.appendEvent(slug, `failed: ${failed.message}`, this.clock());
      throw new DeployFailedError(this.redact(slug, failed.message), this.redact(slug, failed.logs));
    }
  }

  /**
   * Build an unbuilt static SPA, then serve its build output as files (static
   * build-on-deploy, PRD L9). No long-lived container, port, or route: install +
   * `npm run build` run in the hardened throwaway build container, then the build
   * output dir (dist/build/out) is promoted to the served root. Throws
   * DeployFailedError on failure (caller removes the record/dir).
   */
  async buildStatic(record: DeploymentRecord, plan: StaticBuildPlan, siteDir: string): Promise<void> {
    const slug = record.slug;
    await this.store.update(slug, { runtimeStatus: "building" });
    try {
      const installCmd = plan.hasLockfile ? "npm ci --ignore-scripts" : "npm install --ignore-scripts --no-audit --no-fund";
      await this.store.appendEvent(slug, `building (${installCmd})`, this.clock());
      const installStart = this.clock();
      const install = await this.engine.build({ slug, siteDir, installCmd });
      const installEnd = this.clock();
      await this.recordOutput(slug, "install", install.logs, installEnd);
      if (!install.ok) throw new DeployFailedError("build failed", install.logs);
      await this.store.appendEvent(slug, `dependencies installed (took ${installEnd - installStart} ms)`, installEnd);

      await this.store.appendEvent(slug, `building app (${plan.buildCmd})`, this.clock());
      const buildStart = this.clock();
      const built = await this.engine.buildApp({ slug, siteDir, buildCmd: plan.buildCmd });
      const buildEnd = this.clock();
      await this.recordOutput(slug, "build", built.logs, buildEnd);
      if (!built.ok) throw new DeployFailedError("app build failed", built.logs);

      // Promote the build output to the served root, then make it world-readable
      // (the build container's output bypasses the tar extraction's chmod pass).
      const outDir = await this.findOutputDir(siteDir, plan.outputDirs);
      if (outDir === undefined) {
        throw new DeployFailedError(`build produced no servable output (no index.html in ${plan.outputDirs.join("/")})`, "");
      }
      await assertProjectTree(join(siteDir, outDir));
      await this.promoteOutput(siteDir, outDir);
      await makeWorldReadable(siteDir);
      await this.store.appendEvent(slug, `app build ok — serving ${outDir}/ (build took ${buildEnd - buildStart} ms)`, this.clock());
      await this.store.update(slug, { runtimeStatus: undefined });
      this.log(`built static ${slug} (served ${outDir}/)`);
    } catch (err) {
      await this.store.update(slug, { runtimeStatus: "failed" });
      const failed = err instanceof DeployFailedError ? err : new DeployFailedError((err as Error).message, "");
      await this.store.appendEvent(slug, `failed: ${failed.message}`, this.clock());
      throw new DeployFailedError(this.redact(slug, failed.message), this.redact(slug, failed.logs));
    }
  }

  /** First of `candidates` (under siteDir) that holds an index.html, else undefined. */
  private async findOutputDir(siteDir: string, candidates: string[]): Promise<string | undefined> {
    for (const d of candidates) {
      const rel = relative(resolve(siteDir), resolve(siteDir, d));
      if (!rel || isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) {
        throw new Error("build output must be a child directory of the site");
      }
      try {
        // Checking every ancestor prevents a nested output path crossing a link.
        let ancestor = siteDir;
        for (const part of rel.split(/[\\/]/)) {
          ancestor = join(ancestor, part);
          const info = await lstat(ancestor);
          if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("unsafe build output directory");
        }
        if ((await lstat(join(siteDir, d, "index.html"))).isFile()) return d;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    return undefined;
  }

  /** Replace the site dir's contents with the build output (move outDir → root, drop the source). */
  private async promoteOutput(siteDir: string, outDir: string): Promise<void> {
    const staged = join(dirname(siteDir), `.built-${basename(siteDir)}-${randomBytes(6).toString("hex")}`);
    await rename(join(siteDir, outDir), staged); // built output aside (same fs → atomic)
    await rm(siteDir, { recursive: true, force: true }); // drop source + node_modules
    await rename(staged, siteDir); // built output becomes the served root
  }

  /** Capture the exact runtime before proxying. A later error must never
   * invalidate a replacement that reused the wrapper slug and loopback port. */
  trackRefusal(record: DeploymentRecord, port: number): (error?: Error) => void {
    const { slug, containerId, revision } = record;
    const generation = this.generations.get(slug);
    return (error) => {
      // A stale keep-alive socket can reset before a new socket gets refused.
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if ((code !== "ECONNREFUSED" && code !== "ECONNRESET") ||
          !generation || !containerId || this.maintenance.has(slug) || this.generations.get(slug) !== generation) return;
      const current = this.store.get(slug);
      if (current?.kind === "dynamic" && current.status === "live" && !current.shadowFor &&
          current.revision === revision && current.runtimeStatus === "running" &&
          current.containerId === containerId && current.hostPort === port) this.refused.set(slug, generation);
    };
  }

  /** No request replay. Only fresh traffic can check a refused generation.
   * Keep the reservation until the engine confirms a stopped container. */
  async ensureRunning(record: DeploymentRecord, now: number, reason: "traffic" | "resume" | "validate-data" = "traffic"): Promise<number> {
    const internal = reason !== "traffic";
    const { slug, revision } = record;
    const checkTraffic = () => {
      if (this.uncertain.has(slug)) throw new UnsafeRuntimeError();
      if (!internal && this.maintenance.has(slug)) throw new Error("app is in maintenance; retry shortly");
      if (this.store.get(slug) !== record || record.revision !== revision || record.status !== "live" ||
          record.kind !== "dynamic" || record.shadowFor) throw new Error("deployment changed");
    };
    checkTraffic();
    this.lastSeen.set(slug, now);
    const needsCheck = () => {
      if (internal || !this.refused.has(slug)) return false;
      if (now >= (this.nextCheck.get(slug) ?? -Infinity)) return true;
      if (this.unconfirmed.has(slug)) throw new Error("runtime unavailable");
      return false;
    };
    if (record.runtimeStatus === "running" && record.hostPort !== undefined &&
        this.generations.has(slug) && !needsCheck()) return record.hostPort;
    return this.withRuntimeLock(async () => {
      checkTraffic();
      // A concurrent request may already have completed the wake.
      const current = this.store.get(slug);
      if (!current || current.status !== "live" || current.kind !== "dynamic" || current.shadowFor ||
          current.revision !== revision || !current.containerId || current.hostPort === undefined) throw new Error("deployment is unavailable");
      const { containerId, hostPort } = current;
      let recovering = false;
      if (current.runtimeStatus === "running") {
        const generation = this.generations.get(slug);
        if (!needsCheck() || !generation || this.refused.get(slug) !== generation) return hostPort;
        let actual;
        try {
          // State is read-only. Bound the lock even if a wrapper descendant
          // holds a pipe open after the engine's own 3s timeout.
          let timeout: ReturnType<typeof setTimeout> | undefined;
          try {
            actual = await Promise.race([
              this.engine.state(containerId),
              new Promise<never>((_, reject) => {
                timeout = setTimeout(() => reject(new Error("state timeout")), 3_500);
              }),
            ]);
          } finally { clearTimeout(timeout); }
        } catch {
          this.unconfirmed.add(slug);
          this.nextCheck.set(slug, this.clock() + EXIT_CHECK_INTERVAL_MS);
          this.onExitCheck("unknown");
          throw new Error("runtime state unavailable");
        }
        checkTraffic();
        if (this.store.get(slug) !== current || this.generations.get(slug) !== generation ||
            current.revision !== revision || current.hostPort !== hostPort || current.containerId !== containerId ||
            current.runtimeStatus !== "running" || current.status !== "live") throw new Error("deployment changed");
        this.onExitCheck(actual);
        if (actual !== "stopped") {
          this.nextCheck.set(slug, this.clock() + EXIT_CHECK_INTERVAL_MS);
          if (actual === "running") {
            this.refused.delete(slug);
            this.unconfirmed.delete(slug);
            return hostPort;
          }
          this.unconfirmed.add(slug);
          throw new Error("runtime unavailable");
        }
        // Keep the port, volume, environment and revision. Ordinary wake
        // readiness and the same running cap apply to this exact container.
        this.forgetRunning(slug);
        await this.store.update(slug, { runtimeStatus: "stopped" });
        recovering = true;
      }
      if (current.runtimeStatus !== "stopped") throw new Error("deployment is not runnable");
      if (!internal && now < (this.retryWakeAfter.get(slug) ?? -Infinity)) throw new Error("runtime wake cooling down");
      checkTraffic();
      await this.enforceRunningCap(now, slug);
      checkTraffic();
      try {
        await this.engine.start(containerId);
        checkTraffic();
        if (!(await this.waitHealthy(hostPort, current.healthPath,
          reason !== "validate-data" && current.readiness === "legacy-http"))) throw new Error("app failed to wake");
        checkTraffic();
        await this.store.update(slug, { runtimeStatus: "running" });
        checkTraffic();
        this.markRunning(slug, current);
        this.retryWakeAfter.delete(slug);
      } catch (error) {
        if (recovering) this.onExitCheck("failed");
        if (!internal && !this.maintenance.has(slug)) this.retryWakeAfter.set(slug, this.clock() + EXIT_CHECK_INTERVAL_MS);
        // Keep an uncertain process counted until teardown is confirmed.
        try { await this.engine.stop(containerId); }
        catch {
          this.markRunning(slug, current);
          this.uncertain.add(slug);
          throw new UnsafeRuntimeError();
        }
        this.forgetRunning(slug);
        if (this.store.get(slug) === current && current.containerId === containerId && current.revision === revision) {
          await this.store.update(slug, { runtimeStatus: "stopped" });
        }
        throw error;
      }
      if (recovering) {
        this.nextCheck.set(slug, this.clock() + EXIT_CHECK_INTERVAL_MS);
        this.onExitCheck("recovered");
      } else {
        this.nextCheck.delete(slug);
        this.onWake();
      }
      await this.store.appendEvent(slug, recovering ? "restarted after confirmed exit" : "woken from idle", now);
      this.log(recovering ? `restarted dynamic ${slug} after confirmed exit` : `woke dynamic ${slug}`);
      checkTraffic();
      return hostPort;
    });
  }

  /**
   * L12 (app updates): create+start+health-check a container for `slug` from its
   * CURRENT site dir — no store writes, no route sync; the caller owns record
   * truth and batches the sync. On any failure the container/port are cleaned
   * up here and a DeployFailedError (with logs) is thrown.
   */
  async startFreshContainer(
    slug: string,
    opts: { startCmd: string; env?: Record<string, string>; volumeRecord: DeploymentRecord; restoringPrevious?: boolean },
  ): Promise<{ containerId: string; hostPort: number; readyMs: number }> {
    return this.withRuntimeLock(async () => {
    await this.enforceRunningCap(this.clock(), slug);
    const port = this.ports.allocate();
    let containerId: string | undefined;
    const startAt = this.clock();
    try {
      const env = opts.env ?? await this.runtimeEnv.load(slug);
      await this.runtimeEnv.save(slug, env);
      this.environments.set(slug, env);
      const volumeDir = await this.ensureVolumeDir(opts.volumeRecord);
      containerId = await this.engine.create({
        slug,
        siteDir: this.store.siteDir(slug),
        startCmd: opts.startCmd,
        hostPort: port,
        env,
        ...(volumeDir
          ? { volumeDir, volumeKey: `${opts.volumeRecord.accountId}/${opts.volumeRecord.volumeProject}` }
          : {}),
      });
      await this.engine.start(containerId);
      this.markRunning(slug, { ...opts.volumeRecord, containerId, hostPort: port });
      if (!(await this.waitHealthy(port, opts.volumeRecord.healthPath,
          opts.restoringPrevious === true && opts.volumeRecord.readiness === "legacy-http"))) {
        const logs = await this.engine.logs(containerId).catch(() => "");
        throw new DeployFailedError("app did not answer HTTP in time", logs);
      }
      this.lastSeen.set(slug, this.clock());
      return { containerId, hostPort: port, readyMs: this.clock() - startAt };
    } catch (err) {
      if (containerId) {
        try { await this.engine.remove(containerId); }
        catch { this.markRunning(slug, { ...opts.volumeRecord, containerId, hostPort: port }); throw new UnsafeRuntimeError(); }
      }
      this.forgetRunning(slug);
      this.ports.release(port);
      const failed = err instanceof DeployFailedError ? err : new DeployFailedError((err as Error).message, "");
      throw new DeployFailedError(this.redact(slug, failed.message), this.redact(slug, failed.logs));
    }
    });
  }

  /** L12: tear down one record's container/port (no route sync — callers batch it). */
  async releaseContainer(record: DeploymentRecord): Promise<void> {
    await this.withRuntimeLock(async () => {
      await this.engine.cancelBuild?.(record.slug);
      if (record.containerId) await this.engine.remove(record.containerId);
      if (this.running.get(record.slug)?.containerId === record.containerId) this.forgetRunning(record.slug);
      if (record.hostPort !== undefined && ![...this.running.values()].some((entry) => entry.hostPort === record.hostPort)) this.ports.release(record.hostPort);
      this.lastSeen.delete(record.slug);
      this.retryWakeAfter.delete(record.slug);
      this.nextCheck.delete(record.slug);
      this.refused.delete(record.slug);
      this.unconfirmed.delete(record.slug);
    });
  }

  /** The wrapper can reuse both the slug-based ID and the same port after a
   * restart. Tie a connection to one in-memory generation of that runtime. */
  trackUpgrade(slug: string, containerId: string, port: number): (now: number) => void {
    const generation = this.generations.get(slug);
    return (now) => {
      if (generation !== undefined && generation === this.generations.get(slug)) {
        this.noteUpgradeActivity(slug, containerId, port, now);
      }
    };
  }

  /** Refresh idle/LRU state on inbound bytes. Registry writes are coalesced. */
  noteUpgradeActivity(slug: string, containerId: string, port: number, now: number): void {
    const current = this.store.get(slug);
    if (!current || current.status !== "live" || current.kind !== "dynamic" || this.maintenance.has(slug)
      || current.runtimeStatus !== "running" || current.containerId !== containerId || current.hostPort !== port) return;
    if (now <= (this.lastSeen.get(slug) ?? -Infinity)) return;
    this.lastSeen.set(slug, now);
    const previous = Date.parse(current.lastRequestAt ?? "");
    if (!Number.isFinite(previous) || now - previous >= 60_000) {
      void this.store.touchActivity(slug, now).catch(() => this.log("upgraded connection activity could not be saved"));
    }
  }

  /** Stop containers without HTTP requests or inbound upgraded bytes within idleMs. */
  async idleSweep(now: number): Promise<string[]> {
    return this.withRuntimeLock(async () => {
    const stopped: string[] = [];
    for (const rec of this.store.list()) {
      if (rec.kind !== "dynamic" || rec.runtimeStatus !== "running" || !rec.containerId) continue;
      const last = this.lastSeen.get(rec.slug) ?? Date.parse(rec.createdAt);
      if (rec.alwaysOn === true || this.maintenance.has(rec.slug)) continue; // paid always-on: never idle-stopped (staged 0.3.0)
      if (now - last > this.cfg.idleMs) {
        await this.engine.stop(rec.containerId);
        this.forgetRunning(rec.slug);
        await this.store.update(rec.slug, { runtimeStatus: "stopped" });
        await this.store.appendEvent(rec.slug, "stopped (idle)", now);
        stopped.push(rec.slug);
      }
    }
    if (stopped.length > 0) this.log(`idle-stopped ${stopped.length} container(s)`);
    return stopped;
    });
  }

  /** Tear down containers/ports/routes for removed (expired/deleted/taken-down) records. */
  async onRemoved(records: DeploymentRecord[], now: number): Promise<void> {
    let changed = false;
    for (const rec of records) {
      if (rec.kind !== "dynamic") continue;
      await this.releaseContainer(rec);
      await this.discardRuntime(rec.slug);
      this.maintenance.delete(rec.slug);
      changed = true;
    }
    if (changed) {
      await this.syncRoutes();
      this.log(`tore down ${records.filter((r) => r.kind === "dynamic").length} dynamic deployment(s)`);
    }
  }

  /**
   * L10 (staged 0.3.0): resolve + create the record's persistent volume dir —
   * `<dataDir>/volumes/<accountId>/<project>` — keyed to account+project so it
   * survives redeploys (new slug, same project), scale-to-zero, and reboots.
   * Returns undefined for records without a volume (the common case).
   */
  /** L13: stop a running dynamic container so its /data volume can be written
   *  consistently (SQLite etc.) — the caller restarts via ensureRunning. */
  async stopContainer(record: DeploymentRecord, now: number): Promise<void> {
    await this.withRuntimeLock(async () => {
      if (record.kind !== "dynamic" || !record.containerId ||
          (record.runtimeStatus !== "running" && !this.uncertain.has(record.slug))) return;
      await this.engine.stop(record.containerId);
      this.forgetRunning(record.slug);
      await this.store.update(record.slug, { runtimeStatus: "stopped" });
      await this.store.appendEvent(record.slug, "stopped (maintenance)", now);
    });
  }

  async ensureVolumeDir(record: DeploymentRecord): Promise<string | undefined> {
    if (!record.volumeProject || !record.accountId) return undefined;
    if (!/^[a-z0-9_]{1,64}$/.test(record.accountId) || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(record.volumeProject)) throw new Error("invalid volume identity");
    let dir = this.store.dataDir;
    for (const part of ["volumes", record.accountId, record.volumeProject]) {
      dir = join(dir, part);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const info = await lstat(dir);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("unsafe volume directory");
    }
    return dir;
  }

  async discardRuntime(slug: string): Promise<void> {
    await this.runtimeEnv.remove(slug);
    this.environments.delete(slug);
    this.refused.delete(slug);
    this.unconfirmed.delete(slug);
    this.nextCheck.delete(slug);
    this.retryWakeAfter.delete(slug);
    this.uncertain.delete(slug);
    this.maintenance.delete(slug);
  }

  /** Inspect only during boot. A mismatched inventory uses the original serial
   * recovery path, which takes a fresh reading before any recreation. No
   * mutations, route changes or background probes survive this preflight. */
  private async unchangedInventory(records: DeploymentRecord[]): Promise<boolean> {
    const ids = new Set<string>();
    for (const rec of records) {
      if (!rec.containerId || ids.has(rec.containerId) ||
          (rec.runtimeStatus !== "running" && rec.runtimeStatus !== "stopped")) return false;
      ids.add(rec.containerId);
    }
    const width = 4;
    for (let i = 0; i < records.length; i += width) {
      const group = records.slice(i, i + width);
      const readings = await Promise.allSettled(group.map(async rec => this.engine.state(rec.containerId!)));
      // Wait for the whole group. A failed read must never become "missing",
      // even if another member of this group already needs serial recovery.
      for (const reading of readings) if (reading.status === "rejected") throw reading.reason;
      if (readings.some((v, j) => v.status !== "fulfilled" || v.value !== group[j]!.runtimeStatus)) return false;
    }
    return true;
  }

  /** Boot reconciliation: rebuild port reservations, container existence, and routes. */
  async reconcile(now: number): Promise<void> {
    this.running.clear();
    this.generations.clear();
    this.refused.clear();
    this.nextCheck.clear();
    this.unconfirmed.clear();
    this.retryWakeAfter.clear();
    this.uncertain.clear();
    // Uncommitted filesystem transactions already block server construction.
    // Remaining shadows are safe orphans from completed/abandoned builds.
    for (const shadow of this.store.list().filter((record) => record.shadowFor !== undefined)) {
      await this.releaseContainer(shadow);
      await this.store.remove(shadow.id, { force: true });
      await this.discardRuntime(shadow.slug);
    }
    const dynamic = this.store.list().filter(rec => rec.kind === "dynamic");
    const unchanged = await this.unchangedInventory(dynamic);
    for (const rec of dynamic) {
      if (rec.hostPort !== undefined) this.ports.reserve(rec.hostPort);
      if (!rec.containerId) {
        await this.store.update(rec.slug, { runtimeStatus: "failed" });
        continue;
      }
      const state = unchanged ? rec.runtimeStatus : await this.engine.state(rec.containerId);
      if (state !== "missing" && this.engine.environment) await this.getRuntimeEnv(rec);
      // A stable boot still proves it can persist the full registry before
      // accepting traffic. Rewriting the same snapshot per app adds no safety.
      const persist = !unchanged || rec === dynamic[0];
      if (state === "running") {
        this.markRunning(rec.slug, rec);
        if (persist) await this.store.update(rec.slug, { runtimeStatus: "running" });
        this.lastSeen.set(rec.slug, now);
      } else if (state === "stopped") {
        if (persist) await this.store.update(rec.slug, { runtimeStatus: "stopped" });
      } else {
        // missing (box reboot): recreate the container; node_modules persists in the site dir.
        if (rec.startCmd && rec.hostPort !== undefined) {
          try {
            const volumeDir = await this.ensureVolumeDir(rec);
            const env = await this.runtimeEnv.load(rec.slug);
            const id = await this.engine.create({ slug: rec.slug, siteDir: this.store.siteDir(rec.slug), startCmd: rec.startCmd, hostPort: rec.hostPort, env,
              ...(volumeDir ? { volumeDir, volumeKey: `${rec.accountId}/${rec.volumeProject}` } : {}) });
            await this.store.update(rec.slug, { containerId: id, runtimeStatus: "stopped" });
            await this.store.appendEvent(rec.slug, "container recreated after restart (idle)", now);
          } catch (e) {
            await this.store.update(rec.slug, { runtimeStatus: "failed" });
            await this.store.appendEvent(rec.slug, `recreate failed: ${(e as Error).message}`, now);
          }
        } else {
          await this.store.update(rec.slug, { runtimeStatus: "failed" });
        }
      }
    }
    // Staged 0.3.0: always-on apps come back up proactively after a reboot —
    // that is the promise the flag sells (no first-visitor cold start).
    for (const rec of this.store.list()) {
      if (rec.alwaysOn !== true || rec.kind !== "dynamic" || rec.runtimeStatus !== "stopped" || !rec.containerId) continue;
      try {
        await this.ensureRunning(rec, now);
      } catch (e) {
        this.log(`always-on restart failed for ${rec.slug}: ${(e as Error).message}`);
      }
    }
    await this.syncRoutes();
    this.log("reconciled dynamic deployments + routes");
  }

  /**
   * Persist captured stdout+stderr as event lines, tagged by phase, so an agent
   * reading `openpouch logs` sees real install/app output — not just lifecycle
   * one-liners. Keeps only the last MAX_CAPTURED_LINES (the tail is where the
   * error usually is) and caps each line's length; one batched disk write.
   */
  private async recordOutput(slug: string, phase: "install" | "build" | "app", raw: string, now: number): Promise<void> {
    // Split on lone \r too: build tools (vite, npm) redraw progress lines with
    // bare carriage returns; leaving them inside a line puts C0 control chars
    // into `logs --json` messages (Codex OP-005, 2026-07-13).
    const lines = this.redact(slug, raw).split(/\r\n|[\r\n]/).map((l) => l.replace(/\s+$/, "")).filter((l) => l.length > 0);
    if (lines.length === 0) return;
    const tail = lines.slice(-MAX_CAPTURED_LINES);
    const messages: string[] = [];
    if (lines.length > tail.length) {
      messages.push(`[${phase}] …(${lines.length - tail.length} earlier line(s) omitted)`);
    }
    for (const line of tail) {
      const clipped = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line;
      messages.push(`[${phase}] ${clipped}`);
    }
    await this.store.appendEvents(slug, messages, now);
  }

  private async waitHealthy(port: number, healthPath?: string, unchangedLegacy = false): Promise<boolean> {
    const end = Date.now() + this.cfg.healthTimeoutMs;
    for (;;) {
      if (unchangedLegacy && healthPath === undefined) {
        if (await this.legacyProbe(port)) return true;
      } else if (await this.probe(port, "/") && (!healthPath || healthPath === "/" || await this.probe(port, healthPath))) return true;
      if (Date.now() >= end) return false;
      await sleep(500);
    }
  }

  /** Caddy route = every reachable dynamic host (running or idle-stopped, so wake works). */
  async syncRoutes(): Promise<void> {
    const hosts = this.store
      .list()
      .filter((r) => r.kind === "dynamic" && (r.runtimeStatus === "running" || r.runtimeStatus === "stopped"))
      .map((r) => this.hostname(r.slug));
    await this.router.sync(hosts);
  }

  /** Stop least-recently-seen running containers until there is room for one more. */
  private async enforceRunningCap(now: number, exceptSlug?: string): Promise<void> {
    const running = [...this.running.values()].filter((r) => r.slug !== exceptSlug);
    if (running.length < this.cfg.maxRunningDynamic) return;
    const candidates = running.filter((r) => !r.alwaysOn && !this.maintenance.has(r.slug) && !r.shadowFor);
    candidates.sort((a, b) => (this.lastSeen.get(a.slug) ?? Date.parse(a.createdAt)) - (this.lastSeen.get(b.slug) ?? Date.parse(b.createdAt)));
    const toStop = running.length - this.cfg.maxRunningDynamic + 1;
    if (candidates.length < toStop) throw new Error("running capacity reserved by always-on or maintained apps; retry later");
    for (const victim of candidates.slice(0, toStop)) {
      if (!victim.containerId) throw new Error("running container identity unavailable");
      await this.engine.stop(victim.containerId);
      this.forgetRunning(victim.slug);
      await this.store.update(victim.slug, { runtimeStatus: "stopped" });
      await this.store.appendEvent(victim.slug, "stopped (capacity — LRU eviction)", now);
    }
  }
}
