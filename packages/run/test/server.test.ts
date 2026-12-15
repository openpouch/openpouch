import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BuildScriptSpec, ContainerEngine, CreateSpec } from "../src/engine.js";
import { NullRouter } from "../src/router.js";
import { configFromEnv, createRunServer, type RunConfig } from "../src/server.js";

function tarballBuffer(dir: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const tar = spawn("tar", ["-czf", "-", "-C", dir, "."], { stdio: ["ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    tar.stdout.on("data", (c: Buffer) => chunks.push(c));
    tar.on("error", reject);
    tar.on("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`tar ${code}`))));
  });
}

const servers: { close: () => void }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

async function start(overrides: Partial<RunConfig>) {
  const dir = await mkdtemp(join(tmpdir(), "oprun-srv-"));
  const config: RunConfig = { ...configFromEnv({}), dataDir: dir, baseDomain: "test.sh", publicBase: "http://localhost", ...overrides };
  const { server, store } = await createRunServer(config);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  const port = (server.address() as AddressInfo).port;
  return { base: `http://127.0.0.1:${port}`, store, dir };
}

async function deploy(base: string, tarball: Buffer): Promise<number> {
  const res = await fetch(`${base}/api/deployments`, {
    method: "POST",
    headers: { "content-type": "application/gzip" },
    body: tarball as unknown as BodyInit,
  });
  return res.status;
}

async function makeTarball(): Promise<Buffer> {
  const src = await mkdtemp(join(tmpdir(), "oprun-site-"));
  await writeFile(join(src, "index.html"), "<h1>x</h1>");
  return tarballBuffer(src);
}

async function makeDynamicTarball(): Promise<Buffer> {
  const src = await mkdtemp(join(tmpdir(), "oprun-app-"));
  await writeFile(join(src, "package.json"), JSON.stringify({ name: "joey-app", scripts: { start: "node server.js" } }));
  await writeFile(join(src, "server.js"), "require('http').createServer((_q,s)=>s.end('hi')).listen(process.env.PORT)");
  return tarballBuffer(src);
}

/** An unbuilt static SPA: build script + a dev index.html referencing source, no server. */
async function makeUnbuiltSpaTarball(): Promise<Buffer> {
  const src = await mkdtemp(join(tmpdir(), "oprun-spa-"));
  await writeFile(join(src, "package.json"), JSON.stringify({ name: "spa-app", scripts: { build: "vite build" } }));
  await writeFile(join(src, "index.html"), '<!doctype html><script type="module" src="/src/main.jsx"></script>');
  return tarballBuffer(src);
}

async function deployFull(base: string, tarball: Buffer): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${base}/api/deployments`, {
    method: "POST",
    headers: { "content-type": "application/gzip" },
    body: tarball as unknown as BodyInit,
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

function httpGetHost(port: number, path: string, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET", headers: { host } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += String(c)));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** A ContainerEngine whose "containers" are real local HTTP servers, so the
 *  Host-routing + reverse-proxy + scale-to-zero path can be exercised end-to-end. */
class LiveContainerFake implements ContainerEngine {
  private readonly entries = new Map<string, { server: Server; port: number; listening: boolean }>();
  private seq = 0;
  async build(): Promise<{ ok: boolean; logs: string }> {
    return { ok: true, logs: "" };
  }
  async buildApp(spec: BuildScriptSpec): Promise<{ ok: boolean; logs: string }> {
    // Emulate `npm run build`: produce dist/index.html in the bind-mounted site dir.
    await mkdir(join(spec.siteDir, "dist"), { recursive: true });
    await writeFile(join(spec.siteDir, "dist", "index.html"), "<h1>built by fake</h1>");
    return { ok: true, logs: "fake build" };
  }
  async create(spec: CreateSpec): Promise<string> {
    const id = `live-${spec.slug}-${++this.seq}`;
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`hello from ${spec.slug}`);
    });
    // Minimal WebSocket-ish upgrade endpoint: complete the 101 handshake, then echo.
    server.on("upgrade", (_req, socket) => {
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
      socket.on("data", (d: Buffer) => socket.write(`echo:${d.toString()}`));
    });
    this.entries.set(id, { server, port: spec.hostPort, listening: false });
    return id;
  }
  async start(id: string): Promise<void> {
    const e = this.entries.get(id);
    if (!e || e.listening) return;
    await new Promise<void>((r) => e.server.listen(e.port, "127.0.0.1", r));
    e.listening = true;
  }
  async stop(id: string): Promise<void> {
    const e = this.entries.get(id);
    if (!e || !e.listening) return;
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
  closeAll(): void {
    for (const e of this.entries.values()) if (e.listening) e.server.close();
  }
}

async function startDynamic(engine: ContainerEngine, overrides?: Partial<RunConfig>) {
  const dir = await mkdtemp(join(tmpdir(), "oprun-dyn-"));
  const baseCfg = configFromEnv({});
  const config: RunConfig = {
    ...baseCfg,
    dataDir: dir,
    baseDomain: "test.sh",
    publicBase: "http://localhost",
    dynamicEnabled: true,
    dynamic: { ...baseCfg.dynamic, portMin: 24100, portMax: 24199 },
    ...overrides,
  };
  const run = await createRunServer(config, { engine, router: new NullRouter() });
  await new Promise<void>((r) => run.server.listen(0, "127.0.0.1", r));
  servers.push(run.server);
  const port = (run.server.address() as AddressInfo).port;
  return { base: `http://127.0.0.1:${port}`, port, run, dir };
}

describe("run-d hardening", () => {
  it("enforces the global deployment cap with 503", async () => {
    const { base } = await start({ maxDeployments: 2, ratePerHour: 100, ratePerDay: 100 });
    const tb = await makeTarball();
    expect(await deploy(base, tb)).toBe(201);
    expect(await deploy(base, tb)).toBe(201);
    expect(await deploy(base, tb)).toBe(503); // at capacity
  });

  it("event log says accepted at create and live only once servable (Codex OP-002, 2026-07-13)", async () => {
    const { base, store } = await start({});
    const tb = await makeTarball();
    expect(await deploy(base, tb)).toBe(201);
    const events = store.list()[0]!.events.map((e) => e.message);
    const accepted = events.indexOf("status: accepted");
    const live = events.indexOf("status: live");
    expect(accepted).toBeGreaterThanOrEqual(0);
    expect(live).toBeGreaterThan(accepted); // never "live" before the work above succeeded
  });

  it("rate-limits per IP with 429", async () => {
    const { base } = await start({ ratePerHour: 2, maxDeployments: 100, ratePerDay: 100 });
    const tb = await makeTarball();
    expect(await deploy(base, tb)).toBe(201);
    expect(await deploy(base, tb)).toBe(201);
    expect(await deploy(base, tb)).toBe(429); // over the hourly limit
  });

  it("accepts abuse reports and appends them to reports.jsonl", async () => {
    const { base, dir } = await start({});
    const res = await fetch(`${base}/api/report`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: "phishy-abc123", reason: "phishing" }),
    });
    expect(res.status).toBe(200);
    const log = await readFile(join(dir, "reports.jsonl"), "utf8");
    expect(log).toContain("phishy-abc123");
    expect(log).toContain("phishing");
    expect((await stat(join(dir, "reports.jsonl"))).mode & 0o777).toBe(0o600);
  });

  it("does not acknowledge or follow an unsafe abuse report destination", async () => {
    const { base, dir } = await start({});
    const target = join(dir, "protected-fixture");
    await writeFile(target, "unchanged");
    await symlink(target, join(dir, "reports.jsonl"));
    const response = await fetch(`${base}/api/report`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: "fixture-abc123", reason: "fixture" }),
    });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain(target);
    expect(await readFile(target, "utf8")).toBe("unchanged");
  });

  it("force-takedown is token-gated and removes even a claimed deployment", async () => {
    const { base, store } = await start({ adminToken: "s3cret" });
    const rec = await store.create({ hint: "x", bytes: 1, fileCount: 1, now: Date.now() });
    await store.claim(rec.id, rec.claimToken, Date.now()); // claimed → normally needs mgmt token

    const noToken = await fetch(`${base}/api/admin/takedown`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: rec.slug }),
    });
    expect(noToken.status).toBe(403);

    const withToken = await fetch(`${base}/api/admin/takedown`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-token": "s3cret" },
      body: JSON.stringify({ slug: rec.slug }),
    });
    expect(withToken.status).toBe(200);
    expect(store.get(rec.id)).toBeUndefined();
  });
});

describe("run-d dynamic lane (M2)", () => {
  it("builds a dynamic upload, routes its host to the container, and proxies through", async () => {
    const fake = new LiveContainerFake();
    servers.push({ close: () => fake.closeAll() });
    const { base, port } = await startDynamic(fake);

    const { status, json } = await deployFull(base, await makeDynamicTarball());
    expect(status).toBe(201);
    expect(json.kind).toBe("dynamic");
    const slug = json.slug as string;

    const proxied = await httpGetHost(port, "/", `${slug}.test.sh`);
    expect(proxied.status).toBe(200);
    expect(proxied.body).toBe(`hello from ${slug}`);
  });

  it("proxies a WebSocket upgrade to the dynamic container (M2 WS support)", async () => {
    const fake = new LiveContainerFake();
    servers.push({ close: () => fake.closeAll() });
    const { port, run } = await startDynamic(fake);
    const inbound = vi.spyOn(run.orchestrator!, "noteUpgradeActivity");
    const { json } = await deployFull(`http://127.0.0.1:${port}`, await makeDynamicTarball());
    const slug = json.slug as string;

    const echoed = await new Promise<string>((resolve, reject) => {
      const req = httpRequest({
        host: "127.0.0.1",
        port,
        path: "/ws",
        headers: { Host: `${slug}.test.sh`, Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Key": "x" },
      });
      req.on("upgrade", (_res, socket) => {
        socket.once("data", (d: Buffer) => {
          socket.destroy();
          resolve(d.toString());
        });
        socket.write("ping");
      });
      req.on("error", reject);
      req.end();
    });
    expect(echoed).toBe("echo:ping"); // round-tripped through run-d → container and back
    const rec = run.store.get(slug)!;
    expect(inbound).toHaveBeenCalledTimes(1); // does not count the server echo
    expect(inbound).toHaveBeenCalledWith(slug, rec.containerId, rec.hostPort, expect.any(Number));
    inbound.mockRestore();
  });

  it("closes a WebSocket upgrade to a non-dynamic host", async () => {
    const fake = new LiveContainerFake();
    servers.push({ close: () => fake.closeAll() });
    const { port } = await startDynamic(fake);
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest({
        host: "127.0.0.1",
        port,
        path: "/",
        headers: { Host: "openpouch.test.sh", Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Key": "x" },
      });
      req.on("upgrade", () => reject(new Error("apex host must not upgrade")));
      req.on("error", () => resolve()); // socket destroyed → client aborts
      req.on("close", () => resolve());
      req.end();
    });
  });

  it("idle-stops then wakes the container on the next request (scale-to-zero)", async () => {
    const fake = new LiveContainerFake();
    servers.push({ close: () => fake.closeAll() });
    const { base, port, run } = await startDynamic(fake);

    const { json } = await deployFull(base, await makeDynamicTarball());
    const slug = json.slug as string;

    const stopped = await run.orchestrator!.idleSweep(Date.now() + 16 * 60_000);
    expect(stopped).toContain(slug);
    expect(run.store.get(slug)?.runtimeStatus).toBe("stopped");

    const woken = await httpGetHost(port, "/", `${slug}.test.sh`);
    expect(woken.status).toBe(200);
    expect(woken.body).toBe(`hello from ${slug}`);
    expect(run.store.get(slug)?.runtimeStatus).toBe("running");
  });

  it("serves a static upload as static even with the dynamic lane enabled", async () => {
    const fake = new LiveContainerFake();
    servers.push({ close: () => fake.closeAll() });
    const { base } = await startDynamic(fake);
    const { status, json } = await deployFull(base, await makeTarball());
    expect(status).toBe(201);
    expect(json.kind).toBe("static");
  });

  it("builds an unbuilt static SPA server-side and serves the build output (L9)", async () => {
    const fake = new LiveContainerFake();
    servers.push({ close: () => fake.closeAll() });
    const { base, run } = await startDynamic(fake);
    const { status, json } = await deployFull(base, await makeUnbuiltSpaTarball());
    expect(status).toBe(201);
    expect(json.kind).toBe("static"); // served as files, not a long-lived container
    // the build output was promoted to the served root (source gone, dist/ flattened)
    const siteDir = run.store.siteDir(json.slug as string);
    expect(await readFile(join(siteDir, "index.html"), "utf8")).toContain("built by fake");
    await expect(stat(join(siteDir, "dist"))).rejects.toThrow(); // dist/ promoted away
    // …and the build is visible in the logs (self-repair depth + L9 marker)
    const logs = (await (await fetch(`${base}/api/deployments/${json.id}/logs`)).json()) as { logs: Array<{ message: string }> };
    expect(logs.logs.some((l) => l.message.includes("serving dist/"))).toBe(true);
  });

  it("with the dynamic lane OFF, server source is refused instead of published", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oprun-m1-"));
    const config: RunConfig = { ...configFromEnv({}), dataDir: dir, baseDomain: "test.sh", publicBase: "http://localhost" };
    const run = await createRunServer(config); // dynamicEnabled defaults off → no orchestrator
    expect(run.orchestrator).toBeUndefined();
    await new Promise<void>((r) => run.server.listen(0, "127.0.0.1", r));
    servers.push(run.server);
    const base = `http://127.0.0.1:${(run.server.address() as AddressInfo).port}`;

    const { status, json } = await deployFull(base, await makeDynamicTarball());
    expect(status).toBe(503);
    expect(json.error).toContain("disabled");
    expect(run.store.list()).toEqual([]);
    expect(await readdir(run.store.publicDir)).toEqual([]);
  });
});

/** A dynamic engine that deploys fine but refuses to wake from idle — exercises
 *  the server's white-label 502 on an ensureRunning failure (D24 / D7). */
class WakeFailFake extends LiveContainerFake {
  failWake = false;
  override async start(id: string): Promise<void> {
    if (this.failWake) throw new Error("ENOSPC: no space left on /var/lib/openpouch/containers");
    return super.start(id);
  }
}

// D24 / PRD R11: surfaces an END CUSTOMER reaches at <slug>.<baseDomain> must be
// neutral / white-label — no openpouch/agent branding, no internal error detail.
// The apex host (the developer/USER surface) keeps its full "built for agents"
// branding. The deployed app itself is reverse-proxied and untouched.
describe("run-d white-label end-customer surfaces (D24/R11)", () => {
  it("keeps the apex host landing fully branded — a USER surface, not white-label", async () => {
    const { base } = await start({});
    const port = Number(new URL(base).port);
    const res = await httpGetHost(port, "/", "test.sh");
    expect(res.status).toBe(200);
    expect(res.body).toMatch(/openpouch|We never ask/i); // built-for-agents branding is correct here
  });

  it("introduces a read-only check before a new public preview and separates revisions", async () => {
    const { base } = await start({ dynamicEnabled: false });
    const port = Number(new URL(base).port);
    const res = await httpGetHost(port, "/", "test.sh");
    expect(res.status).toBe(200);
    expect(res.body).toContain("public preview");
    expect(res.body).toContain("without an account");
    expect(res.body).toContain("72 hours");
    expect(res.body).toContain("Node.js is disabled");
    expect(res.body).toContain('href="/api/availability"');
    expect(res.body).toContain("openpouch availability --json");
    expect(res.body).toContain("HARNESSES.md#use-the-050-release");
    expect(res.body).not.toContain("npx openpouch availability");
    expect(res.body).toContain("openpouch list --json");
    expect(res.body).toContain("--update-only");
    expect(res.body).not.toMatch(/deploy any|npx openpouch deploy|<script|<form|token=|guaranteed/i);
  });

  it("does not offer anonymous access on a gated instance or promise a dynamic slot", async () => {
    const accounts = { ...configFromEnv({}).accounts, requireKey: true };
    const fake = new LiveContainerFake();
    servers.push({ close: () => fake.closeAll() });
    const { base, port } = await startDynamic(fake, { accounts, maxDynamicDeployments: 0 });
    const res = await httpGetHost(port, "/", "test.sh");
    expect(res.status).toBe(200);
    expect(res.body).toContain("An account key is required");
    expect(res.body).not.toMatch(/without an account|no account|72 hours|Node\.js is disabled/i);
    expect(res.body).toContain("only if the relevant lane is open");
    expect((await (await fetch(base + "/api/availability")).json()).dynamic).toBe("full");
  });

  it("serves a neutral page for an expired/unknown preview subdomain — never the branded landing", async () => {
    const { base } = await start({});
    const port = Number(new URL(base).port);
    const res = await httpGetHost(port, "/", "ghost.test.sh");
    expect(res.status).toBe(404);
    expect(res.body.toLowerCase()).toContain("no longer available");
    // the leak this fixes: a dead subdomain used to fall through to the branded landing
    expect(res.body).not.toMatch(/openpouch|🦘|we never ask|built for agents/i);
  });

  it("serves a neutral white-label 502 when a running container stops responding", async () => {
    const fake = new LiveContainerFake();
    servers.push({ close: () => fake.closeAll() });
    const { base, port } = await startDynamic(fake);
    const { json } = await deployFull(base, await makeDynamicTarball());
    const slug = json.slug as string;
    expect((await httpGetHost(port, "/", `${slug}.test.sh`)).status).toBe(200); // live…

    fake.closeAll(); // …container crashes while the record still says "running"
    const res = await httpGetHost(port, "/", `${slug}.test.sh`);
    expect(res.status).toBe(502);
    expect(res.body.toLowerCase()).toContain("unavailable");
    expect(res.body).not.toMatch(/openpouch|🦘|\bagent\b|we never ask/i);
  });

  it("serves a neutral white-label 502 with NO internal detail when a container fails to wake (D7)", async () => {
    const fake = new WakeFailFake();
    servers.push({ close: () => fake.closeAll() });
    const { base, port, run } = await startDynamic(fake);
    const { json } = await deployFull(base, await makeDynamicTarball());
    const slug = json.slug as string;

    await run.orchestrator!.idleSweep(Date.now() + 16 * 60_000); // idle-stop
    expect(run.store.get(slug)?.runtimeStatus).toBe("stopped");
    fake.failWake = true; // the next wake throws an internal-looking error

    const res = await httpGetHost(port, "/", `${slug}.test.sh`);
    expect(res.status).toBe(502);
    expect(res.body.toLowerCase()).toContain("unavailable");
    // the internal error detail must never reach the end customer
    expect(res.body).not.toMatch(/ENOSPC|\/var\/lib|openpouch|🦘/i);
  });
});

it("rejects invalid environment before publishing files and hides unexpected error details", async () => {
  const { base, store } = await start({});
  const response = await fetch(`${base}/api/deployments`, { method: "POST", body: await makeTarball() as unknown as BodyInit,
    headers: { "x-openpouch-env": Buffer.from(JSON.stringify({ PORT: "fictional-private-marker" })).toString("base64") } });
  expect(response.status).toBe(400);
  expect(await response.text()).not.toContain("fictional-private-marker");
  expect(store.list()).toEqual([]);
});


it("does not accept runtime env for a static publication or echo its value", async () => {
  const { base, store } = await start({}); const dir=await mkdtemp(join(tmpdir(), "op-static-env-")); await writeFile(join(dir,"index.html"), "fixture");
  const res=await fetch(`${base}/api/deployments`, { method:"POST", body: await tarballBuffer(dir) as unknown as BodyInit, headers:{"x-openpouch-env":Buffer.from(JSON.stringify({APP_SECRET:"fictional-private-marker"})).toString("base64")} });
  expect(res.status).toBe(400); expect(await res.text()).not.toContain("fictional-private-marker"); expect(store.list()).toHaveLength(0);
});

describe("GET /api/availability", () => {
  it("returns an uncached snapshot matching the public OpenAPI GET", async () => {
    const desc = JSON.parse(await readFile(new URL("../../../openapi.json", import.meta.url), "utf8"));
    const path = Object.keys(desc.paths)[0];
    expect(path).toBe("/api/availability");
    const ok = desc.paths[path!].get.responses["200"];
    const check = new Ajv2020().compile(ok.content["application/json"].schema);
    const { base } = await start({ maxDeployments: 1 });
    const read = async () => {
      const res = await fetch(base + path, { redirect: "error", credentials: "omit" });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^application\/json\b/);
      expect(res.headers.get("cache-control")).toBe(ok.headers["Cache-Control"].schema.const);
      const data = await res.json();
      expect(check(data)).toBe(true);
      expect(Object.keys(data).sort()).toEqual([...ok.content["application/json"].schema.required].sort());
      return data;
    };
    expect(await read()).toMatchObject({ static: "open" });
    expect(await deploy(base, await makeTarball())).toBe(201);
    expect(await read()).toMatchObject({ static: "full" });
  });

  it("reports new previews only, costs no upload allowance and discloses no deployment details", async () => {
    const { base, store } = await start({ maxDeployments: 1, ratePerHour: 1, ratePerDay: 1 });
    const read = () => fetch(base + "/api/availability");
    const result = await read();
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    const empty = { ok: true, version: 1, scope: "new", anonymous: true, static: "open",
      build: "disabled", dynamic: "disabled", supportsExactUpdate: true };
    expect(await result.json()).toEqual(empty);
    expect(await (await read()).json()).toEqual(empty);
    expect(store.list()).toHaveLength(0);
    expect(await deploy(base, await makeTarball())).toBe(201);
    expect(await (await read()).json()).toEqual({ ...empty, static: "full" });
    expect(store.list()).toHaveLength(1);
  });

  it("keeps static and build-only previews available when a server occupies the final slot", async () => {
    const fake = new LiveContainerFake();
    servers.push({ close: () => fake.closeAll() });
    const { base, run } = await startDynamic(fake, { maxDynamicDeployments: 1 });
    const read = async () => (await fetch(base + "/api/availability")).json();
    expect(await read()).toMatchObject({ dynamic: "open" });
    expect(await deploy(base, await makeDynamicTarball())).toBe(201);
    expect(await read()).toEqual({ ok: true, version: 1, scope: "new", anonymous: true,
      static: "open", build: "open", dynamic: "full", supportsExactUpdate: true });
    expect(await run.orchestrator!.idleSweep(Date.now() + 16 * 60_000)).toHaveLength(1);
    expect(await read()).toMatchObject({ dynamic: "full", static: "open" });
  });

  it("reports the key gate independently of physical capacity", async () => {
    const { base } = await start({ accounts: { ...configFromEnv({}).accounts, requireKey: true } });
    expect(await (await fetch(base + "/api/availability")).json()).toMatchObject({ anonymous: false, static: "open" });
  });

  it("keeps the endpoint off unrelated subdomains", async () => {
    const { base } = await start({});
    async function read(host: string) {
      return new Promise<number | undefined>((resolve, reject) => {
        httpRequest(base + "/api/availability", { headers: { host } }, res => {
          res.resume();
          resolve(res.statusCode);
        }).on("error", reject).end();
      });
    }
    expect(await read("test.sh")).toBe(200);
    expect(await read("api.test.sh")).toBe(200);
    expect(await read("expired.test.sh")).toBe(404);
  });
});

describe("first-party capacity read", () => {
  const instance = { baseDomain: "openpouch.sh", publicBase: "https://openpouch.sh" };
  const host = "openpouch.sh";
  const origin = "https://openpouch.dev";
  const path = "/api/availability";
  function probe(base: string, url = path, headers: Record<string, string> = { host, origin }, method = "GET") {
    return new Promise<{ status: number | undefined; body: string; cors?: string; vary?: string; cache?: string }>((resolve, reject) => {
      httpRequest(base + url, { method, headers }, res => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { body += chunk; });
        res.on("error", reject);
        res.on("end", () => {
          try {
            expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
            expect(res.headers["access-control-allow-methods"]).toBeUndefined();
            expect(res.headers["access-control-allow-headers"]).toBeUndefined();
            const cors = res.headers["access-control-allow-origin"];
            const vary = res.headers.vary;
            const cache = res.headers["cache-control"];
            resolve({ status: res.statusCode, body, ...(cors && { cors }), ...(vary && { vary }), ...(cache && { cache }) });
          } catch (e) { reject(e); }
        });
      }).on("error", reject).end();
    });
  }

  it("offers the same anonymous snapshot solely to the first-party guide", async () => {
    const { base, store } = await start(instance);
    const ordinary = await probe(base, path, { host });
    const read = await probe(base);
    expect(ordinary.cors).toBeUndefined();
    expect(read).toEqual({ ...ordinary, cors: origin, vary: "Origin", cache: "no-store", status: 200 });
    expect(ordinary.vary).toBe("Origin");
    expect(JSON.parse(read.body)).toEqual({ ok: true, version: 1, scope: "new", anonymous: true, static: "open",
      build: "disabled", dynamic: "disabled", supportsExactUpdate: true });
    expect(store.list()).toEqual([]);
  });

  it("keeps other origins, headers and methods outside the browser exception", async () => {
    const { base } = await start(instance);
    for (const other of ["null", "http://openpouch.dev", "https://www.openpouch.dev", "https://openpouch.dev.example", "https://demo.openpouch.sh"]) {
      expect((await probe(base, path, { host, origin: other })).cors).toBeUndefined();
    }
    for (const key of ["authorization", "cookie", "proxy-authorization"]) {
      const read = await probe(base, path, { host, origin, [key]: "test" });
      expect(read.cors).toBeUndefined();
      expect(read.status).toBe(200);
    }
    for (const method of ["HEAD", "OPTIONS", "POST"]) {
      expect((await probe(base, path, { host, origin }, method)).cors).toBeUndefined();
    }
  });

  it("leaves all other hosts and paths alone", async () => {
    const { base } = await start(instance);
    for (const target of ["localhost", "127.0.0.1", "api.openpouch.sh", "missing.openpouch.sh"]) {
      expect((await probe(base, path, { host: target, origin })).cors).toBeUndefined();
    }
    for (const url of ["/", "/healthz", "/api/account", "/api/deployments", "/api/availability?test=1", "/api/availability/"]) {
      expect((await probe(base, url)).cors).toBeUndefined();
    }
  });

  it("never enables the hosted exception for independent configurations", async () => {
    for (const config of [{}, { ...instance, publicBase: "https://preview.example" }, { ...instance, baseDomain: "other.example" }]) {
      const { base } = await start(config);
      expect((await probe(base)).cors).toBeUndefined();
    }
  });

  it("reports closed lanes and credential requirements without weakening either", async () => {
    const accounts = { ...configFromEnv({}).accounts, requireKey: true };
    const { base } = await start({ ...instance, accounts, maxDeployments: 0 });
    const read = await probe(base);
    expect(read.cors).toEqual(origin);
    expect(JSON.parse(read.body)).toMatchObject({ anonymous: false, static: "full", dynamic: "disabled" });
    expect((await probe(base, "/api/deployments")).status).toBe(401);
  });

  it("never consumes a deployment allowance or reserves a slot", async () => {
    const { base, store } = await start({ ...instance, maxDeployments: 1, ratePerHour: 1, ratePerDay: 1 });
    const observations = await Promise.all(Array.from({ length: 5 }, () => probe(base)));
    expect(observations.every(v => v.cors === origin && JSON.parse(v.body).static === "open")).toBe(true);
    expect(store.list()).toHaveLength(0);
    expect(await deploy(base, await makeTarball())).toBe(201);
    expect(JSON.parse((await probe(base)).body).static).toBe("full");
    expect(store.list()).toHaveLength(1);
  });
});
