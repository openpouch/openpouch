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

describe("cold preview verification", () => {
  const name = "test-a", url = "https://test-a.openpouch.sh";
  const config = { provider: "openpouch-run", serviceId: name, url };
  const entry = { id: name, url, provider: "openpouch-run", kind: "dynamic", status: "live", deployedAt: "2026-12-26T17:00:00Z" };
  const probe = async (option: {
    cfg?: Record<string, unknown>; latest?: Record<string, unknown>; missing?: boolean;
    environment?: "preview" | "production"; path?: string; extra?: object;
    answers?: (number | "absent")[]; afterRead?: (cwd: string) => Promise<void>;
  }) => {
    const { environment = "preview" } = option;
    const cwd = await mkdtemp(join(tmpdir(), "op-wake-"));
    const manifest = { version: 0, project: { name: "test" }, environments: {
      [environment]: { ...config, ...option.cfg },
    }, ...(option.extra ? { healthcheck: option.extra } : {}) };
    const current = { ...entry, environment };
    const log = { version: 0, deployments: [{...current, ...option.latest}, current] };
    await writeFile(join(cwd, "deploy.manifest.json"), JSON.stringify(manifest));
    if (!option.missing) await writeFile(join(cwd, "deploy.evidence.json"), JSON.stringify(log));
    const budgets: number[] = [];
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
      budgets.push(ms);
      return new AbortController().signal;
    });
    const got: string[] = [];
    try {
      vi.stubGlobal("fetch", async (target: string, init: RequestInit) => {
        expect(init.redirect).toBe("manual");
        expect(init.method ?? "GET").toBe("GET");
        got.push(target);
        if (option.afterRead) await option.afterRead(cwd);
        const status = option.answers?.[got.length-1] ?? 200;
        if (status === "absent") throw Error("offline FICTITIOUS_DETAIL");
        return new Response(null, {status});
      });
      const result = await verifyCommand({cwd,env:{}}, environment, option.path);
      expect(got).toHaveLength(budgets.length);
      expect(result.exitCode).toBe(option.answers?.some(x=>x==="absent"||x===502) ? 8 : 0);
      return { result, budgets, got };
    } finally { timeout.mockRestore(); }
  };
  it("uses a single bounded root check for a known live Node preview", async () => {
    const {budgets,got,result} = await probe({});
    expect(got).toEqual([url+"/"]);
    expect(budgets).toEqual([25_000]);
    expect(result.json.evidenceUpdated).toBe(true);
  });
  it("allows wake on the implicit root but never extends the optional check", async () => {
    expect((await probe({extra:{path:"/status",timeoutMs:1523}})).budgets).toEqual([25_000,1523]);
    const once = await probe({path:"/score"});
    expect(once.budgets).toEqual([25_000,10_000]);
    expect(once.got).toEqual([url+"/",url+"/score"]);
    expect((await probe({path:"/"})).budgets).toEqual([25_000]);
  });
  it.each([1,9000,10_000,16_000,40_000])("respects a manifest root timeout of %i", async timeoutMs=>{
    const {budgets} = await probe({extra:{path:"/",expectStatus:204,timeoutMs},answers:[204]});
    expect(budgets).toEqual([timeoutMs]);
  });
  it("leaves the timeout on a configured root including defaulting and one-off overrides",async()=>{
    expect((await probe({extra:{path:"/"}})).budgets).toEqual([10_000]);
    expect((await probe({extra:{path:"/",timeoutMs:123},path:"/"})).budgets).toEqual([10_000]);
    expect((await probe({extra:{path:"/",timeoutMs:1203},path:"/score"})).budgets).toEqual([10_000,10_000]);
  });
  it.each([
    {missing:true},{latest:{kind:"static"}},{latest:{kind:undefined}},
    {latest:{status:"failed"}},{latest:{status:"superseded"}},{latest:{status:"pending"}},
    {latest:{id:"other"}},{latest:{url:url+"/"}},{latest:{provider:"render"}},
    {cfg:{serviceId:undefined}},{cfg:{serviceId:"other"}},{environment:"production" as const},
    {cfg:{url:url+"/"},latest:{url:url+"/"}},{cfg:{provider:"render"},latest:{provider:"render"}},
    ...["api","www","-demo","a.b","a-","a".repeat(64)].map(id=>{
      const address="https://"+id+".openpouch.sh";
      return {cfg:{url:address,serviceId:id},latest:{url:address,id}};
    }),
    ...["http://test-a.openpouch.sh","https://test-a.openpouch.sh:443","https://test-a.openpouch.sh.invalid",
      "https://test-a.openpouch.sh?target=fixture","https://TEST-A.openpouch.sh",
      "https://other.openpouch.sh","https://example.org"].map(address=>({cfg:{url:address},latest:{url:address}})),
  ])("leaves independent verifications alone %#",async option=>{
    expect((await probe(option)).budgets).toEqual([10_000]);
  });
  it.each([["absent",200],[200,"absent"],["absent","absent"]] as const)("avoids blaming the app on %s and %s", async (a,b)=>{
    const {result,got}=await probe({path:"/score", answers:[a,b]});
    expect(result.json.summary).toMatch(/no HTTP status/i);
    expect(result.json.summary).not.toMatch(/FICTITIOUS_DETAIL|has a problem|fix the|deployed again/i);
    expect(result.json.nextStep).toMatch(/same URL.*once.*verify.*stop/i);
    expect(result.human.join("\n")).toContain(result.json.nextStep);
    expect(got).toEqual([url+"/",url+"/score"]);
  });
  it("retains the specific 502 advice and refuses changed evidence",async()=>{
    const {result}=await probe({path:"/score",answers:["absent",502],afterRead:async cwd=>{
      await writeFile(join(cwd,"deploy.evidence.json"),JSON.stringify({version:0,deployments:[]}));
    }});
    expect(result.json.nextStep).toMatch(/HTTP 502/);
    expect(result.json.evidenceUpdated).toBe(false);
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
