import { describe, it, expect } from "vitest";
import { link, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selfContained } from "../src/capacity.js";

const stub = 'echo "Error: no test specified" && exit 1';
const server = 'require("node:http").createServer((req,res)=>res.end("ok")).listen(process.env.PORT)';
const base = {name:"example-app", version:"1.0.0", main:"index.js", scripts:{test:stub},
  keywords:[], author:"", license:"ISC", description:""};
const info = {name:base.name, version:base.version, license:base.license};
const empty = {name:base.name, version:base.version, lockfileVersion:3, requires:true, packages:{"":info}};
const canonical = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const key = "package-lock.json";

async function check(pkg: unknown = base, lock: string | Buffer | null = canonical(empty),
  options: {name?: string; link?: "symbolic" | "hard"; absent?: boolean; other?: string;
    mismatch?: string; source?: string} = {}) {
  const dir = await mkdtemp(join(tmpdir(), "op-npm-admission-"));
  try {
    const files = new Map<string,string>();
    async function add(name: string, value: string | Buffer) {
      files.set(name, "0:1:" + (Buffer.byteLength(value) + (name === options.mismatch ? 1 : 0)));
      const path = join(dir, name);
      if (name === key && options.absent) return;
      if (name === key && options.link) {
        const original = join(dir, "original");
        await writeFile(original, value);
        return (options.link === "hard" ? link : symlink)(original, path);
      }
      await writeFile(path, value);
    }
    await add("package.json", typeof pkg === "string" ? pkg : canonical(pkg));
    await add("index.js", options.source ?? server);
    if (lock !== null) await add(options.name ?? key, lock);
    if (options.other) files.set(options.other, "0:1:123");
    return await selfContained(dir, files);
  } finally { await rm(dir, {recursive:true,force:true}); }
}

describe("zero-dependency npm guest admission", () => {
  it("allows default npm init with and without a v3 lock", async () => {
    expect(await check()).toBe(true);
    expect(await check(base, null)).toBe(true);
    expect(await check({...base, scripts:{start:"node index.js"}})).toBe(true);
    expect(await check({...base, scripts:{...base.scripts, start:"node index.js"}})).toBe(true);
    expect(await check({...base, scripts:undefined})).toBe(true);
    expect(await check(JSON.stringify(base), JSON.stringify(empty))).toBe(true);
    expect(await check(canonical(base).replace(/\n/g,"\r\n"), canonical(empty).replace(/\n/g,"\r\n"))).toBe(true);
  });
  it.each([{requires:false}, {version:"1.0.1"}, {lockfileVersion:2}, {name:"other"}, {hasInstallScript:true},
    {dependencies:{}}, {packages:{}}, {packages: {"":info,"node_modules/other":{version:"1.0.1"}}},
    ...[{name:"other"},{version:"1.0.1"},{license:"MIT"},{link:true},{resolved:"file:other"},
      {dependencies:{other:"1.0.0"}},{hasInstallScript:true}].map(m => ({packages:{"":{...info,...m}}}))])(
    "rejects a stale or nonempty lock %#", async fields => {
      expect(await check(base,canonical({...empty,...fields}))).toBe(false);
    });
  it.each(["", "{", "null", "[]", "\uFEFF"+canonical(empty), Buffer.from([255]), " ".repeat(4097),
    canonical(empty).replace("{", '{"name":"different",'),
    canonical(empty).replace('"packages":', '"dependencies":{}, "packages":')])(
    "rejects malformed or ambiguous lock text %#", async lock => expect(await check(base,lock)).toBe(false));
  it.each(["prepare","start:extra","build","pretest","posttest","prestart","poststart","preinstall","install",
    "postinstall","dev","lint","test"])("never runs or assumes an arbitrary %s", async key => {
      const bad = {...base,scripts:{test:stub,[key]:stub + " "}};
      expect(await check(bad)).toBe(false);
      expect(await check(bad,null)).toBe(false);
    });
  it.each([{name:"../other"},{version:"latest"},{scripts:null},{main:null},{private:"true"},{dependencies:{}},
    {scripts:{test:stub,start:"npm install"}},{workspaces:[]},{keywords:[{}]},{author:{}},{type:"unknown"},
    {overrides:{}},{license:"ISC!"},{bundleDependencies:[]},{devDependencies:{other:"*"}},{bin:"run.js"}])(
    "does not widen the profile for uncertain manifests %#", async fields =>
      expect(await check({...base,...fields})).toBe(false));
  it("rejects duplicate keys in the expanded profile", async () => {
    expect(await check(canonical(base).replace("{", '{"scripts":{"prepare":"x"},'))).toBe(false);
  });
  it.each(["npm-shrinkwrap.json","PACKAGE-LOCK.JSON","yarn.lock","public/package-lock.json","pnpm.lock",
    "package-lock.json/a.json","node_modules/app.json"])("does not bypass guards for %s", async other =>
      expect(await check(base,undefined,{other})).toBe(false));
  it.each(["hard","symbolic"] as const)("fails closed for a %s link", async link =>
    expect(await check(base,undefined,{link})).toBe(false));
  it.each([{absent:true},{name:"PACKAGE-LOCK.JSON"},{mismatch:key},{mismatch:"package.json"},
    {source:server+"\nfetch('https://example.invalid')"}])("fails closed for uncertain input %#",
      async options => expect(await check(base,undefined,options)).toBe(false));
});
