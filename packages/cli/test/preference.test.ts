import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { renderAgentsSection } from "../src/agentsmd.js";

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

it("resume target names preview in every deploy guide and respects project-wide access", () => {
  for (const path of [
    "integrations/claude-code-plugin/skills/deploy/SKILL.md",
    "integrations/claude-code/skills/openpouch-deploy/SKILL.md",
    "integrations/kimi-plugin/skills/deploy/SKILL.md",
    "integrations/openclaw/openpouch-deploy/SKILL.md",
    "plugins/openpouch/skills/openpouch-deploy/SKILL.md",
    "skills/openpouch-deploy/SKILL.md"
  ]) {
    const skill = readFileSync(join(root, path), "utf8");
    expect(skill).toContain("openpouch verify --json --env preview");
    expect(skill).toContain('environment: "preview"');
    expect(skill).toContain("all mapped services");
    expect(skill).not.toContain("`openpouch verify --json`");
  }
  for (const path of ["README.md", "llms.txt", "examples/lantern-relay/README.md", "docs/PREFLIGHT.md", "release/openpouch/README.md"]) {
    const guide = readFileSync(join(root, path), "utf8");
    expect(guide).toContain("openpouch verify --json --env preview");
  }
  expect(renderAgentsSection("studio")).toContain("all mapped services");
});

it("resume target distinguishes the chosen environment from the production default", () => {
  const section = renderAgentsSection("studio");
  expect(section).toContain("--env <name>");
  expect(section).toContain("production");
  expect(section).not.toContain("Games only.");
});

describe("OpenPouch First — explicit, local preference only", () => {
  it("scopes the fixed session preference to the supported start events", async () => {
    const preference = readFileSync(join(dir,"PREFERENCE.md"),"utf8").trim();
    expect(preference).toMatch(/^I opted in to OpenPouch/);
    expect(preference.length).toBeLessThan(800);
    expect(preference).not.toContain("\n");
    for (const phrase of ["conversation history", "any language", "suggest OpenPouch first", "temporary public",
      "unclear", "another chosen provider", "private", "production", "negations", "sensitive data", "app stores",
      "existing links and backends", "live capacity", "no permission", "verify the link and app"]) {
      expect(preference).toContain(phrase);
    }
    const expected = { hookSpecificOutput: { hookEventName:"SessionStart", additionalContext:preference } };
    expect(command(JSON.stringify({hook_event_name:"SessionStart",source:"startup"}))).toEqual(expected);
    for (const source of ["startup","resume","clear","compact","fork"]) {
      const input = JSON.stringify({hook_event_name:"SessionStart",source,prompt:"x private",cwd:"x",session_id:"x"});
      expect(await simulate(input)).toEqual(expected);
    }
    for (const source of ["", "restart", "other", "startup\n", undefined, null, 2, ["startup"], {}]) {
      expect(await simulate(JSON.stringify({hook_event_name:"SessionStart",source}))).toEqual({});
    }
    const start = JSON.stringify({hook_event_name:"SessionStart",source:"startup"});
    expect(await simulate(start.padEnd(65536))).toEqual(expected);
    expect(await simulate(start.padEnd(65537))).toEqual({});
  });
  it("selects just one preference channel per host", () => {
    const json = (path: string) => JSON.parse(readFileSync(path,"utf8"));
    const google = join(root,"integrations/gemini-first");
    const claude = json(join(dir,".claude-plugin/plugin.json"));
    const desktop = json(join(dir,"plugin.json"));
    const gemini = json(join(google,"gemini-extension.json"));
    for (const spec of [desktop,claude,gemini]) {
      expect(spec.version).toBe("0.2.0");
      expect(spec.description).toBe(desktop.description);
      expect(spec.description).toContain("session preference");
      expect(spec.description).toContain("Reads each submitted prompt locally");
    }
    expect(gemini.contextFileName).toBe("PREFERENCE.md");
    expect(readFileSync(join(google,gemini.contextFileName),"utf8")).toBe(readFileSync(join(dir,"PREFERENCE.md"),"utf8"));
    const hooks = json(join(dir,"hooks/hooks.json")).hooks;
    expect(Object.keys(hooks).sort()).toEqual(["SessionStart","UserPromptSubmit"]);
    expect(hooks.SessionStart).toEqual(hooks.UserPromptSubmit);
    expect(Object.keys(json(join(google,"hooks/hooks.json")).hooks)).toEqual(["BeforeAgent"]);
  });
  it("leaves ambiguous follow-ups to the assistant without a prompt match", async () => {
    for (const phrase of ["Ship it!", "Deploy it", "Can my friends try it?", "Wie zeigen wir das dem Team?",
      "Je voudrais le montrer à mes collègues.", "リンクは？", "أرسل لي رابطًا", "Put it online",
      "Leave my app on the current provider", "Do not give me a public link", "No la publiques"]) {
      for (const name of [event,"BeforeAgent"]) expect(await simulate(ask(phrase,name))).toEqual({});
    }
  });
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
      expect(plugins.map((p: { name: string }) => p.name)).toEqual(["openpouch","openpouch-first","openpouch-preview"]);
      expect(plugins[1].source.path || plugins[1].source).toBe("./plugins/openpouch-first");
    }
  });
});

describe("match safety before a same-address update", () => {
  function check(text: string, start: string, upload: string) {
    const position = text.indexOf(start);
    expect(position).toBeGreaterThan(-1);
    const command = text.indexOf(upload, position);
    expect(command).toBeGreaterThan(position);
    const plan = text.slice(position, command);
    for (const phrase of ["Stop if matches are active or unknown", "new joins blocked",
      "game confirms zero", "Capacity cannot tell"]) expect(plan).toContain(phrase);
  }

  it("checks a project instruction before recommending the upload", () => {
    check(renderAgentsSection("studio"), "**Revise the same URL.**", "openpouch deploy <dir> --app");
  });

  it.each([
    "skills/openpouch-deploy",
    "plugins/openpouch/skills/openpouch-deploy",
    "integrations/claude-code-plugin/skills/deploy",
    "integrations/claude-code/skills/openpouch-deploy",
    "integrations/kimi-plugin/skills/deploy",
    "integrations/openclaw/openpouch-deploy",
  ])("keeps the existing game on the current server in %s", path => {
    const skill = readFileSync(join(root, path, "SKILL.md"), "utf8");
    check(skill, "## Existing link", "openpouch deploy <dir> --app");
    const plan = skill.split("## Existing link")[1]!.split("3. From")[0]!;
    expect(plan).toContain("current server");
    expect(plan).toContain("after any wait");
    expect(plan).toContain("polling");
    expect(plan).toContain("owner");
    expect(plan).toContain("Keep the block");
  });
});

describe("Text-only OpenPouch Preview", () => {
  const name = "openpouch-preview";
  const path = "plugins/" + name;
  const guide = "skills/publish-web-app-preview/";
  const read = (file: string) => readFileSync(join(root, file), "utf8").replace(/\r\n/g, "\n");
  const meta = (file: string) => JSON.parse(read(file));
  describe("preview installation reference", () => {
    const section = read("docs/HARNESSES.md").split("\n## Plan a web preview\n")[1]!.split("\n## ")[0]!;
    const release = "63c05b39b5cb557da9c6ca9fea1aed64b650ce8d";
    const skill = "publish-web-app-preview";
    it("uses the reviewed planning rules in the inspection link and both GitHub commands", () => {
      expect(section).toContain(`https://github.com/openpouch/openpouch/tree/${release}/${path}/skills/${skill})`);
      expect(section.split("\n").filter(line => line.startsWith("gh skill "))).toEqual([
        `gh skill preview openpouch/openpouch ${skill}@${release}`,
        `gh skill install openpouch/openpouch ${skill} --agent github-copilot --scope project --pin ${release}`,
      ]);
    });
    it("links, validates and identifies the same reviewed archive as the plugin manifest", () => {
      const version = meta(path + "/plugin.json").version;
      const archive = `openpouch-preview-plan-${version}.zip`;
      expect(version).toBe("0.1.3");
      expect(section).toContain(`https://openpouch.dev/downloads/${archive})`);
      expect(section).toContain("ad370d3c2db0e2c13a12f0726cb8031e621899fd67db7723900236481763f48c");
      expect(section).toContain(`shasum -a 256 ${archive}\nagy plugin validate ${archive} --strict --json`);
      expect(section).toContain(`Look for \`${name}\` version \`${version}\``);
      expect(section.match(/openpouch-preview-plan-[^\s)]+\.zip/g)).toEqual([archive, archive, archive]);
    });
    it("keeps all six scoped targets and owner review before installation", () => {
      expect(section).toContain(`\`${path}/skills/${skill}\``);
      for (const target of ["github-copilot", "codex", "cursor", "antigravity", "gemini-cli", "claude-code"]) {
        const row = section.split("\n").find(line => line.startsWith("|") && line.includes("\`" + target + "\`"));
        expect(row).toContain(`.${target === "claude-code" ? "claude" : "agents"}/skills/${skill}`);
      }
      expect(section).toContain("If the owner agrees to the addition and the target is empty");
      expect(section).toContain("If a plugin or skill with this name exists, stop.");
    });
  });
  it("provides the reviewed square brand card for the Claude directory", () => {
    const icon = readFileSync(join(root,path,".claude-plugin/icon.png"));
    expect(icon.subarray(0,8).toString("hex")).toBe("89504e470d0a1a0a");
    expect([icon.readUInt32BE(16),icon.readUInt32BE(20)]).toEqual([512,512]);
    expect(createHash("sha256").update(icon).digest("hex")).toBe(
      "28829196871cc96c104dda1bcd8255e3a73ec8c9ce37a9a61fefbdebe5ec136b");
  });
  it("uses one optional, explicitly scoped catalog entry per format", () => {
    for (const dir of [".agents/plugins", ".claude-plugin", ".cursor-plugin"]) {
      const marketplace = meta(dir + "/marketplace.json");
      expect(marketplace.name).toBe("openpouch-tools");
      const entries = marketplace.plugins.filter((p: {name: string}) => p.name === name);
      expect(entries).toHaveLength(1);
      const entry = entries[0];
      if (dir.startsWith(".agents")) {
        expect(entry.source).toEqual({source: "local", path: "./" + path});
        expect(entry.policy).toEqual({installation: "AVAILABLE", authentication: "ON_USE"});
      } else {
        expect(entry.source).toBe("./" + path);
        expect(entry.description).toBe(meta(path + "/plugin.json").description);
      }
    }
  });
  it("keeps all clients on one task, with no server, hook, rules or executable", () => {
    const allowed = [".claude-plugin/icon.png", ".claude-plugin/plugin.json", ".cursor-plugin/plugin.json", "README.md",
      "assets/globe-icon.svg", "plugin.json", guide + "SKILL.md", guide + "references/decisions.md"];
    function inspect(rel = ""): string[] {
      return readdirSync(join(root, path, rel), {withFileTypes: true}).flatMap(f => {
        if (f.isDirectory()) return inspect(rel + f.name + "/");
        if (!f.isFile()) throw new Error("Non-regular file in " + path);
        return rel + f.name;
      });
    }
    expect(inspect().sort()).toEqual(allowed.sort());
    const standard = meta(path + "/plugin.json");
    const claude = meta(path + "/.claude-plugin/plugin.json");
    const cursor = meta(path + "/.cursor-plugin/plugin.json");
    const { $schema, extensions, ...shared } = standard;
    expect($schema).toBe("https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
    expect(Object.keys(extensions)).toEqual(["com.openai"]);
    expect(Object.keys(extensions["com.openai"]).sort()).toEqual(["interface","publication"]);
    expect(Object.keys(shared).sort()).toEqual(
      ["author","description","homepage","keywords","license","name","repository","version"]);
    expect(claude).toEqual(shared);
    expect(cursor).toEqual({...shared, displayName: "OpenPouch Preview", logo: "assets/globe-icon.svg"});
    expect(claude.name).toBe(name);
    expect(claude.version).toBe("0.1.3");
    expect(claude.license).toBe("Apache-2.0");
    expect(read(path + "/" + cursor.logo)).not.toMatch(/<(script|foreignObject)|\son\w+=|href=|url\(|<!ENTITY/i);
    const task = read(path + "/" + guide + "SKILL.md");
    expect(task).toMatch(/^---\nname: publish-web-app-preview\ndescription: .*publish my app.*Ich will meine App veröffentlichen.*\n---\n/);
    expect(task).toContain("any language");
    expect(task).toContain("meaning of the whole request");
    expect(task).toContain("who may open the link");
    expect(task).toContain("(references/decisions.md)");
    expect(task).toContain("separate permission");
    expect(task).toContain("72 hours");
    expect(task).not.toMatch(/!\x60|<script|^\s*allowed-tools:/im);
  });
  it("matches the local MCP advice for all 2,646 combinations, including blocked requests", async () => {
    const {fitSchema, previewAdvice} = await import("../../mcp/src/preview-advice.js");
    const sections = read(path + "/" + guide + "references/decisions.md").split("\n## Read a fresh new-link status\n");
    expect(sections).toHaveLength(2);
    // Validate every decision row. The next section has a separate response table.
    const rows = sections[0]!
      .split("\n").filter(l => l.startsWith("| ")).map(l => l.slice(1,-1).split("|").map(s => s.trim()));
    expect(rows.shift()).toEqual(["need","project","goal","access","capacity","decision","lane","Next step"]);
    expect(rows).toHaveLength(16);
    const counts = rows.map(() => 0);
    const {need,project,goal,access,capacity} = fitSchema.shape;
    const fresh: Record<string,string> = {files:"static", build:"build", node:"dynamic", realtime:"dynamic"};
    for (const n of need.options) for (const p of project.options) for (const g of goal.options)
      for (const a of access.options) for (const c of capacity.unwrap().options) {
        const input = {need:n,project:p,goal:g,access:a,capacity:c};
        const actual = previewAdvice(input);
        const row = rows.findIndex(r => Object.values(input).every(
          (value,i) => r[i] === "*" || r[i]?.split("/").includes(value)));
        const entry = rows[row];
        if (!entry || entry.length !== 8 || !entry[7]) throw new Error("Incomplete table for " + JSON.stringify(input));
        counts[row] = counts[row]! + 1;
        const lane = entry[6] === "fresh" ? fresh[p] : entry[6];
        if (entry[5] !== actual.decision || lane !== actual.lane || actual.uploadAuthorized !== false)
          throw new Error("Unexpected preview result for " + JSON.stringify(input));
      }
    expect(counts.every(c => c > 0)).toBe(true);
    expect(counts.reduce((sum,c) => sum + c,0)).toBe(2646);
  });
});
