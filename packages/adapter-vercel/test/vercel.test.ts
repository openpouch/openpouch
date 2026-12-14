import { describe, expect, it } from "vitest";
import { VercelApiError, createVercelAdapter } from "../src/index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function stubFetch(routes: Array<[match: string, body: unknown | number]>, calls?: Array<{ url: string; body?: string }>): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls?.push({ url, ...(init?.body !== undefined ? { body: String(init.body) } : {}) });
    for (const [match, body] of routes) {
      if (url.includes(match)) return typeof body === "number" ? jsonResponse({}, body) : jsonResponse(body);
    }
    return jsonResponse({}, 404);
  }) as typeof fetch;
}

const PROJECT = {
  id: "prj_123",
  name: "demo-site",
  framework: "nextjs",
  targets: { production: { alias: ["demo.example.com", "demo.vercel.app"] } },
  link: { productionBranch: "main" },
};

const DEPLOYMENTS = {
  deployments: [
    {
      uid: "dpl_live", target: null,
      readyState: "READY",
      created: 1781000000000,
      ready: 1781000300000,
      meta: { githubCommitSha: "cafe123456", githubCommitMessage: "feat: launch" },
    },
    { uid: "dpl_old", target: null, readyState: "ERROR", created: 1780000000000, meta: { githubCommitSha: "00dead0000" } },
  ],
};

describe("vercel adapter: mapping", () => {
  it("maps projects to services (alias url, production branch, framework)", async () => {
    const a = createVercelAdapter({ apiKey: "vt", fetchImpl: stubFetch([["/v9/projects?limit", { projects: [PROJECT] }]]) });
    expect(await a.listServices()).toEqual([
      { id: "prj_123", name: "demo-site", url: "https://demo.example.com", branch: "main", runtime: "nextjs", suspended: false },
    ]);
  });

  it("maps deployment states and converts epoch ms to ISO", async () => {
    const a = createVercelAdapter({ apiKey: "vt", fetchImpl: stubFetch([["/v7/deployments", DEPLOYMENTS]]) });
    const deploys = await a.getRecentDeploys("prj_123");
    expect(deploys.map((d) => d.status)).toEqual(["live", "failed"]);
    expect(deploys[0]?.createdAt).toBe(new Date(1781000000000).toISOString());
    expect(deploys[0]?.finishedAt).toBe(new Date(1781000300000).toISOString());
    expect(deploys[0]?.commit).toBe("cafe123456");
  });

  it("appends teamId to every request when configured", async () => {
    const calls: Array<{ url: string }> = [];
    const a = createVercelAdapter({
      apiKey: "vt",
      teamId: "team_abc",
      fetchImpl: stubFetch([["/v9/projects?limit", { projects: [] }]], calls),
    });
    await a.listServices();
    expect(calls[0]?.url).toContain("teamId=team_abc");
  });
});

describe("vercel adapter: secret boundary", () => {
  it("returns env var names/presence and NEVER the value", async () => {
    const a = createVercelAdapter({
      apiKey: "vt",
      fetchImpl: stubFetch([
        ["/env", { envs: [{ key: "DATABASE_URL", value: "postgres://VERCEL-SECRET@host/db" }, { key: "ENCRYPTED_ONE" }, { key: "EMPTY", value: "" }] }],
      ]),
    });
    const vars = await a.getEnvVarNames("prj_123");
    expect(vars).toEqual([
      { name: "DATABASE_URL", present: true },
      { name: "ENCRYPTED_ONE", present: true },
      { name: "EMPTY", present: false },
    ]);
    expect(JSON.stringify(vars)).not.toContain("VERCEL-SECRET");
  });
});

describe("vercel adapter: redeploy & rollback primitive", () => {
  it("triggerDeploy redeploys the latest deployment; commitId selects the matching one", async () => {
    const calls: Array<{ url: string; body?: string }> = [];
    const routes: Array<[string, unknown]> = [
      ["/v7/deployments", DEPLOYMENTS],
      ["/v9/projects/prj_123", PROJECT],
      ["/v13/deployments?forceNew=1", { uid: "dpl_new", readyState: "QUEUED", created: 1781000400000 }],
    ];
    const a = createVercelAdapter({ apiKey: "vt", fetchImpl: stubFetch(routes, calls) });

    const redeploy = await a.triggerDeploy("prj_123");
    expect(redeploy.status).toBe("queued");
    const lastBody = JSON.parse(calls.at(-1)?.body ?? "{}") as { deploymentId: string };
    expect(lastBody.deploymentId).toBe("dpl_live");

    await a.triggerDeploy("prj_123", { commitId: "00dead0000" });
    const rollbackBody = JSON.parse(calls.at(-1)?.body ?? "{}") as { deploymentId: string };
    expect(rollbackBody.deploymentId).toBe("dpl_old");
  });

  it("throws a provider error when no deployment matches the commit", async () => {
    const a = createVercelAdapter({ apiKey: "vt", fetchImpl: stubFetch([["/v7/deployments", DEPLOYMENTS]]) });
    await expect(a.triggerDeploy("prj_123", { commitId: "ffffffffff" })).rejects.toMatchObject({ category: "provider" });
  });
});

describe("vercel adapter: agent-readable errors", () => {
  it("classifies 401 as auth with a fix hint", async () => {
    const a = createVercelAdapter({ apiKey: "vt", fetchImpl: stubFetch([["/v9/projects?limit", 401]]) });
    await expect(a.listServices()).rejects.toMatchObject({ category: "auth", fix: expect.stringContaining("VERCEL_TOKEN") });
  });
});

describe("Vercel environment isolation", () => {
  const deployments = { deployments: [
    { uid: "prod-first", target: "production", readyState: "READY", url: "prod.example.com", meta: { githubCommitSha: "same" } },
    { uid: "preview-second", target: null, readyState: "READY", url: "preview.vercel.app", meta: { githubCommitSha: "same" } },
  ] };
  it.each(["preview", "production"] as const)("redeploys only the %s source with the matching target", async (environment) => {
    const calls: Array<{ url: string; body?: string }> = [];
    const adapter = createVercelAdapter({ apiKey: "fictional", environment, fetchImpl: stubFetch([
      ["/v7/deployments", deployments], ["/v9/projects/prj_123", PROJECT],
      ["/v13/deployments?", { id: "new", readyState: "READY", url: "new.vercel.app" }],
    ], calls) });
    const result = await adapter.triggerDeploy("prj_123", { environment, commitId: "same" });
    const body = JSON.parse(calls.at(-1)!.body!);
    expect(body.deploymentId).toBe(environment === "production" ? "prod-first" : "preview-second");
    expect(body.project).toBe("prj_123");
    expect(body.target).toBe(environment === "production" ? "production" : undefined);
    expect(result.url).toBe("https://new.vercel.app");
    expect(calls[0]!.url).toContain(`target=${environment}`);
  });

  it("refuses a cross-environment rollback source before any POST", async () => {
    const calls: Array<{ url: string; body?: string }> = [];
    const adapter = createVercelAdapter({ apiKey: "fictional", fetchImpl: stubFetch([["/v7/deployments", { deployments: [deployments.deployments[0]] }]], calls) });
    await expect(adapter.triggerDeploy("prj_123", { environment: "preview", commitId: "same" })).rejects.toThrow();
    expect(calls.every((call) => call.body === undefined)).toBe(true);
  });

  it("does not use the production alias or production/branch-only env as preview truth", async () => {
    const adapter = createVercelAdapter({ apiKey: "fictional", environment: "preview", fetchImpl: stubFetch([
      ["/env", { envs: [{ key: "PROD_ONLY", target: ["production"] }, { key: "PREVIEW", target: ["preview"] }, { key: "BRANCH", target: ["preview"], gitBranch: "other-branch" }] }],
      ["/v7/deployments", deployments], ["/v9/projects/prj_123", PROJECT],
    ]) });
    expect((await adapter.getService("prj_123")).url).toBe("https://preview.vercel.app");
    expect(await adapter.getEnvVarNames("prj_123")).toEqual([{ name: "PREVIEW", present: true }]);
  });
});

it("rejects a rollback/poll record whose reported environment or project differs", async () => {
  for (const deployment of [{ id: "x", target: "production", projectId: "prj_123" }, { id: "x", target: null, projectId: "other" }, { id: "x", projectId: "prj_123" }]) {
    const adapter = createVercelAdapter({ apiKey: "fictional", environment: "preview", fetchImpl: stubFetch([["/v13/deployments/x", deployment]]) });
    await expect(adapter.getDeploy("prj_123", "x")).rejects.toThrow();
  }
});
