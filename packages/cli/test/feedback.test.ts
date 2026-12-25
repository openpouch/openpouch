import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { feedbackCommand } from "../src/commands/feedback.js";
import { feedbackOutboxPath } from "../src/feedback.js";
import { run } from "../src/main.js";

const tmpHome = () => mkdtemp(join(tmpdir(), "opfb-"));

describe("openpouch feedback (R10.3 — opt-in, secret-free, no transmission by default)", () => {
  it("records the note to a local outbox and does not transmit (no endpoint configured)", async () => {
    const home = await tmpHome();
    const ctx = { cwd: ".", env: { OPENPOUCH_HOME: home } };
    const r = await feedbackCommand(ctx, "deploy reported live but / was 404");
    expect(r.exitCode).toBe(0);
    expect(r.json).toMatchObject({ ok: true, recorded: true, sent: false });
    const line = (await readFile(feedbackOutboxPath(ctx.env), "utf8")).trim();
    const entry = JSON.parse(line) as Record<string, unknown>;
    expect(entry["message"]).toBe("deploy reported live but / was 404");
    // secret-free: only a timestamp + the human's own note — nothing about the project
    expect(Object.keys(entry).sort()).toEqual(["at", "message"]);
  });

  it("is a no-op when opted out (DO_NOT_TRACK), writing nothing", async () => {
    const home = await tmpHome();
    const ctx = { cwd: ".", env: { OPENPOUCH_HOME: home, DO_NOT_TRACK: "1" } };
    const r = await feedbackCommand(ctx, "anything");
    expect(r.json).toMatchObject({ ok: true, recorded: false, reason: "opt-out" });
    await expect(readFile(feedbackOutboxPath(ctx.env), "utf8")).rejects.toThrow();
  });

  it("usage-errors (exit 2) on empty text", async () => {
    const r = await feedbackCommand({ cwd: ".", env: {} }, "   ");
    expect(r.exitCode).toBe(2);
    expect((r.json.error as { message: string }).message).toContain("no feedback text");
  });
});

describe("feedback delivery (no silent contact)", () => {
  const question = "I need a third demo on Friday.";
  const address = "kontakt@openpouch.dev";

  afterEach(() => { vi.unstubAllGlobals(); });

  it("explains local recording and the separate support path to the owner", async () => {
    const home = await tmpHome();
    const env = { OPENPOUCH_HOME: home };
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    const r = await run(["feedback", question, "--json"], { cwd: home, env });
    const data = JSON.parse(r.output);
    expect(r.exitCode).toBe(0);
    expect(data).toMatchObject({ ok: true, recorded: true, sent: false, delivery: "local" });
    expect(data.summary).toContain("Nothing was sent");
    expect(data.summary).toContain(address);
    expect(data.summary).toContain("owner");
    expect(data.summary).toContain("private");
    expect(data.feedbackHint).toBeUndefined();
    expect(r.output).not.toContain(question);
    expect(f).not.toHaveBeenCalled();
    const file = feedbackOutboxPath(env);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o077).toBe(0);
    expect(JSON.parse(await readFile(file, "utf8")).message).toBe(question);
  });

  it("keeps local output free of note text, including control characters", async () => {
    const home = await tmpHome();
    const env = { OPENPOUCH_HOME: home, OPENPOUCH_FEEDBACK_URL: "   ", OPENPOUCH_RUN_API: "https://openpouch.sh/" };
    const text = question + "\n\u001b[33m";
    const r = await run(["feedback", text], { cwd: home, env });
    expect(r.output).toContain("recorded locally");
    expect(r.output).toContain("Nothing was sent");
    expect(r.output).toContain(address);
    expect(r.output).not.toContain(question);
    expect(r.output).not.toContain("\u001b");
    expect(r.output).not.toContain("Nothing else is needed");
  });

  it("keeps a custom or invalid deployment service separate", async () => {
    const home = await tmpHome();
    for (const host of ["https://service.invalid", "https://openpouch.sh.invalid", "https://openpouch.sh/path", "not a URL"]) {
      const r = await feedbackCommand({ cwd: home, env: { OPENPOUCH_HOME: home, OPENPOUCH_RUN_API: host } }, question);
      const text = JSON.stringify(r);
      expect(text).toContain("hosting operator");
      expect(text).not.toContain(address);
      expect(text).not.toContain(host);
    }
  });

  it("only credits a configured endpoint with accepting the note", async () => {
    const home = await tmpHome();
    const endpoint = "https://receiver.invalid/accept";
    const f = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", f);
    const ctx = { cwd: home, env: { OPENPOUCH_HOME: home, OPENPOUCH_FEEDBACK_URL: endpoint } };
    const r = await feedbackCommand(ctx, question);
    expect(r.json).toMatchObject({ ok: true, recorded: true, sent: true, delivery: "accepted" });
    expect(String(r.json.summary)).toContain("configured");
    expect(String(r.json.summary)).toContain("accepted");
    expect(JSON.stringify(r)).not.toMatch(/openpouch team|receiver\.invalid|I need a third/);
    expect(f).toHaveBeenCalledTimes(1);
    const [url, opts] = f.mock.calls[0]!;
    expect(url).toBe(endpoint);
    expect(opts).toMatchObject({ method: "POST", redirect: "error" });
    const local = JSON.parse(await readFile(feedbackOutboxPath(ctx.env), "utf8"));
    expect(Object.keys(local).sort()).toEqual(["at", "message"]);
    expect(JSON.parse(opts.body)).toEqual(local);
  });

  it.each(["transport", "HTTP"] as const)("keeps %s failures distinct from offline notes without retry", async (failure) => {
    const home = await tmpHome();
    const f = vi.fn();
    if (failure === "transport") f.mockRejectedValue(new Error("synthetic transport detail"));
    else f.mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", f);
    const r = await feedbackCommand({ cwd: home, env: { OPENPOUCH_HOME: home, OPENPOUCH_FEEDBACK_URL: "https://receiver.invalid/" } }, question);
    expect(f).toHaveBeenCalledTimes(1);
    expect(r.json).toMatchObject({ ok: true, recorded: true, sent: false, delivery: "unconfirmed" });
    expect(String(r.json.summary)).toContain("unconfirmed");
    expect(String(r.json.summary)).toContain("retry");
    expect(JSON.stringify(r)).not.toMatch(/synthetic transport detail|receiver\.invalid|Nothing was sent|openpouch team|I need a third/);
  });

  it("never promises contact on failed local persistence or emits a path or a recursive hint", async () => {
    const cwd = await tmpHome();
    await writeFile(join(cwd, ".openpouch"), "fixture");
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    const r = await run(["feedback", question, "--json"], { cwd, env: { OPENPOUCH_HOME: cwd, OPENPOUCH_FEEDBACK_URL: "https://receiver.invalid" } });
    expect(r.exitCode).toBe(1);
    const data = JSON.parse(r.output);
    expect(data.ok).toBe(false);
    expect(data.feedbackHint).toBeUndefined();
    expect(r.output).toContain("Nothing was sent");
    expect(r.output).not.toContain(question);
    expect(r.output).not.toContain(cwd);
    expect(f).not.toHaveBeenCalled();
  });

  it("respects both opt-outs independently of the configured destination", async () => {
    for (const key of ["DO_NOT_TRACK", "OPENPOUCH_NO_FEEDBACK"]) {
      const cwd = await tmpHome();
      const f = vi.fn();
      vi.stubGlobal("fetch", f);
      const env = { OPENPOUCH_HOME: cwd, [key]: " yes ", OPENPOUCH_FEEDBACK_URL: "https://receiver.invalid" };
      const r = await run(["feedback", question, "--json"], { cwd, env });
      expect(JSON.parse(r.output)).toMatchObject({ ok: true, recorded: false, reason: "opt-out" });
      expect(r.output).not.toMatch(/delivery|feedbackHint|kontakt@|I need a third/);
      expect(f).not.toHaveBeenCalled();
      await expect(stat(feedbackOutboxPath(env))).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("tells agents about the local default, configured delivery and excluded details before they write", async () => {
    const ctx = { cwd: ".", env: {} };
    for (const args of [["--help"], ["help", "feedback"], ["help", "feedback", "--json"], ["nope", "--json"]]) {
      const { output } = await run(args, ctx);
      expect(output).toContain("local");
      expect(output).toContain("OPENPOUCH_FEEDBACK_URL");
      expect(output).toContain("private");
      expect(output).not.toContain("sends only your note");
    }
    const empty = await run(["feedback", "--json"], ctx);
    expect(empty.exitCode).toBe(2);
    expect(JSON.parse(empty.output).feedbackHint).toBeUndefined();
    expect(empty.output).toContain("local");
  });

  it("preserves the original 2,000 code-unit limit and never flushes older notes", async () => {
    const cwd = await tmpHome();
    const env = { OPENPOUCH_HOME: cwd };
    const f = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", f);
    await feedbackCommand({ cwd, env }, "x".repeat(2057));
    const r = await feedbackCommand({ cwd, env: { ...env, OPENPOUCH_FEEDBACK_URL: "https://receiver.invalid" } }, question);
    const entries = (await readFile(feedbackOutboxPath(env), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(entries).toHaveLength(2);
    expect(entries[0].message).toBe("x".repeat(2000));
    expect(f).toHaveBeenCalledTimes(1);
    expect(JSON.parse(f.mock.calls[0]![1].body).message).toBe(question);
    expect(r.json.delivery).toBe("accepted");
  });
});

describe("feedbackHint at friction (R10.1 / R10.3 / R10.5a)", () => {
  it("an error result invites optional feedback (agent-legible field)", async () => {
    const json = JSON.parse((await run(["nope", "--json"], { cwd: ".", env: {} })).output) as Record<string, unknown>;
    expect(json["ok"]).toBe(false);
    expect(String(json["feedbackHint"])).toContain("openpouch feedback");
  });
  it("is suppressed entirely when opted out", async () => {
    const json = JSON.parse((await run(["nope", "--json"], { cwd: ".", env: { DO_NOT_TRACK: "1" } })).output) as Record<string, unknown>;
    expect(json["feedbackHint"]).toBeUndefined();
  });
  it("never appears on a successful command (no friction)", async () => {
    const json = JSON.parse((await run(["--version", "--json"], { cwd: ".", env: {} })).output) as Record<string, unknown>;
    expect(json["feedbackHint"]).toBeUndefined();
  });
});
