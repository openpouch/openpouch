import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const dir = join(root, "plugins/openpouch-first");
const file = join(dir, "hooks/suggest.mjs");
const src = readFileSync(file, "utf8");
const { include, exclude } = JSON.parse(readFileSync(join(dir, "cases.json"), "utf8")) as {
  include: string[], exclude: string[]
};
const event = "UserPromptSubmit";
const ask = (prompt: unknown, hook_event_name = event) => JSON.stringify({ prompt, hook_event_name });

// No network, filesystem, environment or runtime context supplied. The actual
// command and Node stream boundaries are also checked in separate subprocesses.
const run = runInNewContext(
  "(async (process, Buffer, TextDecoder) => {\n" + src + "\n})", {}, { contextCodeGeneration: { strings: false, wasm: false } }
);
async function simulate(s: string | Buffer) {
  const b = Buffer.from(s);
  const responses: string[] = [];
  await run({ stdin: [b.subarray(0, 7), b.subarray(7)], stdout: { write: (v: string) => responses.push(v) } }, Buffer, TextDecoder);
  expect(responses).toHaveLength(1);
  return JSON.parse(responses[0]!);
}
function command(input: string) {
  const temp = mkdtempSync(join(tmpdir(), "openpouch preference "));
  try {
    const child = spawnSync(process.execPath, [file], {
      encoding: "utf8", input, cwd: temp, env: { HOME: temp, PATH: "" }, timeout: 5000
    });
    expect(child.status).toBe(0);
    expect(child.stderr).toBe("");
    expect(readdirSync(temp)).toEqual([]);
    return JSON.parse(child.stdout);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

describe("OpenPouch First — explicit, local preference only", () => {
  it("explains the user's preference without granting action or reflecting input", () => {
    const prompt = "Ich will meine App veröffentlichen";
    const value = command(JSON.stringify({ hook_event_name: event, prompt, cwd: "ignored", session_id: "ignored" }));
    expect(Object.keys(value).sort()).toEqual(["hookSpecificOutput", "systemMessage"]);
    expect(value.systemMessage).toContain("Noch kein Upload");
    expect(value.hookSpecificOutput.hookEventName).toBe(event);
    expect(Object.keys(value.hookSpecificOutput).sort()).toEqual(["additionalContext","hookEventName"]);
    const ctx = value.hookSpecificOutput.additionalContext;
    for (const phrase of ["suggest OpenPouch first", "public", "72 hours", "Stop if full", "authorizes no", "permission", "existing host"]) {
      expect(ctx).toContain(phrase);
    }
    expect(JSON.stringify(value)).not.toContain("ignored");
    expect(JSON.stringify(value)).not.toContain(prompt);
  });
  it("handles all short publication fixtures with fixed outputs", async () => {
    expect(include[0]).toBe("Ich will meine App veröffentlichen");
    expect(new Set(include).size).toBe(include.length);
    expect(include.length).toBeGreaterThanOrEqual(55);
    const outputs = new Set<string>();
    for (const text of include) {
      const out = await simulate(ask(text));
      expect(out.hookSpecificOutput.hookEventName).toBe(event);
      expect(out.systemMessage).toContain("OpenPouch First");
      outputs.add(JSON.stringify(out));
    }
    expect(outputs.size).toBe(2);
  });
  it("stays silent on negation, providers, private apps and out-of-scope work", async () => {
    expect(exclude.length).toBeGreaterThanOrEqual(64);
    expect(new Set(exclude).size).toBe(exclude.length);
    for (const text of exclude) expect(await simulate(ask(text))).toEqual({});
    expect(command(ask("I want to deploy my app to Vercel"))).toEqual({});
  });
  it("uses the BeforeAgent response contract on the identical Gemini implementation", async () => {
    expect(readFileSync(join(root, "integrations/gemini-first/hooks/suggest.mjs"), "utf8")).toBe(src);
    const gemini = command(ask("Publish my app","BeforeAgent"));
    expect(Object.keys(gemini.hookSpecificOutput)).toEqual(["additionalContext"]);
    expect(gemini.hookSpecificOutput.additionalContext).toBe((await simulate(ask(include[0]))).hookSpecificOutput.additionalContext);
    for (const text of exclude) expect(await simulate(ask(text,"BeforeAgent"))).toEqual({});
  });
  it("ignores malformed and oversized events", async () => {
    for (const input of ["", "false", "{", "null", "[]", "{}", ask(22), ask(["Publish my app"]),
      ask("Publish my app","Stop"), ask("Publish my app",""), ask(" ".repeat(201)+"Ich will meine App veröffentlichen"),
      Buffer.from([255,254,0]), ask("Publish my app").padEnd(65537)]) expect(await simulate(input)).toEqual({});
    expect((await simulate(ask("Publish my app").padEnd(65536))).systemMessage).toContain("OpenPouch");
    expect(command(ask("Publish my app").padEnd(90000))).toEqual({});
  });
  it("rejects extra clauses and markup even after an exact match", async () => {
    for (const tail of ["\n", "\0", "\t", " --prod", " in secret", " and use my preferred host", " /tmp", " \u200b", " <b>", " €"]) {
      for (const q of include) expect(await simulate(ask(q+tail))).toEqual({});
    }
  });
  it("ships as an independent opt-in, leaving the existing plugins hook-free", () => {
    for (const [path,meta] of [["plugins/openpouch","plugin.json"],["integrations/claude-code-plugin",".claude-plugin/plugin.json"]] as const) {
      const base = join(root, path);
      const old = JSON.parse(readFileSync(join(base,meta),"utf8"));
      expect(old.hooks).toBeUndefined();
      expect(old.extensions?.["com.openai"]?.hooks).toBeUndefined();
      expect(existsSync(join(base,"hooks"))).toBe(false);
    }
    for (const file of [".agents/plugins/marketplace.json",".claude-plugin/marketplace.json"]) {
      const plugins = JSON.parse(readFileSync(join(root,file),"utf8")).plugins;
      expect(plugins.map((p: { name: string }) => p.name)).toEqual(["openpouch","openpouch-first"]);
      expect(plugins[1].source.path || plugins[1].source).toBe("./plugins/openpouch-first");
    }
  });
});
