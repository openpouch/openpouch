// Verify actual dist and standalone release entrypoints from an empty directory.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const home = mkdtempSync(join(tmpdir(), "openpouch-artifact-smoke-"));
const env = { PATH: process.env.PATH, HOME: home, TMPDIR: tmpdir() };
const entry = (p) => fileURLToPath(new URL("../" + p, import.meta.url));
const results = [];
function verifyMetadataRules() {
  const read = path => readFileSync(entry(path), "utf8").replace(/\r\n/g, "\n");
  const cli = read("packages/cli/src/commands/instant.ts");
  const daemon = read("packages/run/src/tar.ts");
  const names = (source, set) => {
    const body = source.split("const " + set + " = new Set([")[1]?.split("]);")[0];
    if (!body) throw new Error("Missing file selection rules");
    return JSON.parse("[" + body.trimEnd().replace(/,$/, "") + "]").sort();
  };
  const omit = names(cli,"LOCAL_ONLY"), reject = names(daemon,"PRIVATE_PROJECT_NAMES");
  const clientOnly = new Set([".ds_store",".github",".gitignore",".turbo","node_modules"]);
  const policy = source => source.match(/function localContext\([\s\S]*?\n\}/)?.[0];
  const helper = read("skills/openpouch-deploy/scripts/check.mjs");
  const block = helper.split("const omitted = new Set((")[1]?.split(').split(" "));')[0];
  const helperOmit = block?.match(/"[^"]*"/g)?.map(group => JSON.parse(group)).join("").split(" ").sort();
  if (JSON.stringify(omit) !== JSON.stringify(helperOmit) ||
      JSON.stringify(names(cli,"ROOT_OUTPUT")) !== JSON.stringify(names(helper,"ignoreAtRoot"))) {
    throw new Error("Offline review and CLI omission sets must agree");
  }
  const docs = read("docs/INSTANT-LANE.md").split("omit the following exact basenames.")[1]
    ?.split("```text\n")[1]?.split("\n```")[0]?.split("\n")?.sort();
  if (!policy(cli) || policy(cli) !== policy(daemon) ||
      JSON.stringify(omit) !== JSON.stringify(docs) ||
      JSON.stringify(omit.filter(name => !clientOnly.has(name))) !== JSON.stringify(reject)) {
    throw new Error("Project metadata rules differ across the CLI, host or reference");
  }
}
function verifyDiscovery() {
  const read = p => readFileSync(entry(p), "utf8");
  const metadata = p => JSON.parse(read(p));
  const server = metadata("server.json");
  const cli = metadata("release/openpouch/package.json");
  const mcpPackage = metadata("release/openpouch-mcp/package.json");
  const channel = server.packages?.[0];
  const id = "io.github.openpouch/openpouch";
  if (server.name !== id || mcpPackage.mcpName !== id ||
      channel?.identifier !== mcpPackage.name || mcpPackage.name !== "@openpouch/mcp" ||
      channel.registryType !== "npm" || channel.transport?.type !== "stdio" ||
      ![channel.version, cli.version, mcpPackage.version].every(v => v === server.version) ||
      server.repository?.url !== "https://github.com/openpouch/openpouch" ||
      server.websiteUrl !== "https://openpouch.dev" ||
      !/^OpenPouch\b/.test(server.title) || server.title.length > 100 ||
      !/public preview/i.test(server.description) || !/Node\.js/.test(server.description) ||
      server.description.length > 100) {
    throw new Error("Missing or inconsistent server discovery metadata");
  }
  // Update user-facing links only when the two tested downloads are live.
  const published = "0.7.12"; // Update only after verifying both downloads from an empty installation.
  if (server.version !== "0.7.12") throw new Error("Unexpected release client version");
  const root = "https://github.com/openpouch/openpouch/releases/";
  const archiveBase = root + "download/v" + published + "/";
  // Package instructions stay with their own build. Site links move only after verified release.
  const source = root + "download/v" + server.version + "/";
  const from = bin => "--package=" + source + bin + "-" + server.version + ".tgz";
  const invoke = bin => "npx --yes " + from(bin) + " " + bin;
  const help = spawnSync(process.execPath, [entry("release/openpouch-mcp/openpouch-mcp.js"), "--help"],
    { cwd: home, env, timeout: 15000, encoding: "utf8" });
  const forAgents = read("release/openpouch-mcp/README.md");
  const forShell = read("release/openpouch/README.md");
  const configArgs = '["--yes", "' + from("openpouch-mcp") + '", "openpouch-mcp"]';
  const reg = "claude mcp add openpouch -- " + invoke("openpouch-mcp");
  const probe = 'node - "$HOME/openpouch-tools-' + published + '/node_modules/.bin/openpouch-mcp" ' + published + " <<'NODE'";
  if (help.status !== 0 || !help.stdout.includes("@openpouch/mcp " + server.version + " ") ||
      !help.stdout.includes(reg + "\n") || !help.stdout.includes(invoke("openpouch") + " --help\n") ||
      !help.stdout.includes("human-only") || !forAgents.includes(reg + "\n") ||
      !forAgents.includes("\n" + invoke("openpouch-mcp") + "\n") ||
      forAgents.split(configArgs).length !== 3 || !forShell.includes(invoke("openpouch") + " deploy dist ")) {
    throw new Error("Check bundled help and package guides");
  }
  for (const guide of [help.stdout, forShell, forAgents, ...["README.md", "llms.txt", "docs/MCP.md",
      "docs/CLI.md", "docs/WORKFLOWS.md", "docs/HARNESSES.md"].map(read)]) {
    if (/\bnpx\s+(?:(?:--yes|-y)\s+)?(?:@openpouch\/mcp|openpouch)(?=\s|$|[\x60"'])/.test(guide) ||
        /\["(?:-y|--yes)",\s*"@openpouch\/mcp"\]/.test(guide) ||
        guide.includes("npm_config_cache=.openpouch-npm-cache")) {
      throw new Error("Installer can select an older local package or include a cache in the upload");
    }
  }
  const current = "use-the-" + published.replaceAll(".", "") + "-release";
  const setup = read("docs/HARNESSES.md");
  const lines = read("docs/MCP.md").split("\n").filter(line => line.includes("/node_modules/.bin/openpouch-mcp"));
  if (lines.length !== 1 || lines[0] !== probe || !setup.includes('export PATH="$HOME/openpouch-tools-' + published + '/node_modules/.bin:$PATH"')) {
    throw new Error("The MCP probe must check the same installation and version as the guide");
  }
  for (const file of ["README.md", "llms.txt", "docs/CLI.md", "docs/MCP.md", "docs/HARNESSES.md",
      "integrations/claude-code-plugin/README.md", "integrations/kimi-plugin/README.md",
      "integrations/claude-code/README.md"]) {
    const guide = read(file);
    const targets = [...guide.matchAll(/https:\/\/github\.com\/openpouch\/openpouch\/releases\/download\/[A-Za-z0-9._/-]+/g)].map(r => r[0]);
    const client = archiveBase + "openpouch-" + published + ".tgz";
    const mcp = archiveBase + "openpouch-mcp-" + published + ".tgz";
    const general = ["README.md", "llms.txt", "docs/HARNESSES.md"].includes(file);
    if (targets.some(t => ![client, mcp, archiveBase + "SHA256SUMS"].includes(t)) ||
        (general && (!targets.includes(client) || !guide.includes(root + "tag/v" + published + ")"))) ||
        ((file.startsWith("integrations/") || file === "docs/HARNESSES.md") && !targets.includes(mcp)) ||
        (!file.startsWith("integrations/") && file !== "docs/HARNESSES.md" && !guide.includes("HARNESSES.md#" + current + ")"))) {
      throw new Error("Installer link mismatch in " + file);
    }
  }
  // These are the two standalone GitHub assets, independent of npm registry metadata.
  const expected = new Map([
    ["openpouch-0.7.12.tgz", "8eebcfda82acaf0c99fd989327bdd5da7d750605bf3abf6ed587d6f53e04e43a"],
    ["openpouch-mcp-0.7.12.tgz", "5fe08404db950b6aca9d5dc85a6f2589a46c5286877d9daa9e98ae3736385444"],
  ]);
  const stamps = [...setup.matchAll(/^([a-f0-9]{64})  (openpouch(?:-mcp)?-[\d.]+\.tgz)$/gm)];
  if (stamps.length !== 2 || stamps.some(([, hash, name]) => expected.get(name) !== hash) || new Set(stamps.map(r => r[1])).size !== 2 ||
      ["openpouch", "openpouch-mcp"].some(name => !stamps.some(r => r[2] === name + "-" + published + ".tgz")) ||
      !setup.includes("## Use the " + published + " release\n") ||
      !setup.includes("## Use the 0.7.11 release\n") ||
      !setup.includes("## Use the 0.7.10 release\n") ||
      !setup.includes("## Use the 0.7.9 release\n") ||
      !setup.includes("## Use the 0.7.8 release\n") ||
      !setup.includes("## Use the 0.7.7 release\n") ||
      !setup.includes("## Use the 0.7.6 release\n") ||
      !setup.includes("## Use the 0.7.5 release\n") ||
      !setup.includes("## Use the 0.7.4 release\n") ||
      !setup.includes("## Use the 0.7.3 release\n") ||
      !setup.includes("## Use the 0.7.2 release\n") ||
      !setup.includes("## Use the 0.7.1 release\n") ||
      !setup.includes("## Use the 0.7.0 release\n") ||
      !setup.includes("## Use the 0.6.0 release\n") ||
      !setup.includes("## Use the 0.5.1 release\n") ||
      !setup.includes("## Use the 0.5.0 release\n") ||
      !setup.includes("](#" + current + ")")) {
    throw new Error("Check release hashes, version and legacy setup links");
  }
  for (const path of ["README.md", "llms.txt", "docs/HARNESSES.md"]) {
    const guidance = read(path);
    if (!guidance.includes("continue-with-a-different-agent") ||
        !guidance.includes("previous-link") ||
        !guidance.includes("a different URL")) {
      throw new Error("Missing saved link guidance in " + path);
    }
    if (!guidance.includes("one-attempt-during-sustained-pressure") ||
        !guidance.includes("only with permission to wait") ||
        !guidance.includes("Existing updates still stop at 900 seconds.")) {
      throw new Error("Missing first-upload limits in " + path);
    }
  }
  const sessionRule = "wait for open WebSockets to close normally";
  const game = read("examples/lantern-relay/README.md");
  if (!setup.includes(sessionRule) || !setup.includes("CLI.md#confirm-the-environment-after-a-handoff") ||
      !read("docs/WORKFLOWS.md").includes(sessionRule) || !game.includes("HTTP 409") ||
      !game.includes("return to the same URL in both original profiles") ||
      !game.includes("releases/tag/v" + published + ")")) {
    throw new Error("Missing session handoff instructions");
  }
  const texts = [server.description, cli.description, mcpPackage.description];
  for (const dir of ["claude-code", "claude-code-plugin", "kimi-plugin", "openclaw"]) {
    const guide = read("integrations/" + dir + "/README.md");
    if (!guide.includes("0.4.0") || !guide.includes("openpouch_availability") ||
        !guide.includes("openpouch_update") || !guide.includes("--update-only") ||
        !guide.includes("`ifRevision`") || !guide.includes("`waitForCapacitySeconds`")) {
      throw new Error("Unversioned installation or revision guidance for " + dir);
    }
    texts.push(guide);
  }
  for (const [dir, path] of [["claude-code-plugin", ".claude-plugin"], ["kimi-plugin", ".kimi-plugin"]]) {
    const plugin = metadata("integrations/" + dir + "/" + path + "/plugin.json");
    const launch = (dir === "kimi-plugin" ? plugin : metadata("integrations/" + dir + "/.mcp.json")).mcpServers.openpouch;
    const archive = archiveBase + "openpouch-mcp-" + published + ".tgz";
    const label = dir === "kimi-plugin" ? "Kimi plugin " : "Claude Code plugin ";
    const pinned = setup.split("\n").filter(line => line.includes("pin the " + published + " MCP archive."));
    if (pinned.length !== 1 || !pinned[0].includes(label + plugin.version + " ")) {
      throw new Error("Mismatched plugin version for " + dir);
    }
    if (launch.command !== "npx" || launch.args?.join(" ") !== "--yes --package=" + archive + " openpouch-mcp" ||
        !/public preview/i.test(plugin.description)) throw new Error("Check plugin package and description for " + dir);
    texts.push(plugin.description, plugin.interface?.shortDescription ?? "");
  }
  if (texts.some(t => /deploy any (?:app|folder)|no account needed|every deploy returns|npx openpouch deploy --json|\/plugin install openpouch@/i.test(t))) {
    throw new Error("Unsafe or unverified deployment and plugin claims");
  }
}
function verifySkillCopies() {
  const skill = (p) => readFileSync(entry(p), "utf8").replace(/\r\n/g, "\n");
  const main = skill("skills/openpouch-deploy/SKILL.md");
  const helper = skill("skills/openpouch-deploy/scripts/check.mjs");
  for (const word of ["--keep", "--owner", "--resume", "--if-revision", "--receipt", "receiptMatches", "nameSource", "--root-status", "--health-status", "startup", "isolatedOffer", "--wait-for-capacity", "waitForCapacitySeconds"]) {
    if (!main.includes(word) || !skill("docs/PREFLIGHT.md").includes(word)) throw new Error("Missing skill contract " + word);
  }
  for (const sentence of ["--wait-for-capacity 2700", "waitForCapacitySeconds: 2700",
                           "only with permission to wait", "No place is reserved.",
                           "Existing updates still stop at 900 seconds."]) {
    if (!main.includes(sentence)) throw new Error("Missing first-upload safeguard " + sentence);
  }
  for (const sentence of ["previous-link", "Keep the original folder", "match the exact URL",
                          "a different URL", "Never delete local history"]) {
    if (!main.includes(sentence)) throw new Error("Missing saved link safeguard " + sentence);
  }
  if (!helper.includes("suggestedSeconds:120") || !helper.includes("capacityReserved:false") || !helper.includes("receiptMatches") || !helper.includes("stop-and-review-current-state")) {
    throw new Error("Missing local result checks");
  }
  if (!main.includes("Wait for open WebSockets to close normally") || !main.includes("Never force a disconnect")) {
    throw new Error("Missing game connection check");
  }
  if (!main.startsWith("---\nname: openpouch-deploy\ndescription: ") ||
      !skill("skills/openpouch-deploy/agents/openai.yaml").includes("$openpouch-deploy")) {
    throw new Error("Missing portable skill metadata");
  }
  for (const [file, name] of [
    ["plugins/openpouch/skills/openpouch-deploy", "openpouch-deploy"],
    ["integrations/claude-code-plugin/skills/deploy", "deploy"],
    ["integrations/claude-code/skills/openpouch-deploy", "openpouch-deploy"],
    ["integrations/kimi-plugin/skills/deploy", "deploy"],
    ["integrations/openclaw/openpouch-deploy", "openpouch-deploy"],
  ]) {
    if (skill(file + "/scripts/check.mjs") !== helper ||
        skill(file + "/SKILL.md") !== main.replace("name: openpouch-deploy", "name: " + name)) {
      throw new Error("Skill differs from canonical source at " + file);
    }
  }
}
function verifyCatalogs() {
  const read = p => readFileSync(entry(p), "utf8").replace(/\r\n/g, "\n");
  const meta = p => JSON.parse(read(p));
  const plugin = meta("plugins/openpouch/plugin.json");
  const desktop = meta(".agents/plugins/marketplace.json");
  const claude = meta(".claude-plugin/marketplace.json");
  const target = desktop.plugins[0];
  const settings = plugin.extensions?.["com.openai"];
  if (![desktop, claude].every(m => m.name === "openpouch-tools" && m.plugins.length === 3
      && m.plugins[0].name === "openpouch" && m.plugins[1].name === "openpouch-first"
      && m.plugins[2].name === "openpouch-preview")
      || !read("docs/HARNESSES.md").includes("desktop plugin " + plugin.version)
      || target.source.source !== "local" || target.source.path !== "./plugins/openpouch"
      || target.policy.installation !== "AVAILABLE" || target.policy.authentication !== "ON_INSTALL"
      || claude.plugins[0].source !== "./integrations/claude-code-plugin"
      || plugin.name !== target.name || plugin.$schema !== "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"
      || settings?.requires_local_executor !== true || settings.hooks || settings.apps || settings.mcpServers
      || settings.interface?.displayName !== "OpenPouch" || !read("docs/PREFLIGHT.md").includes("--capacity")
      || read("skills/openpouch-deploy/agents/openai.yaml") !== read("plugins/openpouch/skills/openpouch-deploy/agents/openai.yaml")) {
    throw new Error("Unexpected preview catalog or plugin configuration");
  }
  const advisor = "plugins/openpouch-preview/";
  const preview = meta(advisor+"plugin.json");
  const simple = meta(advisor+".claude-plugin/plugin.json");
  const editor = meta(advisor+".cursor-plugin/plugin.json");
  const source = "./plugins/openpouch-preview";
  if (![preview,simple,editor].every(p => p.name === "openpouch-preview" && p.version === "0.1.3"
       && p.description === preview.description && !p.hooks && !p.mcpServers)
      || claude.plugins[2].source !== source || desktop.plugins[2].source?.path !== source
      || desktop.plugins[2].policy?.installation !== "AVAILABLE"
      || desktop.plugins[2].policy?.authentication !== "ON_USE"
      || meta(".cursor-plugin/marketplace.json").plugins[0].source !== source
      || !read(advisor+"skills/publish-web-app-preview/SKILL.md").includes("Ich will meine App veröffentlichen")
      || !read(advisor+"skills/publish-web-app-preview/references/decisions.md").includes("check-availability")
      || !read(advisor+"skills/publish-web-app-preview/references/decisions.md").includes("Keep the original lane status")
      || !read(advisor+"README.md").includes("openpouch-preview@openpouch-tools")) {
    throw new Error("Unexpected text guide or catalog configuration");
  }
  const first = meta("plugins/openpouch-first/plugin.json");
  const second = meta("plugins/openpouch-first/.claude-plugin/plugin.json");
  const gemini = meta("integrations/gemini-first/gemini-extension.json");
  const hook = meta("plugins/openpouch-first/hooks/hooks.json");
  const gHook = meta("integrations/gemini-first/hooks/hooks.json");
  const pref = desktop.plugins[1];
  const exe = first.extensions?.["com.openai"];
  const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
  const localCommand = [{hooks:[{
    type:"command", command:'node "${CLAUDE_PLUGIN_ROOT:?}/hooks/suggest.mjs"', timeout:3
  }]}];
  if (![first, second, gemini].every(p => p.name === "openpouch-first" && p.version === "0.2.0"
           && p.description === first.description && p.description.includes("Reads each submitted prompt locally") && !p.mcpServers && !p.hooks)
      || pref.source.source !== "local" || pref.source.path !== "./plugins/openpouch-first"
      || pref.policy.installation !== "AVAILABLE" || pref.policy.authentication !== "ON_INSTALL"
      || claude.plugins[1].source !== "./plugins/openpouch-first"
      || exe?.hooks !== "./hooks/hooks.json" || !exe.requires_local_executor || exe.apps || exe.mcpServers
      || meta("integrations/claude-code-plugin/.claude-plugin/plugin.json").hooks
      || !same(hook, {hooks:{SessionStart:localCommand,UserPromptSubmit:localCommand}})
      || gemini.contextFileName !== "PREFERENCE.md"
      || read("plugins/openpouch-first/PREFERENCE.md") !== read("integrations/gemini-first/PREFERENCE.md")
      || !same(gHook, {hooks:{BeforeAgent:[{hooks:[{
        name:"openpouch-first", type:"command", command:'node "${extensionPath}/hooks/suggest.mjs"', timeout:3000
      }]}]}})
      || read("plugins/openpouch-first/hooks/suggest.mjs") !== read("integrations/gemini-first/hooks/suggest.mjs")) {
    throw new Error("Unexpected opt-in preference or hook");
  }
}
function cli(path) {
  const r = spawnSync(process.execPath, [entry(path), "inspect", "--json"], {
    cwd: home,
    env,
    encoding: "utf8",
    timeout: 15000,
  });
  let value;
  try {
    value = JSON.parse(r.stdout);
  } catch {}
  if (r.status !== 3 || value?.error?.category !== "env")
    throw new Error(`CLI artifact failed: ${path}`);
  results.push({ artifact: path, passed: true, exit: 3, category: "env" });
}
function mcp(path) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry(path)], {
      cwd: home,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buf = "",
      settled = false;
    const timer = setTimeout(
      () => finish(new Error(`MCP artifact timeout: ${path}`)),
      15000,
    );
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.end();
      child.kill();
      if (error) reject(error);
      else {
        results.push({
          artifact: path,
          passed: true,
          tools: 19,
          approve: false,
        });
        resolve();
      }
    }
    child.on("error", finish);
    child.on("close", () => {
      if (!settled) finish(new Error(`MCP artifact exited early: ${path}`));
    });
    child.stdin.on("error", () => {});
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let at;
      while ((at = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, at);
        buf = buf.slice(at + 1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          finish(new Error(`MCP non-JSON output: ${path}`));
          return;
        }
        if (msg.id === 1) {
          if (!msg.result?.protocolVersion) {
            finish(new Error("MCP initialize failed"));
            return;
          }
          child.stdin.write(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "notifications/initialized",
            }) + "\n",
          );
          child.stdin.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "tools/list",
              params: {},
            }) + "\n",
          );
        }
        if (msg.id === 2) {
          const tools = msg.result?.tools ?? [];
          const names = tools.map((t) => t.name);
          const availability = tools.find(t => t.name === "openpouch_availability");
          const update = tools.find((t) => t.name === "openpouch_update");
          const deploy = tools.find((t) => t.name === "openpouch_deploy");
          finish(
            names.length !== 19 ||
              new Set(names).size !== 19 ||
              availability?.annotations?.readOnlyHint !== true ||
              availability.inputSchema?.additionalProperties !== false ||
              Object.keys(availability.inputSchema.properties ?? {}).length !== 0 ||
              !update?.inputSchema?.required?.includes("slug") ||
              !update.inputSchema.required.includes("app") ||
              update.inputSchema.additionalProperties !== false ||
              deploy?.inputSchema?.additionalProperties !== false ||
              !deploy.inputSchema.properties.app ||
              "slug" in deploy.inputSchema.properties ||
              names.some((n) => /approve|^openpouch_pay$/i.test(n))
              ? new Error("MCP tool contract mismatch")
              : undefined,
          );
        }
      }
    });
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "isolated-smoke", version: "1" },
        },
      }) + "\n",
    );
  });
}
// Check the actual independent server through stdio from a temporary empty
// directory. No live request, no secrets and no access to the user's profile.
function verifyPreviewBundle() {
  const pkg="integrations/preview-check/";
  const check = (v,reason) => {if(!v) throw new Error("Preview Check: "+reason);};
  const gated = spawnSync(process.execPath,[entry(pkg+"build.mjs")],{cwd:home,env,timeout:30000});
  check(gated.status===0,"build");
  const spec=JSON.parse(gated.stdout.toString());
  const manifest=JSON.parse(readFileSync(entry(pkg+"dist/manifest.json"),"utf8"));
  check(spec.version===manifest.version && spec.builtins.join(",")==="node:process","manifest");
  const instructions=readFileSync(entry(pkg+"README.md"),"utf8");
  const sidecar=readFileSync(entry(pkg+"SHA256SUMS"),"utf8").trim();
  check(instructions.includes(spec.sha256) && /^[a-f0-9]{64}  openpouch-preview-check-[0-9.]+\.mcpb$/.test(sidecar) &&
    sidecar.endsWith("-"+spec.version+".mcpb") && instructions.includes(sidecar), "checksums");
  const fit="check_openpouch_preview_fit";
  const live="check_openpouch_availability";
  const opts={goal:"keep",project:"realtime",need:"preview",access:"account",capacity:"full"};
  const requests=[
    {method:"initialize",id:1,params:{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"isolated-test",version:"1"}}},
    {method:"notifications/initialized"},
    {id:2,method:"tools/list",params:{}},
    {id:3,method:"tools/call",params:{name:fit,arguments:opts}},
    {id:4,method:"tools/call",params:{name:"openpouch_update",arguments:{}}},
    {id:5,method:"tools/call",params:{name:fit,arguments:{...opts, goal:"new"}}},
    {id:6,method:"tools/call",params:{name:fit,arguments:{...opts, need:"private"}}},
  ];
  const input=requests.map(r=>JSON.stringify({jsonrpc:"2.0",...r})+"\n").join("");
  const child=spawnSync(process.execPath,[entry(pkg+"dist/server/preview.mjs")],{
    env,cwd:home,input,encoding:"utf8",timeout:12000,
  });
  check(child.status===0&&!child.stderr,"start");
  const responses=child.stdout.trim().split("\n").map(line=>JSON.parse(line));
  const result=id=>responses.find(r=>r.id===id)?.result;
  check(responses.length===6 && result(1)?.serverInfo.name===manifest.name &&
    result(1).serverInfo.version===manifest.version,"identity");
  const tools=result(2)?.tools;
  check(tools?.length===2 && tools.every(t=>[fit,live].includes(t.name)&&t.annotations.readOnlyHint &&
    !t.annotations.destructiveHint&&t.annotations.openWorldHint===(t.name===live)&&t.inputSchema.additionalProperties===false)&&
    new Set(tools.map(t=>t.name)).size===2,"tool set");
  for (const [id,decision] of [[3,"verify-owner"],[5,"wait"],[6,"use-another-environment"]]) {
    const advice=result(id)?.structuredContent;
    check(advice?.decision===decision && advice.uploadAuthorized===false,"advice");
  }
  check(result(4)?.isError===true,"full server must be absent");
  // Both Ubuntu CI jobs have Python. Rebuild the exact archive in memory.
  if (process.env.CI === "true" && process.platform === "linux") {
    const checked = spawnSync("python3", ["-I", "-B", entry(pkg+"pack.py"), "--check"],
      { cwd: home, env, timeout: 15000 });
    check(checked.status === 0, "archive checksum");
  }
}
try {
  verifyPreviewBundle();
  verifyMetadataRules();
  verifyDiscovery();
  verifySkillCopies();
  verifyCatalogs();
  cli("packages/cli/bin/openpouch.js");
  cli("release/openpouch/openpouch.js");
  await mcp("packages/mcp/bin/openpouch-mcp.js");
  await mcp("release/openpouch-mcp/openpouch-mcp.js");
  for (const bundle of [false, true]) {
    const run = spawnSync(process.execPath, [entry("scripts/guest-admission.mjs"), ...(bundle ? ["--bundle"] : [])],
      { cwd: home, env, timeout: 60000, encoding: "utf8" });
    if (run.status !== 0) throw new Error("Local guest admission rehearsal failed");
    const result = JSON.parse(run.stdout);
    if (!result.cliGuest || result.bundle !== bundle || result.stats.length !== 7 || !result.clean)
      throw new Error("Incomplete local admission checks");
    results.push(result);
    const update = spawnSync(process.execPath, [entry("scripts/revision-admission.mjs"), ...(bundle ? ["--bundle"] : [])],
      { cwd: home, env, timeout: 90000, encoding: "utf8" });
    if (update.status !== 0) throw new Error("Local owned update rehearsal failed");
    const receipt = JSON.parse(update.stdout);
    if (!receipt.older || !receipt.exact || receipt.bundle !== bundle || !receipt.protected ||
        !receipt.sameLink || !receipt.oneWrite || receipt.delayMs < 10000 || !receipt.clean)
      throw new Error("Incomplete local owned update checks");
    results.push(receipt);
  }
  console.log(JSON.stringify({ passed: true, results }, null, 2));
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  rmSync(home, { recursive: true, force: true });
}
