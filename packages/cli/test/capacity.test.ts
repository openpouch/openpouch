import { describe, expect, it } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { nodeAdmission, revisionAdmission, selfContained, validWait } from "../src/capacity.js";

const full = { ok: true, version: 1, scope: "new", anonymous: true, static: "open", build: "open",
  dynamic: "full", supportsExactUpdate: true };
const offer = { ...full, isolatedNode: "open" };
const free = { ...full, dynamic: "open" };
const busy = { ...full, static: "busy", build: "busy", dynamic: "busy" };
const candidate = async () => true;
function clock() {
  let ms = 0;
  return { now: () => ms, jitter: () => 0, pause: async (by: number) => { ms += by; } };
}

describe("bounded capacity wait", () => {
  it.each([-1, 0, 0.1, 1.5, 901, NaN, Infinity])("rejects invalid budget %s", async n => {
    expect(validWait(n)).toBe(false);
    await expect(nodeAdmission(async () => free, { candidate, waitForCapacitySeconds: n })).rejects.toThrow();
  });
  it.each([301, 600, 900])("finds a normal opening after five minutes within %ss", async seconds => {
    const timer = clock(), times: number[] = [];
    const result = await nodeAdmission(async () => {
      times.push(timer.now());
      return timer.now() >= (seconds === 301 ? 300000 : (seconds - 20) * 1000) ? free : full;
    }, { candidate, waitForCapacitySeconds: seconds }, timer);
    expect(result).toEqual(free);
    expect(times.length).toBeLessThanOrEqual(60);
    expect(timer.now()).toBeLessThan(seconds * 1000);
  });
  it("uses at most sixty spaced reads and backs off after five minutes", async () => {
    const timer = clock(), times: number[] = [];
    expect(await nodeAdmission(async () => { times.push(timer.now()); return full; },
      { candidate, waitForCapacitySeconds: 900 }, timer)).toBe("timeout");
    expect(times).toEqual(Array.from({ length: 60 }, (_, i) => i < 30 ? i * 10000 : 300000 + (i - 30) * 20000));
  });
  it("bounds a flapping alternate without burning a long budget on rapid confirmations", async () => {
    const timer = clock(), times: number[] = [];
    const result = await nodeAdmission(async () => {
      times.push(timer.now());
      return timer.now() >= 880000 ? free : times.length % 2 ? offer : full;
    }, { candidate, waitForCapacitySeconds: 900 }, timer);
    expect(result).toEqual(free);
    expect(timer.now()).toBe(880000);
    expect(times.filter((at, i) => at === times[i - 1])).toHaveLength(2);
    expect(times.length).toBeLessThanOrEqual(62);
  });
  it("uses at most thirty spaced reads and no last-second upload", async () => {
    const timer = clock(), times: number[] = [];
    const result = await nodeAdmission(async () => { times.push(timer.now()); return full; },
      { candidate, waitForCapacitySeconds: 300 }, timer);
    expect(result).toBe("timeout");
    expect(times).toEqual(Array.from({ length: 30 }, (_, i) => i * 10000));
  });
  it("checks again after a busy response and never uses an isolated offer that disappears", async () => {
    const timer = clock(), queue = [busy, offer, full, free];
    const result = await nodeAdmission(async () => queue.shift(), {candidate, waitForCapacitySeconds: 60}, timer);
    expect(result).toEqual(free);
    expect(queue).toHaveLength(0);
    expect(timer.now()).toBe(20000);
  });
  it("does not turn a closed gate into a new mutation", async () => {
    const queue = [offer, full, free];
    expect(await nodeAdmission(async () => queue.shift(), {candidate})).toEqual(full);
    expect(queue).toHaveLength(1);
  });
  it("never attempts to execute an unknown server message or retry a failed snapshot", async () => {
    const queue = [busy, { ...full, version: 2 }, free];
    await expect(nodeAdmission(async () => queue.shift(), {candidate,waitForCapacitySeconds: 20}, clock()))
      .rejects.toThrow("availability unknown");
    expect(queue).toHaveLength(1);
  });
  it("does not accept an opening observed at or beyond the deadline", async () => {
    const timer = clock();
    expect(await nodeAdmission(async () => { await timer.pause(1000); return free; },
      {candidate, waitForCapacitySeconds: 1}, timer)).toBe("timeout");
  });
  it("stops a cancelled pause without another query", async () => {
    const abort = new AbortController(), queue = [full, free];
    const timer = { ...clock(), pause: async () => { abort.abort(); throw new Error(); } };
    expect(await nodeAdmission(async () => queue.shift(), {candidate,signal:abort.signal,waitForCapacitySeconds:30}, timer))
      .toBe("cancelled");
    expect(queue).toHaveLength(1);
  });
  it("never spins even if a clock stalls", async () => {
    let calls = 0;
    const timer = { ...clock(), pause: async () => {} };
    expect(await nodeAdmission(async () => (++calls % 2 ? offer : full), {candidate,waitForCapacitySeconds:300}, timer))
      .toBe("timeout");
    expect(calls).toBe(32);
  });
  it.each([{ ...full, anonymous: false }, { ...full, build:"disabled", dynamic:"disabled" },
    { ...full, static:"unavailable", build:"unavailable", dynamic:"unavailable" }])("leaves non-transient state alone %#", async state => {
    let n=0;
    expect(await nodeAdmission(async () => { n++; return state; }, {candidate,waitForCapacitySeconds:120}, clock())).toEqual(state);
    expect(n).toBe(1);
  });
});

describe("predicting an isolated Node preview", () => {
  async function check(pkg: unknown, src: string, extra?: string, bytes = 48) {
    const dir = await mkdtemp(join(tmpdir(),"op-profile-"));
    await writeFile(join(dir,"package.json"), JSON.stringify(pkg));
    await writeFile(join(dir,"server.js"), src);
    const entries = new Map([["package.json","0:1:72"], ["server.js","0:2:98"]]);
    if (extra) entries.set(extra, "0:3:" + bytes);
    return selfContained(dir, entries);
  }
  const main = 'require("node:http").createServer((req,res)=>res.end("ok")).listen(process.env.PORT)';
  it.each([{}, {scripts:{start:"node server.js"}}, {main:"server.js",dependencies:{}}])(
    "can predict a direct local HTTP entry %#", async pkg => {
      expect(await check(pkg, main, "public/hello.png")).toBe(true);
    });
  it.each([{ dependencies: { express: "*" } }, { scripts: { start: "node server.js", prepare: "npm install" } },
    { workspaces: [] }, { scripts:{ start:"node server.js && echo unsafe" } }, {main:"../server.js"},
    {scripts:{start:"node ./server.js"}}, {devDependencies:null}, {scripts:{build:"vite"}}])(
      "does not assume eligibility for complex packages %#", async pkg => {
        expect(await check(pkg, main)).toBe(false);
      });
  it.each(["require('fs')", "process.env.OTHER", "import('node:http')", "fetch('x')", "globalThis", "WebSocket"])(
    "blocks uncertain source %#", async code => expect(await check({}, main + "\n" + code)).toBe(false));
  it.each(["SERVER.js", ".env", "package-lock.json", "yarn.lock", "other.mjs", "a/../secret", "public/a b.jpg", "a".repeat(90)])(
    "blocks uncertain path %#", async path => expect(await check({},main,path)).toBe(false));
  it("checks byte and entry limits before inspecting the folder", async () => {
    expect(await check({}, main, "a.txt", 4194304)).toBe(false);
    const many = new Map([["package.json","0:1:9"]]);
    for (let i=0;i<256;i++) many.set(i+".txt","0:1:9");
    expect(await selfContained("/absent", many)).toBe(false);
  });
});

describe("bounded exact revision wait", () => {
  it("uses a single shared read budget on a confirmed earlier hosted release",async()=>{
    const t=clock();
    const at:number[]=[];
    const result=await revisionAdmission(async s=>{expect(s.aborted).toBe(false);at.push(t.now());return "hosted-legacy";},
      900,undefined,t,async s=>{expect(s.aborted).toBe(false);at.push(t.now());return offer;});
    expect(result).toBe("timeout");
    expect(at).toHaveLength(60);
    expect(at.slice(0,4)).toEqual([0,0,10000,20000]);
    expect(at.at(-1)).toBeLessThan(900000);
  });
  it("waits for ordinary capacity and ignores a separate offer for a fresh app",async()=>{
    const t=clock();
    const steps=[offer, busy, free];
    let reads=0;
    expect(await revisionAdmission(async()=>{reads++;return "hosted-legacy";},21,undefined,t,
      async()=>steps.shift())).toBe("open");
    expect(reads).toBe(1);
    expect(t.now()).toBe(20000);
  });
  it.each([undefined,"open",null,{}, { ...free, supportsExactUpdate:false }, { ...free,scope:"update" },
    { ...free,build:"busy" },{ ...free,version:2 }])("refuses incompatible status %j",async value=>{
    expect(await revisionAdmission(async()=>"hosted-legacy",20,undefined,clock(),async()=>value)).toBe("unknown");
  });
  it("respects cancellation, a changed route and the remaining time on both reads",async()=>{
    let n=0;
    const t=clock();
    const pull=async()=>{n++;return free;};
    const ctl=new AbortController();
    expect(await revisionAdmission(async()=>{ctl.abort();return "hosted-legacy";},20,ctl.signal,t,pull)).toBe("cancelled");
    expect(await revisionAdmission(async()=>{await t.pause(1000);return "hosted-legacy";},1,undefined,t,pull)).toBe("timeout");
    expect(await revisionAdmission(async()=>"hosted-legacy",1,undefined,t)).toBe("unknown");
    const states=["full","hosted-legacy"];
    expect(await revisionAdmission(async()=>states.shift(),11,undefined,t,pull)).toBe("unknown");
    expect(n).toBe(0);
    expect(await revisionAdmission(async()=>"hosted-legacy",1,undefined,t,
      async()=>{await t.pause(1000);return free;})).toBe("timeout");
    const aborted = new AbortController();
    expect(await revisionAdmission(async()=>"hosted-legacy",30,aborted.signal,t,
      async()=>{aborted.abort();return free;})).toBe("cancelled");
  });
  it.each([1, 10, 11, 120, 300, 301, 900])("limits all reads to the %i second budget", async seconds => {
    const timer = clock(), at:number[] = [];
    const result = await revisionAdmission(async signal => {
      expect(signal.aborted).toBe(false);
      at.push(timer.now());
      return at.length % 2 ? "full" : "busy";
    }, seconds, undefined, timer);
    expect(result).toBe("timeout");
    expect(at[0]).toBe(0);
    expect(at.length).toBeLessThanOrEqual(60);
    expect(at.at(-1)).toBeLessThan(seconds*1000);
    for(let i=1;i<at.length;i++) expect(at[i]! - at[i-1]!).toBe(at[i-1]!<300000 ? 10000 : 20000);
  });
  it("only allows a live open decision and ignores time spent after the deadline",async () => {
    const timer = clock();
    const states = ["busy","full","open"];
    expect(await revisionAdmission(async () => states.shift(), 21, undefined, timer)).toBe("open");
    expect(timer.now()).toBe(20000);
    expect(await revisionAdmission(async () => { await timer.pause(1000); return "open"; },1,undefined,timer)).toBe("timeout");
  });
  it("does not spin or swallow abort on a failing check or wait", async () => {
    const ctl = new AbortController();
    const timer = { ...clock(), pause: async () => { ctl.abort(); throw new Error(); } };
    expect(await revisionAdmission(async () => "full",60,ctl.signal,timer)).toBe("cancelled");
    expect(await revisionAdmission(async () => "open",1,ctl.signal,timer)).toBe("cancelled");
    expect(await revisionAdmission(async () => "busy",60,undefined,timer)).toBe("unknown");
    expect(await revisionAdmission(async () => { throw new Error(); },60,undefined,timer)).toBe("unknown");
    await expect(revisionAdmission(async () => "open",901)).rejects.toThrow("invalid capacity wait");
  });
});
