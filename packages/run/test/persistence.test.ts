import { spawn } from "node:child_process";
import { appendFile, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AccountStore } from "../src/accounts.js";
import { AccessLogActivity } from "../src/activity.js";
import type { BindConfirmMail, InactivityWarningMail, Mailer, VerificationMail } from "../src/mailer.js";
import { configFromEnv, createRunServer, type RunConfig, type RunServerDeps } from "../src/server.js";
import { DAY_MS, HOUR_MS, Store } from "../src/store.js";

/**
 * D25 usage-based persistence (staged for 0.3.0): activity tracking, the
 * classified sweep with its T-7 warning, the claim-page account paths, and the
 * fail-safe rules ("a measurement gap must never delete").
 */

const T0 = Date.parse("2026-07-11T00:00:00.000Z");

const servers: { close: () => void }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

class CapturingMailer implements Mailer {
  sent: VerificationMail[] = [];
  warnings: InactivityWarningMail[] = [];
  binds: BindConfirmMail[] = [];
  async sendVerification(mail: VerificationMail): Promise<void> {
    this.sent.push(mail);
  }
  async sendInactivityWarning(mail: InactivityWarningMail): Promise<void> {
    this.warnings.push(mail);
  }
  async sendBindConfirm(mail: BindConfirmMail): Promise<void> {
    this.binds.push(mail);
  }
}

async function makeStore(overrides: Partial<ConstructorParameters<typeof Store>[0]> = {}): Promise<Store> {
  const dir = await mkdtemp(join(tmpdir(), "oprun-persist-"));
  const store = new Store({ dataDir: dir, ...overrides });
  await store.init();
  return store;
}

describe("store: activity tracking (touchActivity)", () => {
  it("stamps lastRequestAt and rolls expiresAt forward for an account-owned record", async () => {
    const store = await makeStore();
    const rec = await store.create({ bytes: 1, fileCount: 1, now: T0, accountId: "acct_a" });
    await store.touchActivity(rec.id, T0 + 5 * DAY_MS);
    const r = store.get(rec.id)!;
    expect(r.lastRequestAt).toBe(new Date(T0 + 5 * DAY_MS).toISOString());
    expect(r.expiresAt).toBe(new Date(T0 + 5 * DAY_MS + 90 * DAY_MS).toISOString());
  });

  it("heals a pending inactivity warning on new activity", async () => {
    const store = await makeStore();
    const rec = await store.create({ bytes: 1, fileCount: 1, now: T0, accountId: "acct_a" });
    await store.update(rec.id, { inactivityWarnedAt: new Date(T0).toISOString() });
    await store.touchActivity(rec.id, T0 + HOUR_MS);
    expect(store.get(rec.id)!.inactivityWarnedAt).toBeUndefined();
  });

  it("keeps lastRequestAt current in memory but damps registry writes to ~1/hour", async () => {
    const store = await makeStore();
    const rec = await store.create({ bytes: 1, fileCount: 1, now: T0, accountId: "acct_a" });
    await store.touchActivity(rec.id, T0 + 1000); // persisted (first)
    await store.touchActivity(rec.id, T0 + 2000); // damped — memory only
    // A fresh Store on the same dataDir sees only what was persisted.
    const reread = new Store({ dataDir: store.dataDir });
    await reread.init();
    expect(reread.get(rec.id)!.lastRequestAt).toBe(new Date(T0 + 1000).toISOString());
    // In-memory state is nevertheless current (the next save persists it).
    expect(store.get(rec.id)!.lastRequestAt).toBe(new Date(T0 + 2000).toISOString());
    // Past the damping interval a touch persists again.
    await store.touchActivity(rec.id, T0 + 1000 + HOUR_MS + 1);
    const reread2 = new Store({ dataDir: store.dataDir });
    await reread2.init();
    expect(reread2.get(rec.id)!.lastRequestAt).toBe(new Date(T0 + 1000 + HOUR_MS + 1).toISOString());
  });

  it("does not track anonymous records' expiry (72h stays fixed)", async () => {
    const store = await makeStore();
    const rec = await store.create({ bytes: 1, fileCount: 1, now: T0 });
    const before = store.get(rec.id)!.expiresAt;
    await store.touchActivity(rec.id, T0 + DAY_MS);
    expect(store.get(rec.id)!.expiresAt).toBe(before); // unchanged — no rolling expiry without an account
  });
});

describe("store: classified sweep (anonymous TTL vs usage-based)", () => {
  it("keeps removing anonymous and token-claimed records by fixed TTL", async () => {
    const store = await makeStore();
    const anon = await store.create({ bytes: 1, fileCount: 1, now: T0 });
    const claimed = await store.create({ bytes: 1, fileCount: 1, now: T0 });
    await store.claim(claimed.id, store.get(claimed.id)!.claimToken, T0);
    // 72h + ε: the anonymous record goes; the 7-day claim survives.
    let result = await store.sweep(T0 + 72 * HOUR_MS + 1);
    expect(result.removed.map((r) => r.id)).toEqual([anon.id]);
    // 7d + ε: the claimed one goes too.
    result = await store.sweep(T0 + 7 * DAY_MS + 1);
    expect(result.removed.map((r) => r.id)).toEqual([claimed.id]);
  });

  it("account-owned: survives its stale expiresAt while active, expires only after the inactivity window", async () => {
    const store = await makeStore();
    const rec = await store.create({ bytes: 1, fileCount: 1, now: T0, accountId: "acct_a" });
    // Fresh activity at day 80 — even though the record's expiresAt (creation+72h) is long past.
    await store.touchActivity(rec.id, T0 + 80 * DAY_MS);
    let result = await store.sweep(T0 + 85 * DAY_MS);
    expect(result.removed).toEqual([]);
    // The public expiry is kept honest: rolling from the last activity.
    expect(store.get(rec.id)!.expiresAt).toBe(new Date(T0 + 80 * DAY_MS + 90 * DAY_MS).toISOString());
    // Warn seven days before expiry, then acknowledge actual delivery.
    await store.sweep(T0 + 163 * DAY_MS);
    await store.markInactivityWarned(rec.id, rec.expiresAt, T0 + 163 * DAY_MS);
    // 90 days after the last visit it expires.
    result = await store.sweep(T0 + 80 * DAY_MS + 90 * DAY_MS + 1);
    expect(result.removed.map((r) => r.id)).toEqual([rec.id]);
  });

  it("warns exactly once at T-7, and activity after the warning heals it", async () => {
    const store = await makeStore();
    const rec = await store.create({ bytes: 1, fileCount: 1, now: T0, accountId: "acct_a" });
    // Day 83 since creation (= last activity floor): inside the warn window.
    let result = await store.sweep(T0 + 83 * DAY_MS + 1);
    expect(result.warned.map((r) => r.id)).toEqual([rec.id]);
    expect(store.get(rec.id)!.inactivityWarnedAt).toBeUndefined(); // not delivered yet
    await store.markInactivityWarned(rec.id, rec.expiresAt, T0 + 83 * DAY_MS + 1);
    expect(store.get(rec.id)!.inactivityWarnedAt).toBeDefined();
    // Next tick: no duplicate warning.
    result = await store.sweep(T0 + 84 * DAY_MS);
    expect(result.warned).toEqual([]);
    // A visit heals: warning flag cleared, clock restarts, nothing removed at day 90.
    await store.touchActivity(rec.id, T0 + 85 * DAY_MS);
    expect(store.get(rec.id)!.inactivityWarnedAt).toBeUndefined();
    result = await store.sweep(T0 + 91 * DAY_MS);
    expect(result.removed).toEqual([]);
  });

  it("fail-safe: unparseable timestamps never delete", async () => {
    const store = await makeStore();
    const rec = await store.create({ bytes: 1, fileCount: 1, now: T0, accountId: "acct_a" });
    await store.update(rec.id, { lastRequestAt: "not-a-date", createdAt: "also-garbage" } as never);
    const result = await store.sweep(T0 + 400 * DAY_MS);
    expect(result.removed).toEqual([]);
    expect(store.get(rec.id)).toBeDefined();
  });

  it("honours custom inactivity windows (operator knob)", async () => {
    const store = await makeStore({ inactivityMs: 10 * DAY_MS, inactivityWarnLeadMs: 2 * DAY_MS });
    const rec = await store.create({ bytes: 1, fileCount: 1, now: T0, accountId: "acct_a" });
    let result = await store.sweep(T0 + 8 * DAY_MS + 1);
    expect(result.warned.map((r) => r.id)).toEqual([rec.id]);
    await store.markInactivityWarned(rec.id, rec.expiresAt, T0 + 8 * DAY_MS + 1);
    result = await store.sweep(T0 + 10 * DAY_MS + 1);
    expect(result.removed.map((r) => r.id)).toEqual([rec.id]);
  });
});

describe("store: bindToAccount + rollout migration", () => {
  it("binds a live record: ownership, mgmt token, activity clock, spent claim token", async () => {
    const store = await makeStore();
    const rec = await store.create({ bytes: 1, fileCount: 1, now: T0 });
    const bound = await store.bindToAccount(rec.id, "acct_a", T0 + 1000, rec.claimToken);
    expect(bound.ok).toBe(true);
    const r = store.get(rec.id)!;
    expect(r.accountId).toBe("acct_a");
    expect(r.claimed).toBe(true);
    expect(r.mgmtToken).toBeDefined();
    expect(r.expiresAt).toBe(new Date(T0 + 1000 + 90 * DAY_MS).toISOString());
    // The anonymous token-claim can no longer run (single-use semantics kept).
    const reclaim = await store.claim(rec.id, r.claimToken, T0 + 2000);
    expect(reclaim.ok).toBe(false);
  });

  it("refuses to rebind a record owned by a different account", async () => {
    const store = await makeStore();
    const rec = await store.create({ bytes: 1, fileCount: 1, now: T0, accountId: "acct_a" });
    const bound = await store.bindToAccount(rec.id, "acct_b", T0 + 1000, rec.claimToken);
    expect(bound).toEqual({ ok: false, reason: "other-account" });
  });

  it("init(now) migrates pre-feature account-owned records once (rollout anchor)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oprun-persist-mig-"));
    // Simulate a pre-D25 registry: an account-owned record without lastRequestAt.
    const legacy = {
      version: 0,
      deployments: [
        { id: "old-app-abc123", slug: "old-app-abc123", status: "live", createdAt: new Date(T0 - 100 * DAY_MS).toISOString(), expiresAt: new Date(T0 - 93 * DAY_MS).toISOString(), claimed: true, claimToken: "t", bytes: 1, fileCount: 1, events: [], kind: "static", accountId: "acct_a" },
        { id: "anon-abc123", slug: "anon-abc123", status: "live", createdAt: new Date(T0).toISOString(), expiresAt: new Date(T0 + 72 * HOUR_MS).toISOString(), claimed: false, claimToken: "t", bytes: 1, fileCount: 1, events: [], kind: "static" },
      ],
    };
    await writeFile(join(dir, "registry.json"), JSON.stringify(legacy), "utf8");
    const store = new Store({ dataDir: dir });
    await store.init(T0);
    // The owned record's clock starts AT ROLLOUT — it is not swept despite 100 idle days.
    expect(store.get("old-app-abc123")!.lastRequestAt).toBe(new Date(T0).toISOString());
    expect((await store.sweep(T0 + DAY_MS)).removed).toEqual([]);
    // The anonymous record is untouched by the migration.
    expect(store.get("anon-abc123")!.lastRequestAt).toBeUndefined();
  });
});

describe("access-log activity (static lane)", () => {
  async function makeLog(lines: string[]): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "oprun-actlog-"));
    const path = join(dir, "access.log");
    await writeFile(path, lines.map((l) => `${l}\n`).join(""), "utf8");
    return path;
  }
  const line = (host: string) => JSON.stringify({ ts: 1, request: { host } });

  it("maps direct preview subdomains to slugs; ignores apex, api, nested and foreign hosts", async () => {
    const path = await makeLog([
      line("joey-abc123.test.sh"),
      line("joey-abc123.test.sh:443"),
      line("test.sh"),
      line("api.other.example"),
      line("deep.joey-abc123.test.sh"),
      "not json at all",
      line("OTHER-XYZ.TEST.SH"),
    ]);
    const activity = new AccessLogActivity(path, "test.sh");
    expect((await activity.collect()).sort()).toEqual(["joey-abc123", "other-xyz"]);
  });

  it("is incremental: a second collect only sees new lines; rotation restarts cleanly", async () => {
    const path = await makeLog([line("a-111111.test.sh")]);
    const activity = new AccessLogActivity(path, "test.sh");
    expect(await activity.collect()).toEqual(["a-111111"]);
    await appendFile(path, `${line("b-222222.test.sh")}\n`, "utf8");
    expect(await activity.collect()).toEqual(["b-222222"]);
    // Rotation: file replaced by a smaller one → start over, no lines lost.
    await rename(path, `${path}.1`);
    await writeFile(path, `${line("c-333333.test.sh")}\n`, "utf8");
    expect(await activity.collect()).toEqual(["c-333333"]);
  });

  it("leaves a half-written last line for the next tick and survives a missing file", async () => {
    const missing = new AccessLogActivity("/nonexistent/access.log", "test.sh");
    expect(await missing.collect()).toEqual([]); // degraded, never throws
    const path = await makeLog([line("done-111111.test.sh")]);
    await appendFile(path, '{"request":{"host":"partial-2222', "utf8"); // no newline yet
    const activity = new AccessLogActivity(path, "test.sh");
    expect(await activity.collect()).toEqual(["done-111111"]);
    await appendFile(path, '22.test.sh"}}\n', "utf8");
    expect(await activity.collect()).toEqual(["partial-222222"]);
  });
});

describe("accounts: pending claim + mail-confirmed bind", () => {
  it("verifyEmail hands the pending claim back exactly once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oprun-acct-claim-"));
    const accounts = new AccountStore({ dataDir: dir });
    await accounts.init();
    const created = await accounts.createPendingEmail("a@example.com", T0, { deploymentId: "app-1", claimToken: "tok" });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const verified = await accounts.verifyEmail(created.account.id, created.token, T0 + 1000);
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.claim).toEqual({ deploymentId: "app-1", claimToken: "tok" });
    expect(accounts.getAccount(created.account.id)!.pendingClaim).toBeUndefined();
  });

  it("bind request: one-time token, 24h expiry, only for active accounts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oprun-acct-bind-"));
    const accounts = new AccountStore({ dataDir: dir });
    await accounts.init();
    expect((await accounts.createBindRequest("ghost@example.com", { deploymentId: "x", claimToken: "t" }, T0)).ok).toBe(false);
    const created = await accounts.createPendingEmail("b@example.com", T0);
    if (!created.ok) throw new Error("setup");
    await accounts.verifyEmail(created.account.id, created.token, T0);
    const req = await accounts.createBindRequest("b@example.com", { deploymentId: "app-2", claimToken: "t2" }, T0);
    expect(req.ok).toBe(true);
    if (!req.ok) return;
    expect((await accounts.confirmBind(req.account.id, "wrong", T0)).ok).toBe(false);
    expect((await accounts.confirmBind(req.account.id, req.token, T0 + 25 * HOUR_MS)).ok).toBe(false); // expired
    const again = await accounts.createBindRequest("b@example.com", { deploymentId: "app-2", claimToken: "t2" }, T0);
    if (!again.ok) throw new Error("setup");
    const confirmed = await accounts.confirmBind(again.account.id, again.token, T0 + HOUR_MS);
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    expect(confirmed.claim.deploymentId).toBe("app-2");
    expect((await accounts.confirmBind(again.account.id, again.token, T0 + HOUR_MS)).ok).toBe(false); // consumed
  });
});

// ── Server integration: the claim page's two account paths, end to end.

function tarballBuffer(dir: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const tar = spawn("tar", ["-czf", "-", "-C", dir, "."], { stdio: ["ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    tar.stdout.on("data", (c: Buffer) => chunks.push(c));
    tar.on("error", reject);
    tar.on("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`tar ${code}`))));
  });
}

async function makeTarball(): Promise<Buffer> {
  const src = await mkdtemp(join(tmpdir(), "oprun-persist-site-"));
  await writeFile(join(src, "index.html"), "<h1>x</h1>");
  return tarballBuffer(src);
}

async function start(deps: RunServerDeps = {}) {
  const dir = await mkdtemp(join(tmpdir(), "oprun-persistsrv-"));
  const base = configFromEnv({});
  const accessLogPath = join(dir, "access.log");
  await writeFile(accessLogPath, "");
  const config: RunConfig = {
    ...base,
    dataDir: dir,
    baseDomain: "test.sh",
    publicBase: "http://localhost",
    accounts: { ...base.accounts, publicBase: "http://localhost" },
    persistence: { ...base.persistence, accessLogPath },
  };
  const run = await createRunServer(config, deps);
  await run.sweep(Date.now()); // establish the initial observation window before creating apps
  await new Promise<void>((r) => run.server.listen(0, "127.0.0.1", r));
  servers.push(run.server);
  const port = (run.server.address() as AddressInfo).port;
  return { base: `http://127.0.0.1:${port}`, run };
}

function postJson(base: string, path: string, body: unknown) {
  return fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

async function anonDeploy(base: string): Promise<string> {
  const res = await fetch(`${base}/api/deployments`, {
    method: "POST",
    headers: { "content-type": "application/gzip" },
    body: (await makeTarball()) as unknown as BodyInit,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { slug: string }).slug;
}

describe("server: claim-page account paths (D25)", () => {
  async function requestSave(base: string, store: Store, slug: string, email: string) {
    return postJson(base, "/api/accounts", { email, claim: { id: slug, token: store.get(slug)!.claimToken } });
  }
  function confirmation(link: string) {
    const url = new URL(link);
    return { account: url.searchParams.get("account"), token: url.searchParams.get("token") };
  }

  it("shows a verified owner the exact link and the supported, non-creating revision path", async () => {
    const mailer = new CapturingMailer();
    const { base, run } = await start({ mailer });
    const slug = await anonDeploy(base);
    const original = run.store.get(slug)!.claimToken;
    const signup = await requestSave(base, run.store, slug, "review@example.com");
    expect(signup.status).toBe(201);
    expect(mailer.sent[0]!.previewHost).toBe(slug + ".test.sh");
    expect(JSON.stringify(mailer.sent).includes(original)).toBe(false);
    const res = await postJson(base, "/api/accounts/verify", {
      ...confirmation(mailer.sent[0]!.verifyUrl), responseFormat: "html",
    });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    for (const phrase of [slug + ".test.sh", "openpouch list --json", "supportsExactUpdate",
      "--update-only " + slug, "--if-revision", "If revisions disagree, stop", "openpouch_update", "Keep it out of chat", "Back up files"]) {
      // The response contains a one-time credential. Never print it in a test failure.
      expect(text.includes(phrase)).toBe(true);
    }
    expect(text.includes(original)).toBe(false);
    const publicPage = await (await fetch(base + "/claim/" + slug)).text();
    expect(publicPage).toContain("owning account");
    expect(publicPage).not.toContain("--update-only");
    expect(publicPage).not.toContain("review@example.com");
    expect(publicPage).not.toContain("Claim for 7 days");
  });

  it.each(["spent", "expired", "replaced", "capacity"] as const)(
    "activates the new account without claiming success for a %s preview", async (failure) => {
      const mailer = new CapturingMailer();
      const { base, run } = await start({ mailer });
      const slug = await anonDeploy(base);
      const rec = run.store.get(slug)!;
      expect((await requestSave(base, run.store, slug, "review@example.com")).status).toBe(201);
      if (failure === "spent") expect((await run.store.claim(slug, rec.claimToken, Date.now())).ok).toBe(true);
      if (failure === "expired") rec.expiresAt = new Date(Date.now() - 1).toISOString();
      if (failure === "replaced") rec.claimToken = "other-proof";
      if (failure === "capacity") run.config.accounts.tiers.free!.maxLiveDeployments = 0;
      const res = await postJson(base, "/api/accounts/verify", confirmation(mailer.sent[0]!.verifyUrl));
      expect(res.status).toBe(200);
      const body = await res.json() as { key?: string; boundDeployment?: string; previewNotSaved?: string };
      expect(Boolean(body.key)).toBe(true);
      expect(body.boundDeployment).toBeUndefined();
      expect(body.previewNotSaved).toBe(failure === "capacity" ? "capacity" : "unavailable");
      expect(rec.accountId).toBeUndefined();
      expect(run.store.list()).toHaveLength(1);
      expect(rec.claimed).toBe(failure === "spent");
      if (failure === "spent" || failure === "expired") {
        expect((await requestSave(base, run.store, slug, "again@example.com")).status).toBe(400);
        expect(mailer.sent).toHaveLength(1);
      }
    },
  );

  it("requires a fresh confirmation after a capacity denial and preserves the original anonymous link", async () => {
    const mailer = new CapturingMailer();
    const { base, run } = await start({ mailer });
    const email = "full@example.com";
    await postJson(base, "/api/accounts", { email });
    await postJson(base, "/api/accounts/verify", confirmation(mailer.sent[0]!.verifyUrl));
    const rec = await run.store.create({ now: Date.now(), bytes: 1, fileCount: 1, kind: "dynamic" });
    const before = rec.expiresAt;
    expect((await requestSave(base, run.store, rec.slug, email)).status).toBe(201);
    run.config.accounts.tiers.free!.maxDynamic = 0;
    const confirm = confirmation(mailer.binds[0]!.confirmUrl);
    const denied = await postJson(base, "/api/accounts/bind", confirm);
    expect(denied.status).toBe(429);
    expect(await denied.text()).toContain("no available slot");
    expect(rec.expiresAt).toBe(before);
    expect(rec.accountId).toBeUndefined();
    expect(rec.claimed).toBe(false);
    run.config.accounts.tiers.free!.maxDynamic = 1;
    expect((await postJson(base, "/api/accounts/bind", confirm)).status).toBe(404);
    await requestSave(base, run.store, rec.slug, email);
    const retry = await postJson(base, "/api/accounts/bind", confirmation(mailer.binds[1]!.confirmUrl));
    expect(retry.status).toBe(200);
    expect(await retry.text()).toContain("--update-only " + rec.slug);
    expect(rec.accountId).toBeDefined();
    expect(run.store.list()).toHaveLength(1);
  });

  it("checks a pending bind again if a seven-day save completed while the mail was in transit", async () => {
    const mailer = new CapturingMailer();
    const { base, run } = await start({ mailer });
    const email = "one-choice@example.com";
    await postJson(base, "/api/accounts", { email });
    await postJson(base, "/api/accounts/verify", confirmation(mailer.sent[0]!.verifyUrl));
    const slug = await anonDeploy(base);
    await requestSave(base, run.store, slug, email);
    const rec = run.store.get(slug)!;
    expect((await postJson(base, "/api/deployments/" + slug + "/claim", { token: rec.claimToken })).status).toBe(200);
    const expiry = rec.expiresAt;
    const res = await postJson(base, "/api/accounts/bind", confirmation(mailer.binds[0]!.confirmUrl));
    expect(res.status).toBe(410);
    expect(await res.text()).toContain("did not save the preview");
    expect(rec.expiresAt).toBe(expiry);
    expect(rec.accountId).toBeUndefined();
  });

  it("a new plain signup cannot inherit a previous preview request", async () => {
    const mailer = new CapturingMailer();
    const { base, run } = await start({ mailer });
    const email = "plain@example.com";
    const slug = await anonDeploy(base);
    await requestSave(base, run.store, slug, email);
    await postJson(base, "/api/accounts", { email });
    expect(mailer.sent[1]!.previewHost).toBeUndefined();
    const res = await postJson(base, "/api/accounts/verify", confirmation(mailer.sent[1]!.verifyUrl));
    expect(res.status).toBe(200);
    const body = await res.json() as { boundDeployment?: string; previewNotSaved?: string };
    expect(body.boundDeployment).toBeUndefined();
    expect(body.previewNotSaved).toBeUndefined();
    expect(run.store.get(slug)!.accountId).toBeUndefined();
  });

  it("excludes elapsed previews, private build records and directly owned apps from both save methods", async () => {
    const { base, run } = await start();
    const now = Date.now();
    const expired = await run.store.create({ now: now - 4*DAY_MS, bytes: 1, fileCount: 1 });
    const shadow = await run.store.create({ now, bytes: 1, fileCount: 1, shadowFor: "synthetic" });
    const owned = await run.store.create({ now, bytes: 1, fileCount: 1, accountId: "owner" });
    for (const rec of [expired, shadow, owned]) {
      const page = await fetch(base + "/claim/" + rec.slug);
      expect(page.status).toBe(rec === owned ? 200 : 404);
      expect(await page.text()).not.toContain("Claim for 7 days");
      expect((await requestSave(base, run.store, rec.slug, "no@example.com")).status).toBe(400);
      expect((await run.store.claim(rec.slug, rec.claimToken, now)).ok).toBe(false);
      expect((await run.store.bindToAccount(rec.slug, "owner", now, rec.claimToken)).ok).toBe(false);
    }
  });

  it("signup-with-claim ties the deployment to the new account on verify", async () => {
    const mailer = new CapturingMailer();
    const { base, run } = await start({ mailer });
    const slug = await anonDeploy(base);
    const claimToken = run.store.get(slug)!.claimToken;

    const created = await postJson(base, "/api/accounts", { email: "new@example.com", claim: { id: slug, token: claimToken } });
    expect(created.status).toBe(201);
    expect(((await created.json()) as { message: string }).message).toContain("available app slot");

    const u = new URL(mailer.sent.at(-1)!.verifyUrl);
    const verify = await postJson(base, "/api/accounts/verify", { account: u.searchParams.get("account"), token: u.searchParams.get("token") });
    expect(verify.status).toBe(200);
    const body = (await verify.json()) as { boundDeployment?: string };
    expect(body.boundDeployment).toBe(slug);
    const rec = run.store.get(slug)!;
    expect(rec.accountId).toBeDefined();
    expect(rec.claimed).toBe(true);
  });

  it("signup-with-claim for an EXISTING email sends a bind mail; the link ties the app (indistinguishable response)", async () => {
    const mailer = new CapturingMailer();
    const { base, run } = await start({ mailer });
    // Existing active account:
    const created = await postJson(base, "/api/accounts", { email: "have@example.com" });
    expect(created.status).toBe(201);
    const u0 = new URL(mailer.sent.at(-1)!.verifyUrl);
    await postJson(base, "/api/accounts/verify", { account: u0.searchParams.get("account"), token: u0.searchParams.get("token") });

    const slug = await anonDeploy(base);
    const claimToken = run.store.get(slug)!.claimToken;
    const res = await postJson(base, "/api/accounts", { email: "have@example.com", claim: { id: slug, token: claimToken } });
    expect(res.status).toBe(201); // NOT 409 — same shape as the fresh-signup branch (anti-enumeration)
    expect(((await res.json()) as { message: string }).message).toContain("available app slot");
    expect(mailer.binds).toHaveLength(1);

    const confirmUrl = new URL(mailer.binds[0]!.confirmUrl);
    const landing = await fetch(confirmUrl.toString().replace("http://localhost", base));
    expect(landing.status).toBe(200);
    expect(run.store.get(slug)!.accountId).toBeUndefined(); // GET is inert
    const confirm = await postJson(base, "/api/accounts/bind", { account: confirmUrl.searchParams.get("account"), token: confirmUrl.searchParams.get("token"), responseFormat: "html" });
    expect(confirm.status).toBe(200);
    const saved = await confirm.text();
    expect(saved).toContain("tied to your account");
    expect(saved).toContain("--update-only " + slug);
    expect(saved).not.toContain('id="opkey"');
    expect(run.store.get(slug)!.accountId).toBeDefined();
  });

  it("rejects an invalid claim reference outright (400, no mail)", async () => {
    const mailer = new CapturingMailer();
    const { base, run } = await start({ mailer });
    const slug = await anonDeploy(base);
    const res = await postJson(base, "/api/accounts", { email: "x@example.com", claim: { id: slug, token: "wrong-token" } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid-claim");
    expect(mailer.sent).toHaveLength(0);
    expect(run.store.get(slug)!.accountId).toBeUndefined();
  });

  it("claim page shows both paths; the T-7 warning mail goes to the account email", async () => {
    const mailer = new CapturingMailer();
    const { base, run } = await start({ mailer });
    const slug = await anonDeploy(base);
    const page = await fetch(`${base}/claim/${slug}?token=x`);
    const html = await page.text();
    expect(html).toContain("Keep it live with a free account");
    expect(html).toContain("Claim for 7 days");

    // Wire the record to a mail-bearing account, then cross the warn threshold.
    const created = await postJson(base, "/api/accounts", { email: "warn@example.com" });
    expect(created.status).toBe(201);
    const u = new URL(mailer.sent.at(-1)!.verifyUrl);
    const verify = await postJson(base, "/api/accounts/verify", { account: u.searchParams.get("account"), token: u.searchParams.get("token") });
    const acctView = ((await verify.json()) as { account: { id: string } }).account;
    // Bind with the CURRENT clock: this record was created over live HTTP, so
    // createdAt is real wall time and lastActivityMs = max(createdAt, bind time).
    // A fixed past T0 here made the test a time bomb (green on the day it was
    // written, red once wall time passed T0 + warn lead).
    const B0 = Date.now();
    await run.store.bindToAccount(slug, acctView.id, B0, run.store.get(slug)!.claimToken);

    await run.sweep(B0 + 84 * DAY_MS);
    expect(mailer.warnings).toHaveLength(1);
    expect(mailer.warnings[0]!.to).toBe("warn@example.com");
    expect(mailer.warnings[0]!.appUrl).toBe(`https://${slug}.test.sh`);
    // And the record survives day 90-from-creation because binding restarted its clock at B0.
    const swept = await run.sweep(B0 + 89 * DAY_MS);
    expect(swept).toEqual([]);
  });
});

describe("restart and access log timing", () => {
  const fresh = async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "op-meter-restart-"));
    const accessLogPath = join(dataDir, "access.log");
    await writeFile(accessLogPath, "");
    const cfg = configFromEnv({});
    const config = { ...cfg, baseDomain: "test.sh", dataDir, persistence: { ...cfg.persistence, accessLogPath } };
    const run = await createRunServer(config);
    const add = (kind: "static" | "dynamic") => run.store.create({ bytes: 1, fileCount: 1, now: T0, kind, accountId: "acct_a" });
    const row = (slug: string, seconds: unknown) =>
      JSON.stringify({ ts: seconds, request: { host: slug + ".test.sh" } }) + "\n";
    return { dataDir, config, run, add, accessLogPath, row };
  };

  it.each(["static", "dynamic"] as const)("does not invent a visit on %s reboot or move an existing deadline", async (kind) => {
    const f = await fresh();
    const rec = await f.add(kind);
    expect(rec.lastRequestAt).toBeUndefined();
    const original = structuredClone(rec);
    const raw = await readFile(join(f.dataDir, "registry.json"), "utf8");
    const a = new Store({ dataDir: f.dataDir });
    await a.init(T0 + DAY_MS);
    const b = new Store({ dataDir: f.dataDir });
    await b.init(T0 + 2 * DAY_MS);
    expect(a.get(rec.id)).toEqual(original);
    expect(b.get(rec.id)).toEqual(original);
    expect(await readFile(join(f.dataDir, "registry.json"), "utf8") === raw).toBe(true);
    expect((await b.sweep(T0 + 84 * DAY_MS)).warned.map(v => v.id)).toEqual([rec.id]);
  });

  it("keeps a custom readiness path and marks no visit when importing a readiness-only registry", async () => {
    const f = await fresh();
    const rec = await f.add("dynamic");
    const row = { ...rec, healthPath: "/health", revision: undefined };
    await writeFile(join(f.dataDir, "registry.json"), JSON.stringify({ version: 0, readinessVersion: 1, deployments: [row] }));
    const store = new Store({ dataDir: f.dataDir });
    await store.init(T0 + DAY_MS);
    expect(store.get(rec.id)?.lastRequestAt).toBeUndefined();
    expect(store.get(rec.id)).toMatchObject({ healthPath: "/health", readiness: "http-200", expiresAt: rec.expiresAt,
      revision: expect.stringMatching(/^[0-9a-f]{32}$/) });
  });

  it("keeps original static request time across a restart, orders events by time and leaves proxy activity alone", async () => {
    const f = await fresh();
    const a = await f.add("static"), b = await f.add("dynamic");
    const visit = T0 + 12_345;
    await appendFile(f.accessLogPath, f.row(a.slug, visit / 1000) + f.row(a.slug, (T0 + 1200) / 1000)
      + f.row(b.slug, visit / 1000));
    const later = T0 + DAY_MS;
    await f.run.sweep(later);
    expect(a.lastRequestAt).toBe(new Date(visit).toISOString());
    expect(a.activityGraceUntil).toBe(new Date(later + 90 * DAY_MS).toISOString());
    expect(b.lastRequestAt).toBeUndefined();
    const after = await createRunServer(f.config);
    await after.sweep(later + DAY_MS);
    expect(after.store.get(a.id)?.lastRequestAt).toBe(a.lastRequestAt);
    expect(after.store.get(b.id)?.lastRequestAt).toBeUndefined();
  });

  it("reports host-only lines for legacy observers without treating the window as complete", async () => {
    const f = await fresh();
    const meter = new AccessLogActivity(f.accessLogPath, "test.sh");
    await meter.collect();
    await appendFile(f.accessLogPath, f.row("demo", undefined));
    expect(await meter.collect()).toEqual(["demo"]);
    expect(meter.measurementComplete).toBe(false);
    await appendFile(f.accessLogPath, f.row("demo", undefined));
    expect((await meter.latest(T0)).size).toBe(0);
    expect(meter.measurementComplete).toBe(false);
  });

  it("keeps activity, warning, code identity and owner unchanged on ordinary boot", async () => {
    const f = await fresh();
    const a = await f.add("dynamic");
    await f.run.store.touchActivity(a.id, T0 + DAY_MS);
    await f.run.store.markInactivityWarned(a.id, a.expiresAt, T0 + 85 * DAY_MS);
    const copy = structuredClone(a);
    const restarted = new Store({ dataDir: f.dataDir });
    await restarted.init(T0 + 86 * DAY_MS);
    expect(restarted.get(a.id)).toEqual(copy);
    expect((await restarted.sweep(T0 + 91 * DAY_MS)).removed).toEqual([]);
  });

  it("leaves anonymous fixed expiry and corrupt activity untouched during static ingestion", async () => {
    const f = await fresh();
    const a = await f.add("static");
    const anonymous = await f.run.store.create({ bytes: 1, fileCount: 1, now: T0 });
    const expires = anonymous.expiresAt;
    await f.run.store.update(a.id, { lastRequestAt: "invalid" });
    await appendFile(f.accessLogPath, f.row(a.slug, T0 / 1000 + 1) + f.row(anonymous.slug, T0 / 1000 + 1));
    expect(await f.run.sweep(T0 + DAY_MS)).toEqual([]);
    expect(a.lastRequestAt).toBe("invalid");
    expect(anonymous.expiresAt).toBe(expires);
    expect(await f.run.sweep(Date.parse(expires))).toEqual([anonymous.id]);
  });

  it.each([undefined, null, "wrong", -1, 0, T0, 1e100])("treats a missing, invalid or future Caddy timestamp as a gap %#", async (seconds) => {
    const f = await fresh();
    await f.run.sweep(T0);
    const a = await f.add("static");
    await appendFile(f.accessLogPath, f.row(a.slug, seconds));
    expect(await f.run.sweep(T0 + 92 * DAY_MS)).toEqual([]);
    expect(a.lastRequestAt).toBeUndefined();
    expect(a.activityGraceUntil).toBe(new Date(T0 + 182 * DAY_MS).toISOString());
  });

  it("ignores visits from a previous occupant of the slug, from before a warning or older than the last visit", async () => {
    const f = await fresh();
    await f.run.sweep(T0);
    const a = await f.add("static");
    await appendFile(f.accessLogPath, f.row(a.slug, (T0 - 1000) / 1000));
    await f.run.sweep(T0 + DAY_MS);
    expect(a.lastRequestAt).toBeUndefined();
    await f.run.store.touchActivity(a.id, T0 + 2000);
    const warning = new Date(T0 + 84 * DAY_MS).toISOString();
    await f.run.store.update(a.id, { inactivityWarnedAt: warning });
    await appendFile(f.accessLogPath, f.row(a.slug, (T0 + 1000) / 1000) + f.row(a.slug, (T0 + 5000) / 1000));
    await f.run.sweep(T0 + 85 * DAY_MS);
    expect(a.inactivityWarnedAt).toBe(warning);
    expect(a.lastRequestAt).toBe(new Date(T0 + 2000).toISOString());
    const next = T0 + 85 * DAY_MS + 20;
    await appendFile(f.accessLogPath, f.row(a.slug, next / 1000));
    await f.run.sweep(next + 6000);
    expect(a.inactivityWarnedAt).toBeUndefined();
    expect(a.lastRequestAt).toBe(new Date(next).toISOString());
  });

  it("never shortens protected time on a late line and clears grace on a newer valid request", async () => {
    const f = await fresh();
    const a = await f.add("static");
    await f.run.sweep(T0 + 4 * DAY_MS);
    const grace = a.activityGraceUntil;
    await appendFile(f.accessLogPath, f.row(a.slug, (T0 + DAY_MS) / 1000));
    await f.run.sweep(T0 + 5 * DAY_MS);
    expect(a.activityGraceUntil).toBe(grace);
    expect(a.expiresAt).toBe(grace);
    const arrived = T0 + 7 * DAY_MS;
    await appendFile(f.accessLogPath, f.row(a.slug, arrived / 1000));
    await f.run.sweep(arrived + 100);
    expect(a.lastRequestAt).toBe(new Date(arrived).toISOString());
    expect(a.activityGraceUntil).toBeUndefined();
    expect(a.expiresAt).toBe(new Date(arrived + 90 * DAY_MS).toISOString());
  });
});

describe("measurement failure and notification safety", () => {
  it.each(["missing", "disabled", "malformed"])("retains a 91-day-old app across %s metering and subsequent recovery", async (fault) => {
    const dir = await mkdtemp(join(tmpdir(), "op-meter-gap-"));
    const path = join(dir, "access.log");
    if (fault === "malformed") await writeFile(path, "invalid log line\n");
    const config = configFromEnv({});
    const run = await createRunServer({ ...config, dataDir: dir, persistence: { ...config.persistence, accessLogPath: fault === "disabled" ? "" : path } });
    const record = await run.store.create({ bytes: 1, fileCount: 1, accountId: "acct_example", now: T0 });
    expect(await run.sweep(T0 + 91 * DAY_MS)).toEqual([]);
    expect(run.store.get(record.id)).toBeDefined();
    const reopened = new Store({ dataDir: dir });
    await reopened.init();
    expect(reopened.get(record.id)?.activityGraceUntil).toBeDefined();
    await writeFile(path, "");
    expect(await run.sweep(T0 + 92 * DAY_MS)).toEqual([]);
    expect(await run.sweep(T0 + 93 * DAY_MS)).toEqual([]);
  });

  it("does not fall back to creation time when lastRequestAt is corrupt", async () => {
    const store = await makeStore();
    const record = await store.create({ bytes: 1, fileCount: 1, accountId: "acct_example", now: T0 });
    await store.update(record.id, { lastRequestAt: "invalid" });
    expect((await store.sweep(T0 + 400 * DAY_MS)).removed).toEqual([]);
  });

  it("retries failed warning delivery and gives a full notice period after success", async () => {
    let fail = true;
    class FlakyMailer extends CapturingMailer {
      override async sendInactivityWarning(mail: InactivityWarningMail) {
        if (fail) throw new Error("synthetic transport failure");
        await super.sendInactivityWarning(mail);
      }
    }
    const mailer = new FlakyMailer();
    const { run } = await start({ mailer });
    const now = Date.now();
    const pending = await run.accounts.createPendingEmail("notice@example.invalid", now);
    if (!pending.ok) throw new Error("setup");
    await run.accounts.verifyEmail(pending.account.id, pending.token, now);
    const record = await run.store.create({ bytes: 1, fileCount: 1, accountId: pending.account.id, now });
    expect(await run.sweep(now + 91 * DAY_MS)).toEqual([]);
    expect(record.inactivityWarnedAt).toBeUndefined();
    expect(await run.sweep(now + 99 * DAY_MS)).toEqual([]);
    fail = false;
    expect(await run.sweep(now + 100 * DAY_MS)).toEqual([]);
    expect(mailer.warnings).toHaveLength(1);
    expect(record.inactivityWarnedAt).toBeDefined();
    expect(await run.sweep(now + 106 * DAY_MS)).toEqual([]);
    expect(await run.sweep(now + 107 * DAY_MS + 1)).toEqual([record.slug]);
  });

  it("detects rotation even when the replacement log is larger", async () => {
    const dir = await mkdtemp(join(tmpdir(), "op-log-rotate-"));
    const path = join(dir, "access.log");
    const line = (host: string) => JSON.stringify({ request: { host } }) + "\n";
    await writeFile(path, line("old.test.sh"));
    const activity = new AccessLogActivity(path, "test.sh");
    await activity.collect();
    await activity.collect();
    expect(activity.measurementComplete).toBe(true);
    await rename(path, `${path}.1`);
    await writeFile(path, line("new.test.sh") + line("another.test.sh"));
    expect((await activity.collect()).sort()).toEqual(["another", "new"]);
    expect(activity.measurementComplete).toBe(false);
  });
});
