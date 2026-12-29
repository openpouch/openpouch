import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { defaultPolicy, type ProviderAdapter } from "@openpouch/core";
import { createOpenpouchServer, installationHelp, mcpCliResponse } from "../src/server.js";

const stubAdapter: ProviderAdapter = {
  id: "render",
  async listServices() {
    return [];
  },
  async getService(id) {
    return { id, name: "demo-app", url: "https://demo.example.com", suspended: false };
  },
  async getRecentDeploys() {
    return [
      { id: "dep-1", status: "live" as const, commit: "abcdef1234", commitMessage: "feat: x", createdAt: "2026-06-12T10:00:00Z", finishedAt: "2026-06-12T10:05:00Z" },
    ];
  },
  async getEnvVarNames() {
    return [{ name: "PORT", present: true }];
  },
  async getLogs() {
    return [{ timestamp: "t", message: "m" }];
  },
  async triggerDeploy() {
    return { id: "dep-2", status: "live" as const, createdAt: "2026-06-12T11:00:00Z", finishedAt: "2026-06-12T11:01:00Z" };
  },
  async getDeploy(_s, id) {
    return { id, status: "live" as const, commit: "abcdef1234", createdAt: "2026-06-12T11:00:00Z", finishedAt: "2026-06-12T11:01:00Z" };
  },
};

async function setup(environments?: Record<string, unknown>): Promise<Client> {
  const dir = await mkdtemp(join(tmpdir(), "openpouch-mcp-"));
  const home = await mkdtemp(join(tmpdir(), "openpouch-mcphome-"));
  await writeFile(
    join(dir, "deploy.manifest.json"),
    JSON.stringify({
      version: 0,
      project: { name: "demo-app" },
      env: [],
      environments: environments ?? { production: { provider: "render", serviceId: "srv-prod" } },
    }),
  );
  await writeFile(join(dir, "deploy.policy.json"), JSON.stringify(defaultPolicy()));

  const server = createOpenpouchServer({
    baseCtx: {
      cwd: dir,
      env: { RENDER_API_KEY: "rnd_test", OPENPOUCH_POLL_MS: "1", OPENPOUCH_DEPLOY_TIMEOUT_MS: "5000", OPENPOUCH_HOME: home },
      createAdapter: () => stubAdapter,
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-harness", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

/** The JSON payload is the text block that starts with "{" (a leading summary
 * relay block may precede it — see toolResult). */
function parseText(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ type: string; text: string }> }).content ?? [];
  const jsonText = content
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .find((t) => t.trimStart().startsWith("{"));
  return JSON.parse(jsonText ?? "{}") as Record<string, unknown>;
}

/** The leading "Relay this to your human: …" block (PRD R3), if present. */
function relayText(result: unknown): string | undefined {
  const content = (result as { content?: Array<{ type: string; text: string }> }).content ?? [];
  return content
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .find((t) => t.startsWith("Relay this to your human:"));
}

describe("target guard", () => {
  it.each([
    ["openpouch_deploy_production", "environment", "staging"],
    ["openpouch_deploy_preview", "environment", "production"],
    ["openpouch_plan", "environment", "preview"],
    ["openpouch_inspect", "environment", "staging"],
    ["openpouch_verify", "env", "preview"],
    ["openpouch_logs", "env", "staging"],
    ["openpouch_rollback", "env", "preview"],
  ] as const)("refuses %s with undeclared %s instead of silently using the default target", async (name, key, value) => {
    const client = await setup();
    try {
      const result = await client.callTool({ name, arguments: { [key]: value } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toMatch(/invalid arguments|unrecognized key/i);
      const list = await client.callTool({ name: "openpouch_list_approvals", arguments: {} });
      expect(parseText(list)).toMatchObject({ pending: [] });
    } finally { await client.close(); }
  });

  it("reports staging as unavailable through the same plan as the CLI", async () => {
    const client = await setup({ staging: { provider: "render", serviceId: "stage" } });
    try {
      const result = await client.callTool({ name: "openpouch_plan", arguments: {} });
      expect(parseText(result)).toMatchObject({ environments: { staging: { ready: false, mapped: true } } });
      expect(JSON.stringify(result.content)).toContain("staging");
      expect(JSON.stringify(result.content)).not.toContain("openpouch prod");
    } finally { await client.close(); }
  });
});

describe("openpouch MCP server (harness-neutral, stdio-compatible)", () => {
  it("exposes EXACTLY the 19-tool set — and deliberately NO approve tool", async () => {
    const client = await setup();
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    // Pin the EXACT set (not a superset): a stray tool — or a slipped-in approve
    // path (D13) — must fail the gate, and the count must stay in lockstep with
    // the CI dist-smoke and the docs (MCP.md; the live llms.txt stays separate
    // until this release actually ships — it describes npm latest).
    expect(tools).toEqual(
      [
        "openpouch_availability",
        "openpouch_data_ls",
        "openpouch_data_pull",
        "openpouch_data_push",
        "openpouch_delete",
        "openpouch_deploy",
        "openpouch_deploy_preview",
        "openpouch_deploy_production",
        "openpouch_init",
        "openpouch_inspect",
        "openpouch_list",
        "openpouch_list_approvals",
        "openpouch_logs",
        "openpouch_plan",
        "openpouch_rollback",
        "openpouch_update",
        "openpouch_upgrade",
        "openpouch_verify",
        "openpouch_whoami",
      ].sort(),
    );
    expect(tools).toHaveLength(19);
    expect(tools.some((t) => t.includes("approve") && t !== "openpouch_list_approvals")).toBe(false);
  });

  it("openpouch_deploy runs the instant lane end-to-end and redacts the claim link by default (Codex 2026-07-04)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openpouch-mcp-instant-"));
    const home = await mkdtemp(join(tmpdir(), "openpouch-mcphome2-"));
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "mcp-instant-app" }));
    await writeFile(join(dir, "index.html"), "<h1>hi</h1>");
    let seenApp: string | undefined;
    let seenEnv: Record<string, string> | undefined;
    let priorReads = 0;
    let stillGuest = true;
    const runStub = {
      stillTemporary: async () => { priorReads++; return stillGuest; },
      listDeployments: async () => [],
      id: "openpouch-run" as const,
      listServices: async () => [],
      getService: async (id: string) => ({ id, name: id }),
      getRecentDeploys: async () => [],
      getEnvVarNames: async () => [],
      getLogs: async () => [],
      triggerDeploy: async () => {
        throw new Error("unsupported");
      },
      getDeploy: async (_s: string, id: string) => ({ id, status: "live" as const, createdAt: "2026-07-04T00:00:00.000Z" }),
      availability: async () => ({ ok: true, version: 1, scope: "new", anonymous: true,
        static: "open", build: "open", dynamic: "open", supportsExactUpdate: true }),
      instantDeploy: async (_tarball: Uint8Array, opts?: { projectHint?: string; env?: Record<string, string>; app?: string }) => (seenApp = opts?.app, seenEnv = opts?.env, {
        id: "mcp-instant-app-abc123",
        slug: "mcp-instant-app-abc123",
        url: "https://mcp-instant-app-abc123.openpouch.sh",
        claimUrl: "https://openpouch.sh/claim/mcp-instant-app-abc123?token=sekrit",
        claimToken: "sekrit",
        expiresAt: "2026-07-07T00:00:00.000Z",
        status: "live" as const,
        envSeen: opts?.env, // not part of the real DTO — lets the assertion below see what arrived
      }),
    };
    const server = createOpenpouchServer({
      baseCtx: {
        cwd: dir,
        env: { OPENPOUCH_HOME: home, OPENPOUCH_API_KEY: "fixture-only" },
        createAdapter: () => runStub as unknown as typeof stubAdapter,
        probeUrl: async () => ({ healthy: true, status: 200, detail: "received 200" }),
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-harness", version: "0.0.0" });
    await client.connect(clientTransport);

    const result = await client.callTool({
      name: "openpouch_deploy",
      arguments: { env: { GREETING: "hello" }, healthPath: "/api/health" },
    });
    const json = parseText(result);
    expect(json.ok).toBe(true);
    expect(json.url).toBe("https://mcp-instant-app-abc123.openpouch.sh");
    expect(json.healthStatus).toBe("healthy");
    expect(json.healthPathCheck).toEqual({ path: "/api/health", passed: true, httpStatus: 200 });
    expect(json.envVars).toEqual(["GREETING"]);
    // copyable follow-ups ride along over MCP too (OpenClaw 2026-07-05 #4)
    expect((json.nextCommands as { verify: string }).verify).toBe("openpouch verify --json --health-path /api/health --env preview");
    // redaction is the DEFAULT over MCP: the token never enters chat context
    expect(json.claimUrlRedacted).toBe(true);
    expect(JSON.stringify(json)).not.toContain("sekrit");
    const relay = relayText(result);
    expect(relay).toBeDefined();
    expect(relay).not.toContain("sekrit");
    expect(relay).toContain(".openpouch/claim.json"); // the redacted summary points at the local file
    const inventory = await client.listTools();
    expect(inventory.tools.find((tool) => tool.name === "openpouch_deploy")!.inputSchema.properties).toHaveProperty("app");
    expect(inventory.tools.find((tool) => tool.name === "openpouch_data_ls")!.annotations?.readOnlyHint).not.toBe(true);
    const duplicate = await client.callTool({ name: "openpouch_deploy", arguments: { app: "stable-fixture" } });
    expect(duplicate.isError).toBe(true);
    expect(parseText(duplicate)).toMatchObject({ error: { preflight: { uploaded:false, reason:"previous-link" } } });
    expect(JSON.stringify(duplicate)).toContain("openpouch_update");
    expect(seenApp).toBeUndefined();
    const clean = await mkdtemp(join(tmpdir(),"op-new-"));
    await writeFile(join(clean,"index.html"),"<p>new project</p>");
    await client.callTool({ name: "openpouch_deploy", arguments: { cwd: clean, app: "stable-fixture" } });
    expect(seenApp).toBe("stable-fixture");
    const envFile = join(home, "fixture.env"); await writeFile(envFile, "PRIVATE_CONFIG=fictional-env-marker\n", { mode: 0o600 });
    const privateResult = await client.callTool({ name: "openpouch_deploy", arguments: { envFile, redactSecrets: false } });
    expect(seenEnv).toEqual({ PRIVATE_CONFIG: "fictional-env-marker" });
    expect(parseText(privateResult).ok).toBe(true);
    expect(priorReads).toBe(2);
    stillGuest = false;
    const saved = await client.callTool({ name: "openpouch_deploy", arguments: { envFile } });
    expect(parseText(saved)).toMatchObject({ ok: false, error: { preflight: { uploaded: false, reason: "previous-link" } } });
    expect(priorReads).toBe(3);
    expect(JSON.stringify(saved)).not.toContain("fictional-env-marker");
    expect(JSON.stringify(privateResult)).not.toContain("fictional-env-marker");
    expect(JSON.stringify(privateResult)).not.toContain("sekrit");
    expect(inventory.tools.find(tool => tool.name === "openpouch_deploy")!.inputSchema.properties).toHaveProperty("envFile");
  });

  it("resume target keeps mapped apps eligible and names the environment", async () => {
    const client = await setup();
    const tools = (await client.listTools()).tools;
    const update = tools.find(t => t.name === "openpouch_update")!;
    expect(update.description).not.toContain("Games only.");
    expect(update.description).toContain("For multiplayer games");
    expect(tools.find(t => t.name === "openpouch_verify")!.description).toContain("environment");
    expect(tools.find(t => t.name === "openpouch_logs")!.description).toContain("environment");
    for (const name of ["openpouch_inspect", "openpouch_plan"]) {
      expect(tools.find(t => t.name === name)!.description).toContain("all mapped services");
    }
    for (const name of ["openpouch_verify", "openpouch_logs"]) {
      const schema = tools.find(t => t.name === name)!.inputSchema;
      expect(JSON.stringify(schema.properties?.environment)).toContain("production wins whenever mapped");
    }
  });

  it("match safety in the update tool before an agent calls it", async () => {
    const client = await setup();
    const update = (await client.listTools()).tools.find(t => t.name === "openpouch_update")!;
    expect(update.description).toContain("Stop if matches are active or unknown");
    expect(update.description).toContain("new joins blocked");
    expect(update.description).toContain("game confirms zero");
    expect(update.description).toContain("Capacity cannot tell");
    expect(update.description).toContain("check capacity once by default");
    expect(update.description).toContain("Wait only with permission");
    expect(update.description).toContain("Never replay an uncertain upload");
    expect(update.description!.length).toBeLessThan(700);
    expect(update.annotations?.destructiveHint).toBe(true);
  });

  it.each(["pull", "push", "ls"])("backup receipt safeguards appear before data %s", async verb => {
    const client = await setup();
    try {
      const tool = (await client.listTools()).tools.find(t => t.name === "openpouch_data_" + verb)!;
      expect(tool.description).toMatch(/permission/i);
      expect(tool.description).toMatch(/shared/i);
      expect(tool.description).toMatch(/pause|stop/i);
      expect(tool.description!.length).toBeLessThan(700);
      expect(tool.annotations?.readOnlyHint).not.toBe(true);
      if (verb === "ls") return;
      expect(tool.description).toMatch(/25 MiB/);
      expect(tool.description).toContain("isolated");
      if (verb === "pull") expect(tool.description).toMatch(/unverified/i);
      if (verb === "push") {
        expect(tool.description).toMatch(/replace/i);
        expect(tool.annotations?.destructiveHint).toBe(true);
      }
    } finally { await client.close(); }
  });

  it("treats a shared URL, deletion and payment as separate decisions", async () => {
    const client = await setup();
    const tools = (await client.listTools()).tools;
    const tool = (id: string) => tools.find(t => t.name === "openpouch_" + id)!;
    expect(tool("deploy").description).toContain("openpouch_availability");
    expect(tool("deploy").description).toContain("openpouch_update");
    expect(tool("deploy").description).toContain("permission");
    expect(tool("list").description).not.toContain("openpouch_delete");
    expect(tool("upgrade").description).toContain("explicit request");
    for (const id of ["delete", "data_push", "update"]) {
      expect(tool(id).annotations?.destructiveHint).toBe(true);
      expect(tool(id).annotations?.readOnlyHint).not.toBe(true);
    }
    expect(tool("delete").description).toContain("explicit permission");
    expect(tool("delete").description).not.toMatch(/no approval|limit reached|unused one/i);
  });

  it("marks the read-only tools with readOnlyHint (agent permission-UX, R9)", async () => {
    const client = await setup();
    const tools = (await client.listTools()).tools;
    const readOnly = new Set(["openpouch_availability", "openpouch_inspect", "openpouch_plan", "openpouch_logs", "openpouch_whoami", "openpouch_list", "openpouch_list_approvals"]);
    for (const t of tools) {
      const hint = t.annotations?.readOnlyHint === true;
      expect(hint, `${t.name} readOnlyHint`).toBe(readOnly.has(t.name));
    }
  });

  it("list through MCP is anonymous-safe (empty owned set, read-only)", async () => {
    const client = await setup();
    const result = await client.callTool({ name: "openpouch_list", arguments: {} });
    const json = parseText(result) as { authenticated: boolean; deployments: unknown[] };
    expect(json.authenticated).toBe(false);
    expect(json.deployments).toEqual([]);
  });

  it.each(["openpouch_list", "openpouch_whoami"])("account handoff via %s stops at owner confirmation", async name => {
    const client = await setup();
    try {
      const descriptor = (await client.listTools()).tools.find(t => t.name === name);
      expect(descriptor?.annotations?.readOnlyHint).toBe(true);
      expect(descriptor?.description).toMatch(/authenticated.*false.*no account was checked/i);
      const reply = await client.callTool({ name, arguments: {} });
      const json = parseText(reply);
      expect(json.authenticated).toBe(false);
      expect(String(json.summary)).toMatch(/stop.*owning account/i);
      expect(relayText(reply)).toContain(json.summary);
      expect(String(json.summary)).not.toMatch(/--recover|you don't have/i);
    } finally { await client.close(); }
  });

  it("whoami through MCP reports anonymous when no key is set (R8: agent-usable, read-only)", async () => {
    const client = await setup();
    const result = await client.callTool({ name: "openpouch_whoami", arguments: {} });
    const json = parseText(result) as { authenticated: boolean };
    expect(json.authenticated).toBe(false);
    expect(relayText(result)).toBeDefined();
  });

  it("inspect answers the core question through MCP", async () => {
    const client = await setup();
    const result = await client.callTool({ name: "openpouch_inspect", arguments: {} });
    const json = parseText(result) as { environments: { production: { liveDeploy: { commit: string } } } };
    expect(json.environments.production.liveDeploy.commit).toBe("abcdef1234");
  });

  it("surfaces a plain-language summary for the human (R3): leading relay block + json.summary", async () => {
    const client = await setup();
    const result = await client.callTool({ name: "openpouch_inspect", arguments: {} });
    // R3: a relay-ready, jargon-free block precedes the JSON…
    const relay = relayText(result);
    expect(relay).toBeDefined();
    expect(relay).toContain("demo-app");
    // …and the identical summary is also inside the JSON (CLI/MCP contract parity, D13).
    const json = parseText(result) as { summary?: string };
    expect(typeof json.summary).toBe("string");
    expect(json.summary).toContain("demo-app");
  });

  it("production deploy through MCP hits the approval gate with isError + request id", async () => {
    const client = await setup();
    const result = await client.callTool({ name: "openpouch_deploy_production", arguments: {} });
    expect((result as { isError?: boolean }).isError).toBe(true);
    const json = parseText(result) as { error: { category: string }; approvalRequest: { id: string } };
    expect(json.error.category).toBe("approval-required");
    expect(json.approvalRequest.id).toMatch(/^[0-9a-f]{8}$/);

    const list = await client.callTool({ name: "openpouch_list_approvals", arguments: {} });
    const pending = parseText(list) as { pending: Array<{ id: string }> };
    expect(pending.pending[0]?.id).toBe(json.approvalRequest.id);
  });

  it("logs flow through MCP with limit", async () => {
    const client = await setup();
    const result = await client.callTool({ name: "openpouch_logs", arguments: { limit: 5 } });
    const json = parseText(result) as { count: number };
    expect(json.count).toBe(1);
  });

  it("logs defaults to the lone preview env on an instant-lane manifest (R9: no production dead-end)", async () => {
    // Instant-lane shape: only a `preview` env, no `production`. With no `environment`
    // arg, the MCP tool must target preview via the shared `targetEnvironment` helper —
    // not hard-default to a missing `production` (the bug that used to leak through the
    // MCP `?? "production"` defaults after the CLI was fixed).
    const client = await setup({ preview: { provider: "render", serviceId: "srv-prev" } });
    const result = await client.callTool({ name: "openpouch_logs", arguments: {} });
    const json = parseText(result) as { ok: boolean; environment: string };
    expect(json.ok).toBe(true);
    expect(json.environment).toBe("preview");
  });
});

describe("installation source", () => {
  const example = "3.17.26";
  const download = "https://github.com/openpouch/openpouch/releases/download/v3.17.26/";

  it("uses the matching stdio archive and executable", () => {
    const setup = installationHelp(example).join("\n");
    expect(setup).toContain(`claude mcp add openpouch -- npx --yes --package=${download}openpouch-mcp-${example}.tgz openpouch-mcp`);
  });

  it("uses the matching CLI and asks for help only", () => {
    const setup = installationHelp(example).join("\n");
    expect(setup).toContain(`npx --yes --package=${download}openpouch-${example}.tgz openpouch --help`);
    expect(setup).not.toMatch(/\b(?:deploy|activate|approve|signup)\b/);
  });

  it("does not point an unversioned build at a registry or another build", () => {
    const setup = mcpCliResponse(["-h"])!;
    expect(setup).toContain("reviewed local build");
    expect(setup).not.toMatch(/\bnpx\b|\.tgz/);
    expect(setup).toBe(mcpCliResponse(["--help"]));
  });

  it("keeps local setup out of version and server output", () => {
    expect(mcpCliResponse(["--help", "--version"])).toBe("@openpouch/mcp 0.0.0-dev");
    expect(mcpCliResponse(["--stdio"])).toBeUndefined();
    expect(mcpCliResponse(["unrelated"])).toBeUndefined();
  });

  it.each(["", "latest", "1.2.3-beta", "1.2.3\n", "1.2.3 --package=elsewhere"])(
    "does not build a download from a non-release string %j", (version) => {
      const setup = installationHelp(version).join("\n");
      expect(setup).toContain("reviewed local build");
      expect(setup).not.toMatch(/\bnpx\b|\.tgz|--package=|elsewhere/);
    },
  );
});

describe("mcpCliResponse — --version/--help shell probes (OpenClaw 2026-07-06)", () => {
  it("answers --version with the package version instead of silent exit 0", () => {
    expect(mcpCliResponse(["--version"])).toContain("@openpouch/mcp");
    expect(mcpCliResponse(["-v"])).toBe(mcpCliResponse(["--version"]));
  });

  it("answers --help with stdio setup guidance, the no-approve rule, and the docs pointer", () => {
    const help = mcpCliResponse(["--help"]) ?? "";
    expect(help).toContain("stdio");
    expect(help).toContain("human-only");
    expect(help).toContain("docs/MCP.md");
  });

  it("stays in server mode when no flags are passed (an MCP client passes none)", () => {
    expect(mcpCliResponse([])).toBeUndefined();
  });
});

describe("idle handoff", () => {
  it.each(["openpouch_update","openpouch_deploy"])("stops an ambiguous false on %s before reading a project or sending an upload", async name => {
    let calls = 0;
    const server = createOpenpouchServer({ baseCtx: { cwd: "/nonexistent", env: {},
      createAdapter: () => { calls++; return stubAdapter; } } });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-idle-input", version: "0" });
    await server.connect(b);
    await client.connect(a);
    try {
      const result = await client.callTool({ name,
        arguments: { app: "demo", ...(name === "openpouch_update" ? { slug: "demo-abc123" } : {}), alwaysOn: false } });
      expect(result.isError).toBe(true);
      expect(parseText(result)).toMatchObject({ ok: false, error: { category: "usage", message: expect.stringContaining("alwaysOn: false") } });
      expect(calls).toBe(0);
    } finally { await client.close(); await server.close(); }
  });

  it.each([true, false])("relays the same idle outcome in text and JSON for %s", async protectedApp => {
    const cwd = await mkdtemp(join(tmpdir(), "openpouch-idle-"));
    await writeFile(join(cwd, "package.json"), JSON.stringify({ name: "server", scripts: { start: "node server.js" } }));
    await writeFile(join(cwd, "server.js"), "// fixture");
    const calls: unknown[] = [];
    const slug = "demo-1234";
    const item = { id: slug, app: "demo", slug, kind: "dynamic", status: "live", url: "https://" + slug + ".openpouch.sh",
      alwaysOn: true, supportsExactUpdate: true, revision: "a".repeat(32) };
    const adapter = {
      ...stubAdapter, id: "openpouch-run" as const, listDeployments: async () => [item],
      instantDeploy: async (_bytes: Uint8Array, opts: unknown) => {
        calls.push(opts);
        return { ...item, revision: "b".repeat(32), ownership: "account", updated: true,
          alwaysOn: protectedApp, ...(!protectedApp ? { alwaysOnEnded: true } : {}), expiresAt: "2030-01-02T03:04:05.000Z" };
      },
    };
    const server = createOpenpouchServer({ baseCtx: { cwd, env: { OPENPOUCH_API_KEY: "fixture" },
      createAdapter: () => adapter, probeUrl: async () => ({ healthy: true, status: 200, detail: "accepted" }) } });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-idle-response", version: "0" });
    await server.connect(b);
    await client.connect(a);
    try {
      const result = await client.callTool({ name: "openpouch_update", arguments: { slug, app: "demo", ifRevision: item.revision } });
      expect(result.isError).toBeFalsy();
      expect(calls).toHaveLength(1);
      const json = parseText(result);
      const phrase = protectedApp ? "will stay awake when idle" : "Always-on ended";
      expect(json).toMatchObject({ alwaysOn: protectedApp, summary: expect.stringContaining(phrase), tellYourUser: expect.stringContaining(phrase) });
      expect((result.content as Array<{ text: string }>)[0]?.text).toContain(phrase);
    } finally { await client.close(); await server.close(); }
  });
});

it("updates through a dedicated tool only and rejects misplaced target fields", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "openpouch-update-"));
  await writeFile(join(cwd, "index.html"), "fixture");
  const calls: unknown[] = [];
  const slug = "old-abc123";
  const item = { id: slug, slug, status: "live", url: `https://${slug}.openpouch.sh`, supportsExactUpdate: true, revision: "a".repeat(32) };
  const adapter = {
    ...stubAdapter, id: "openpouch-run" as const,
    listDeployments: async () => [item],
    instantDeploy: async (_bytes: Uint8Array, opts: unknown) => {
      calls.push(opts);
      return { ...item, revision: "b".repeat(32), ownership: "account", app: "demo", updated: true, expiresAt: "2030-03-04T12:00:00.000Z" };
    },
  };
  const server = createOpenpouchServer({ baseCtx: { cwd, env: { OPENPOUCH_API_KEY: "fixture" },
    createAdapter: () => adapter, probeUrl: async () => ({ healthy: true, status: 200, detail: "accepted" }) } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-update", version: "0" });
  await server.connect(b);
  await client.connect(a);
  try {
    const tools = (await client.listTools()).tools;
    const schema = tools.find(t => t.name === "openpouch_update")!.inputSchema;
    expect(schema.required?.sort()).toEqual(["app", "slug"]);
    const invalid = [
      { name: "openpouch_update", arguments: { app: "demo" } },
      { name: "openpouch_update", arguments: { slug } },
      { name: "openpouch_update", arguments: { slug: "../", app: "demo" } },
      { name: "openpouch_deploy", arguments: { slug, app: "demo" } },
      { name: "openpouch_deploy", arguments: { updateOnly: slug, app: "demo" } },
    ];
    for (const input of invalid) expect((await client.callTool(input)).isError).toBe(true);
    expect(calls).toHaveLength(0);
    for (const ifRevision of [undefined, "bad", "c".repeat(32)]) {
      expect((await client.callTool({ name: "openpouch_update", arguments: { slug, app: "demo", ifRevision } })).isError).toBe(true);
    }
    expect((await client.callTool({ name: "openpouch_deploy", arguments: { app: "demo", ifRevision: item.revision } })).isError).toBe(true);
    expect(calls).toHaveLength(0);
    const ok = await client.callTool({ name: "openpouch_update", arguments: { slug, app: "demo", ifRevision: item.revision } });
    expect(parseText(ok)).toMatchObject({ ok: true, updated: true, app: "demo", url: item.url, updateOnly: slug });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ app: "demo", updateOnly: slug, baseRevision: item.revision });
  } finally { await client.close(); await server.close(); }
});

it("checks capacity without a credential, file access or deployment and rejects extraneous input", async () => {
  let reads = 0;
  const adapter = { ...stubAdapter, id: "openpouch-run" as const, availability: async () => {
    reads++;
    return { ok: true, version: 1, scope: "new", anonymous: true, static: "open", build: "open",
      dynamic: "full", supportsExactUpdate: true };
  } };
  const server = createOpenpouchServer({ baseCtx: { cwd: "/nonexistent", env: { OPENPOUCH_API_KEY: "fixture" },
    createAdapter: (_, key) => { expect(key).toBe("anonymous"); return adapter; } } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-availability", version: "0" });
  await server.connect(b);
  await client.connect(a);
  try {
    const name = "openpouch_availability";
    const tool = (await client.listTools()).tools.find(t => t.name === name)!;
    expect(tool.annotations?.readOnlyHint).toBe(true);
    expect(tool.inputSchema.additionalProperties).toBe(false);
    expect((await client.callTool({ name, arguments: { cwd: "." } })).isError).toBe(true);
    const ok = await client.callTool({ name, arguments: {} });
    expect(ok.isError).not.toBe(true);
    expect(JSON.stringify(ok)).toContain("full");
    expect(JSON.stringify(ok)).not.toContain("fixture");
    expect(reads).toBe(1);
  } finally { await client.close(); await server.close(); }
});

it("only edits AGENTS.md when explicitly requested in openpouch_init", async () => {
  const client = await setup();
  const cwd = await mkdtemp(join(tmpdir(), "op-mcp-init-"));
  await writeFile(join(cwd, "package.json"), JSON.stringify({ name: "test" }));
  try {
    const name = "openpouch_init";
    expect(parseText(await client.callTool({ name, arguments: { cwd } }))).toMatchObject({ ok: true, agentsMd: "unchanged" });
    await expect(readFile(join(cwd, "AGENTS.md"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(parseText(await client.callTool({ name, arguments: { cwd, agents: true } }))).toMatchObject({ ok: true, agentsMd: "created" });
    expect(await readFile(join(cwd, "AGENTS.md"), "utf8")).toContain("openpouch_update");
  } finally { await client.close(); }
});

it("before the archive, openpouch_deploy reports the same typed capacity stop over MCP", async () => {
  const cwd = await mkdtemp(join(tmpdir(),"op-preflight-"));
  await writeFile(join(cwd,"package.json"), JSON.stringify({scripts:{start:"never execute"}}));
  const events:string[]=[];
  const server=createOpenpouchServer({baseCtx:{cwd,env:{OPENPOUCH_API_KEY:"fixture-only"},
    createAdapter:(_,key)=>({...stubAdapter,id:"openpouch-run" as const,
      availability:async()=>{
        events.push(key==="anonymous"?"public":"wrong");
        return {ok:true,version:1,scope:"new",anonymous:true,static:"open",build:"open",dynamic:"full",supportsExactUpdate:true};
      },
      instantDeploy:async()=>{events.push("upload");throw Error("unexpected");}
    })}});
  const [a,b]=InMemoryTransport.createLinkedPair();
  const client=new Client({name:"preflight",version:"0"});
  await server.connect(b);
  await client.connect(a);
  try {
    const reply=await client.callTool({name:"openpouch_deploy",arguments:{cwd,dir:"."}});
    expect(events).toEqual(["public"]);
    expect(reply.isError).toBe(true);
    const data=JSON.parse((reply.content as Array<{text:string}>).at(-1)!.text);
    expect(data).toMatchObject({ok:false,error:{preflight:{lane:"dynamic",reason:"full",uploaded:false}}});
    expect(JSON.stringify(reply)).not.toContain("fixture-only");
  } finally {await client.close();await server.close();}
});

it("checks anonymous waiting separately and preserves the strict update contract", async () => {
  const cwd = await mkdtemp(join(tmpdir(),"op-guest-tool-"));
  const home = await mkdtemp(join(tmpdir(),"op-guest-tool-home-"));
  await writeFile(join(cwd,"package.json"), JSON.stringify({name:"demo"}));
  await writeFile(join(cwd,"server.js"), 'require("http").createServer((q,s)=>s.end("hi")).listen(process.env.PORT)');
  const events:string[]=[];
  let offered=false;
  const server=createOpenpouchServer({baseCtx:{cwd,env:{OPENPOUCH_HOME:home},probeUrl:async()=>({healthy:true,status:200,detail:"ok"}),
    createAdapter:(_,key)=>({...stubAdapter,id:"openpouch-run" as const,
      availability:async()=>{
        events.push(key==="anonymous"?"public":"wrong");
        return {ok:true,version:1,scope:"new",anonymous:true,static:"open",build:"open",dynamic:"full",supportsExactUpdate:true,
          ...(offered ? {isolatedNode:"open"} : {})};
      },
      instantDeploy:async()=>{
        events.push("ordinary");
        return {id:"demo-ab12cd",slug:"demo-ab12cd",url:"https://demo-ab12cd.openpouch.sh",
          status:"live",ownership:"anonymous",kind:"dynamic",expiresAt:"2099-01-01T00:00:00Z",
          runtimeProfile:"isolated-node",updates:"claim-then-compatible-revision"};
      }
    })}});
  const [a,b]=InMemoryTransport.createLinkedPair();
  const client=new Client({name:"guest",version:"0"});
  await server.connect(b);
  await client.connect(a);
  try {
    const name="openpouch_deploy";
    const tools=(await client.listTools()).tools;
    const props=(n:string)=>tools.find(t=>t.name===n)?.inputSchema.properties;
    expect(props(name)).toMatchObject({waitForCapacitySeconds:{minimum:1,maximum:2700,type:"integer"}});
    expect(props("openpouch_update")).toMatchObject({waitForCapacitySeconds:{minimum:1,maximum:900,type:"integer"}});
    expect((await client.callTool({name:"openpouch_update",arguments:{cwd,app:"demo",slug:"demo-ab12cd",waitForCapacitySeconds:1}})).isError).toBe(true);
    for(const seconds of ["20",0,2701,1.5]) {
      expect((await client.callTool({name,arguments:{cwd,waitForCapacitySeconds:seconds}})).isError).toBe(true);
    }
    expect(events).toHaveLength(0);
    const stopped=await client.callTool({name,arguments:{cwd,waitForCapacitySeconds:1}});
    expect(stopped.isError).toBe(true);
    expect(JSON.stringify(stopped)).toContain("timeout");
    offered=true;
    const ready=await client.callTool({name,arguments:{cwd,waitForCapacitySeconds:2700}});
    expect(events).toEqual(["public","public","public","ordinary"]);
    expect(ready.isError).not.toBe(true);
    expect(JSON.stringify(ready)).toContain("isolated-node");
  } finally {await client.close();await server.close();}
});

it("passes a structured startup result to an agent with no second upload", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "op-guest-tool-"));
  const home = await mkdtemp(join(tmpdir(), "op-guest-tool-home-"));
  await writeFile(join(cwd, "package.json"), JSON.stringify({ name: "demo" }));
  await writeFile(join(cwd, "server.js"), 'require("http").createServer((q,s)=>s.end("hi")).listen(process.env.PORT)');
  let uploads = 0;
  const startup = { phase: "readiness", target: "health", reason: "status", status: 503 };
  const server = createOpenpouchServer({ baseCtx: { cwd, env: { OPENPOUCH_HOME: home },
    createAdapter: () => ({ ...stubAdapter, id: "openpouch-run" as const,
      availability: async () => ({ ok: true, version: 1, scope: "new", anonymous: true,
        static: "open", build: "open", dynamic: "open", supportsExactUpdate: true }),
      instantDeploy: async () => {
        uploads++;
        throw Object.assign(new Error("probe failed"), {
          category: "provider", status: 422, fix: "Check the health path", startup,
        });
      }
    }) } });
  const [a,b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "guest", version: "0" });
  await server.connect(b);
  await client.connect(a);
  try {
    const reply = await client.callTool({ name: "openpouch_deploy", arguments: { cwd, dir: "." } });
    expect(reply.isError).toBe(true);
    const data = JSON.parse((reply.content as Array<{ text: string }>).at(-1)!.text);
    expect(data.error.startup).toEqual(startup);
    expect(data.error.failureLogs).toBeUndefined();
    expect(data.error.fix).toContain("health path");
    expect(uploads).toBe(1);
  } finally { await client.close(); await server.close(); }
});

it.each([true, false])("preserves confirmed active update phase for agents (%s)", async updateStarted => {
  const {createRunAdapter} = await import("@openpouch/adapter-run");
  const cwd = await mkdtemp(join(tmpdir(),"op-same-origin-help-"));
  await writeFile(join(cwd,"package.json"),JSON.stringify({name:"demo",main:"server.js"}));
  await writeFile(join(cwd,"server.js"),"console.log(1)");
  const calls:string[] = [];
  const slug="old-abc123", app="studio", revision="a".repeat(32);
  const item={id:slug,slug,app,status:"live",url:"https://"+slug+".openpouch.sh",kind:"dynamic",runtimeStatus:"running",
    supportsExactUpdate:true,revision,expiresAt:"2099-01-02T03:04:05.000Z"};
  const hosted=createRunAdapter({apiBase:"https://openpouch.sh",apiKey:"fixture",fetchImpl:async (target,init) => {
    calls.push("post");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    const fix = (updateStarted ? "The build counted toward your limit. " : "No build was started or counted. ") +
      "The original link is unchanged. Do not retry automatically. Confirm all sessions have ended, then check the exact link and revision before another upload.";
    return Object.defineProperty(Response.json({ok:false,app,url:item.url,updateStarted,fix,
      error:"active runtime request — drain connections before updating"},{status:409}),"url",{value:String(target)});
  }});
  const adapter={ ...hosted, listDeployments:async () => { calls.push("owner");return [item]; },
    updateAvailability:async () => { calls.push("check"); return "open"; } };
  const server=createOpenpouchServer({baseCtx:{cwd,env:{OPENPOUCH_API_KEY:"fixture"},createAdapter:()=>adapter}});
  const [a,b]=InMemoryTransport.createLinkedPair();
  const client=new Client({name:"test-agent",version:"0"});
  await server.connect(b);
  await client.connect(a);
  try{
    const reply=await client.callTool({name:"openpouch_update",arguments:{slug,app,ifRevision:revision}});
    expect(reply.isError).toBe(true);
    const parsed=parseText(reply) as {error:{fix:string}};
    expect(parsed.error.fix).toContain(updateStarted ? "The build counted" : "No build was started");
    expect(parsed.error.fix).toContain("Do not retry automatically");
    expect(parsed.error.fix).toContain("openpouch_update");
    expect(parsed.error.fix).toContain("openpouch_list");
    expect(parsed.error.fix).not.toContain(slug);
    expect(calls).toEqual(["owner","check","owner","post"]);
  }finally{await client.close();await server.close();}
});

it.each([false, true].flatMap(older => [900, undefined].map(seconds => ({ older, seconds }))))(
  "rechecks the original owner for earlier host $older and wait $seconds", async ({ older, seconds }) => {
  const cwd = await mkdtemp(join(tmpdir(),"op-reviewed-update-"));
  await writeFile(join(cwd,"package.json"),JSON.stringify({name:"demo",main:"server.js"}));
  await writeFile(join(cwd,"server.js"),"console.log(1)");
  const calls:string[] = [];
  const slug="old-abc123", app="studio", revision="a".repeat(32);
  const item={id:slug,slug,app,status:"live",url:"https://"+slug+".openpouch.sh",kind:"dynamic",runtimeStatus:"stopped",
    supportsExactUpdate:true,revision,expiresAt:"2099-01-02T03:04:05.000Z"};
  let state="full";
  const adapter={
    ...stubAdapter,id:"openpouch-run" as const,
    listDeployments:async () => { calls.push("owner");return [item]; },
    updateAvailability:async (expected:unknown) => {
      expect(expected).toEqual({app,slug,url:item.url,revision});
      calls.push("read");
      return older ? "hosted-legacy" : state;
    },
    availability:async () => {
      calls.push("ordinary");
      return {ok:true,version:1,scope:"new",anonymous:true,static:"open",build:"open",
        dynamic:state,supportsExactUpdate:true};
    },
    instantDeploy:async (_:Uint8Array,opts:unknown) => {
      calls.push("update");
      expect(opts).toMatchObject({app,updateOnly:slug,baseRevision:revision});
      return {...item,updated:true,ownership:"account",revision:"b".repeat(32)};
    },
  };
  const server=createOpenpouchServer({baseCtx:{cwd,env:{OPENPOUCH_API_KEY:"fixture"},createAdapter:()=>adapter,
    probeUrl: async () => ({ healthy: true, status: 200, detail: "accepted" })}});
  const [a,b]=InMemoryTransport.createLinkedPair();
  const client=new Client({name:"test-update",version:"0"});
  await server.connect(b);
  await client.connect(a);
  try{
    const request=(waitForCapacitySeconds:unknown)=>client.callTool({name:"openpouch_update",
      arguments:{slug,app,ifRevision:revision,waitForCapacitySeconds}});
    for(const seconds of ["20",0,901,1.5])expect((await request(seconds)).isError).toBe(true);
    expect(calls).toEqual([]);
    const noWait=await request(undefined);
    expect(noWait.isError).toBe(true);
    expect(parseText(noWait)).toMatchObject({ok:false,error:{preflight:{lane:"dynamic",reason:"full",uploaded:false,
      wait:{minSeconds:1,maxSeconds:900}}}});
    expect(calls.splice(0)).toEqual(older?["owner","read","ordinary"]:["owner","read"]);
    const timeout=await request(1);
    expect(timeout.isError).toBe(true);
    expect(parseText(timeout)).toMatchObject({ok:false,error:{preflight:{lane:"dynamic",reason:"timeout",uploaded:false}}});
    expect(calls.splice(0)).toEqual(older?["owner","read","ordinary"]:["owner","read"]);
    state="open";
    expect(parseText(await request(seconds))).toMatchObject({ok:true,updated:true,url:item.url,app});
    expect(calls).toEqual(older?["owner","read","ordinary","owner","update"]:["owner","read","owner","update"]);
  }finally{await client.close();await server.close();}
});
