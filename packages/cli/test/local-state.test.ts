import { mkdtemp, readFile, writeFile, mkdir, symlink, link, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultPolicy, healthcheckSchema } from "@openpouch/core";
import { approvalScope, ensureGitignored, getApproverSecret, loadApprovals, saveApprovals, signApproval, signatureValid } from "../src/approvals.js";
import { passPolicyGate } from "../src/gate.js";
import { approveCommand } from "../src/commands/approve.js";
import { verifyCommand } from "../src/commands/verify.js";
import { runSmokeChecks } from "../src/deploy-engine.js";

afterEach(() => vi.unstubAllGlobals());
async function setup() {
  const cwd = await mkdtemp(join(tmpdir(), "op-local-state-"));
  const home = await mkdtemp(join(tmpdir(), "op-approver-"));
  const ctx = { cwd, env: { OPENPOUCH_HOME: home }, interactive: { isTTY: true, confirm: async () => true } };
  const scope = await approvalScope(cwd, { provider: "render", serviceId: "fictional" });
  const gate = () => passPolicyGate(ctx, defaultPolicy(), "production", "deploy-production", "fictional", "openpouch prod", scope);
  const pending = await gate(); expect(pending.ok).toBe(false);
  const file = await loadApprovals(cwd); const id = file.requests[0]!.id;
  return { cwd, home, ctx, scope, gate, id };
}
describe("local approval storage boundaries", () => {
  it("consumes one signed approval at most once under concurrent commands", async () => {
    const s = await setup(); expect((await approveCommand(s.ctx, s.id)).exitCode).toBe(0);
    const outcomes = await Promise.all(Array.from({ length: 20 }, () => s.gate()));
    expect(outcomes.filter(x => x.ok)).toHaveLength(1);
    const stored = await loadApprovals(s.cwd); expect(stored.requests.find(x => x.id === s.id)?.status).toBe("consumed");
    expect((await stat(join(s.cwd, ".openpouch"))).mode & 0o777).toBe(0o700);
    expect((await stat(join(s.cwd, ".openpouch/approvals.json"))).mode & 0o777).toBe(0o600);
    expect((await stat(join(s.home, ".openpouch/approver.secret"))).mode & 0o777).toBe(0o600);
  });
  it("does not reuse approval after the target configuration changes", async () => {
    const s = await setup(); await approveCommand(s.ctx, s.id);
    const other = await approvalScope(s.cwd, { provider: "vercel", serviceId: "fictional" });
    const result = await passPolicyGate(s.ctx, defaultPolicy(), "production", "deploy-production", "fictional", "openpouch prod", other);
    expect(result.ok).toBe(false); if (!result.ok) expect(result.result.json.error).toMatchObject({ category: "approval-required" });
    expect((await loadApprovals(s.cwd)).requests.find(x => x.id === s.id)?.status).toBe("approved");
  });
  it("keeps a signed approval unused when the credential preflight fails", async () => {
    const s = await setup(); await approveCommand(s.ctx, s.id);
    const result = await passPolicyGate(s.ctx, defaultPolicy(), "production", "deploy-production", "fictional", "openpouch prod", s.scope, async () => ({ exitCode: 4, json: { ok: false }, human: ["missing credential"] }));
    expect(result.ok).toBe(false); expect((await loadApprovals(s.cwd)).requests.find(x => x.id === s.id)?.status).toBe("approved");
  });
  it("detects identity or project scope tampering in new signatures", async () => {
    const s = await setup(); await approveCommand(s.ctx, s.id);
    const req = (await loadApprovals(s.cwd)).requests[0]!; const secret = (await getApproverSecret(false, s.home))!;
    expect(signatureValid(req, secret)).toBe(true);
    expect(signatureValid({ ...req, approvedBy: "different" }, secret)).toBe(false);
    expect(signatureValid({ ...req, scope: { ...req.scope!, projectRoot: "/different" } }, secret)).toBe(false);
    expect(signatureValid({ ...req, signature: signApproval(req, secret) + "junk" }, secret)).toBe(false);
  });
  it("preserves corrupt state and refuses while a stale lock exists", async () => {
    const s = await setup(); const path = join(s.cwd, ".openpouch/approvals.json");
    await writeFile(path, "fictional-corrupt-state"); await expect(loadApprovals(s.cwd)).rejects.toThrow("invalid approval state");
    expect((await s.gate()).ok).toBe(false); expect(await readFile(path, "utf8")).toBe("fictional-corrupt-state");
    await mkdir(join(s.cwd, ".openpouch/approvals.lock")); expect((await s.gate()).ok).toBe(false);
    expect((await stat(join(s.cwd, ".openpouch/approvals.lock"))).isDirectory()).toBe(true);
  });
  it("refuses symlinked directories, files and hardlinks without overwriting them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "op-links-")); const outside = await mkdtemp(join(tmpdir(), "op-outside-"));
    await writeFile(join(outside, "approvals.json"), '{"version":0,"requests":[]}');
    await symlink(outside, join(dir, ".openpouch"));
    await expect(loadApprovals(dir)).rejects.toThrow(); await expect(saveApprovals(dir, { version: 0, requests: [] })).rejects.toThrow();
    const other = await mkdtemp(join(tmpdir(), "op-links-")); await mkdir(join(other, ".openpouch"));
    await link(join(outside, "approvals.json"), join(other, ".openpouch/approvals.json")); await expect(loadApprovals(other)).rejects.toThrow();
    await symlink(join(outside, "approvals.json"), join(other, ".gitignore")); await expect(ensureGitignored(other)).rejects.toThrow();
    expect(await readFile(join(outside, "approvals.json"), "utf8")).toBe('{"version":0,"requests":[]}');
  });
  it("does not replace an invalid existing approver secret", async () => {
    const home = await mkdtemp(join(tmpdir(), "op-bad-secret-")); await mkdir(join(home, ".openpouch"));
    const path = join(home, ".openpouch/approver.secret"); await writeFile(path, "fictional-invalid");
    await expect(getApproverSecret(true, home)).rejects.toThrow("invalid approver secret");
    expect(await readFile(path, "utf8")).toBe("fictional-invalid");
  });
  it("non-TTY refusal occurs before reading corrupt approval state", async () => {
    const s = await setup(); await writeFile(join(s.cwd, ".openpouch/approvals.json"), "bad");
    const result = await approveCommand({ ...s.ctx, interactive: { isTTY: false, confirm: async () => true } }, s.id);
    expect(result.json.error).toMatchObject({ category: "human-required" });
  });
});
describe("same-origin health paths", () => {
  it.each(["//elsewhere.invalid", "/\\elsewhere.invalid", "/ health", "/ok#fragment", "/" + "x".repeat(2048)])("rejects an unsafe path before fetching (%s)", async path => {
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    expect(healthcheckSchema.safeParse({ path }).success).toBe(false);
    const cwd = await mkdtemp(join(tmpdir(), "op-health-"));
    expect((await verifyCommand({ cwd, env: {} }, "preview", path)).exitCode).toBe(2);
    await expect(runSmokeChecks("https://fixture.invalid", { path, expectStatus: 200, timeoutMs: 1000 })).rejects.toThrow(); expect(fetch).not.toHaveBeenCalled();
  });
  it("reports a redirect as the actual status, without accepting the destination's page", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.invalid" } })); vi.stubGlobal("fetch", fetch);
    const result = await runSmokeChecks("https://fixture.invalid"); expect(result[0]?.passed).toBe(false);
    expect(fetch).toHaveBeenCalledWith("https://fixture.invalid/", expect.objectContaining({ redirect: "manual" }));
  });
});
