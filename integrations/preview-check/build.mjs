// Build an independent, inspectable Node.js server. No deployment client,
// project readers, credentials, environment overrides or installation hooks.
import { build } from "esbuild";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("../../", import.meta.url));
const here = dirname(fileURLToPath(import.meta.url));
const read = (file) => readFile(join(root, file), "utf8");
const manifestSource = await read("integrations/preview-check/manifest.json");
const manifest = JSON.parse(manifestSource);
const out = resolve(here, "dist");
const entry = "integrations/preview-check/entry.mjs";
const script = "server/preview.mjs";
assert.equal(manifest.name, "openpouch-preview-check");
assert.match(manifest.version, /^0\.\d+\.\d+$/);
assert.deepEqual(manifest.server, {
  type: "node",
  entry_point: script,
  mcp_config: { command: "node", args: ["${__dirname}/" + script] },
});
assert.deepEqual(manifest.tools.map((tool) => tool.name).sort(), [
  "check_openpouch_availability",
  "check_openpouch_preview_fit",
]);
assert.equal(manifest.user_config, undefined);
const result = await build({
  absWorkingDir: root,
  entryPoints: [entry],
  platform: "node",
  format: "esm",
  target: "node20",
  bundle: true,
  write: false,
  metafile: true,
  legalComments: "inline",
  charset: "utf8",
  define: { __PREVIEW_CHECK_VERSION__: JSON.stringify(manifest.version) },
});
const outputs = Object.values(result.metafile.outputs);
assert.equal(outputs.length, 1);
assert.deepEqual(
  outputs[0].imports.map((row) => row.path),
  ["node:process"],
);
const files = Object.keys(result.metafile.inputs);
const dependencies = [
  "@modelcontextprotocol/sdk",
  "ajv",
  "ajv-formats",
  "fast-deep-equal",
  "fast-uri",
  "json-schema-traverse",
  "zod",
  "zod-to-json-schema",
];
const core = [entry, "packages/mcp/src/preview-advice.ts", "packages/mcp/src/preview-server.ts"];
const seen = new Set();
for (const path of files) {
  const name = relative(root, resolve(root, path)).split(sep).join("/");
  if (core.includes(name)) {
    seen.add(name);
    continue;
  }
  const dep = dependencies.find((k) => name.startsWith("node_modules/" + k + "/"));
  assert(dep && !name.slice(13).includes("node_modules/"), "Unexpected preview dependency");
  seen.add(dep);
}
assert.deepEqual(seen, new Set([...core, ...dependencies]));
const licenseTexts = [];
for (const dep of dependencies) {
  const base = "node_modules/" + dep + "/";
  const meta = JSON.parse(await read(base + "package.json"));
  assert.equal(meta.name, dep);
  const text = await read(base + "LICENSE");
  assert(text.trim().length > 100);
  licenseTexts.push(dep + " " + meta.version + " (" + meta.license + ")\n\n" + text.trim());
}
const bytes = result.outputFiles[0].contents;
const payloads = {
  "manifest.json": manifestSource,
  LICENSE: await read("LICENSE"),
  NOTICE: await read("NOTICE"),
  "THIRD-PARTY-NOTICES.txt": licenseTexts.join("\n\n\n") + "\n",
  [script]: bytes,
};
await mkdir(dirname(join(out, script)), { recursive: true });
for (const [file, contents] of Object.entries(payloads)) await writeFile(join(out, file), contents);
console.log(
  JSON.stringify({
    version: manifest.version,
    files: Object.keys(payloads).sort(),
    builtins: outputs[0].imports.map((row) => row.path),
    sources: core,
    dependencies,
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  }),
);
