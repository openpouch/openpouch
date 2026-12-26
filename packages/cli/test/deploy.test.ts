import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultPolicy, renderDeploymentMd, type ProviderAdapter } from "@openpouch/core";
import { run } from "../src/main.js";

function makeAdapter(overrides: Partial<ProviderAdapter> = {}): ProviderAdapter {
  return {
    id: "render",
    async listServices() {
      return [];
    },
    async getService(id) {
      return { id, name: "demo-app", suspended: false };
    },
    async getRecentDeploys() {
      return [
        { id: "dep-prior", status: "live" as const, commit: "0ldc0mmit0", createdAt: "2026-06-12T09:00:00Z", finishedAt: "2026-06-12T09:05:00Z" },
      ];
    },
    async getEnvVarNames() {
      return [{ name: "DATABASE_URL", present: true }];
    },
    async getLogs() {
      return [];
    },
    async triggerDeploy() {
      return { id: "dep-new", status: "building" as const, createdAt: "2026-06-12T12:00:00Z" };
    },
    async getDeploy() {
      return { id: "dep-new", status: "live" as const, commit: "deadbeef99", createdAt: "2026-06-12T12:00:00Z", finishedAt: "2026-06-12T12:01:00Z" };
    },
    ...overrides,
  };
}

async function makeInitialized(opts: { withUrl?: boolean } = {}): Promise<{ dir: string; home: string }> {
  const dir = await mkdtemp(join(tmpdir(), "openpouch-w2-"));
  const home = await mkdtemp(join(tmpdir(), "openpouch-home-"));
  await writeFile(
    join(dir, "deploy.manifest.json"),
    JSON.stringify({
      version: 0,
      project: { name: "demo-app", framework: "node" },
      env: [{ name: "DATABASE_URL", required: true }],
      environments: {
        preview: { provider: "render", serviceId: "srv-prev" },
        production: {
          provider: "render",
          serviceId: "srv-prod",
          ...(opts.withUrl === true ? { url: "https://demo-app.example.com" } : {}),
        },
      },
    }),
  );
  await writeFile(join(dir, "deploy.policy.json"), JSON.stringify(defaultPolicy()));
  return { dir, home };
}

const ctx = (dir: string, home: string, adapter: ProviderAdapter, interactive?: { isTTY: boolean; confirm: () => Promise<boolean> }) => ({
  cwd: dir,
  env: { RENDER_API_KEY: "rnd_test", OPENPOUCH_POLL_MS: "1", OPENPOUCH_DEPLOY_TIMEOUT_MS: "5000", OPENPOUCH_HOME: home },
  createAdapter: () => adapter,
  ...(interactive !== undefined ? { interactive } : {}),
});

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("ok", { status: 200 })));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resume target", () => {
  it.each(["preview", "staging", "production"] as const)("runs the generated verify and logs on %s with production configured", async environment => {
    const { dir, home } = await makeInitialized();
    const envs = ["preview", "staging", "production"].map(name => [name, {
      provider: "render", serviceId: "srv-" + name, url: "https://" + name + ".example.org",
    }]);
    await writeFile(join(dir, "deploy.manifest.json"), JSON.stringify({
      version: 0, project: { name: "test" }, environments: Object.fromEntries(envs),
    }));
    const target = "https://" + environment + ".example.org";
    const text = renderDeploymentMd({ version: 0, deployments: [{
      environment, id: "deploy", provider: "render", status: "live", url: target, healthPath: "/score",
      deployedAt: "2026-12-25T10:00:00Z",
    }] });
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      urls.push(new URL(input instanceof Request ? input.url : input).href);
      return new Response("ok", { status: 200 });
    });
    const services: string[] = [];
    const context = ctx(dir, home, makeAdapter({ async getLogs(id) { services.push(id); return []; } }));
    const commands = Array.from(text.matchAll(/openpouch ((?:verify|logs) [^`]+)`/g), m => m[1]!);
    expect(commands).toHaveLength(4);
    for (const command of commands) {
      const result = await run(command.split(" "), context);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.output).environment).toBe(environment);
    }
    expect(services).toEqual(["srv-" + environment, "srv-" + environment]);
    expect(urls).toEqual([target + "/", target + "/score", target + "/", target + "/score"]);
  });
});

describe("preview deploys (autonomous per default policy)", () => {
  it("deploys, polls to live, writes evidence with rollback anchor", async () => {
    const { dir, home } = await makeInitialized();
    const result = await run(["preview", "--json"], ctx(dir, home, makeAdapter()));
    expect(result.exitCode).toBe(0);
    const json = JSON.parse(result.output) as { deployment: Record<string, unknown> };
    expect(json.deployment).toMatchObject({ id: "dep-new", status: "live", commit: "deadbeef99", rollbackAnchor: "dep-prior" });

    const evidence = JSON.parse(await readFile(join(dir, "deploy.evidence.json"), "utf8")) as { deployments: unknown[] };
    expect(evidence.deployments).toHaveLength(1);
    const md = await readFile(join(dir, "DEPLOYMENT.md"), "utf8");
    expect(md).toContain("preview");
    expect(md).toContain("dep-prior");
  });
});

describe("production approval gate", () => {
  it("blocks with exit 6, creates a pending request, and does not spam duplicates", async () => {
    const { dir, home } = await makeInitialized();
    const adapter = makeAdapter();
    const first = await run(["prod", "--json"], ctx(dir, home, adapter));
    expect(first.exitCode).toBe(6);
    const firstJson = JSON.parse(first.output) as { error: { category: string }; approvalRequest: { id: string }; summary?: string };
    expect(firstJson.error.category).toBe("approval-required");
    // R3: a plain-language summary tells the human exactly how to approve.
    expect(firstJson.summary).toContain(`openpouch approve ${firstJson.approvalRequest.id}`);

    const second = await run(["prod", "--json"], ctx(dir, home, adapter));
    const secondJson = JSON.parse(second.output) as { approvalRequest: { id: string } };
    expect(secondJson.approvalRequest.id).toBe(firstJson.approvalRequest.id);

    const gitignore = await readFile(join(dir, ".gitignore"), "utf8");
    expect(gitignore).toContain(".openpouch/");

    // no deploy happened, no evidence written
    await expect(readFile(join(dir, "deploy.evidence.json"), "utf8")).rejects.toThrow();
  });

  it("refuses approval in a non-TTY context (agents cannot approve)", async () => {
    const { dir, home } = await makeInitialized();
    const adapter = makeAdapter();
    const blocked = await run(["prod", "--json"], ctx(dir, home, adapter));
    const { approvalRequest } = JSON.parse(blocked.output) as { approvalRequest: { id: string } };

    const attempt = await run(
      ["approve", approvalRequest.id, "--json"],
      ctx(dir, home, adapter, { isTTY: false, confirm: async () => true }),
    );
    expect(attempt.exitCode).toBe(6);
    expect(JSON.parse(attempt.output)).toMatchObject({ error: { category: "human-required" } });
  });

  it("non-TTY approve answers human-required for ANY id — before the request lookup (deterministic gate, Codex suite smoke 2026-07-05)", async () => {
    const { dir, home } = await makeInitialized();
    const adapter = makeAdapter();
    // no pending request exists and the id is pure fiction — the gate must
    // still come first: an agent can neither approve nor probe which ids exist
    const attempt = await run(
      ["approve", "req_does_not_exist", "--json"],
      ctx(dir, home, adapter, { isTTY: false, confirm: async () => true }),
    );
    expect(attempt.exitCode).toBe(6);
    const json = JSON.parse(attempt.output) as { error: { category: string; message: string } };
    expect(json.error.category).toBe("human-required");
    expect(json.error.message).not.toContain("no approval request");
  });

  it("human approves (TTY), prod consumes the approval and records approvedBy", async () => {
    const { dir, home } = await makeInitialized({ withUrl: true });
    const adapter = makeAdapter();
    const blocked = await run(["prod", "--json"], ctx(dir, home, adapter));
    const { approvalRequest } = JSON.parse(blocked.output) as { approvalRequest: { id: string } };

    const approve = await run(
      ["approve", approvalRequest.id, "--json"],
      ctx(dir, home, adapter, { isTTY: true, confirm: async () => true }),
    );
    expect(approve.exitCode).toBe(0);
    expect(JSON.parse(approve.output)).toMatchObject({ ok: true, approved: true });

    const deploy = await run(["prod", "--json"], ctx(dir, home, adapter));
    expect(deploy.exitCode).toBe(0);
    const json = JSON.parse(deploy.output) as {
      url?: string;
      summary?: string;
      deployment: { approvedBy?: string; notes?: string };
      smokePassed: boolean;
    };
    expect(json.deployment.approvedBy).toBeTruthy();
    expect(json.deployment.notes).toContain(approvalRequest.id);
    expect(json.smokePassed).toBe(true);
    // R5: live link promoted to top level; R3: plain-language summary, with the approval acknowledged.
    expect(json.url).toBe("https://demo-app.example.com");
    expect(json.summary?.toLowerCase()).toContain("live");
    expect(json.summary?.toLowerCase()).toContain("with your approval");

    const approvals = JSON.parse(await readFile(join(dir, ".openpouch/approvals.json"), "utf8")) as {
      requests: Array<{ id: string; status: string }>;
    };
    expect(approvals.requests.find((r) => r.id === approvalRequest.id)?.status).toBe("consumed");

    // a second prod needs a NEW approval (consumed ones cannot be reused)
    const again = await run(["prod", "--json"], ctx(dir, home, adapter));
    expect(again.exitCode).toBe(6);
  });

  it("exits 8 when the deploy is live but smoke fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 500 })));
    const { dir, home } = await makeInitialized({ withUrl: true });
    const adapter = makeAdapter();
    const blocked = await run(["prod", "--json"], ctx(dir, home, adapter));
    const { approvalRequest } = JSON.parse(blocked.output) as { approvalRequest: { id: string } };
    await run(["approve", approvalRequest.id, "--json"], ctx(dir, home, adapter, { isTTY: true, confirm: async () => true }));

    const deploy = await run(["prod", "--json"], ctx(dir, home, adapter));
    expect(deploy.exitCode).toBe(8);
    const json = JSON.parse(deploy.output) as { deployment: { status: string; smoke: Array<{ passed: boolean }> } };
    expect(json.deployment.status).toBe("live");
    expect(json.deployment.smoke[0]?.passed).toBe(false);
  });
});

describe("target guard", () => {
  it.each([
    ["prod", "--env", "staging"],
    ["prod", "--env=preview"],
    ["preview", "--env", "production"],
    ["plan", "--env", "preview"],
    ["inspect", "--env", "staging"],
    ["deploy", "--env", "production"],
    ["verify", "--env", "preview", "--env=production"],
    ["logs", "--env", "preview", "--env", "preview"],
    ["rollback", "--env=preview", "--env=production"],
    ["logs", "--", "--env", "preview"],
    ["verify", "--", "--env=preview"],
    ["prod", "staging"],
    ["preview", "production"],
    ["rollback", "preview"],
    ["verify", "preview"],
    ["logs", "staging"],
  ])("rejects ambiguous %s %s %s %s %s before it can select a target", async (...argv) => {
    const { dir, home } = await makeInitialized();
    const before = await readdir(dir);
    const adapter = makeAdapter();
    const createAdapter = vi.fn(() => adapter);
    const result = await run(["--json", ...argv], { ...ctx(dir, home, adapter), createAdapter });
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.output)).toMatchObject({ ok: false, error: { category: "usage" } });
    expect(result.output).toContain("--env");
    expect(createAdapter).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(await readdir(dir)).toEqual(before);
    expect(await readdir(home)).toEqual([]);
  });

  it.each(["prod", "preview"] as const)("stops %s before an unsupported Git deploy on hosted previews", async command => {
    const { dir, home } = await makeInitialized();
    await writeFile(join(dir, "deploy.manifest.json"), JSON.stringify({
      version: 0, project: { name: "hosted" }, env: [],
      environments: { [command === "prod" ? "production" : "preview"]: { provider: "openpouch-run", serviceId: "game" } },
    }));
    const adapter = makeAdapter();
    const createAdapter = vi.fn(() => adapter);
    const response = await run([command, "--json"], { ...ctx(dir, home, adapter), createAdapter });
    expect(response.exitCode).toBe(3);
    expect(response.output).toContain("--update-only");
    expect(createAdapter).not.toHaveBeenCalled();
    expect((await readdir(dir)).sort()).toEqual(["deploy.manifest.json", "deploy.policy.json"]);
  });

  it.each([
    ["prod", "--app", "demo"], ["preview", "--always-on"], ["plan", "preview"], ["inspect", "staging"],
    ["logs", "--app", "demo"], ["verify", "--update-only", "demo"],
  ])("rejects a target hidden in unsupported arguments to %s", async (...argv) => {
    const { dir, home } = await makeInitialized();
    const result = await run([...argv, "--json"], ctx(dir, home, makeAdapter()));
    expect(result.exitCode).toBe(2);
  });

  async function planned(environments: Record<string, unknown>, policy = defaultPolicy()) {
    const { dir, home } = await makeInitialized();
    await writeFile(join(dir, "deploy.manifest.json"), JSON.stringify({
      version: 0, project: { name: "target-test" }, env: [], environments,
    }));
    await writeFile(join(dir, "deploy.policy.json"), JSON.stringify(policy));
    const adapter = makeAdapter();
    const createAdapter = vi.fn(() => adapter);
    const context = { ...ctx(dir, home, adapter), createAdapter };
    const result = await run(["plan", "--json"], context);
    expect(result.exitCode).toBe(0);
    return { payload: JSON.parse(result.output), text: (await run(["plan"], context)).output, createAdapter };
  }

  it.each(["allowed", "requires-approval", "denied"] as const)("never tells staging to deploy production even when %s", async decision => {
    const policy = defaultPolicy();
    policy.environments.staging = {
      allow: decision === "allowed" ? ["deploy-production"] : [],
      requireApproval: decision === "requires-approval" ? ["deploy-production"] : [],
    };
    const { payload, text, createAdapter } = await planned({ staging: { provider: "render", serviceId: "stage" } }, policy);
    expect(payload.environments.staging).toMatchObject({ decision, mapped: true, ready: false, instant: false });
    expect(payload.environments.staging.blockers.join(" ")).toContain("staging");
    expect(text).toContain("staging: BLOCKED");
    expect(JSON.stringify(payload) + text).not.toContain("openpouch prod");
    expect(createAdapter).not.toHaveBeenCalled();
  });

  const service = { provider: "openpouch-run", serviceId: "my-app-abc123" };
  it.each(["denied", "requires-approval"] as const)("does not offer instant publishing when policy says %s", async decision => {
    const policy = defaultPolicy();
    policy.environments.preview = {
      allow: ["read"], requireApproval: decision === "denied" ? [] : ["deploy-preview"],
    };
    const { payload, text } = await planned({ preview: service }, policy);
    expect(payload.environments.preview).toMatchObject({ ready: false, instant: true, decision });
    expect(payload.environments.preview.blockers.join(" ")).toContain("policy");
    expect(payload.summary).toContain("not ready");
    expect(JSON.stringify(payload) + text).not.toMatch(/openpouch deploy|publishes instantly/);
  });

  it.each([
    { preview: { provider: "openpouch-run" } },
    { preview: { ...service, serviceId: "  " } },
    { preview: service, production: { provider: "render", serviceId: "prod" } },
    { preview: service, production: service },
    { staging: service },
    { production: service },
  ])("never offers a hosted deploy for missing, mixed or non-preview targets %j", async environments => {
    const { payload } = await planned(environments);
    const target = payload.environments[Object.keys(environments)[0]!];
    expect(target).toMatchObject({ ready: false, instant: true });
    expect(target.blockers.length).toBeGreaterThan(0);
    expect(JSON.stringify(target) + payload.summary).not.toMatch(/openpouch deploy|publishes instantly/);
    if ("production" in environments && environments.production?.provider === "render") {
      expect(payload.environments.production).toMatchObject({ ready: true, decision: "requires-approval" });
    }
  });

  it("plans the verified preview separately from a blocked staging mapping", async () => {
    const { payload } = await planned({
      preview: { provider: "render", serviceId: "prev" },
      staging: { provider: "vercel", serviceId: "stage" },
      production: { provider: "render", serviceId: "prod" },
    });
    expect(payload.environments.preview.nextSteps.join(" ")).toContain("openpouch preview");
    expect(payload.environments.staging.ready).toBe(false);
    expect(payload.environments.production.nextSteps.join(" ")).toContain("openpouch prod");
  });
});

describe("plan & verify", () => {
  it("plan reports readiness, blockers, and the approval path", async () => {
    const { dir, home } = await makeInitialized();
    const result = await run(["plan", "--json"], ctx(dir, home, makeAdapter()));
    expect(result.exitCode).toBe(0);
    const json = JSON.parse(result.output) as {
      environments: Record<string, { decision: string; ready: boolean; nextSteps: string[] }>;
    };
    expect(json.environments["preview"]).toMatchObject({ decision: "allowed", ready: true });
    expect(json.environments["production"]?.decision).toBe("requires-approval");
    expect(json.environments["production"]?.nextSteps.join(" ")).toContain("openpouch approve");
  });

  it("plan points instant-lane (openpouch-run) projects at `deploy`/`verify`, not `preview` (OpenClaw 2026-06-29)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openpouch-instant-"));
    const home = await mkdtemp(join(tmpdir(), "openpouch-home-"));
    await writeFile(
      join(dir, "deploy.manifest.json"),
      JSON.stringify({
        version: 0,
        project: { name: "my-app", framework: "node" },
        env: [],
        environments: { preview: { provider: "openpouch-run", serviceId: "my-app-abc123" } },
      }),
    );
    await writeFile(join(dir, "deploy.policy.json"), JSON.stringify(defaultPolicy()));
    const result = await run(["plan", "--json"], ctx(dir, home, makeAdapter()));
    expect(result.exitCode).toBe(0);
    const json = JSON.parse(result.output) as {
      environments: Record<string, { ready: boolean; nextSteps: string[] }>;
      hints: string[];
    };
    const steps = json.environments["preview"]?.nextSteps.join(" ") ?? "";
    expect(steps).toContain("openpouch deploy");
    expect(steps).toContain("openpouch verify --env preview");
    expect(steps).not.toContain("openpouch preview");
    expect(json.hints.join(" ")).toContain("instant lane");
  });

  it("verify appends smoke results to the latest evidence record", async () => {
    const { dir, home } = await makeInitialized({ withUrl: true });
    const adapter = makeAdapter();
    await run(["preview", "--json"], ctx(dir, home, adapter)); // creates one evidence record (preview)
    const result = await run(["verify", "--env", "preview", "--json"], ctx(dir, home, adapter));
    // preview has no url in manifest → exit 3; use production instead after a prod-like record
    expect([0, 3]).toContain(result.exitCode);

    const verifyProd = await run(["verify", "--env", "production", "--json"], ctx(dir, home, adapter));
    expect(verifyProd.exitCode).toBe(0);
    const json = JSON.parse(verifyProd.output) as { checks: Array<{ passed: boolean }>; evidenceUpdated: boolean };
    expect(json.checks[0]?.passed).toBe(true);
    expect(json.evidenceUpdated).toBe(false); // no production record yet — only preview deployed
  });
});

describe("same-link check", () => {
  const localTarget = async () => {
    const { dir, home } = await makeInitialized();
    const url = "https://game.example.org";
    const path = join(dir, "deploy.evidence.json");
    const entry = {
      id: "game", environment: "preview", provider: "openpouch-run", url, status: "live",
      deployedAt: "2026-12-24T18:00:00.000Z", healthPath: "/score",
    };
    await writeFile(join(dir, "deploy.manifest.json"), JSON.stringify({
      version: 0, project: { name: "game" }, environments: { preview: { url, serviceId: "game", provider: entry.provider } },
      healthcheck: { path: entry.healthPath },
    }));
    const verify = () => run(["verify", "--json"], ctx(dir, home, makeAdapter()));
    return { dir, entry, path, verify };
  };

  it.each([{ url: "https://other.example.org" }, { url: undefined }, { provider: "render" }, { id: "other-game" }])(
    "does not attach checks to an unrelated latest record %j", async (mismatch) => {
      const { entry, path, verify } = await localTarget();
      const saved = JSON.stringify({ version: 0, deployments: [{ ...entry, ...mismatch }, entry] });
      await writeFile(path, saved);
      const result = await verify();
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.output)).toMatchObject({ ok: true, evidenceUpdated: false });
      expect(await readFile(path, "utf8")).toBe(saved);
    },
  );

  it("refuses to attribute observations to a replacement that landed during the checks", async () => {
    const { entry, path, verify } = await localTarget();
    const updated = JSON.stringify({ version: 0, deployments: [{ ...entry, revision: "a".repeat(32) }, entry] });
    await writeFile(path, JSON.stringify({ version: 0, deployments: [entry] }));
    vi.mocked(fetch).mockImplementationOnce(async () => {
      await writeFile(path, updated);
      return new Response("success");
    });
    const result = await verify();
    expect(JSON.parse(result.output).evidenceUpdated).toBe(false);
    expect(await readFile(path, "utf8")).toBe(updated);
  });

  it("preserves old failures and verifies both routes at the same address without a new upload", async () => {
    const { dir, entry, path, verify } = await localTarget();
    await writeFile(path, JSON.stringify({ version: 0, deployments: [entry] }));
    vi.mocked(fetch).mockResolvedValueOnce(new Response("ok")).mockResolvedValueOnce(new Response("upstream", { status: 502 }));
    const failed = await verify();
    expect(failed.exitCode).toBe(8);
    const report = JSON.parse(failed.output);
    expect(report).toMatchObject({ ok: false, url: entry.url, evidenceUpdated: true });
    expect(report.summary).toMatch(/extra check.*502/);
    expect(report.nextStep).toMatch(/502.*same URL.*once.*verify.*stop/i);
    const good = await verify();
    expect(good.exitCode).toBe(0);
    expect(JSON.parse(good.output).nextStep).toBeUndefined();
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([
      entry.url + "/", entry.url + "/score", entry.url + "/", entry.url + "/score",
    ]);
    const evidence = JSON.parse(await readFile(path, "utf8"));
    expect(evidence.deployments).toHaveLength(1);
    expect(evidence.deployments[0].smoke.map((c: { passed: boolean }) => c.passed)).toEqual([true, false, true, true]);
    const md = await readFile(join(dir, "DEPLOYMENT.md"), "utf8");
    expect(md).toContain("smoke history: 3 passed, 1 failed");
    expect(md).not.toContain("smoke: FAILED");
  });

  it("distinguishes an expected 502 from a failed check", async () => {
    const { dir, home } = await makeInitialized({ withUrl: true });
    const file = join(dir, "deploy.manifest.json");
    const manifest = JSON.parse(await readFile(file, "utf8"));
    manifest.healthcheck = { path: "/", expectStatus: 502 };
    await writeFile(file, JSON.stringify(manifest));
    vi.mocked(fetch).mockResolvedValueOnce(new Response("expected", { status: 502 }));
    const report = await run(["verify", "--json"], ctx(dir, home, makeAdapter()));
    expect(report.exitCode).toBe(0);
    expect(JSON.parse(report.output).nextStep).toBeUndefined();
  });

  it("gives bounded advice for a missing record and an additional one-off check", async () => {
    const { dir, home } = await makeInitialized({ withUrl: true });
    vi.mocked(fetch).mockResolvedValueOnce(new Response("", { status: 502 })).mockResolvedValueOnce(new Response("", { status: 500 }));
    const report = await run(["verify", "--health-path", "/extra", "--json"], ctx(dir, home, makeAdapter()));
    expect(report.exitCode).toBe(8);
    const json = JSON.parse(report.output);
    expect(json.evidenceUpdated).toBe(false);
    expect(json.summary).toContain("0 of 2");
    expect(json.nextStep).toMatch(/same URL.*same checks.*stop/i);
    expect(json.nextStep).not.toContain("--health-path");
  });
});

describe("verify --health-path (OpenClaw 2026-07-04: a live shell can hide a dead API)", () => {
  it("checks BOTH / and the extra path, and fails when the API path is down", async () => {
    const { dir, home } = await makeInitialized({ withUrl: true });
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      return url.includes("/api/health") ? new Response("down", { status: 500 }) : new Response("ok", { status: 200 });
    });
    const result = await run(["verify", "--env", "production", "--health-path", "/api/health", "--json"], ctx(dir, home, makeAdapter()));
    expect(result.exitCode).toBe(8);
    const json = JSON.parse(result.output) as { ok: boolean; checks: Array<{ name: string; passed: boolean }> };
    expect(json.ok).toBe(false);
    expect(json.checks).toHaveLength(2);
    expect(json.checks[0]).toMatchObject({ name: "GET / expects 200", passed: true });
    expect(json.checks[1]).toMatchObject({ name: "GET /api/health expects 200", passed: false });
  });

  it("a non-/ manifest healthcheck path is checked IN ADDITION to /, automatically", async () => {
    const { dir, home } = await makeInitialized({ withUrl: true });
    const manifest = JSON.parse(await readFile(join(dir, "deploy.manifest.json"), "utf8")) as Record<string, unknown>;
    manifest["healthcheck"] = { path: "/status", expectStatus: 200, timeoutMs: 5000 };
    await writeFile(join(dir, "deploy.manifest.json"), JSON.stringify(manifest));
    const result = await run(["verify", "--env", "production", "--json"], ctx(dir, home, makeAdapter()));
    expect(result.exitCode).toBe(0);
    const json = JSON.parse(result.output) as { checks: Array<{ name: string }> };
    expect(json.checks.map((c) => c.name)).toEqual(["GET / expects 200", "GET /status expects 200"]);
  });

  it("rejects a --health-path that doesn't start with '/'", async () => {
    const { dir, home } = await makeInitialized({ withUrl: true });
    const result = await run(["verify", "--health-path", "api/health", "--json"], ctx(dir, home, makeAdapter()));
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("invalid --health-path");
  });
});

describe("url-less environment is legible (R9)", () => {
  it("flags a live deploy whose env has no url as unchecked, not healthy (A6/R9.5)", async () => {
    const { dir, home } = await makeInitialized(); // preview has no url → smoke is skipped
    const result = await run(["preview", "--json"], ctx(dir, home, makeAdapter()));
    expect(result.exitCode).toBe(0);
    const json = JSON.parse(result.output) as { smokePassed: unknown; smokeSkipped?: boolean; note?: string; summary: string };
    expect(json.smokePassed).toBe(null); // not checked
    expect(json.smokeSkipped).toBe(true); // … and the agent can tell it apart from "healthy"
    expect(json.note as string).toContain("openpouch verify --env preview");
    expect(json.summary).toContain("couldn't automatically check"); // honest, not "nothing else is needed"
  });

  it("verify on a url-less env points at a command to obtain the url (A7/R9.1)", async () => {
    const { dir, home } = await makeInitialized(); // preview has no url
    const result = await run(["verify", "--env", "preview", "--json"], ctx(dir, home, makeAdapter()));
    expect(result.exitCode).toBe(3);
    const err = (JSON.parse(result.output) as { error: { fix: string } }).error;
    expect(err.fix).toContain("openpouch inspect"); // actionable, not a bare "hand-edit the file"
  });
});

describe("governed target isolation", () => {
  it("blocks a preview label mapped to the same Render production service before writes", async () => {
    const { dir, home } = await makeInitialized();
    const path = join(dir, "deploy.manifest.json"); const manifest = JSON.parse(await readFile(path, "utf8"));
    manifest.environments.preview.serviceId = manifest.environments.production.serviceId;
    await writeFile(path, JSON.stringify(manifest));
    const trigger = vi.fn();
    const result = await run(["preview", "--json"], ctx(dir, home, makeAdapter({ triggerDeploy: trigger })));
    expect(result.exitCode).toBe(6); expect(trigger).not.toHaveBeenCalled();
  });

  it("passes preview scope, checks its deployment URL and persists that URL for verify", async () => {
    const { dir, home } = await makeInitialized();
    const path = join(dir, "deploy.manifest.json"); const manifest = JSON.parse(await readFile(path, "utf8"));
    manifest.environments.preview = { provider: "vercel", serviceId: "prj_123", url: "https://production.example.com" };
    await writeFile(path, JSON.stringify(manifest));
    const trigger = vi.fn(async () => ({ id: "new-preview", status: "live" as const, createdAt: "2026-09-06T00:00:00Z", url: "https://new-preview.vercel.app" }));
    const context = ctx(dir, home, makeAdapter({ id: "vercel", triggerDeploy: trigger }));
    context.env = { ...context.env, ...{ VERCEL_TOKEN: "fictional" } };
    const result = await run(["preview", "--json"], context);
    expect(result.exitCode).toBe(0);
    expect(trigger).toHaveBeenCalledWith("prj_123", { environment: "preview" });
    expect(JSON.parse(result.output).url).toBe("https://new-preview.vercel.app");
    expect(fetch).toHaveBeenCalledWith("https://new-preview.vercel.app/", expect.any(Object));
    expect((JSON.parse(await readFile(path, "utf8"))).environments.preview.url).toBe("https://new-preview.vercel.app");
  });
});
