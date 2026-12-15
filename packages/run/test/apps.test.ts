import { spawn } from "node:child_process";
import { run as runCli } from "@openpouch/cli";
import { Store } from "../src/store.js";
import { Counters } from "../src/counters.js";
import { existsSync } from "node:fs";
import { readFile, mkdtemp, readdir, stat, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BuildSpec, ContainerEngine, CreateSpec } from "../src/engine.js";
import type { BindConfirmMail, InactivityWarningMail, Mailer, VerificationMail } from "../src/mailer.js";
import { NullRouter } from "../src/router.js";
import { configFromEnv, createRunServer, type RunConfig, type RunServerDeps } from "../src/server.js";

/**
 * L12 — named apps: a redeploy of the same (account, app) updates the existing
 * record behind its STABLE slug/URL instead of minting a fresh one. The new
 * content is proven on a transient shadow first; the live version survives a
 * failed update untouched.
 */

const servers: Server[] = [];
const fakes: LiveContainerFake[] = [];
async function closeListener(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}
afterEach(async () => {
  await Promise.all(servers.splice(0).map(closeListener));
  await Promise.all(fakes.splice(0).map((f) => f.closeAll()));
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

function tarballBuffer(dir: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const tar = spawn("tar", ["-czf", "-", "-C", dir, "."], { stdio: ["ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    tar.stdout.on("data", (c: Buffer) => chunks.push(c));
    tar.on("error", reject);
    tar.on("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`tar ${code}`))));
  });
}

async function staticTarball(marker: string): Promise<Buffer> {
  const src = await mkdtemp(join(tmpdir(), "oprun-l12-site-"));
  await writeFile(join(src, "index.html"), `<h1>${marker}</h1>`);
  return tarballBuffer(src);
}

async function dynamicTarball(marker: string): Promise<Buffer> {
  const src = await mkdtemp(join(tmpdir(), "oprun-l12-app-"));
  await writeFile(join(src, "package.json"), JSON.stringify({ name: "l12-app", scripts: { start: "node server.js" } }));
  await writeFile(join(src, "server.js"), `// ${marker}\nrequire('http').createServer((_q,s)=>s.end('${marker}')).listen(process.env.PORT)`);
  return tarballBuffer(src);
}

/** Containers are real local HTTP servers answering with the marker baked into server.js. */
class LiveContainerFake implements ContainerEngine {
  private readonly entries = new Map<string, { server: Server; port: number; listening: boolean; spec: CreateSpec }>();
  readonly createSpecs: CreateSpec[] = [];
  readonly calls: string[] = [];
  beforeBuild?: (spec: BuildSpec) => Promise<void>;
  beforeStart?: (spec: CreateSpec) => Promise<void>;
  responseStatus?: (spec: CreateSpec, path: string, marker: string) => number;
  private seq = 0;
  private disposed = false;
  failNextBuild = false;
  async build(spec: BuildSpec): Promise<{ ok: boolean; logs: string }> {
    await this.beforeBuild?.(spec);
    if (this.failNextBuild) {
      this.failNextBuild = false;
      return { ok: false, logs: "npm ERR! broken lockfile (faked)" };
    }
    return { ok: true, logs: "" };
  }
  async buildApp(): Promise<{ ok: boolean; logs: string }> {
    return { ok: true, logs: "" };
  }
  async create(spec: CreateSpec): Promise<string> {
    this.createSpecs.push(spec);
    const id = `live-${spec.slug}-${++this.seq}`;
    // Answer with the marker from the mounted /data volume when present (proves
    // the container reads pushed data after a restart), else from the site
    // dir's server.js (proves WHICH code version serves after an update swap).
    const server = createServer((_req, res) => {
      void (async () => {
        let marker = "unknown";
        try {
          marker = spec.volumeDir !== undefined ? (await readFile(join(spec.volumeDir, "marker.txt"), "utf8")).trim() : "no-volume";
          if (marker === "" || spec.volumeDir === undefined) throw new Error("fall through");
        } catch {
          try {
            const src = await readFile(join(spec.siteDir, "server.js"), "utf8");
            marker = /end\('([^']+)'\)/.exec(src)?.[1] ?? "unknown";
          } catch {
            // dir gone — keep current marker
          }
        }
        res.writeHead(this.responseStatus?.(spec, _req.url ?? "/", marker) ?? 200, { "content-type": "text/plain" });
        res.end(marker);
      })();
    });
    this.entries.set(id, { server, port: spec.hostPort, listening: false, spec });
    return id;
  }
  async start(id: string): Promise<void> {
    const e = this.entries.get(id);
    if (!e || e.listening) return;
    await this.beforeStart?.(e.spec);
    this.calls.push(`start:${id}`);
    if (this.disposed) throw new Error("test fixture already closed");
    await new Promise<void>((resolve, reject) => {
      const fail = (error: Error) => reject(error);
      e.server.once("error", fail);
      e.server.listen(e.port, "127.0.0.1", () => {
        e.server.off("error", fail);
        resolve();
      });
    });
    if (this.disposed) { await closeListener(e.server); throw new Error("test fixture closed during start"); }
    e.listening = true;
  }
  async stop(id: string): Promise<void> {
    const e = this.entries.get(id);
    if (!e || !e.listening) return;
    this.calls.push(`stop:${id}`);
    await new Promise<void>((r) => e.server.close(() => r()));
    e.listening = false;
  }
  async remove(id: string): Promise<void> {
    const e = this.entries.get(id);
    if (e?.listening) await new Promise<void>((r) => e.server.close(() => r()));
    this.entries.delete(id);
  }
  async state(id: string): Promise<"running" | "stopped" | "missing"> {
    const e = this.entries.get(id);
    return e ? (e.listening ? "running" : "stopped") : "missing";
  }
  async logs(): Promise<string> {
    return "";
  }
  async closeAll(): Promise<void> {
    this.disposed = true;
    await Promise.all([...this.entries.values()].map(({ server }) => closeListener(server)));
    this.entries.clear();
  }
}

function makeFake(): LiveContainerFake {
  const f = new LiveContainerFake();
  fakes.push(f);
  return f;
}

async function start(deps: RunServerDeps = {}, overrides: Partial<RunConfig> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "oprun-l12-"));
  const base = configFromEnv({});
  const config: RunConfig = {
    ...base,
    dataDir: dir,
    baseDomain: "test.sh",
    publicBase: "http://localhost",
    accounts: { ...base.accounts, publicBase: "http://localhost" },
    ...overrides,
  };
  const run = await createRunServer(config, deps);
  await new Promise<void>((r) => run.server.listen(0, "127.0.0.1", r));
  servers.push(run.server);
  const port = (run.server.address() as AddressInfo).port;
  return { base: `http://127.0.0.1:${port}`, port, run, dir };
}

async function signupKey(base: string, mailer: CapturingMailer, email = "l12@example.com"): Promise<string> {
  const created = await fetch(`${base}/api/accounts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
  expect(created.status).toBe(201);
  const u = new URL(mailer.sent.at(-1)!.verifyUrl);
  const verify = await fetch(`${base}/api/accounts/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ account: u.searchParams.get("account"), token: u.searchParams.get("token") }),
  });
  expect(verify.status).toBe(200);
  return ((await verify.json()) as { key: string }).key;
}

function deployApp(base: string, tarball: Buffer, opts: { key?: string; app?: string } = {}) {
  return fetch(`${base}/api/deployments`, {
    method: "POST",
    headers: {
      "content-type": "application/gzip",
      ...(opts.key ? { authorization: `Bearer ${opts.key}` } : {}),
      ...(opts.app ? { "x-openpouch-app": opts.app } : {}),
    },
    body: tarball as unknown as BodyInit,
  });
}

function httpGetHost(port: number, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: "/", method: "GET", headers: { host } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += String(c)));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("L12 named apps — stable URLs across redeploys", () => {
  it("keyed --app deploy creates a named app; the same app name redeploys BEHIND THE SAME URL (static swap)", async () => {
    const mailer = new CapturingMailer();
    const { base, run } = await start({ mailer });
    const key = await signupKey(base, mailer);

    const first = await deployApp(base, await staticTarball("v1"), { key, app: "shop" });
    expect(first.status).toBe(201);
    const one = (await first.json()) as Record<string, unknown>;
    expect(one["app"]).toBe("shop");
    expect(one["updated"]).toBe(false);
    expect(String(one["slug"])).toMatch(/^shop-/);
    expect(await readFile(join(run.store.siteDir(String(one["slug"])), "index.html"), "utf8")).toContain("v1");
    expect(await readFile(join(run.store.publicSiteDir(String(one["slug"])), "index.html"), "utf8")).toContain("v1");

    const second = await deployApp(base, await staticTarball("v2"), { key, app: "shop" });
    expect(second.status).toBe(201);
    const two = (await second.json()) as Record<string, unknown>;
    // The identity promise: same id, same slug, same URL — content swapped.
    expect(two["slug"]).toBe(one["slug"]);
    expect(two["id"]).toBe(one["id"]);
    expect(two["url"]).toBe(one["url"]);
    expect(two["updated"]).toBe(true);
    expect(two["ownership"]).toBe("account");
    expect(await readFile(join(run.store.siteDir(String(one["slug"])), "index.html"), "utf8")).toContain("v2");
    expect(await readFile(join(run.store.publicSiteDir(String(one["slug"])), "index.html"), "utf8")).toContain("v2");

    // Exactly ONE live record — the shadow is gone, no slot was consumed.
    expect(run.store.list()).toHaveLength(1);
    const rec = run.store.get(String(one["slug"]))!;
    expect(rec.app).toBe("shop");
    expect(rec.lastRequestAt).toBeDefined(); // the update healed the rolling expiry (D25)
    const messages = rec.events.map((e) => e.message);
    expect(messages.some((m) => m.startsWith("update accepted"))).toBe(true);
    expect(messages.some((m) => m.startsWith("updated → live"))).toBe(true);

    // The owned list shows one app, named.
    const list = await fetch(`${base}/api/deployments`, { headers: { authorization: `Bearer ${key}` } });
    const owned = (await list.json()) as { deployments: Array<{ app?: string }> };
    expect(owned.deployments).toHaveLength(1);
    expect(owned.deployments[0]!.app).toBe("shop");
  });

  it("rejects --app without an account (no provable ownership to overwrite)", async () => {
    const { base } = await start();
    const res = await deployApp(base, await staticTarball("v1"), { app: "shop" });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string; fix: string };
    expect(body.error).toContain("need an account");
    expect(body.fix).toContain("openpouch signup");
    expect(body.fix).not.toMatch(/drop --app/);
    expect(body.fix).toContain("owning account");
  });

  it("rejects an invalid app name with a usage-grade fix", async () => {
    const mailer = new CapturingMailer();
    const { base } = await start({ mailer });
    const key = await signupKey(base, mailer);
    const res = await deployApp(base, await staticTarball("v1"), { key, app: "Shop_Prod!" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("invalid app name");
  });

  it("the same app name under ANOTHER account is a different app — never an overwrite", async () => {
    const mailer = new CapturingMailer();
    const { base } = await start({ mailer });
    const keyA = await signupKey(base, mailer, "a@example.com");
    const keyB = await signupKey(base, mailer, "b@example.com");
    const a = (await (await deployApp(base, await staticTarball("va"), { key: keyA, app: "shop" })).json()) as Record<string, unknown>;
    const b = (await (await deployApp(base, await staticTarball("vb"), { key: keyB, app: "shop" })).json()) as Record<string, unknown>;
    expect(b["updated"]).toBe(false);
    expect(b["slug"]).not.toBe(a["slug"]);
  });

  it("updates a DYNAMIC app behind the same URL — new container serves the new version (stop-swap-start)", async () => {
    const mailer = new CapturingMailer();
    const engine = makeFake();
    const base0 = configFromEnv({});
    const { base, port, run } = await start(
      { mailer, engine, router: new NullRouter() },
      { dynamicEnabled: true, dynamic: { ...base0.dynamic, portMin: 24300, portMax: 24399 } },
    );
    const key = await signupKey(base, mailer);

    const first = await deployApp(base, await dynamicTarball("api-v1"), { key, app: "api" });
    expect(first.status).toBe(201);
    const one = (await first.json()) as Record<string, unknown>;
    expect(one["kind"]).toBe("dynamic");
    const host = `${String(one["slug"])}.test.sh`;
    expect((await httpGetHost(port, host)).body).toBe("api-v1");
    const containerBefore = run.store.get(String(one["slug"]))!.containerId;

    const second = await deployApp(base, await dynamicTarball("api-v2"), { key, app: "api" });
    expect(second.status).toBe(201);
    const two = (await second.json()) as Record<string, unknown>;
    expect(two["slug"]).toBe(one["slug"]);
    expect(two["updated"]).toBe(true);
    // Same URL, new container, new version answering.
    expect((await httpGetHost(port, host)).body).toBe("api-v2");
    const rec = run.store.get(String(one["slug"]))!;
    expect(rec.containerId).not.toBe(containerBefore);
    expect(rec.runtimeStatus).toBe("running");
    expect(run.store.list()).toHaveLength(1);
  }, 15_000); // Includes multiple fsync-backed HTTP transactions under suite concurrency.

  it("a FAILED update leaves the previous version serving untouched (build fails on the shadow)", async () => {
    const mailer = new CapturingMailer();
    const engine = makeFake();
    const base0 = configFromEnv({});
    const { base, port, run } = await start(
      { mailer, engine, router: new NullRouter() },
      { dynamicEnabled: true, dynamic: { ...base0.dynamic, portMin: 24400, portMax: 24499 } },
    );
    const key = await signupKey(base, mailer);

    const first = await deployApp(base, await dynamicTarball("stable-v1"), { key, app: "api" });
    const one = (await first.json()) as Record<string, unknown>;
    const host = `${String(one["slug"])}.test.sh`;
    const containerBefore = run.store.get(String(one["slug"]))!.containerId;

    engine.failNextBuild = true;
    const second = await deployApp(base, await dynamicTarball("broken-v2"), { key, app: "api" });
    expect(second.status).toBe(422);
    const err = (await second.json()) as { error: string; logs?: string; url?: string };
    expect(err.error).toContain("previous version is still live");
    expect(err.logs).toContain("broken lockfile");

    // The live app never blinked: same container, same answer, one record, no shadow left.
    const rec = run.store.get(String(one["slug"]))!;
    expect(rec.containerId).toBe(containerBefore);
    expect((await httpGetHost(port, host)).body).toBe("stable-v1");
    expect(run.store.list()).toHaveLength(1);
    expect(rec.events.map((e) => e.message).some((m) => m.includes("previous version is still live"))).toBe(true);
  });

  it("an update can change the app's kind: static → dynamic behind the same URL", async () => {
    const mailer = new CapturingMailer();
    const engine = makeFake();
    const base0 = configFromEnv({});
    const { base, port, run } = await start(
      { mailer, engine, router: new NullRouter() },
      { dynamicEnabled: true, dynamic: { ...base0.dynamic, portMin: 24500, portMax: 24599 } },
    );
    const key = await signupKey(base, mailer);

    const first = await deployApp(base, await staticTarball("landing"), { key, app: "site" });
    const one = (await first.json()) as Record<string, unknown>;
    expect(one["kind"]).toBe("static");

    const second = await deployApp(base, await dynamicTarball("now-dynamic"), { key, app: "site" });
    expect(second.status).toBe(201);
    const two = (await second.json()) as Record<string, unknown>;
    expect(two["slug"]).toBe(one["slug"]);
    expect(two["kind"]).toBe("dynamic");
    expect((await httpGetHost(port, `${String(one["slug"])}.test.sh`)).body).toBe("now-dynamic");
    expect(run.store.get(String(one["slug"]))!.kind).toBe("dynamic");
    expect(existsSync(run.store.publicSiteDir(String(one["slug"])))).toBe(false);

    const third = await deployApp(base, await staticTarball("back-to-static"), { key, app: "site" });
    expect(third.status).toBe(201);
    expect(await readFile(join(run.store.publicSiteDir(String(one["slug"])), "index.html"), "utf8")).toContain("back-to-static");
    expect(await readdir(run.store.publicSiteDir(String(one["slug"])))).toEqual(["index.html"]);
  }, 15_000); // Three fsync-backed deployments; five seconds is too short on a busy host.

  it("restores the previous public copy when an update fails after publication", async () => {
    const mailer = new CapturingMailer();
    const { base, run, dir } = await start({ mailer });
    const key = await signupKey(base, mailer);
    const first = await deployApp(base, await staticTarball("accepted"), { key, app: "site" });
    const { slug } = await first.json() as { slug: string };
    const original = run.store.appendEvent.bind(run.store);
    let failed = false;
    vi.spyOn(run.store, "appendEvent").mockImplementation(async (id, message, now) => {
      if (!failed && message.startsWith("updated → live")) { failed = true; throw new Error("synthetic final persistence failure"); }
      return original(id, message, now);
    });
    const second = await deployApp(base, await staticTarball("rejected"), { key, app: "site" });
    expect(second.status).toBe(422);
    expect((await second.json() as { rolledBack: boolean }).rolledBack).toBe(true);
    expect(await readFile(join(run.store.publicSiteDir(slug), "index.html"), "utf8")).toContain("accepted");
    expect(await readFile(join(run.store.siteDir(slug), "index.html"), "utf8")).toContain("accepted");
    expect(await readdir(join(dir, "transactions"))).toEqual([]);
    expect(await readdir(run.store.stagingDir)).toEqual([]);
  });
});

describe("publication classification rejection", () => {
  it("rejects a raw upload with private project files before creating or replacing a site", async () => {
    const mailer = new CapturingMailer();
    const { base, run } = await start({ mailer });
    const key = await signupKey(base, mailer);
    const first = await deployApp(base, await staticTarball("keep"), { key, app: "studio" });
    const { slug } = await first.json() as { slug: string };
    const source = await mkdtemp(join(tmpdir(), "op-exclude-"));
    await writeFile(join(source, "index.html"), "other");
    await writeFile(join(source, ".npmrc"), "synthetic");
    const archive = await tarballBuffer(source);
    for (const attempt of [() => deployApp(base, archive), () => updateOnly(base, slug, archive, key, "studio")]) {
      const res = await attempt();
      expect(res.status).toBe(400);
      const body = await res.text();
      expect(body).toContain("private project metadata");
      expect(body).not.toMatch(/\.npmrc|synthetic/);
    }
    expect(run.store.list()).toHaveLength(1);
    expect(await readFile(join(run.store.publicSiteDir(slug), "index.html"), "utf8")).toContain("keep");
    expect(await readdir(run.store.stagingDir)).toEqual([]);
  });

  it("rejects malformed package metadata without publishing uploaded source", async () => {
    const {base,run} = await start();
    const source = await mkdtemp(join(tmpdir(), "op-invalid-package-"));
    await writeFile(join(source, "package.json"), "{ invalid");
    await writeFile(join(source, "server.js"), "// private source must never be published");
    const res = await fetch(base + "/api/deployments", {method: "POST", body: await tarballBuffer(source) as unknown as BodyInit});
    expect(res.status).toBe(400);
    expect(run.store.list()).toHaveLength(0);
    expect(await readdir(join(run.config.dataDir, "public"))).toEqual([]);
    expect(await readdir(run.store.stagingDir)).toEqual([]);
  });
});

describe("L13 data channel — push/pull/ls on a named app's /data volume", () => {
  const VOLUME_TIERS = {
    anonymous: { name: "anonymous", deploysPerHour: 100, deploysPerDay: 100, maxLiveDeployments: 10, maxBytes: 1e9, maxDynamic: 5, volumeMaxBytes: 0, maxAlwaysOn: 0 },
    free: { name: "free", deploysPerHour: 100, deploysPerDay: 100, maxLiveDeployments: 10, maxBytes: 1e9, maxDynamic: 5, volumeMaxBytes: 64 * 1024 * 1024, maxAlwaysOn: 0 },
  };

  async function dataTarball(marker: string): Promise<Buffer> {
    const src = await mkdtemp(join(tmpdir(), "oprun-l13-data-"));
    await writeFile(join(src, "marker.txt"), marker);
    await writeFile(join(src, "inventory.db"), `sqlite-bytes-${marker}`);
    return tarballBuffer(src);
  }

  let nextPortBase = 24600;
  async function startVolumeApp() {
    const mailer = new CapturingMailer();
    const engine = makeFake();
    const base0 = configFromEnv({});
    const portMin = nextPortBase;
    nextPortBase += 50;
    const started = await start(
      { mailer, engine, router: new NullRouter() },
      {
        dynamicEnabled: true,
        dynamic: { ...base0.dynamic, portMin, portMax: portMin + 49 },
        accounts: { ...base0.accounts, publicBase: "http://localhost", tiers: VOLUME_TIERS },
      },
    );
    const key = await signupKey(started.base, mailer);
    const res = await fetch(`${started.base}/api/deployments`, {
      method: "POST",
      headers: {
        "content-type": "application/gzip",
        authorization: `Bearer ${key}`,
        "x-openpouch-app": "inv",
        "x-openpouch-volume": "1",
      },
      body: (await dynamicTarball("code-v1")) as unknown as BodyInit,
    });
    expect(res.status).toBe(201);
    const dep = (await res.json()) as Record<string, unknown>;
    expect(dep.storage).toEqual({ volumeMounted: true, persistentPath: "/data", otherWrites: "ephemeral" });
    return { ...started, key, dep, mailer };
  }

  it("push replaces the volume (container stopped for the write, restarted health-gated), app serves the pushed data; ls and pull round-trip", async () => {
    const { base, port, key, dep, dir } = await startVolumeApp();
    const host = `${String(dep["slug"])}.test.sh`;

    // The volume dir is a live bind-mount TARGET: capture its inode so we can
    // prove push replaces CONTENTS, never the dir itself (a rename would
    // strand a stopped container's mount on the old inode — the app then
    // wakes with an empty /data; found live 2026-07-18 by the 0.4.0 self-smoke).
    const volBase = join(dir, "volumes");
    const acct = (await readdir(volBase))[0]!;
    const volDir = join(volBase, acct, "inv");
    const inoBefore = (await stat(volDir)).ino;

    const push = await fetch(`${base}/api/apps/inv/data`, {
      method: "PUT",
      headers: { "content-type": "application/gzip", authorization: `Bearer ${key}` },
      body: (await dataTarball("migrated-data")) as unknown as BodyInit,
    });
    expect(push.status).toBe(200);
    const pushed = (await push.json()) as { restarted: boolean };
    expect(pushed.restarted).toBe(true);
    expect((await stat(volDir)).ino).toBe(inoBefore); // same dir object — mount stays valid
    // The running app now answers with the PUSHED data — the whole point of a migration.
    expect((await httpGetHost(port, host)).body).toBe("migrated-data");

    const ls = await fetch(`${base}/api/apps/inv/data?list=1`, { headers: { authorization: `Bearer ${key}` } });
    const listing = (await ls.json()) as { files: Array<{ path: string; bytes: number }> };
    expect(listing.files.map((f) => f.path).sort()).toEqual(["inventory.db", "marker.txt"]);

    const pull = await fetch(`${base}/api/apps/inv/data`, { headers: { authorization: `Bearer ${key}` } });
    expect(pull.status).toBe(200);
    expect(pull.headers.get("content-type")).toBe("application/gzip");
    const tgz = Buffer.from(await pull.arrayBuffer());
    expect(tgz.length).toBeGreaterThan(0);
    // Round-trip: the backup contains exactly the pushed files.
    const outDir = await mkdtemp(join(tmpdir(), "oprun-l13-pull-"));
    const tgzFile = join(outDir, "backup.tgz");
    await writeFile(tgzFile, tgz);
    await new Promise<void>((resolve, reject) => {
      const tar = spawn("tar", ["-xzf", tgzFile, "-C", outDir]);
      tar.on("close", (c) => (c === 0 ? resolve() : reject(new Error(`tar ${c}`))));
    });
    expect((await readFile(join(outDir, "marker.txt"), "utf8")).trim()).toBe("migrated-data");
  });

  it("push on an app WITHOUT a volume gets a 400 with the redeploy fix", async () => {
    const mailer = new CapturingMailer();
    const engine = makeFake();
    const base0 = configFromEnv({});
    const { base } = await start(
      { mailer, engine, router: new NullRouter() },
      { dynamicEnabled: true, dynamic: { ...base0.dynamic, portMin: 24700, portMax: 24799 }, accounts: { ...base0.accounts, publicBase: "http://localhost", tiers: VOLUME_TIERS } },
    );
    const key = await signupKey(base, mailer);
    await deployApp(base, await dynamicTarball("v1"), { key, app: "novol" });
    const push = await fetch(`${base}/api/apps/novol/data`, {
      method: "PUT",
      headers: { "content-type": "application/gzip", authorization: `Bearer ${key}` },
      body: (await dataTarball("x")) as unknown as BodyInit,
    });
    expect(push.status).toBe(400);
    expect(((await push.json()) as { fix: string }).fix).toContain("--volume");
  });

  it("the data channel is owner-only: anonymous 401, another account 404 (no name leak)", async () => {
    const { base, mailer } = await startVolumeApp();
    const anon = await fetch(`${base}/api/apps/inv/data?list=1`);
    expect(anon.status).toBe(401);
    // A REAL second account on the same instance must not see (or write) the app.
    const otherKey = await signupKey(base, mailer, "other@example.com");
    const foreign = await fetch(`${base}/api/apps/inv/data?list=1`, { headers: { authorization: `Bearer ${otherKey}` } });
    expect(foreign.status).toBe(404);
  });
});


describe("named volume identity", () => {
  it("keeps distinct 40-character app names on distinct volumes", async () => {
    const mailer = new CapturingMailer();
    const engine = makeFake();
    const baseConfig = configFromEnv({});
    const { base, run } = await start({ mailer, engine, router: new NullRouter(), probe: async () => true },
      { dynamicEnabled: true, dynamic: { ...baseConfig.dynamic, portMin: 24700, portMax: 24799 } });
    const key = await signupKey(base, mailer);
    const account = run.accounts.resolveKey(key, Date.now())!.account;
    await run.accounts.setTier(account.id, "pro");
    const tar = await dynamicTarball("fixture");
    const names = ["a".repeat(39) + "b", "a".repeat(39) + "c"];
    for (const app of names) {
      const response = await fetch(`${base}/api/deployments`, { method: "POST",
        headers: { authorization: `Bearer ${key}`, "x-openpouch-app": app, "x-openpouch-volume": "1" }, body: tar as unknown as BodyInit });
      expect(response.status).toBe(201);
      expect(run.store.findApp(account.id, app)?.volumeProject).toBe(app);
    }
    expect(run.store.findApp(account.id, names[0]!)?.volumeProject).not.toBe(run.store.findApp(account.id, names[1]!)?.volumeProject);
  });
});


async function paidFixture(measurement: Pick<RunServerDeps, "counters" | "availableBytes"> = {}, single = false) {
  const mailer = new CapturingMailer(); const engine = makeFake(); const cfg = configFromEnv({});
  const fixture = await start({ mailer, engine, ...measurement, router: new NullRouter() },
    { dynamicEnabled: true, ...(single ? { maxDynamicDeployments: 1 } : {}),
      dynamic: { ...cfg.dynamic, portMin: 24800, portMax: single ? 24800 : 24899,
        ...(single ? { maxRunningDynamic: 1 } : {}), healthTimeoutMs: 1 } });
  const key = await signupKey(fixture.base, mailer);
  const account = fixture.run.accounts.resolveKey(key, Date.now())!.account;
  await fixture.run.accounts.setTier(account.id, "pro");
  const tar = await dynamicTarball("v1");
  const response = await fetch(`${fixture.base}/api/deployments`, { method: "POST", body: tar as unknown as BodyInit,
    headers: { authorization: `Bearer ${key}`, "x-openpouch-app": "shop", "x-openpouch-volume": "1", "x-openpouch-health-path": "/health", "x-openpouch-env": Buffer.from(JSON.stringify({ MODE: "original" })).toString("base64") } });
  expect(response.status).toBe(201);
  const deployed = await response.json() as { slug: string };
  const record = fixture.run.store.get(deployed.slug)!;
  const volume = join(fixture.dir, "volumes", account.id, record.volumeProject!);
  await writeFile(join(volume, "marker.txt"), "original-data");
  return { ...fixture, engine, key, account, record, volume };
}

describe("transactional app and data operations", () => {
  it("preserves data after a downgrade without prompting a purchase or retry", async () => {
    const f = await paidFixture();
    await f.run.accounts.setTier(f.account.id, "free");
    const headers = { authorization: `Bearer ${f.key}` };
    const response = await fetch(`${f.base}/api/apps/shop/data`, { method: "PUT", headers, body: "denied" });
    expect(response.status).toBe(403);
    const denial = await response.json() as { error: string; fix: string };
    expect(denial.error).toContain("volume write capacity");
    expect(denial.fix).toContain("openpouch whoami");
    expect(denial.fix).not.toMatch(/upgrade|purchase|delete|retry/i);
    expect(await readFile(join(f.volume, "marker.txt"), "utf8")).toBe("original-data");
    expect(f.run.orchestrator!.isMaintenance(f.record.slug)).toBe(false);
    const backup = await fetch(`${f.base}/api/apps/shop/data`, { headers });
    expect(backup.status).toBe(200);
    expect((await backup.arrayBuffer()).byteLength).toBeGreaterThan(0);
  });

  it("rolls back an update that mutated /data before failing its custom health check", async () => {
    const f = await paidFixture();
    f.engine.beforeStart = async (spec) => { if (spec.env?.MODE === "broken") await writeFile(join(spec.volumeDir!, "marker.txt"), "unaccepted-data"); };
    f.engine.responseStatus = (spec, path) => spec.env?.MODE === "broken" && path === "/health" ? 500 : 200;
    const response = await fetch(`${f.base}/api/deployments`, { method: "POST", body: await dynamicTarball("v2") as unknown as BodyInit,
      headers: { authorization: `Bearer ${f.key}`, "x-openpouch-app": "shop", "x-openpouch-env": Buffer.from(JSON.stringify({ MODE: "broken" })).toString("base64") } });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ rolledBack: true, recoveryRequired: false });
    expect(await readFile(join(f.volume, "marker.txt"), "utf8")).toBe("original-data");
    expect(await readFile(join(f.dir, "sites", f.record.slug, "server.js"), "utf8")).toContain("v1");
    expect(await f.run.orchestrator!.runtimeEnv.load(f.record.slug)).toEqual({ MODE: "original" });
    expect((await httpGetHost(f.port, `${f.record.slug}.test.sh`)).body).toBe("original-data");
    // Only the stable slug ever runs; the build shadow never mounts live /data.
    expect(f.engine.createSpecs.map((spec) => spec.slug)).toEqual([f.record.slug, f.record.slug, f.record.slug]);
    expect(await readdir(join(f.dir, "transactions"))).toEqual([]);
  });

  it("restores prior data after a pushed dataset fails the restart health check", async () => {
    const f = await paidFixture();
    const inode = (await stat(f.volume)).ino;
    f.engine.responseStatus = (_spec, _path, marker) => marker === "reject-data" ? 500 : 200;
    const incoming = await mkdtemp(join(tmpdir(), "op-rejected-data-")); await writeFile(join(incoming, "marker.txt"), "reject-data");
    const response = await fetch(`${f.base}/api/apps/shop/data`, { method: "PUT", headers: { authorization: `Bearer ${f.key}` }, body: await tarballBuffer(incoming) as unknown as BodyInit });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ rolledBack: true, recoveryRequired: false });
    expect(await readFile(join(f.volume, "marker.txt"), "utf8")).toBe("original-data");
    expect((await stat(f.volume)).ino).toBe(inode);
    expect((await httpGetHost(f.port, `${f.record.slug}.test.sh`)).body).toBe("original-data");
  });

  it("isolates a rejected volume and its backup after a failed validation stop", async () => {
    const f = await paidFixture();
    const before = f.record.revision;
    f.engine.responseStatus = (_spec, _path, marker) => marker === "reject-data" ? 500 : 200;
    const stop = f.engine.stop.bind(f.engine);
    let stops = 0;
    f.engine.stop = async (id) => {
      if (++stops > 1) throw new Error("synthetic stop failure");
      await stop(id);
    };
    const incoming = await mkdtemp(join(tmpdir(), "op-rejected-data-"));
    await writeFile(join(incoming, "marker.txt"), "reject-data");
    const headers = { authorization: `Bearer ${f.key}` };
    const response = await fetch(f.base + "/api/apps/shop/data", { method: "PUT", headers,
      body: await tarballBuffer(incoming) as unknown as BodyInit });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ rolledBack: false, recoveryRequired: true });
    expect(f.record.revision).toBe(before);
    expect(await readFile(join(f.volume, "marker.txt"), "utf8")).toBe("reject-data");
    const [tx] = await readdir(join(f.dir, "transactions"));
    expect(await readFile(join(f.dir, "transactions", tx!, "previous-volume", "marker.txt"), "utf8")).toBe("original-data");
    expect((await httpGetHost(f.port, f.record.slug + ".test.sh")).status).toBe(502);
    expect((await fetch(f.base + "/api/apps/shop/data", { headers })).status).toBe(503);
    expect(await (await fetch(f.base + "/api/availability")).json()).toMatchObject({ dynamic: "unavailable" });
    await expect(createRunServer({ ...configFromEnv({}), dataDir: f.dir })).rejects.toThrow("Interrupted operation");
  });

  it("never writes data after Docker refuses the stop", async () => {
    const f = await paidFixture();
    f.engine.stop = async () => { throw new Error("fixture stop rejected"); };
    const incoming = await mkdtemp(join(tmpdir(), "op-stop-refused-")); await writeFile(join(incoming, "marker.txt"), "replacement");
    const response = await fetch(`${f.base}/api/apps/shop/data`, { method: "PUT", headers: { authorization: `Bearer ${f.key}` }, body: await tarballBuffer(incoming) as unknown as BodyInit });
    expect(response.status).toBe(422);
    expect(await readFile(join(f.volume, "marker.txt"), "utf8")).toBe("original-data");
    expect(f.run.orchestrator!.isMaintenance(f.record.slug)).toBe(false);
  });

  it("rejects competing update/delete/data operations while the old version serves during build", async () => {
    const f = await paidFixture();
    let releaseBuild!: () => void; let signalBuild!: () => void;
    const building = new Promise<void>((resolve) => { signalBuild = resolve; });
    const barrier = new Promise<void>((resolve) => { releaseBuild = resolve; });
    f.engine.beforeBuild = async () => { signalBuild(); await barrier; };
    const tar = await dynamicTarball("v2");
    const update = deployApp(f.base, tar, { key: f.key, app: "shop" });
    await building;
    try {
      const results = await Promise.all([
        fetch(`${f.base}/api/deployments/${f.record.id}`, { method: "DELETE", headers: { authorization: `Bearer ${f.key}` } }),
        fetch(`${f.base}/api/apps/shop/data`, { headers: { authorization: `Bearer ${f.key}` } }),
        deployApp(f.base, tar, { key: f.key, app: "shop" }),
      ]);
      expect(results.map((response) => response.status)).toEqual([409, 409, 409]);
      expect(await (await fetch(f.base + "/api/availability")).json()).toMatchObject({
        static: "busy", build: "busy", dynamic: "busy",
      });
      expect(await f.run.sweep(Date.now() + 200 * 86_400_000)).toEqual([]);
      expect((await httpGetHost(f.port, `${f.record.slug}.test.sh`)).body).toBe("original-data");
    } finally { releaseBuild(); }
    expect((await update).status).toBe(201);
    expect(f.run.store.list()).toHaveLength(1);
  }, 15_000); // Multi-request fsync-backed integration, including a held build.

  it("preserves rollback snapshots and blocks further writes when cleanup cannot stop the new process", async () => {
    const f = await paidFixture();
    f.engine.beforeStart = async (spec) => { if (spec.env?.MODE === "broken") await writeFile(join(spec.volumeDir!, "marker.txt"), "unaccepted-data"); };
    f.engine.responseStatus = (spec, path) => spec.env?.MODE === "broken" && path === "/health" ? 500 : 200;
    const remove = f.engine.remove.bind(f.engine);
    f.engine.remove = async (id) => {
      if (f.engine.createSpecs.at(-1)?.env?.MODE === "broken") throw new Error("fixture cleanup refused");
      return remove(id);
    };
    const response = await fetch(`${f.base}/api/deployments`, { method: "POST", body: await dynamicTarball("v2") as unknown as BodyInit,
      headers: { authorization: `Bearer ${f.key}`, "x-openpouch-app": "shop", "x-openpouch-env": Buffer.from(JSON.stringify({ MODE: "broken" })).toString("base64") } });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ recoveryRequired: true, rolledBack: false });
    expect(await (await fetch(f.base + "/api/availability")).json()).toMatchObject({
      static: "unavailable", build: "unavailable", dynamic: "unavailable",
    });
    // Do not write the backup back under a process whose stop is unproven.
    expect(await readFile(join(f.volume, "marker.txt"), "utf8")).toBe("unaccepted-data");
    const [tx] = await readdir(join(f.dir, "transactions"));
    expect(await readFile(join(f.dir, "transactions", tx!, "previous-volume", "marker.txt"), "utf8")).toBe("original-data");
    expect((await deployApp(f.base, await dynamicTarball("v3"), { key: f.key, app: "shop" })).status).toBe(503);
    expect((await httpGetHost(f.port, `${f.record.slug}.test.sh`)).status).toBe(502);
    await expect(createRunServer({ ...configFromEnv({}), dataDir: f.dir })).rejects.toThrow("Interrupted operation");
  });

  it("quiesces every legacy container sharing the same volume during a backup", async () => {
    const f = await paidFixture();
    const response = await fetch(`${f.base}/api/deployments`, { method: "POST", body: await dynamicTarball("legacy") as unknown as BodyInit,
      headers: { authorization: `Bearer ${f.key}`, "x-openpouch-project": "shop", "x-openpouch-volume": "1" } });
    expect(response.status).toBe(201);
    const other = f.run.store.get((await response.json() as { slug: string }).slug)!;
    expect(other.volumeProject).toBe(f.record.volumeProject);
    const before = f.engine.calls.length;
    const pull = await fetch(`${f.base}/api/apps/shop/data`, { headers: { authorization: `Bearer ${f.key}` } });
    expect(pull.status).toBe(200); await pull.arrayBuffer();
    const calls = f.engine.calls.slice(before);
    expect(calls).toHaveLength(4);
    expect(new Set(calls.slice(0, 2))).toEqual(new Set([`stop:${f.record.containerId}`, `stop:${other.containerId}`]));
    expect(new Set(calls.slice(2))).toEqual(new Set([`start:${f.record.containerId}`, `start:${other.containerId}`]));
  });

  it("stops and resumes writers around each cold backup", async () => {
    const f = await paidFixture();
    const before = f.engine.calls.length;
    const response = await fetch(`${f.base}/api/apps/shop/data`, { headers: { authorization: `Bearer ${f.key}` } });
    expect(response.status).toBe(200);
    await response.arrayBuffer();
    expect(f.engine.calls.slice(before)).toEqual([`stop:${f.record.containerId}`, `start:${f.record.containerId}`]);
    expect((await httpGetHost(f.port, `${f.record.slug}.test.sh`)).body).toBe("original-data");
  });
});

it("retains environment when absent and clears it only for an explicit empty replacement", async () => {
  const f = await paidFixture();
  const tar = await dynamicTarball("same-app");
  const absent = await deployApp(f.base, tar, { key: f.key, app: "shop" });
  expect(absent.status).toBe(201);
  expect((await absent.json() as { envVarNames: string[] }).envVarNames).toEqual(["MODE"]);
  expect(f.engine.createSpecs.at(-1)?.env).toEqual({ MODE: "original" });
  const cleared = await fetch(`${f.base}/api/deployments`, { method: "POST", body: tar as unknown as BodyInit,
    headers: { authorization: `Bearer ${f.key}`, "x-openpouch-app": "shop", "x-openpouch-env": Buffer.from("{}").toString("base64") } });
  expect(cleared.status).toBe(201);
  expect((await cleared.json() as { envVarNames: string[] }).envVarNames).toEqual([]);
  expect(f.engine.createSpecs.at(-1)?.env).toEqual({});
}, 20_000); // Two serialized, fsync-backed full replacements including volume snapshots.

async function updateOnly(base: string, slug: string, tarball: Buffer, key?: string, app?: string, flags: Record<string, string> = {}) {
  const view = key ? await fetch(base+"/api/deployments", { headers: { authorization: "Bearer "+key } }) : undefined;
  const list = view?.ok ? (await view.json() as { deployments: Array<{slug:string; revision:string}> }).deployments : [];
  const revision = list.find((r) => r.slug === slug)?.revision;
  return fetch(`${base}/api/deployments/${slug}/update`, {
    method: "POST",
    headers: {
      "content-type": "application/gzip",
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(app ? { "x-openpouch-app": app } : {}),
      ...(revision ? { "x-openpouch-base-revision": revision } : {}),
      ...flags,
    },
    body: tarball as unknown as BodyInit,
  });
}

describe("update-only — publish a revision at one exact owned hostname", () => {
  it("round-trips an anonymous Node preview through account verification, CLI list and update with one public hostname", async () => {
    const mailer = new CapturingMailer();
    const engine = makeFake();
    const cfg = configFromEnv({});
    const { base, run, port } = await start({ mailer, engine, router: new NullRouter() },
      { dynamicEnabled: true, maxDynamicDeployments: 1, maxDeployments: 1,
        dynamic: { ...cfg.dynamic, portMin: 24900, portMax: 24900, maxRunningDynamic: 1 } });
    const first = await deployApp(base, await dynamicTarball("draft"));
    expect(first.status).toBe(201);
    const { id, url, claimToken } = await first.json() as { id: string; url: string; claimToken: string };
    const signup = await fetch(`${base}/api/accounts`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "studio@example.org", claim: { id, token: claimToken } }) });
    expect(signup.status).toBe(201);
    const params = new URL(mailer.sent.at(-1)!.verifyUrl).searchParams;
    const verified = await fetch(`${base}/api/accounts/verify`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ account: params.get("account"), token: params.get("token") }) });
    expect(verified.status).toBe(200);
    const { key, boundDeployment } = await verified.json() as { key: string; boundDeployment: string };
    expect(boundDeployment).toBe(id);
    const cwd = await mkdtemp(join(tmpdir(), "op-studio-"));
    await writeFile(join(cwd, "package.json"), JSON.stringify({ name: "unrelated-source-name", scripts: { start: "node server.js" } }));
    await writeFile(join(cwd, "server.js"), "require('http').createServer((_q,s)=>s.end('revision')).listen(process.env.PORT)");
    const ctx = { cwd, env: { OPENPOUCH_API_KEY: key, OPENPOUCH_RUN_API: base }, probeUrl: async (target: string) => {
      const probe = await httpGetHost(port, new URL(target).hostname);
      return { healthy: probe.body === "revision", status: probe.status, detail: "isolated HTTP check" };
    } };
    const list = async () => JSON.parse((await runCli(["list", "--json"], ctx)).output);
    const initial = await list();
    expect(initial.deployments).toHaveLength(1);
    expect(initial.deployments[0].app).toBeUndefined();
    expect(initial.deployments[0].supportsExactUpdate).toBe(true);
    const args = ["deploy", ".", "--app", "studio", "--update-only", id, "--if-revision", initial.deployments[0].revision, "--json"];
    engine.failNextBuild = true;
    const failed = await runCli(args, ctx);
    expect(failed.exitCode).toBe(5);
    expect(engine.failNextBuild).toBe(false);
    expect((await list()).deployments[0].app).toBeUndefined();
    expect((await httpGetHost(port, new URL(url).hostname)).body).toBe("draft");
    const result = await runCli(args, ctx);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({ updated: true, app: "studio", url, updateOnly: id, healthStatus: "healthy" });
    expect(run.store.get(id)?.hostPort).toBe(24900);
    expect((await list()).deployments).toEqual([expect.objectContaining({ id, url, app: "studio" })]);
    expect(run.store.list()).toHaveLength(1);
    const record = await readFile(join(cwd, "deploy.evidence.json"), "utf8");
    expect([key, claimToken].some((s) => record.includes(s) || result.output.includes(s))).toBe(false);
    const reloaded = new Store({ dataDir: run.config.dataDir });
    await reloaded.init();
    expect(reloaded.get(id)?.app).toBe("studio");
  }, 20_000);

  it("binds an unnamed preview in the successful transaction, works at full capacity and survives repeat updates", async () => {
    const mailer = new CapturingMailer();
    const { base, run } = await start({ mailer }, { maxDeployments: 1 });
    const key = await signupKey(base, mailer);
    const owner = run.accounts.resolveKey(key, Date.now())!.account.id;
    const one = await (await deployApp(base, await staticTarball("draft"))).json() as { slug: string; url: string };
    const two = await staticTarball("revised");
    expect((await updateOnly(base, one.slug, two, key, "workshop")).status).toBe(404);
    expect((await run.store.bindToAccount(one.slug, owner, Date.now(), run.store.get(one.slug)!.claimToken)).ok).toBe(true);
    const createdAt = run.store.get(one.slug)!.createdAt;
    expect((await deployApp(base, two, { key, app: "workshop" })).status).toBe(503);
    const accepted = await updateOnly(base, one.slug, two, key, "workshop");
    expect(accepted.status).toBe(201);
    const result = await accepted.json();
    expect(result).toMatchObject({ id: one.slug, slug: one.slug, url: one.url, ownership: "account", updated: true, app: "workshop" });
    expect(result).not.toHaveProperty("claimToken");
    expect(await readFile(join(run.store.publicSiteDir(one.slug), "index.html"), "utf8")).toContain("revised");
    const again = await updateOnly(base, one.slug, await staticTarball("last"), key, "workshop");
    expect(again.status).toBe(201);
    expect((await deployApp(base, two, { key, app: "workshop" })).status).toBe(201);
    expect(run.store.list()).toHaveLength(1);
    expect(run.store.findApp(owner, "workshop")).toMatchObject({ slug: one.slug, accountId: owner, claimed: true, createdAt });
    const listing = await fetch(`${base}/api/deployments`, { headers: { authorization: `Bearer ${key}` } });
    expect(await listing.json()).toMatchObject({ deployments: [{ app: "workshop", slug: one.slug, url: one.url }] });
  }, 15_000);

  it("rejects foreign, missing, expired, malformed and ambiguous targets and never falls back to create", async () => {
    const mailer = new CapturingMailer();
    const { base, run } = await start({ mailer });
    const key = await signupKey(base, mailer);
    const other = await signupKey(base, mailer, "other@example.com");
    const assets = await staticTarball("v1");
    const { slug } = await (await deployApp(base, assets, { key })).json() as { slug: string };
    const named = await (await deployApp(base, assets, { key, app: "busy" })).json() as { slug: string };
    const next = await staticTarball("v2");
    expect((await updateOnly(base, slug, next, undefined, "a")).status).toBe(401);
    expect((await updateOnly(base, slug, next, key)).status).toBe(400);
    expect((await updateOnly(base, slug, next, key, "bad_name")).status).toBe(400);
    expect((await updateOnly(base, slug, next, key, "busy")).status).toBe(409);
    expect((await updateOnly(base, named.slug, next, key, "other-name")).status).toBe(409);
    expect((await updateOnly(base, slug, next, key, "a", { "x-openpouch-volume": "1" })).status).toBe(409);
    const missing = await updateOnly(base, "missing-link", next, other, "a");
    const foreign = await updateOnly(base, slug, next, other, "a");
    expect(foreign.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual(await foreign.json());
    expect((await updateOnly(base, "bad%2Fname", next, key, "a")).status).toBe(404);
    await run.store.update(slug, { shadowFor: named.slug });
    expect((await updateOnly(base, slug, next, key, "a")).status).toBe(404);
    await run.store.update(slug, { shadowFor: undefined, expiresAt: new Date(0).toISOString() });
    expect((await updateOnly(base, slug, next, key, "a")).status).toBe(404);
    expect(run.store.get(slug)?.app).toBeUndefined();
    expect(run.store.list()).toHaveLength(2);
    for (const id of [slug, named.slug]) expect(await readFile(join(run.store.publicSiteDir(id), "index.html"), "utf8")).toContain("v1");
  }, 15_000);

  it("restores the unnamed record and original published tree after a late failure", async () => {
    const mailer = new CapturingMailer();
    const { base, run } = await start({ mailer });
    const key = await signupKey(base, mailer);
    const { slug } = await (await deployApp(base, await staticTarball("first"), { key })).json() as { slug: string };
    const touch = vi.spyOn(run.store, "touchActivity").mockRejectedValueOnce(new Error("synthetic post-swap failure"));
    const next = await staticTarball("second");
    const response = await updateOnly(base, slug, next, key, "study");
    touch.mockRestore();
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ rolledBack: true, recoveryRequired: false });
    expect(run.store.get(slug)?.app).toBeUndefined();
    expect(run.store.list()).toHaveLength(1);
    for (const dir of [run.store.siteDir(slug), run.store.publicSiteDir(slug)]) {
      expect(await readFile(join(dir, "index.html"), "utf8")).toContain("first");
    }
    expect((await updateOnly(base, slug, next, key, "retry")).status).toBe(201);
    expect(run.store.get(slug)?.app).toBe("retry");
  }, 15_000);

  it("preserves the original server through a wrong-folder attempt and failed build, then reuses the full dynamic slot", async () => {
    const mailer = new CapturingMailer();
    const engine = makeFake();
    const { base, port, run } = await start({ mailer, engine, router: new NullRouter() },
      { dynamicEnabled: true, maxDynamicDeployments: 1, maxDeployments: 1,
        dynamic: { ...configFromEnv({}).dynamic, portMin: 24900, portMax: 24999 } });
    const key = await signupKey(base, mailer);
    const { slug, url } = await (await deployApp(base, await dynamicTarball("one"))).json() as { slug: string; url: string };
    expect((await run.store.bindToAccount(slug, run.accounts.resolveKey(key, Date.now())!.account.id, Date.now(), run.store.get(slug)!.claimToken)).ok).toBe(true);
    const host = `${slug}.test.sh`;
    const before = run.store.get(slug)!.containerId;
    expect((await updateOnly(base, slug, await staticTarball("frontend"), key, "demo")).status).toBe(409);
    const two = await dynamicTarball("two");
    engine.failNextBuild = true;
    const rejected = await updateOnly(base, slug, two, key, "demo");
    expect(rejected.status).toBe(422);
    expect(run.store.get(slug)?.app).toBeUndefined();
    expect(run.store.get(slug)?.containerId).toBe(before);
    expect((await httpGetHost(port, host)).body).toBe("one");
    const ok = await updateOnly(base, slug, two, key, "demo");
    expect(ok.status).toBe(201);
    expect(await ok.json()).toMatchObject({ id: slug, url, kind: "dynamic", updated: true, app: "demo" });
    expect((await httpGetHost(port, host)).body).toBe("two");
    expect(run.store.list()).toHaveLength(1);
  }, 20_000);

  it("keeps an existing volume, health path, always-on and runtime environment without resupplying them", async () => {
    const f = await paidFixture();
    await f.run.store.update(f.record.id, { alwaysOn: true });
    const res = await updateOnly(f.base, f.record.slug, await dynamicTarball("revision"), f.key, "shop");
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ updated: true, healthPath: "/health", storage: { volumeMounted: true }, envVarNames: ["MODE"] });
    expect(f.run.store.get(f.record.id)).toMatchObject({ alwaysOn: true, healthPath: "/health", volumeProject: "shop" });
    expect((await httpGetHost(f.port, `${f.record.slug}.test.sh`)).body).toBe("original-data");
  }, 15_000);
});

describe("readiness migration", () => {
  async function oldApp(code: number) {
    const mailer = new CapturingMailer(); const engine = makeFake(); const cfg = configFromEnv({});
    const f = await start({ mailer, engine, router: new NullRouter() },
      { dynamicEnabled: true, dynamic: { ...cfg.dynamic, portMin: 24900, portMax: 24949, healthTimeoutMs: 1 } });
    const key = await signupKey(f.base, mailer);
    const first = await deployApp(f.base, await dynamicTarball("v1"), { key });
    expect(first.status).toBe(201);
    const { slug } = await first.json() as { slug: string };
    const current = () => f.run.store.get(slug)!;
    await f.run.orchestrator!.stopContainer(current(), Date.now());
    const snapshot = structuredClone(current());
    Reflect.deleteProperty(snapshot, "readiness");
    Reflect.deleteProperty(snapshot, "revision");
    await writeFile(join(f.dir, "registry.json"), JSON.stringify({ version: 0, deployments: [snapshot] }));
    await f.run.store.init(Date.now());
    engine.responseStatus = (_spec, _path, marker) => marker === "v1" ? code : marker === "v2" ? 200 : Number(marker);
    return { ...f, key, slug, engine, current, get: () => httpGetHost(f.port, slug + ".test.sh") };
  }

  it.each([204, 302, 401, 403, 404, 500])("forwards the unchanged old app's own %i after idle and reload", async (code) => {
    const f = await oldApp(code);
    await f.run.store.init(Date.now());
    expect((await f.get()).status).toBe(code);
    expect(f.current()).toMatchObject({ readiness: "legacy-http", runtimeStatus: "running" });
  });

  it.each([204, 302, 404, 500])("does not grant a new deployment legacy acceptance for %i", async (code) => {
    const f = await oldApp(302);
    const fresh = await deployApp(f.base, await dynamicTarball(String(code)), { key: f.key });
    expect(fresh.status).toBe(422);
    const expected = f.run.store.list().filter((r) => r.kind === "dynamic").map((r) => r.slug + ".json").sort();
    expect((await readdir(join(f.dir, "runtime-env"))).sort()).toEqual(expected);
    expect(f.run.orchestrator!.isMaintenance(f.engine.createSpecs.at(-1)!.slug)).toBe(false);
    expect(f.run.store.list()).toHaveLength(1);
    expect(f.current().readiness).toBe("legacy-http");
  });

  it("counts finished first publications separately from attempts, rejections and updates", async () => {
    const mailer = new CapturingMailer(); const engine = makeFake(); const cfg = configFromEnv({});
    const counters = new Counters({ dataDir: await mkdtemp(join(tmpdir(), "op-aggregate-")) });
    const f = await start({ mailer, engine, counters, router: new NullRouter() },
      { dynamicEnabled: true, dynamic: { ...cfg.dynamic, portMin: 24900, portMax: 24949, healthTimeoutMs: 1 } });
    const key = await signupKey(f.base, mailer);
    const bad = await dynamicTarball("unready");
    engine.responseStatus = (_spec, _path, marker) => marker === "unready" ? 404 : 200;
    expect((await deployApp(f.base, bad)).status).toBe(422);
    expect((await deployApp(f.base, await dynamicTarball("v1"))).status).toBe(201);
    expect((await deployApp(f.base, await staticTarball("one"), { key, app: "studio" })).status).toBe(201);
    expect((await deployApp(f.base, await staticTarball("two"), { key, app: "studio" })).status).toBe(201);
    const totals = (field: string, lane: string) => Object.values(counters.snapshot()).reduce((acc, bucket) => {
      const row = bucket[field];
      return acc + (typeof row === "object" ? row[lane] ?? 0 : 0);
    }, 0);
    expect(totals("deploys", "dynamic")).toBe(2);
    expect(totals("deploys", "static")).toBe(1);
    expect(totals("rejectedFirst", "dynamic")).toBe(1);
    expect(totals("publishedFirst", "dynamic")).toBe(1);
    expect(totals("publishedFirst", "static")).toBe(1);
    expect(totals("updates", "static")).toBe(1);
  });

  it("releases private state for failed first starts without touching a prior app or echoing private input", async () => {
    const f = await oldApp(302);
    const keep = join(f.dir, "runtime-env", f.slug + ".json");
    const saved = await readFile(keep);
    const response = await fetch(f.base + "/api/deployments", {
      method: "POST", body: await dynamicTarball("500") as unknown as BodyInit,
      headers: { authorization: `Bearer ${f.key}`, "content-type": "application/gzip",
        "x-openpouch-env": Buffer.from(JSON.stringify({ MODE: "fictional-mode" })).toString("base64") },
    });
    expect(response.status).toBe(422);
    expect(await response.text()).not.toContain("fictional-mode");
    const rejected = f.engine.createSpecs.at(-1)!.slug;
    expect(rejected).not.toBe(f.slug);
    expect(f.run.store.get(rejected)).toBeUndefined();
    expect((await readdir(join(f.dir, "runtime-env")))).toEqual([f.slug + ".json"]);
    expect(await readFile(keep)).toEqual(saved);
    expect(f.run.orchestrator!.isMaintenance(rejected)).toBe(false);
    expect(f.run.orchestrator!.isMaintenance(f.slug)).toBe(false);
    expect((await f.get()).status).toBe(302);
  });

  it("preserves evidence and blocks subsequent writes when private cleanup fails", async () => {
    const f = await oldApp(404);
    const remove = vi.spyOn(f.run.orchestrator!.runtimeEnv, "remove").mockRejectedValueOnce(new Error("fictional local diagnostic"));
    const response = await deployApp(f.base, await dynamicTarball("500"), { key: f.key });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ok: false, recoveryRequired: true, error: "initial deployment cleanup requires operator recovery" });
    const rejected = f.engine.createSpecs.at(-1)!.slug;
    expect(remove).toHaveBeenCalledWith(rejected);
    expect(existsSync(join(f.dir, "runtime-env", rejected + ".json"))).toBe(true);
    expect((await deployApp(f.base, await staticTarball("attempt"), { key: f.key })).status).toBe(503);
    const capacity = await fetch(f.base + "/api/availability");
    expect(await capacity.json()).toMatchObject({ static: "unavailable", dynamic: "unavailable" });
    expect((await f.get()).status).toBe(404);
    remove.mockRestore();
  });

  it("keeps a failed first container's recovery data if teardown cannot be proven", async () => {
    const f = await oldApp(302);
    const remove = vi.spyOn(f.engine, "remove").mockRejectedValue(new Error("fictional cleanup failure"));
    const res = await deployApp(f.base, await dynamicTarball("500"), { key: f.key });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ recoveryRequired: true });
    const rejected = f.engine.createSpecs.at(-1)!.slug;
    expect(f.run.store.get(rejected)).toBeDefined();
    expect(existsSync(join(f.dir, "runtime-env", rejected + ".json"))).toBe(true);
    expect(existsSync(join(f.dir, "sites", rejected))).toBe(true);
    remove.mockRestore();
  });

  it("does not reserve a failed static build's name for maintenance", async () => {
    const f = await oldApp(302);
    const stage = await mkdtemp(join(tmpdir(), "oprun-rejected-static-"));
    await writeFile(join(stage, "package.json"), JSON.stringify({ scripts: { build: "vite build" }, devDependencies: { vite: "0" } }));
    let rejected = "";
    f.engine.beforeBuild = async ({ slug }) => { rejected = slug; };
    f.engine.failNextBuild = true;
    const res = await deployApp(f.base, await tarballBuffer(stage), { key: f.key });
    expect(res.status).toBe(422);
    expect(rejected).not.toBe("");
    expect(f.run.orchestrator!.isMaintenance(rejected)).toBe(false);
    expect(f.run.store.get(rejected)).toBeUndefined();
  });

  it.each([302, 404, 500])("rejects a revision returning %i, restores legacy state and graduates only on success", async (code) => {
    const f = await oldApp(302);
    const replace = async (version: string) => updateOnly(f.base, f.slug, await dynamicTarball(version), f.key, "shop");
    const bad = await replace(String(code));
    expect(bad.status).toBe(422);
    expect(await bad.json()).toMatchObject({ rolledBack: true, recoveryRequired: false });
    expect(f.current().app).toBeUndefined();
    expect(f.current()).toMatchObject({ runtimeStatus: "stopped", readiness: "legacy-http" });
    expect(await f.get()).toEqual({ status: 302, body: "v1" });
    const accepted = await replace("v2");
    expect(accepted.status).toBe(201);
    expect(await f.get()).toEqual({ status: 200, body: "v2" });
    await f.run.orchestrator!.stopContainer(f.current(), Date.now());
    await f.run.store.init(Date.now());
    expect(f.current()).toMatchObject({ app: "shop", readiness: "http-200" });
    f.engine.responseStatus = () => 302;
    expect((await f.get()).status).toBe(502);
    expect(f.current().runtimeStatus).toBe("stopped");
  }, 15_000);

  it("restores an old running listener without accepting a failing data push", async () => {
    const f = await paidFixture();
    const snapshot = structuredClone(f.record);
    Reflect.deleteProperty(snapshot, "readiness");
    Reflect.deleteProperty(snapshot, "revision");
    Reflect.deleteProperty(snapshot, "healthPath");
    await writeFile(join(f.dir, "registry.json"), JSON.stringify({ version: 0, deployments: [snapshot] }));
    await f.run.store.init(Date.now());
    f.engine.responseStatus = (_spec, _path, marker) => marker === "original-data" ? 401 : 500;
    const incoming = await mkdtemp(join(tmpdir(), "op-legacy-data-"));
    await writeFile(join(incoming, "marker.txt"), "invalid-data");
    const response = await fetch(`${f.base}/api/apps/shop/data`, { method: "PUT", headers: { authorization: `Bearer ${f.key}` }, body: await tarballBuffer(incoming) as unknown as BodyInit });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ rolledBack: true, recoveryRequired: false });
    expect(await readFile(join(f.volume, "marker.txt"), "utf8")).toBe("original-data");
    expect(await httpGetHost(f.port, f.record.slug + ".test.sh")).toEqual({ status: 401, body: "original-data" });
  });

  it("leaves a sleeping volume intact when no restart could validate the replacement", async () => {
    const f = await paidFixture();
    await f.run.orchestrator!.stopContainer(f.record, Date.now());
    const incoming = await mkdtemp(join(tmpdir(), "op-sleep-data-"));
    await writeFile(join(incoming, "marker.txt"), "unchecked-data");
    const response = await fetch(`${f.base}/api/apps/shop/data`, { method: "PUT", headers: { authorization: `Bearer ${f.key}` }, body: await tarballBuffer(incoming) as unknown as BodyInit });
    expect(response.status).toBe(409);
    expect(f.run.store.get(f.record.id)?.runtimeStatus).toBe("stopped");
    expect(await readFile(join(f.volume, "marker.txt"), "utf8")).toBe("original-data");
    const list = await fetch(`${f.base}/api/apps/shop/data?list=1`, { headers: { authorization: `Bearer ${f.key}` } });
    expect(list.status).toBe(200);
    expect(f.run.store.get(f.record.id)?.runtimeStatus).toBe("stopped");
  });
});

describe("operator disk reserve", () => {
  it("uses bytes and rejects malformed operator thresholds", () => {
    expect(configFromEnv({}).minFreeBytes).toBe(0);
    expect(configFromEnv({ OPENPOUCH_RUN_MIN_FREE_BYTES: "1073741824" }).minFreeBytes).toBe(1073741824);
    for (const raw of ["", " ", "01", "-1", "1.5", "1e9", "8GB", "9007199254740992"]) {
      expect(() => configFromEnv({ OPENPOUCH_RUN_MIN_FREE_BYTES: raw })).toThrow(/minFreeBytes/);
    }
    expect(configFromEnv({ OPENPOUCH_RUN_MIN_FREE_BYTES: "0" }).minFreeBytes).toBe(0);
  });

  it("holds the reserve plus workspace, and never reveals machine data or consumes quota on refusal", async () => {
    const bytes = 4096n + 2n * 1048576n;
    let available = bytes - 1n;
    const { base, run } = await start({ availableBytes: async () => available },
      { minFreeBytes: 4096, maxUnpackedBytes: 1048576, ratePerHour: 1, ratePerDay: 1 });
    const check = async () => (await fetch(base + "/api/availability")).json();
    expect(await check()).toEqual({ ok: true, version: 1, scope: "new", anonymous: true, static: "full",
      build: "disabled", dynamic: "disabled", supportsExactUpdate: true });
    const upload = await staticTarball("first");
    const denied = await deployApp(base, upload);
    expect(denied.status).toBe(503);
    expect(await denied.text()).toMatch(/capacity/i);
    expect(run.store.list()).toHaveLength(0);
    available = bytes;
    expect(await check()).toMatchObject({ static: "open" });
    expect((await deployApp(base, upload)).status).toBe(201);
    expect(run.store.list()).toHaveLength(1);
  });

  it("fails closed on a failed space check without disabling reads or mixing it up with slot pressure", async () => {
    const { base, run } = await start({ engine: makeFake(), router: new NullRouter(),
      availableBytes: async () => { throw new Error("never expose this local detail"); } },
      { minFreeBytes: 1, dynamicEnabled: true });
    const result = await (await fetch(base + "/api/availability")).json();
    expect(result).toMatchObject({ static: "unavailable", build: "unavailable", dynamic: "unavailable" });
    const refused = await deployApp(base, await dynamicTarball("v1"));
    expect(refused.status).toBe(503);
    expect(await refused.text()).not.toContain("local detail");
    expect(run.store.list()).toHaveLength(0);
    expect((await fetch(base + "/healthz")).status).toBe(200);
  });

  it("rechecks before extraction if free space falls during upload", async () => {
    let calls = 0;
    const { base, dir, run } = await start({ availableBytes: async () => ++calls === 1 ? 2n ** 40n : 0n }, { minFreeBytes: 1 });
    const r = await deployApp(base, await staticTarball("v1"));
    expect(r.status).toBe(503);
    expect(calls).toBe(2);
    expect(run.store.list()).toHaveLength(0);
    expect(await readdir(join(dir, "staging"))).toEqual([]);
  });

  it("leaves a running app and its volume untouched during pressure, including an exact revision", async () => {
    const f = await paidFixture();
    f.run.config.minFreeBytes = Number.MAX_SAFE_INTEGER;
    const headers = { authorization: `Bearer ${f.key}` };
    const before = f.record.revision;
    expect((await fetch(f.base + "/api/apps/shop/data", { method: "PUT", headers, body: "bad" })).status).toBe(503);
    expect((await updateOnly(f.base, f.record.slug, await dynamicTarball("v2"), f.key, "shop")).status).toBe(503);
    expect(f.run.store.get(f.record.slug)?.revision).toBe(before);
    expect(await readFile(join(f.volume, "marker.txt"), "utf8")).toBe("original-data");
    expect(f.run.orchestrator!.isMaintenance(f.record.slug)).toBe(false);
    expect((await fetch(f.base + "/api/deployments", { headers })).status).toBe(200);
    expect((await fetch(f.base + "/api/apps/shop/data?list=1", { headers })).status).toBe(200);
    expect((await fetch(f.base + "/api/apps/shop/data", { headers })).status).toBe(200);
    expect((await fetch(f.base + "/api/availability").then(r => r.json()))).toMatchObject({ static: "full", build: "full", dynamic: "full" });
  });
});

describe("code revision guard", () => {
  it("refuses a stale or unreviewed archive even after another account client has completed", async () => {
    const mailer = new CapturingMailer();
    const { base, run } = await start({ mailer });
    const key = await signupKey(base, mailer);
    const first = await deployApp(base, await staticTarball("one"), { key });
    const a = await first.json() as { slug: string; revision: string };
    const read = async () => (await (await fetch(base+"/api/deployments", { headers: { authorization: "Bearer "+key } })).json() as
      { deployments: Array<{ revision: string }> }).deployments[0]!.revision;
    const raw = async (version: string, revision?: string) => fetch(base+"/api/deployments/"+a.slug+"/update", {
      method: "POST", headers: { authorization: "Bearer "+key, "x-openpouch-app": "shared",
        ...(revision === undefined ? {} : { "x-openpouch-base-revision": revision }) },
      body: await staticTarball(version) as unknown as BodyInit });
    expect((await raw("wrong")).status).toBe(400);
    expect(a.revision).toMatch(/^[a-f0-9]{32}$/);
    expect(await read()).toBe(a.revision);
    for (const bad of ["a", "Z".repeat(32), a.revision+","+a.revision]) {
      expect((await raw("wrong", bad)).status).toBe(400);
    }
    const accepted = await raw("two", a.revision);
    expect(accepted.status).toBe(201);
    const b = await accepted.json() as { revision: string };
    expect(b.revision).toMatch(/^[a-f0-9]{32}$/);
    expect(b.revision).not.toBe(a.revision);
    expect(await read()).toBe(b.revision);
    const events = run.store.get(a.slug)!.events.length;
    const stale = await raw("stale", a.revision);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ ok: false, code: "revision_conflict" });
    expect(run.store.get(a.slug)!.events.length).toBe(events);
    expect(await read()).toBe(b.revision);
    expect(await readFile(join(run.store.publicSiteDir(a.slug), "index.html"), "utf8")).toContain("two");
    const named = await deployApp(base, await staticTarball("three"), {key, app: "shared"});
    expect(named.status).toBe(201);
    const current = await read();
    expect(current).not.toBe(b.revision);
    expect((await raw("stale", b.revision)).status).toBe(409);
    await run.store.init(Date.now());
    expect(await read()).toBe(current);
    expect(await readFile(join(run.store.publicSiteDir(a.slug), "index.html"), "utf8")).toContain("three");
  });

  it("does not interpret a revision guard on a general deployment as permission to create", async () => {
    const mailer = new CapturingMailer();
    const { base, run } = await start({ mailer });
    const key = await signupKey(base, mailer);
    const result = await fetch(base+"/api/deployments", { method:"POST", headers: {
      authorization:"Bearer "+key, "x-openpouch-app":"studio", "x-openpouch-base-revision":"a".repeat(32),
    }, body: await staticTarball("should-not-exist") as unknown as BodyInit });
    expect(result.status).toBe(400);
    expect(run.store.list()).toHaveLength(0);
  });
});

describe("recovery after a refused connection", () => {
  async function example() {
    const engine = makeFake(), cfg = configFromEnv({});
    const counters = new Counters({ dataDir: await mkdtemp(join(tmpdir(), "op-wake-")) });
    const f = await start({ engine, counters, router: new NullRouter() },
      { dynamicEnabled: true, dynamic: { ...cfg.dynamic, portMin: 24352, portMax: 24353, healthTimeoutMs: 200 } });
    const response = await deployApp(f.base, await dynamicTarball("same-server"));
    expect(response.status).toBe(201);
    const { slug } = await response.json() as { slug: string };
    const record = f.run.store.get(slug)!;
    const host = slug + ".test.sh";
    const seen: string[] = [];
    engine.responseStatus = (_spec, path) => { seen.push(path); return 200; };
    const state = vi.spyOn(engine, "state");
    return { ...f, engine, state, host, seen, record, counters };
  }

  it("never replays a refused POST and wakes the same stopped server on fresh traffic", async () => {
    const f = await example();
    const { slug, containerId, revision, hostPort } = f.record;
    expect((await httpGetHost(f.port, f.host)).body).toBe("same-server");
    expect(f.state).not.toHaveBeenCalled();
    await f.engine.stop(containerId!);
    expect(f.record.runtimeStatus).toBe("running"); // unexpected exit, registry still warm
    const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: f.port, path: "/move", method: "POST",
        headers: { host: f.host } }, (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => { body += String(chunk); });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on("error", reject);
      req.end("one move");
    });
    expect(result.status).toBe(502);
    expect(result.body).not.toMatch(/ECONNREFUSED|127\.0\.0\.1|one move/);
    expect(f.state).not.toHaveBeenCalled();
    expect(f.engine.calls.filter(v => v.startsWith("start:"))).toHaveLength(1);
    const next = await Promise.all(Array.from({ length: 5 }, () => httpGetHost(f.port, f.host)));
    expect(next.map((v) => v.status)).toEqual([200, 200, 200, 200, 200]);
    expect(next.every((v) => v.body === "same-server")).toBe(true);
    expect(f.seen).not.toContain("/move");
    expect(f.state).toHaveBeenCalledTimes(1);
    expect(f.engine.calls.filter(v => v.startsWith("start:"))).toHaveLength(2);
    expect(f.run.store.get(slug)).toMatchObject({ containerId, revision, hostPort, runtimeStatus: "running" });
    expect(total(f.counters, "runtimeExit", "stopped")).toBe(1);
    expect(total(f.counters, "runtimeExit", "recovered")).toBe(1);
    expect(total(f.counters, "wakes")).toBe(0);
  });

  it("uses a failed WebSocket handshake as a hint without resending the handshake", async () => {
    const f = await example();
    await f.engine.stop(f.record.containerId!);
    // Let the idle socket from the initial health probe leave the HTTP pool.
    await new Promise(resolve => setImmediate(resolve));
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: f.port, path: "/room",
        headers: { host: f.host, Connection: "Upgrade", Upgrade: "websocket" } });
      req.on("response", () => reject(new Error("unexpected handshake response")));
      req.on("upgrade", (_res, sock) => { sock.destroy(); reject(new Error("unexpected upgrade")); });
      req.on("error", () => resolve());
      req.end();
    });
    expect(f.state).not.toHaveBeenCalled();
    expect((await httpGetHost(f.port, f.host)).body).toBe("same-server");
    expect(f.state).toHaveBeenCalledTimes(1);
    expect(f.seen).not.toContain("/room");
  });

  it("passes through a real application error without waking or restarting its server", async () => {
    const f = await example();
    f.engine.responseStatus = () => 502;
    expect((await httpGetHost(f.port, f.host)).status).toBe(502);
    f.engine.responseStatus = () => 200;
    expect((await httpGetHost(f.port, f.host)).body).toBe("same-server");
    expect(f.state).not.toHaveBeenCalled();
  });
});


function total(counters: Counters, field: string, reason?: string): number {
  return Object.values(counters.snapshot()).reduce((sum, day) => {
    const bucket = day[field];
    if (reason === undefined) return sum + (typeof bucket === "number" ? bucket : 0);
    return sum + (typeof bucket === "object" ? bucket[reason] ?? 0 : 0);
  }, 0);
}

describe("terminal admission refusals", () => {
  it.each(["global", "dynamic", "ports", "pinned"])("checks %s capacity before reserving another slug", async (reason) => {
    const cfg = configFromEnv({}), engine = makeFake(), mailer = new CapturingMailer();
    const counters = new Counters({ dataDir: await mkdtemp(join(tmpdir(), "op-full-")) });
    const f = await start({ engine, counters, router: new NullRouter(), mailer },
      { dynamicEnabled: true, maxDeployments: reason === "global" ? 1 : 2, maxDynamicDeployments: reason === "dynamic" ? 1 : 2,
        dynamic: { ...cfg.dynamic, portMin: 24352, portMax: reason === "ports" ? 24352 : 24353, maxRunningDynamic: 1 } });
    const key = await signupKey(f.base, mailer);
    const tar = await dynamicTarball("keep-backend");
    const first = await deployApp(f.base, tar, { key, app: "studio" });
    expect(first.status).toBe(201);
    const { slug } = await first.json() as { slug: string };
    if (reason === "pinned") await f.run.store.update(slug, { alwaysOn: true });
    const availability = await (await fetch(f.base + "/api/availability")).json();
    expect(availability).toMatchObject({ dynamic: "full", static: reason === "global" ? "full" : "open" });
    expect(total(counters, "admissionRefused", reason)).toBe(0);
    const refusal = await deployApp(f.base, tar);
    expect(refusal.status).toBe(503);
    expect(await refusal.json()).toMatchObject({ fix: expect.stringMatching(/Keep/) });
    expect(f.run.store.list()).toHaveLength(1);
    expect(total(counters, "deploys", "dynamic")).toBe(1);
    expect(total(counters, "publishedFirst", "dynamic")).toBe(1);
    expect(total(counters, "rejectedFirst", "dynamic")).toBe(0);
    expect(total(counters, "admissionRefused", reason)).toBe(1);
    expect(engine.createSpecs).toHaveLength(1);
    expect(await readdir(join(f.dir, "staging"))).toEqual([]);
    expect((await httpGetHost(f.port, slug + ".test.sh")).body).toBe("keep-backend");
    if (reason !== "pinned") {
      const update = await updateOnly(f.base, slug, await dynamicTarball("updated"), key, "studio");
      expect(update.status).toBe(201);
      expect((await httpGetHost(f.port, slug + ".test.sh")).body).toBe("updated");
      expect(total(counters, "admissionRefused", reason)).toBe(1);
    }
    await counters.flush();
  });

  it("lets a protected app reuse its own last port and running place on an exact update", async () => {
    const f = await paidFixture({}, true);
    await f.run.store.update(f.record.id, { alwaysOn: true });
    const { slug, revision, hostPort } = f.record;
    expect(await (await fetch(f.base + "/api/availability")).json()).toMatchObject({ dynamic: "full" });
    const res = await updateOnly(f.base, slug, await dynamicTarball("v2"), f.key, "shop");
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ updated: true, slug });
    const record = f.run.store.get(slug)!;
    expect(record.revision).not.toBe(revision);
    expect(record).toMatchObject({ alwaysOn: true, runtimeStatus: "running", hostPort });
    expect((await httpGetHost(f.port, slug + ".test.sh")).body).toBe("original-data");
  });

  it("counts data writes once, independently of deployments, checks and account reads", async () => {
    const counters = new Counters({ dataDir: await mkdtemp(join(tmpdir(), "op-full-")) });
    let calls = 0;
    const f = await paidFixture({ counters, availableBytes: async () => {
      if (++calls === 1) throw new Error("missing reading");
      return calls === 3 ? 2n ** 40n : 0n;
    } });
    f.run.config.minFreeBytes = 1;
    const { revision, containerId } = f.record;
    const headers = { authorization: `Bearer ${f.key}` };
    for (let i = 0; i < 3; i++) {
      const denied = await fetch(f.base + "/api/apps/shop/data", { method: "PUT", headers, body: "test" });
      expect(denied.status).toBe(503);
      expect(await denied.text()).not.toContain("missing reading");
    }
    expect(calls).toBe(4);
    expect((await fetch(f.base + "/api/deployments", { headers })).status).toBe(200);
    expect((await fetch(f.base + "/api/availability")).status).toBe(200);
    expect(total(counters, "admissionRefused", "dataStorageUnknown")).toBe(1);
    expect(total(counters, "admissionRefused", "dataStorage")).toBe(2);
    expect(total(counters, "admissionRefused", "deployStorage")).toBe(0);
    expect(total(counters, "data", "push")).toBe(0);
    expect(f.run.store.get(f.record.id)).toMatchObject({ revision, containerId, runtimeStatus: "running" });
    expect(await readFile(join(f.volume, "marker.txt"), "utf8")).toBe("original-data");
    expect(f.engine.calls.some(s => s.startsWith("stop:"))).toBe(false);
    await counters.flush();
  });

  it("separates unavailable storage readings, enforced limits and read-only checks", async () => {
    let calls = 0;
    const counters = new Counters({ dataDir: await mkdtemp(join(tmpdir(), "op-pressure-")) });
    const f = await start({ counters, availableBytes: async () => {
      calls++;
      if (calls < 3) throw new Error("unavailable");
      return calls === 4 ? 2n ** 40n : 0n;
    } }, { minFreeBytes: 1 });
    const tar = await staticTarball("unchanged");
    expect((await fetch(f.base + "/api/availability")).status).toBe(200);
    expect((await deployApp(f.base, tar)).status).toBe(503);
    expect((await deployApp(f.base, tar)).status).toBe(503);
    expect((await deployApp(f.base, tar)).status).toBe(503);
    expect(total(counters, "admissionRefused", "deployStorageUnknown")).toBe(1);
    expect(total(counters, "admissionRefused", "deployStorage")).toBe(2);
    expect(total(counters, "deploys", "static")).toBe(0);
    expect(calls).toBe(5);
    expect(f.run.store.list()).toHaveLength(0);
    await counters.flush();
  });
});
