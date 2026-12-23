import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createRunAdapter } from "@openpouch/adapter-run";
import { run, type CliContext } from "../src/main.js";
import { upgradeCommand } from "../src/commands/upgrade.js";

const origin = "https://openpouch.sh";
const help = "kontakt@openpouch.dev";
const prices = "https://openpouch.dev/#pricing";
const link = "https://openpouch.dev/pricing?_ptxn=txn_" + "a".repeat(26);
const example = { ok: true, checkoutUrl: link, plan: "starter", founderPricing: false, summary: "remote-only" };

function setup(answer?: () => Response, host = origin) {
  const request = vi.fn(async () => {
    if (!answer) throw new Error("transport-only");
    return answer();
  });
  const ctx: CliContext = {
    cwd: ".",
    env: { OPENPOUCH_API_KEY: randomBytes(32).toString("hex"), OPENPOUCH_RUN_API: host, DO_NOT_TRACK: "1" },
    createAdapter: (_, key) => createRunAdapter({ apiBase: host, apiKey: key, fetchImpl: request }),
  };
  return { ctx, request };
}

describe("checkout handoff", () => {
  it("explains the private handoff without starting a transaction", async () => {
    const { ctx, request } = setup();
    for (const args of [["upgrade", "--help"], ["help", "upgrade", "--json"]]) {
      const result = await run(args, ctx);
      expect(result.exitCode).toBe(0);
      expect(result.output).toMatch(/owner/i);
      expect(result.output).toMatch(/do not retry/i);
      expect(result.output).toContain("whoami");
    }
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ["upgrade", "--plan", "starter", "--plan", "pro"],
    ["upgrade", "--plan", "starter", "pro"],
    ["upgrade", "--plan", "starter\npro"],
    ["upgrade", "--plan=starter", "--force"],
  ])("rejects ambiguous requests locally (%#)", async (...args) => {
    const { ctx, request } = setup();
    const result = await run([...args, "--json"], ctx);
    expect(result.exitCode).toBe(2);
    expect(result.output).not.toMatch(/checkoutUrl|_ptxn|suggestedCommand/);
    expect(request).not.toHaveBeenCalled();
  });

  it("uses the current availability notice before suggesting an account or checkout", async () => {
    const { ctx, request } = setup();
    ctx.env.OPENPOUCH_API_KEY = "anonymous";
    const guest = await upgradeCommand(ctx, "starter");
    expect(guest.exitCode).toBe(4);
    expect(guest.json.summary).toContain(prices);
    expect(guest.json.summary).not.toMatch(/openpouch signup|retry/i);
    const missing = await upgradeCommand(ctx, " ");
    expect(missing.exitCode).toBe(2);
    expect(missing.json.summary).toContain(prices);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    [400, "provider", /plan/i],
    [401, "auth", /account/i],
    [409, "provider", /subscription/i],
    [429, "quota", /limit/i],
    [502, "provider", /unconfirmed/i],
    [503, "provider", /unavailable/i],
  ] as const)("gives a specific next step for HTTP %i with no remote instructions", async (status, category, detail) => {
    const { ctx, request } = setup(() => Response.json({
      ok: false, error: "remote-only", fix: "Try again shortly", logs: "remote-only",
    }, { status }));
    const r = await upgradeCommand(ctx, "starter");
    expect(r.exitCode).toBe(status === 401 ? 4 : 5);
    expect(r.json).toMatchObject({ ok: false, error: { category } });
    expect(r.json.summary).toMatch(detail);
    if (status >= 409) expect(r.json.summary).toContain(help);
    if (status === 409 || status === 502) expect(r.json.summary).toContain("openpouch whoami");
    expect(JSON.stringify(r)).not.toMatch(/remote-only|Try again shortly|checkoutUrl|openpouch signup|suggestedCommand/i);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("answers a lost checkout without switching accounts or suggesting deployment commands", async () => {
    const { ctx, request } = setup();
    delete ctx.env.DO_NOT_TRACK;
    const r = await run(["upgrade", "--plan", "starter", "--json"], ctx);
    expect(r.exitCode).toBe(5);
    expect(JSON.parse(r.output)).toMatchObject({ ok: false, error: { category: "network" } });
    expect(r.output).toContain(help);
    expect(r.output).toContain("openpouch whoami");
    expect(r.output).not.toMatch(/transport-only|openpouch list|checkoutUrl|suggestedCommand|feedbackHint/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    null,
    { ...example, ok: false },
    { ...example, plan: "pro" },
    { ...example, founderPricing: "false" },
    { ...example, checkoutUrl: undefined },
    { ...example, checkoutUrl: "https://example.invalid/pricing" },
    { ...example, checkoutUrl: link + "&other=1" },
    { ...example, checkoutUrl: link + "\n" },
    { ...example, checkoutUrl: link.replace("pricing", "preview") },
    { ...example, checkoutUrl: link.replace("https:", "http:") },
    { ...example, checkoutUrl: link.replace("openpouch.dev", "openpouch.dev.invalid") },
    { ...example, checkoutUrl: link.replace("txn_", "") },
  ])("rejects incomplete or inconsistent checkout results (%#)", async (body) => {
    const { ctx, request } = setup(() => Response.json(body, { status: 201 }));
    const r = await upgradeCommand(ctx, "starter");
    expect(r.exitCode).toBe(5);
    expect(r.json).toMatchObject({ ok: false, error: { category: "provider" } });
    expect(r.json.summary).toContain(help);
    expect(JSON.stringify(r)).not.toMatch(/checkoutUrl|_ptxn|remote-only|suggestedCommand/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([() => new Response("{", { status: 201 }), () => Response.json(example), () => Response.json(example, { status: 202 })])(
    "stops after invalid JSON or a pending result",
    async (response) => {
      const { ctx, request } = setup(response);
      const r = await upgradeCommand(ctx, "starter");
      expect(r.json.ok).toBe(false);
      expect(r.json.summary).toContain("openpouch whoami");
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it("returns no private message if local adapter setup fails", async () => {
    const { ctx, request } = setup();
    ctx.createAdapter = () => { throw new Error("local-only"); };
    const result = await run(["upgrade", "--plan=starter", "--json"], ctx);
    expect(result.exitCode).toBe(5);
    expect(result.output).toContain(help);
    expect(result.output).not.toContain("local-only");
    expect(request).not.toHaveBeenCalled();
  });

  it("uses the owner-approved destination only and keeps the URL out of the summary", async () => {
    const { ctx, request } = setup(() => Response.json(example, { status: 201 }), origin + "/");
    const r = await upgradeCommand(ctx, "starter");
    expect(r.exitCode).toBe(0);
    expect(r.json).toMatchObject({ ok: true, checkoutUrl: link, plan: "starter", founderPricing: false });
    expect(r.json.summary).toMatch(/private/i);
    expect(r.json.summary).not.toContain(link);
    expect(JSON.stringify(r)).not.toContain("remote-only");
    expect(request).toHaveBeenCalledTimes(1);
    const calls: unknown[][] = request.mock.calls;
    expect(calls[0]?.[0]).toBe(origin + "/api/billing/checkout");
    expect(calls[0]?.[1]).toMatchObject({ method: "POST", redirect: "error", cache: "no-store",
      body: JSON.stringify({ plan: "starter" }) });
  });

  it.each(["https://OPENPOUCH.sh:443/", "https://openpouch.sh./", "https://openpouch.sh//"])(
    "recognizes the hosted API at %s",
    async (host) => {
      const { ctx, request } = setup(
        () => Response.json({ ...example, checkoutUrl: "https://example.invalid" }, { status: 201 }), host,
      );
      const result = await upgradeCommand(ctx, "starter");
      expect(result.exitCode).toBe(5);
      expect(result.json.summary).toContain(help);
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps self-hosted billing separate and rejects insecure handoffs", async () => {
    const own = "https://operator.invalid";
    const host = "https://self.invalid";
    const { ctx } = setup(() => Response.json({ ...example, checkoutUrl: own }, { status: 201 }), host);
    expect((await upgradeCommand(ctx, "starter")).json.checkoutUrl).toBe(own);
    for (const payment of ["http://operator.invalid", "https://name@operator.invalid", "javascript:void(0)",
      "https://operator.invalid/\x1b[2J", "https://operator.invalid/\u202e", "https:///operator.invalid"]) {
      const { ctx: bad } = setup(() => Response.json({ ...example, checkoutUrl: payment }, { status: 201 }), host);
      const result = await upgradeCommand(bad, "starter");
      expect(result.exitCode).toBe(5);
      expect(result.json.summary).toMatch(/operator/);
      expect(JSON.stringify(result)).not.toContain("openpouch.dev");
    }
    ctx.env.OPENPOUCH_API_KEY = "anonymous";
    const guest = await upgradeCommand(ctx, "starter");
    expect(guest.json.summary).toMatch(/operator/);
    expect(JSON.stringify(guest)).not.toContain("openpouch.dev");
  });
});
