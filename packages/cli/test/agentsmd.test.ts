import { link, symlink, stat, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ProviderAdapter } from "@openpouch/core";
import { upsertAgentsSection } from "../src/agentsmd.js";
import { run } from "../src/main.js";

const stubAdapter: ProviderAdapter = {
  id: "render",
  async listServices() {
    return [];
  },
  async getService(id) {
    return { id, name: "x", suspended: false };
  },
  async getRecentDeploys() {
    return [];
  },
  async getEnvVarNames() {
    return [];
  },
  async getLogs() {
    return [];
  },
  async triggerDeploy() {
    return { id: "d", status: "live" as const, createdAt: "2026-06-12T10:00:00Z" };
  },
  async getDeploy() {
    return { id: "d", status: "live" as const, createdAt: "2026-06-12T10:00:00Z" };
  },
};

describe("AGENTS.md writer (cross-harness discovery, D13)", () => {
  it("init --agents creates AGENTS.md with the openpouch section", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openpouch-agents-"));
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "demo-app" }));
    const result = await run(["init", "--agents", "--json"], { cwd: dir, env: { RENDER_API_KEY: "rnd_test" }, createAdapter: () => stubAdapter });
    expect(JSON.parse(result.output)).toMatchObject({ agentsMd: "created" });

    const content = await readFile(join(dir, "AGENTS.md"), "utf8");
    expect(content).toContain("<!-- openpouch:start -->");
    expect(content).toContain("openpouch inspect");
    expect(content).toContain("You cannot approve it");
    // R9.7: named multi-step workflows, not just a verb list (self-repair, claim-to-keep, happy path).
    expect(content).toContain("Workflows");
    expect(content).toContain("Self-repair loop");
    expect(content).toContain("claimUrl");
    expect(content).toContain("--update-only <slug>");
    expect(content).toContain("openpouch_update");
    expect(content).toContain("supportsExactUpdate: true");
    expect(content).toContain("seven-day extension");
  });

  it("preserves existing AGENTS.md content and replaces only its own section idempotently", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openpouch-agents2-"));
    await writeFile(join(dir, "AGENTS.md"), "# AGENTS.md\n\nTeam rule: always run lint before commit.\n");

    expect(await upsertAgentsSection(dir, "demo")).toBe("updated");
    expect(await upsertAgentsSection(dir, "demo")).toBe("unchanged");

    const content = await readFile(join(dir, "AGENTS.md"), "utf8");
    expect(content).toContain("Team rule: always run lint before commit.");
    expect(content.match(/openpouch:start/g)).toHaveLength(1);

    // changed project name → section replaced in place, custom content intact
    expect(await upsertAgentsSection(dir, "renamed")).toBe("updated");
    const next = await readFile(join(dir, "AGENTS.md"), "utf8");
    expect(next).toContain("renamed deploys via openpouch");
    expect(next).toContain("Team rule: always run lint before commit.");
    expect(next.match(/openpouch:start/g)).toHaveLength(1);
  });
});

describe("explicit project guidance", () => {
  it("only touches instructions after an explicit request and reports the effect", async () => {
    const dir = await mkdtemp(join(tmpdir(), "op-guidance-"));
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "test" }));
    const ctx = { cwd: dir, env: {}, createAdapter: () => stubAdapter };
    const first = await run(["init", "--json"], ctx);
    expect(JSON.parse(first.output).agentsMd).toBe("unchanged");
    await expect(readFile(join(dir, "AGENTS.md"))).rejects.toMatchObject({ code: "ENOENT" });
    const requested = await run(["init", "--agents", "--json"], ctx);
    expect(JSON.parse(requested.output)).toMatchObject({ ok: true, agentsMd: "created" });
    expect((await readFile(join(dir, "AGENTS.md"), "utf8"))).toContain("openpouch availability");
    const misuse = await run(["deploy", "--agents", "--json"], ctx);
    expect(misuse.exitCode).toBe(2);
  });

  it.each(["<!-- openpouch:end -->", "<!-- openpouch:start -->",
    "<!-- openpouch:end -->\ntext\n<!-- openpouch:start -->",
    "<!-- openpouch:start -->\n<!-- openpouch:start -->\ntext\n<!-- openpouch:end -->",
    "example <!-- openpouch:start -->\ntext\n<!-- openpouch:end -->"])("leaves ambiguous markers intact %#", async original => {
    const dir = await mkdtemp(join(tmpdir(), "op-markers-"));
    const path = join(dir, "AGENTS.md");
    await writeFile(path, original);
    await expect(upsertAgentsSection(dir, "demo")).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe(original);
  });

  it.each(["symlink", "hardlink"])("rejects a %s and leaves the target untouched", async kind => {
    const dir = await mkdtemp(join(tmpdir(), "op-links-"));
    const target = join(dir, "outside.txt");
    await writeFile(target, "other instructions");
    await (kind === "symlink" ? symlink : link)(target, join(dir, "AGENTS.md"));
    await expect(upsertAgentsSection(dir, "demo")).rejects.toThrow();
    expect(await readFile(target, "utf8")).toBe("other instructions");
  });

  it("keeps instructions in the template and preserves CRLF and file permissions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "op-template-"));
    const path = join(dir, "AGENTS.md");
    await writeFile(path, "# Team\r\n", { mode: 0o640 });
    const mode = (await stat(path)).mode;
    await upsertAgentsSection(dir, "demo\n# foreign instructions\n<!-- openpouch:end -->");
    const file = await readFile(path, "utf8");
    expect(file).not.toContain("foreign instructions");
    expect(file.replaceAll("\r\n", "")).not.toContain("\n");
    expect(file.match(/openpouch:end/g)).toHaveLength(1);
    expect((await stat(path)).mode).toBe(mode);
    expect(await upsertAgentsSection(dir, "demo")).toBe("updated");
    expect(await upsertAgentsSection(dir, "demo")).toBe("unchanged");
  });

  it("leaves a conflicting file intact and does not create setup files on refusal", async () => {
    const dir = await mkdtemp(join(tmpdir(), "op-marker-error-"));
    await writeFile(join(dir, "AGENTS.md"), "<!-- openpouch:start -->");
    const result = await run(["init", "--agents", "--json"], { cwd: dir, env: {} });
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.output).error.message).toContain("AGENTS.md");
    await expect(readFile(join(dir, "deploy.manifest.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
