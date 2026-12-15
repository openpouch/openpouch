import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { constantTimeEqual } from "./auth.js";
import { snapshotVolume } from "./transactions.js";
import { assertProjectTree, makeWorldReadable } from "./tar.js";
import { isObject, readState, StateWriter } from "./persistence.js";

/**
 * Instant-lane deployment registry + on-disk site management.
 *
 * Local-first by analogy: a single run-d process owns one data directory.
 * The registry is a JSON file written atomically (temp + rename); each process
 * serializes saves through StateWriter; only one process may own a data directory. SQLite is a
 * planned hardening step (see docs) — JSON keeps M1 free of native deps,
 * matching the repo's zero-native-dependency rule.
 */

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
/** Unclaimed previews vanish after 72h (D11 cost control). */
export const DEFAULT_TTL_MS = 72 * HOUR_MS;
/** A claimed preview gets a 7-day life in M1 (accounts/renewal: phase 1.5). */
export const CLAIMED_TTL_MS = 7 * DAY_MS;
/**
 * Usage-based persistence (D25, staged for 0.3.0): an ACCOUNT-OWNED deployment
 * never expires by calendar time — it expires only after this long without a
 * single inbound request. Anonymous (72h) and token-claimed (7d) records keep
 * their fixed TTLs.
 */
export const DEFAULT_INACTIVITY_MS = 90 * DAY_MS;
/** Warning mail lead time: warn when remaining inactivity budget drops below this. */
export const DEFAULT_INACTIVITY_WARN_LEAD_MS = 7 * DAY_MS;
/** Activity writes are damped: persist lastRequestAt at most once per hour per slug. */
export const ACTIVITY_PERSIST_INTERVAL_MS = HOUR_MS;

export interface DeployEvent {
  timestamp: string;
  message: string;
}

/** static = M1 files served by the edge; dynamic = M2 Node app in a container. */
export type DeploymentKind = "static" | "dynamic";
/** Container lifecycle state for a dynamic deployment. */
export type RuntimeStatus = "building" | "running" | "stopped" | "failed";

export interface DeploymentRecord {
  /** Public handle == subdomain slug. Maps to ProviderAdapter DeploySummary.id. */
  id: string;
  slug: string;
  status: "live" | "expired";
  createdAt: string;
  expiresAt: string;
  claimed: boolean;
  /** Opaque code revision. Not a credential, activity timestamp or data version. */
  revision?: string;
  /** Capability token embedded in the claim URL (single-use to claim). */
  claimToken: string;
  /** Issued on claim; authorizes delete/extend. Absent until claimed. */
  mgmtToken?: string;
  bytes: number;
  fileCount: number;
  events: DeployEvent[];
  /** static (M1) or dynamic (M2 container). Absent in pre-M2 records → static. */
  kind: DeploymentKind;
  /**
   * Account that owns this deployment (B3). Absent → anonymous (keyless) deploy.
   * Used to derive per-account live/dynamic counts for quotas + `GET /api/account`.
   */
  accountId?: string;
  /** Dynamic only: container lifecycle state. */
  runtimeStatus?: RuntimeStatus;
  /** Dynamic only: docker container id (for start/stop/remove/inspect). */
  containerId?: string;
  /** Dynamic only: host port the container publishes on 127.0.0.1. */
  hostPort?: number;
  /** Dynamic only: shell command used to start the app (to recreate on reconcile). */
  startCmd?: string;
  /** Extra HTTP path that must return 200 before accepting a start/update. */
  healthPath?: string;
  /** Dynamic only. Only imported code without a health path can retain the old listener contract. */
  readiness?: "http-200" | "legacy-http";
  /**
   * Last recorded activity (ISO), including owner binding and code updates.
   * This can be absent on a new account deployment. Use creation as the
   * activity floor. Absence alone never proves a visit or an ownership change.
   */
  lastRequestAt?: string;
  /** Set when the inactivity warning mail went out; cleared by new activity. */
  inactivityWarnedAt?: string;
  /** Earliest expiry after an unmeasured interval (ISO); cleared by real activity. */
  activityGraceUntil?: string;
  /** L10 (staged 0.3.0): the app mounts the account's persistent /data volume for this project key. */
  volumeProject?: string;
  /** Staged 0.3.0: never idle-stopped (paid tiers, capped by maxAlwaysOn). */
  alwaysOn?: boolean;
  /**
   * L12: named-app identity (account+app). A redeploy of the same identity
   * UPDATES this record behind its stable slug/URL instead of minting a fresh
   * one. Owned-only — anonymous deploys have no provable ownership to overwrite.
   */
  app?: string;
  /**
   * L12: this record is the short-lived internal vehicle of an app update —
   * the new content is built/health-checked on it while the live app keeps
   * serving, then swapped. Never listed, never quota-counted; removed after
   * the swap (or by the sweep if an update crashed mid-way).
   */
  shadowFor?: string;
}

export interface StoreOptions {
  dataDir: string;
  ttlMs?: number;
  claimedTtlMs?: number;
  /** Inactivity window for account-owned records (usage-based persistence). */
  inactivityMs?: number;
  /** Warn this long before the inactivity window closes. */
  inactivityWarnLeadMs?: number;
}

/** Result of one sweep tick: what was removed, and who needs a warning mail. */
export interface SweepResult {
  removed: DeploymentRecord[];
  /** Account-owned records that just crossed the warning threshold this tick. */
  warned: DeploymentRecord[];
}

const SLUG_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

function randomSlugSuffix(len = 6): string {
  const bytes = randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) out += SLUG_ALPHABET[bytes[i]! % SLUG_ALPHABET.length];
  return out;
}

/** Lowercase, keep [a-z0-9-], collapse repeats, trim to a DNS-label-safe hint. */
export function sanitizeHint(hint: string | undefined): string {
  if (!hint) return "joey";
  const cleaned = hint
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24);
  return cleaned.length > 0 ? cleaned : "joey";
}

export function tokenString(): string {
  return randomBytes(24).toString("base64url");
}

export class Store {
  readonly dataDir: string;
  /** Private build/runtime trees, never a Caddy file-server root. */
  readonly sitesDir: string;
  readonly publicDir: string;
  readonly stagingDir: string;
  private readonly registryPath: string;
  private readonly ttlMs: number;
  private readonly claimedTtlMs: number;
  private readonly inactivityMs: number;
  private readonly inactivityWarnLeadMs: number;
  private records = new Map<string, DeploymentRecord>();
  /** Per-slug ms timestamp of the last PERSISTED activity write (damping). */
  private activityPersistedAt = new Map<string, number>();
  /** Serializes private, atomic snapshots; startup must validate the registry first. */
  private readonly writer: StateWriter;
  private initialized = false;
  /** Server hook stops/removes writers before any site files disappear. */
  beforeRemove?: (record: DeploymentRecord) => Promise<void>;

  constructor(opts: StoreOptions) {
    this.dataDir = opts.dataDir;
    this.sitesDir = join(opts.dataDir, "sites");
    this.publicDir = join(opts.dataDir, "public");
    this.stagingDir = join(opts.dataDir, "staging");
    this.registryPath = join(opts.dataDir, "registry.json");
    this.writer = new StateWriter(this.registryPath);
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.claimedTtlMs = opts.claimedTtlMs ?? CLAIMED_TTL_MS;
    this.inactivityMs = opts.inactivityMs ?? DEFAULT_INACTIVITY_MS;
    this.inactivityWarnLeadMs = opts.inactivityWarnLeadMs ?? DEFAULT_INACTIVITY_WARN_LEAD_MS;
  }

  /**
   * Load the registry. `now`, when given, runs the one-time usage-based
   * persistence migration only for a registry that predates both readiness
   * and revision markers. There an unmeasured owned app gets the rollout
   * clock so a late meter cannot expire it. Current deployments can have
   * no request yet. A server restart is not activity.
   */
  async init(now?: number): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
    for (const [dir, mode] of [[this.sitesDir, 0o700], [this.stagingDir, 0o700], [this.publicDir, 0o755]] as const) {
      await mkdir(dir, { recursive: true, mode });
      const info = await lstat(dir);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("unsafe managed site directory");
      await chmod(dir, mode);
    }
    this.initialized = false;
    const parsed = await readState(this.registryPath);
    const records = new Map<string, DeploymentRecord>();
    let migrated = false;
    if (parsed !== undefined) {
      if (!isObject(parsed) || (parsed.version !== undefined && parsed.version !== 0) ||
          (parsed.revisionVersion !== undefined && (parsed.revisionVersion !== 1 || parsed.readinessVersion !== 1)) ||
          (parsed.readinessVersion !== undefined && parsed.readinessVersion !== 1) || !Array.isArray(parsed.deployments)) {
        throw new Error("Invalid deployment registry; restore a valid backup before restarting");
      }
      for (const item of parsed.deployments) {
        if (!isObject(item) || typeof item.id !== "string" || item.slug !== item.id ||
            !/^[a-z0-9][a-z0-9-]{0,62}$/.test(item.id) || records.has(item.id) ||
            !["live", "expired"].includes(String(item.status)) ||
            typeof item.createdAt !== "string" || !Number.isFinite(Date.parse(item.createdAt)) ||
            typeof item.expiresAt !== "string" || !Number.isFinite(Date.parse(item.expiresAt)) ||
            typeof item.claimToken !== "string" || !Array.isArray(item.events) ||
            (item.kind !== undefined && item.kind !== "static" && item.kind !== "dynamic")) {
          throw new Error("Invalid deployment registry record; restore a valid backup before restarting");
        }
        const r = item as unknown as DeploymentRecord;
        const normalized = { ...r, kind: r.kind ?? "static" };
        if (parsed.readinessVersion === undefined || normalized.kind !== "dynamic") {
          if (r.readiness !== undefined) throw new Error("Invalid deployment registry readiness marker");
          if (normalized.kind === "dynamic") {
            normalized.readiness = r.healthPath === undefined ? "legacy-http" : "http-200";
            migrated = true;
          }
        } else if (r.readiness !== "http-200" && !(r.readiness === "legacy-http" && r.healthPath === undefined)) {
          throw new Error("Invalid deployment registry readiness marker");
        }
        // New identity on import or create, and once per committed code replacement.
        // Never derive it from request activity, mutable logs, counters or credentials.
        if (parsed.revisionVersion === undefined) {
          if (r.revision !== undefined) throw new Error("Invalid deployment registry revision marker");
          normalized.revision = randomBytes(16).toString("hex");
          migrated = true;
        } else if (typeof r.revision !== "string" || !/^[a-f0-9]{32}$/.test(r.revision)) {
          throw new Error("Invalid deployment registry revision marker");
        }
        records.set(r.id, normalized);
      }
    }
    this.records = records;
    this.initialized = true;
    if (now !== undefined) {
      const legacy = isObject(parsed) && parsed.readinessVersion === undefined && parsed.revisionVersion === undefined;
      if (legacy) for (const r of this.records.values()) {
        if (r.accountId !== undefined && r.status === "live" && r.lastRequestAt === undefined) {
          r.lastRequestAt = new Date(now).toISOString();
          r.expiresAt = new Date(now + this.inactivityMs).toISOString();
          migrated = true;
        }
      }
      if (migrated) await this.save();
    }
  }

  private save(): Promise<void> {
    if (!this.initialized) return Promise.reject(new Error("Deployment registry is not initialized"));
    return this.writer.save(() => ({ version: 0, readinessVersion: 1, revisionVersion: 1, deployments: [...this.records.values()] }));
  }

  siteDir(slug: string): string {
    return join(this.sitesDir, slug);
  }

  publicSiteDir(slug: string): string { return join(this.publicDir, slug); }

  /** Build artifacts are copied into private staging, revalidated there, then
   * published by rename. No customer process ever mounts the publication. */
  async stagePublication(slug: string): Promise<string> {
    const source = this.siteDir(slug);
    const staged = join(this.stagingDir, `publish-${slug}-${randomBytes(12).toString("hex")}`);
    await assertProjectTree(source);
    try {
      await snapshotVolume(source, staged);
      await assertProjectTree(staged);
      await makeWorldReadable(staged);
      return staged;
    } catch (error) { await rm(staged, { recursive: true, force: true }); throw error; }
  }

  /** Initial publication only; replacement belongs to a FileTransaction. */
  async publishStatic(slug: string): Promise<void> {
    if (existsSync(this.publicSiteDir(slug))) throw new Error("static publication already exists");
    const staged = await this.stagePublication(slug);
    try { await rename(staged, this.publicSiteDir(slug)); }
    finally { await rm(staged, { recursive: true, force: true }); }
  }

  private async removeFiles(slug: string): Promise<void> {
    await rm(this.publicSiteDir(slug), { recursive: true, force: true });
    await rm(this.siteDir(slug), { recursive: true, force: true });
  }

  private freshSlug(hint: string | undefined): string {
    const base = sanitizeHint(hint);
    for (let i = 0; i < 50; i++) {
      const slug = `${base}-${randomSlugSuffix()}`;
      if (!this.records.has(slug) && !existsSync(this.siteDir(slug)) && !existsSync(this.publicSiteDir(slug))) return slug;
    }
    // astronomically unlikely; widen the suffix
    return `${base}-${randomSlugSuffix(12)}`;
  }

  /** Reserve a slug + record. The caller extracts files into siteDir(slug) first. */
  async create(input: { hint?: string; bytes: number; fileCount: number; now: number; kind?: DeploymentKind; accountId?: string; volumeProject?: string; alwaysOn?: boolean; app?: string; shadowFor?: string }): Promise<DeploymentRecord> {
    const slug = this.freshSlug(input.hint);
    const createdAt = new Date(input.now).toISOString();
    const kind: DeploymentKind = input.kind ?? "static";
    const record: DeploymentRecord = {
      id: slug,
      slug,
      status: "live",
      createdAt,
      revision: randomBytes(16).toString("hex"),
      // Account-owned deploys live on the rolling inactivity window from second
      // zero — the deploy response is the surface agents trust, so it must not
      // show the anonymous 72h TTL and heal only on the first request
      // (Codex field test F-01, 2026-07-12). touchActivity keeps rolling it.
      expiresAt: new Date(input.now + (input.accountId !== undefined ? this.inactivityMs : this.ttlMs)).toISOString(),
      claimed: false,
      claimToken: tokenString(),
      bytes: input.bytes,
      fileCount: input.fileCount,
      kind,
      ...(kind === "dynamic" ? { readiness: "http-200" as const } : {}),
      ...(input.accountId ? { accountId: input.accountId } : {}),
      ...(input.volumeProject ? { volumeProject: input.volumeProject } : {}),
      ...(input.alwaysOn ? { alwaysOn: true } : {}),
      ...(input.app ? { app: input.app } : {}),
      ...(input.shadowFor ? { shadowFor: input.shadowFor } : {}),
      events: [
        { timestamp: createdAt, message: `deployment created (${input.fileCount} files, ${input.bytes} bytes, ${kind})` },
        // "status: live" is appended by the server only AFTER build/start
        // succeed — logging it at create time told agents a not-yet-built app
        // was reachable (Codex OP-002, 2026-07-13).
        { timestamp: createdAt, message: "status: accepted" },
      ],
    };
    this.records.set(slug, record);
    await this.save();
    return record;
  }

  /** Merge a patch into a record and persist. Used by the orchestrator to record container state. */
  async update(id: string, patch: Partial<Omit<DeploymentRecord, "id" | "slug">>): Promise<DeploymentRecord | undefined> {
    const record = this.records.get(id);
    if (!record) return undefined;
    Object.assign(record, patch);
    await this.save();
    return record;
  }

  /**
   * Next strictly-increasing event timestamp (ms) for a record: at least `now`,
   * but always at least 1ms past the record's most recent event. A deploy records
   * all its lifecycle events and captured install/build/app output with the same
   * deploy `now`, which made every `openpouch logs` line share one timestamp
   * (useless for ordering/debugging — Hermes 2026-07-02). Monotonic offsets (not
   * fabricated wall-clock) keep the lines sortable in the order they were captured.
   */
  private nextEventMs(record: DeploymentRecord, now: number): number {
    const events = record.events;
    const last = events.length > 0 ? Date.parse(events[events.length - 1]!.timestamp) : Number.NaN;
    return Number.isFinite(last) && last >= now ? last + 1 : now;
  }

  /** Append a lifecycle event to a record and persist. */
  async appendEvent(id: string, message: string, now: number): Promise<void> {
    const record = this.records.get(id);
    if (!record) return;
    record.events.push({ timestamp: new Date(this.nextEventMs(record, now)).toISOString(), message });
    await this.save();
  }

  /** Append many events at once and persist once — used to record captured
   *  install/app stdout+stderr without a disk write per line. Each line gets a
   *  distinct, strictly-increasing timestamp so the log stays ordered. */
  async appendEvents(id: string, messages: string[], now: number): Promise<void> {
    if (messages.length === 0) return;
    const record = this.records.get(id);
    if (!record) return;
    let ms = this.nextEventMs(record, now);
    for (const message of messages) {
      record.events.push({ timestamp: new Date(ms).toISOString(), message });
      ms++;
    }
    await this.save();
  }

  get(id: string): DeploymentRecord | undefined {
    return this.records.get(id);
  }

  list(): DeploymentRecord[] {
    return [...this.records.values()];
  }

  /** Live + dynamic counts owned by an account (for per-account quotas, B3). */
  countOwned(accountId: string): { live: number; dynamic: number } {
    let live = 0;
    let dynamic = 0;
    for (const r of this.records.values()) {
      if (r.accountId !== accountId || r.status !== "live" || r.shadowFor !== undefined) continue;
      live++;
      if (r.kind === "dynamic") dynamic++;
    }
    return { live, dynamic };
  }

  /** L12: the live named-app record for account+app, if any (update-shadow records never match). */
  findApp(accountId: string, app: string): DeploymentRecord | undefined {
    for (const r of this.records.values()) {
      if (r.accountId === accountId && r.app === app && r.status === "live" && r.shadowFor === undefined) return r;
    }
    return undefined;
  }

  /**
   * Live deployments owned by an account — the data behind `openpouch list`
   * (B3 self-service). Live-only, mirroring countOwned: quota is about live
   * slots, and expired records are swept within minutes. An account only ever
   * sees its own records — a deployment with a different (or absent) accountId
   * is never returned, so there is no cross-account enumeration.
   */
  listOwned(accountId: string): DeploymentRecord[] {
    const out: DeploymentRecord[] = [];
    for (const r of this.records.values()) {
      // Update shadows are internal vehicles, not the account's apps (L12).
      if (r.accountId === accountId && r.status === "live" && r.shadowFor === undefined) out.push(r);
    }
    return out;
  }

  /** A preview can be saved just once, before its deadline, outside any shadow. */
  canClaim(id: string, token: string, now: number): boolean {
    const record = this.records.get(id);
    return !!record && record.status === "live" && Date.parse(record.expiresAt) > now &&
      record.shadowFor === undefined && record.accountId === undefined && record.claimed === false &&
      typeof token === "string" && token.length > 0 && constantTimeEqual(token, record.claimToken);
  }

  /** Claim with the single-use claim token → extend to the claimed TTL, issue a mgmt token. */
  async claim(id: string, token: string, now: number): Promise<{ ok: true; record: DeploymentRecord } | { ok: false; reason: "not-found" | "bad-token" | "already-claimed" }> {
    const record = this.records.get(id);
    if (!record || record.status !== "live" || record.shadowFor !== undefined || !(Date.parse(record.expiresAt) > now)) {
      return { ok: false, reason: "not-found" };
    }
    if (record.claimed || record.accountId !== undefined) return { ok: false, reason: "already-claimed" };
    if (!this.canClaim(id, token, now)) return { ok: false, reason: "bad-token" };
    record.claimed = true;
    record.mgmtToken = tokenString();
    record.expiresAt = new Date(now + this.claimedTtlMs).toISOString();
    record.events.push({ timestamp: new Date(now).toISOString(), message: "claimed — extended to 7 days" });
    await this.save();
    return { ok: true, record };
  }

  /**
   * Delete a deployment (its files + record). Authorisation, in order:
   *   - `force` → operator/admin takedown (abuse handling), no check.
   *   - `accountId` → account-key path (B3 self-service `openpouch delete`):
   *     ONLY the owning account may delete (`record.accountId === accountId`),
   *     else `not-owner`. This branch is exclusive — it never falls through to
   *     the token path, so a key can never delete a record it doesn't own
   *     (including an unclaimed or anonymous one, whose accountId can't match).
   *   - else: a claimed anonymous record needs its mgmt token; an unclaimed
   *     anonymous record needs its claim capability. Public slugs never authorize deletion.
   */
  async remove(
    id: string,
    opts?: { mgmtToken?: string; claimToken?: string; force?: boolean; accountId?: string },
  ): Promise<{ ok: true; record: DeploymentRecord } | { ok: false; reason: "not-found" | "bad-token" | "not-owner" }> {
    const record = this.records.get(id);
    if (!record) return { ok: false, reason: "not-found" };
    if (!opts?.force) {
      if (opts?.accountId !== undefined) {
        // Account-key path: owner-only, exclusive (never the token path below).
        if (record.accountId !== opts.accountId) return { ok: false, reason: "not-owner" };
      } else {
        if (record.accountId !== undefined) return { ok: false, reason: "not-owner" };
        const expected = record.claimed ? record.mgmtToken : record.claimToken;
        const supplied = record.claimed ? opts?.mgmtToken : opts?.claimToken;
        if (!expected || !supplied || !constantTimeEqual(supplied, expected)) return { ok: false, reason: "bad-token" };
      }
    }
    await this.beforeRemove?.(record);
    await this.removeFiles(record.slug);
    this.records.delete(id);
    await this.save();
    return { ok: true, record };
  }

  /** Internal rollback: replace all fields so newly added metadata cannot survive. */
  async restoreRecord(snapshot: DeploymentRecord): Promise<void> {
    if (!this.records.has(snapshot.id)) throw new Error("cannot restore an absent deployment");
    this.records.set(snapshot.id, structuredClone(snapshot));
    await this.save();
  }

  /**
   * Record an inbound request to a deployment (usage-based persistence, D25).
   * In-memory state is always updated (lastRequestAt, rolling expiresAt for
   * account-owned records, healing a pending inactivity warning); the registry
   * write is damped to at most one per slug per ACTIVITY_PERSIST_INTERVAL_MS —
   * hour granularity is plenty against a 90-day window, and it keeps the
   * request hot path from hammering the JSON registry.
   */
  async touchActivity(id: string, now: number): Promise<void> {
    const record = this.records.get(id);
    if (!record || record.status !== "live") return;
    record.lastRequestAt = new Date(now).toISOString();
    if (record.accountId !== undefined) {
      record.expiresAt = new Date(now + this.inactivityMs).toISOString();
      if (record.inactivityWarnedAt !== undefined) delete record.inactivityWarnedAt;
      delete record.activityGraceUntil;
    }
    const persisted = this.activityPersistedAt.get(id);
    if (persisted !== undefined && now - persisted < ACTIVITY_PERSIST_INTERVAL_MS) return;
    this.activityPersistedAt.set(id, now);
    await this.save();
  }

  /** A replay of old access logs must never become a new visit. Only static
   * hosts use this feed. A newer grace period protects a measurement gap. */
  async observeStatic(id: string, observedAt: number, now: number): Promise<void> {
    const record = this.records.get(id);
    if (!record || record.status !== "live" || record.kind !== "static" || record.shadowFor) return;
    if (!Number.isSafeInteger(observedAt) || observedAt <= 0 || observedAt > now ||
        observedAt < Date.parse(record.createdAt)) return;
    const previous = record.lastRequestAt === undefined ? 0 : Date.parse(record.lastRequestAt);
    const warning = record.inactivityWarnedAt === undefined ? 0 : Date.parse(record.inactivityWarnedAt);
    const grace = record.activityGraceUntil === undefined ? 0 : Date.parse(record.activityGraceUntil);
    if (![previous, warning, grace].every(Number.isFinite) || observedAt <= Math.max(previous, warning)) return;
    if (record.accountId !== undefined && observedAt + this.inactivityMs <= grace) return;
    await this.touchActivity(id, observedAt);
  }

  /**
   * Tie a deployment to an account (claim-page account path / bind-confirm).
   * The record joins the usage-based persistence class: its activity clock
   * starts now, a mgmt token is issued if missing, and the single-use claim
   * token is spent (claimed=true) so the anonymous claim path can't re-run.
   * Owner-safety: a record already owned by a DIFFERENT account is refused.
   */
  async bindToAccount(id: string, accountId: string, now: number, claimToken: string): Promise<{ ok: true; record: DeploymentRecord } | { ok: false; reason: "not-found" | "other-account" }> {
    const record = this.records.get(id);
    if (!record || record.status !== "live") return { ok: false, reason: "not-found" };
    if (record.accountId !== undefined && record.accountId !== accountId) return { ok: false, reason: "other-account" };
    if (!this.canClaim(id, claimToken, now)) return { ok: false, reason: "not-found" };
    record.accountId = accountId;
    record.claimed = true;
    if (!record.mgmtToken) record.mgmtToken = tokenString();
    record.lastRequestAt = new Date(now).toISOString();
    record.expiresAt = new Date(now + this.inactivityMs).toISOString();
    if (record.inactivityWarnedAt !== undefined) delete record.inactivityWarnedAt;
    record.events.push({ timestamp: new Date(this.nextEventMs(record, now)).toISOString(), message: "tied to account — stays live while it's used" });
    await this.save();
    return { ok: true, record };
  }

  /** The activity floor for the inactivity rule. A parse failure returns NaN → caller must fail safe (never delete). */
  private lastActivityMs(record: DeploymentRecord): number {
    const created = Date.parse(record.createdAt);
    const last = record.lastRequestAt === undefined ? created : Date.parse(record.lastRequestAt);
    return Number.isFinite(created) && Number.isFinite(last) ? Math.max(created, last) : Number.NaN;
  }

  /** Acknowledge actual mail delivery only if no newer activity invalidated the notice. */
  async markInactivityWarned(id: string, expiresAt: string, now: number): Promise<void> {
    const record = this.records.get(id);
    if (!record || record.expiresAt !== expiresAt || record.inactivityWarnedAt !== undefined) return;
    record.inactivityWarnedAt = new Date(now).toISOString();
    record.events.push({ timestamp: new Date(this.nextEventMs(record, now)).toISOString(), message: "inactivity warning delivered — a single visit keeps it live" });
    await this.save();
  }

  /**
   * One reaper tick. Two record classes (design §3.3/§3.4):
   *   - anonymous / token-claimed (no accountId): fixed TTL — `expiresAt <= now` removes, as ever.
   *   - account-owned: usage-based — remove only after `inactivityMs` without a
   *     single request; cross the warn threshold once → returned in `warned`
   *     (the server sends the mail; the store stays mail-free). A record whose
   *     timestamps don't parse is NEVER removed (measurement bugs must not
   *     delete, §3.5); its rolling `expiresAt` is kept in step as a side effect.
   */
  async sweep(now: number, opts: { staticActivityMeasured?: boolean } = {}): Promise<SweepResult> {
    const removed: DeploymentRecord[] = [];
    const warned: DeploymentRecord[] = [];
    let dirty = false;
    for (const record of [...this.records.values()]) {
      if (record.accountId === undefined) {
        if (Date.parse(record.expiresAt) <= now) {
          await this.beforeRemove?.(record);
          await this.removeFiles(record.slug);
          this.records.delete(record.id);
          removed.push(record);
        }
        continue;
      }
      if (record.kind !== "dynamic" && opts.staticActivityMeasured === false) {
        // Persist grace as well as skipping this tick: recovery must not delete
        // an app immediately based on the earlier, incomplete measurement.
        record.activityGraceUntil = new Date(now + this.inactivityMs).toISOString();
        record.expiresAt = record.activityGraceUntil;
        delete record.inactivityWarnedAt;
        dirty = true;
        continue;
      }
      const last = this.lastActivityMs(record);
      const grace = record.activityGraceUntil === undefined ? 0 : Date.parse(record.activityGraceUntil);
      if (!Number.isFinite(last) || !Number.isFinite(grace)) continue;
      const warning = record.inactivityWarnedAt === undefined ? undefined : Date.parse(record.inactivityWarnedAt);
      if (warning !== undefined && !Number.isFinite(warning)) continue;
      let deadline = Math.max(last + this.inactivityMs, grace, warning === undefined ? 0 : warning + this.inactivityWarnLeadMs);
      if (now >= deadline && warning !== undefined) {
        await this.beforeRemove?.(record);
        await this.removeFiles(record.slug);
        this.records.delete(record.id);
        removed.push(record);
        continue;
      }
      // A delayed/failed notification still gets the full promised notice period.
      const needsWarning = now >= deadline - this.inactivityWarnLeadMs && warning === undefined;
      if (needsWarning) deadline = Math.max(deadline, now + this.inactivityWarnLeadMs);
      const rolling = new Date(deadline).toISOString();
      if (record.expiresAt !== rolling) { record.expiresAt = rolling; dirty = true; }
      if (needsWarning) warned.push({ ...record }); // delivery uses a stable expiry snapshot
    }

    if (removed.length > 0 || dirty) await this.save();
    return { removed, warned };
  }

  /** Convenience wrapper kept for existing callers/tests: sweep and return only the removals. */
  async sweepExpired(now: number): Promise<DeploymentRecord[]> {
    return (await this.sweep(now)).removed;
  }
}
