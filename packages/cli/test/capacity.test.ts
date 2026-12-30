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
  it.each([901, 1200, 2100, 2101, 2700])("accepts %i only for a first anonymous preview", async seconds => {
    expect(validWait(seconds)).toBe(false);
    await expect(revisionAdmission(async () => "open", seconds)).rejects.toThrow("invalid capacity wait");
    const timer = clock(), times: number[] = [];
    const result = await nodeAdmission(async () => { times.push(timer.now()); return free; },
      { candidate, waitForCapacitySeconds: seconds }, timer);
    expect(result).toEqual(free);
    expect(times).toEqual([0, 20000]);
  });
  it("rechecks an apparent opening before any long-wait upload and forgets a lost place", async () => {
    const timer = clock(), times: number[] = [];
    const result = await nodeAdmission(async () => {
      times.push(timer.now());
      return timer.now() < 5650 || timer.now() >= 1807000 ? free : full;
    }, { candidate, waitForCapacitySeconds: 2700 }, timer);
    expect(result).toEqual(free);
    expect(times.slice(0, 3)).toEqual([0, 20000, 40000]);
    expect(times.at(-2)).toBeGreaterThanOrEqual(1807000);
    expect(timer.now() - times.at(-2)!).toBe(20000);
    expect(timer.now()).toBeLessThan(2700000);
    expect(times.length).toBeLessThanOrEqual(62);
  });
  it.each([0, 450, 1000])("fits the delayed opening after 30 minutes at jitter %i", async jitter => {
    const timer = { ...clock(), jitter: () => jitter }, times: number[] = [];
    const result = await nodeAdmission(async () => {
      times.push(timer.now());
      return timer.now() >= 1808000 ? free : full;
    }, { candidate, waitForCapacitySeconds: 2700 }, timer);
    expect(result).toEqual(free);
    expect(times.at(-2)).toBeGreaterThanOrEqual(1808000);
    expect(timer.now()).toBeLessThan(2700000);
    expect(times.length).toBeLessThanOrEqual(62);
    expect(times[1]).toBe(20000 + jitter);
    expect(times.at(-2)! - times.at(-3)!).toBe(55000 + jitter);
    expect(timer.now() - times.at(-2)!).toBe(20000 + jitter);
  });
  it.each([0, 500, 1000])("waits through 42 minutes with a one second hole (jitter %i)", async jitter => {
    const timer = { ...clock(), jitter: () => jitter }, times: number[] = [];
    const result = await nodeAdmission(async () => {
      times.push(timer.now());
      const t = timer.now();
      return (t >= 1400000 && t < 1401000) || t >= 2545000 ? free : full;
    }, {candidate, waitForCapacitySeconds: 2700}, timer);
    expect(result).toEqual(free);
    expect(times.length).toBeLessThanOrEqual(62);
    expect(times.at(-2)).toBeGreaterThanOrEqual(2545000);
    expect(times.at(-2)! - times.at(-3)!).toBe(55000 + jitter);
    expect(timer.now() - times.at(-2)!).toBe(20000 + jitter);
    expect(timer.now()).toBeLessThan(2700000);
  });
  it.each([901, 2100, 2101, 2700])("does not upload during a transient 17 second opening (%i)", async seconds => {
    const timer = clock(), times: number[] = [];
    const decision = await nodeAdmission(async () => {
      times.push(timer.now());
      return timer.now() < 17000 ? free : full;
    }, {candidate, waitForCapacitySeconds: seconds}, timer);
    expect(decision).toBe("timeout");
    expect(times.slice(0, 2)).toEqual([0, 20000]);
    expect(times.length).toBeLessThanOrEqual(62);
    expect(times.at(-1)).toBeLessThan(seconds * 1000);
  });
  it.each([0, 500, 1000])("observes the read ceiling under changing pressure at jitter %i", async jitter => {
    const timer = { ...clock(), jitter: () => jitter };
    let n = 0;
    const decision = await nodeAdmission(async () => {
      n++;
      return n <= 2 ? offer : n % 2 ? free : busy;
    }, {candidate: async () => false, waitForCapacitySeconds: 2700}, timer);
    expect(decision).toBe("timeout");
    expect(n).toBe(62);
    expect(timer.now()).toBeLessThan(2700000);
  });
  it("does not confirm ordinary room with a different offer", async () => {
    const queue = [free, offer, full, free, free], timer = clock();
    expect(await nodeAdmission(async () => queue.shift(), {candidate, waitForCapacitySeconds: 901}, timer)).toEqual(free);
    expect(timer.now()).toBe(60000);
    expect(queue).toHaveLength(0);
  });
  it("waits for ordinary capacity to be stable after a withdrawn offer", async () => {
    const queue = [offer, free, free], timer = clock();
    expect(await nodeAdmission(async () => queue.shift(), {candidate, waitForCapacitySeconds: 901}, timer)).toEqual(free);
    expect(timer.now()).toBe(20000);
    expect(queue).toHaveLength(0);
  });
  it("leaves a separately confirmed isolated offer usable without the ordinary delay", async () => {
    const timer = clock(), queue = [offer, offer];
    const decision = await nodeAdmission(async () => queue.shift(), {candidate, waitForCapacitySeconds: 2700}, timer);
    expect(decision).toEqual({ ...offer, dynamic: "open" });
    expect(queue).toHaveLength(0);
    expect(timer.now()).toBe(0);
  });
  it("does not treat a final unconfirmed opening as permission", async () => {
    const timer = clock();
    const status = await nodeAdmission(async () => timer.now() >= 900000 ? free : full,
      {candidate, waitForCapacitySeconds: 901}, timer);
    expect(status).toBe("timeout");
    expect(timer.now()).toBe(900000);
  });
  it("bounds flapping and still has no fallback at the read limit", async () => {
    const timer = clock();
    let count = 0;
    expect(await nodeAdmission(async () => ++count % 2 ? full : free, {candidate, waitForCapacitySeconds: 2700}, timer))
      .toBe("timeout");
    expect(count).toBe(62);
  });
  it("a cancelled confirmation never calls back for another read", async () => {
    const ac = new AbortController(), queue = [free, free];
    const timer = { ...clock(), pause: async (_ms: number, signal?: AbortSignal) => {
      expect(signal).toBe(ac.signal);
      ac.abort();
    }};
    expect(await nodeAdmission(async () => queue.shift(), {candidate, signal: ac.signal, waitForCapacitySeconds: 2700}, timer))
      .toBe("cancelled");
    expect(queue).toHaveLength(1);
  });
  it("does not treat a late or incomplete response as an opening", async () => {
    const timer = clock();
    let count = 0;
    expect(await nodeAdmission(async () => {
      if (++count === 2) await timer.pause(894000);
      return free;
    }, { candidate, waitForCapacitySeconds: 901 }, timer)).toBe("timeout");
    const queue = [free, {ok:true}, free];
    await expect(nodeAdmission(async () => queue.shift(), {candidate, waitForCapacitySeconds: 2700}, clock()))
      .rejects.toThrow("availability unknown");
    expect(queue).toHaveLength(1);
  });
  it.each([busy, full])("drops a prior ordinary observation after pressure %#", async closed => {
    const queue = [free, closed, free, free], timer = clock();
    expect(await nodeAdmission(async () => queue.shift(), {candidate, waitForCapacitySeconds: 2700}, timer)).toEqual(free);
    expect(timer.now()).toBe(60000);
    expect(queue).toHaveLength(0);
  });
  it.each([-1, 0, 0.1, 1.5, 2701, NaN, Infinity])("rejects invalid budget %s", async n => {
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

describe("two consecutive readings for one short isolated offer", () => {
  function logged(jitter = 1000) {
    const times: number[] = [];
    const timer = { ...clock(), jitter: () => jitter };
    function run(states: unknown[], seconds?: number, eligible = true) {
      return nodeAdmission(async () => {
        times.push(timer.now());
        if (!states.length) throw new Error("unexpected request");
        return states.shift();
      }, { candidate: async () => eligible,
        ...(seconds === undefined ? {} : {waitForCapacitySeconds: seconds}) }, timer);
    }
    return { run, timer, times };
  }

  it.each([undefined, 1, 9, 121, 300, 301, 900, 901, 2700])("keeps the previous confirmation at %s", async seconds => {
    const f = logged();
    expect(await f.run([offer, offer], seconds)).toEqual({ ...offer, dynamic: "open" });
    expect(f.times).toEqual([0, 0]);
  });
  it.each([10, 24, 120])("spreads the confirmation only after the offer, budget %i", async seconds => {
    const f = logged();
    expect(await f.run([offer, offer], seconds)).toEqual({ ...offer, dynamic: "open" });
    expect(f.times).toEqual([0, 1500]);
  });
  it("does not make the sole project wait for a normal opening or an invalid gate", async () => {
    for (const value of [free, { ...offer, anonymous: false }]) {
      const f = logged();
      expect(await f.run([value], 24)).toEqual(value.anonymous ? free : { ...full, anonymous: false });
      expect(f.times).toEqual([0]);
    }
    const f = logged();
    expect(await f.run([offer, free], 24, false)).toEqual(free);
    expect(f.times).toEqual([0, 11000]);
  });
  it.each([busy, full])("keeps all checks before the unique upload when the first offer disappears %#", async closed => {
    const f = logged();
    const sequence = [offer, closed, offer, closed, free];
    expect(await f.run(sequence, 24)).toEqual(free);
    expect(f.times).toEqual([0, 1500, 4900, 8400, 19400]);
    expect(sequence).toEqual([]);
  });
  it("never confirms more than two restricted offers and keeps looking for ordinary room", async () => {
    const f = logged();
    const sequence = [offer, busy, offer, full, offer, busy, offer, offer, free];
    expect(await f.run(sequence, 120)).toEqual(free);
    expect(f.times).toEqual([0, 1500, 4900, 8400, 19400, 30400, 41400, 52400, 63400]);
  });
  it("can finish without pacing at zero jitter", async () => {
    const f = logged(0);
    expect(await f.run([offer, full, offer, offer], 24)).toEqual({ ...offer, dynamic: "open" });
    expect(f.times).toEqual([0, 0, 10000, 10000]);
  });
  it("does not spend a confirmation on the wrong kind of opening", async () => {
    const f=logged();
    expect(await f.run([offer, free], 120)).toEqual(free);
    expect(f.times).toEqual([0, 1500]);
    const g=logged();
    expect(await g.run([offer, { ...full, anonymous: false }], 120)).toEqual({ ...full, anonymous: false });
    expect(g.times).toEqual([0, 1500]);
  });
  it("uses the same deadline during inspection", async () => {
    for (const [spent, requests] of [[4000, 2], [4001, 2], [9999, 2], [10000, 1]] as const) {
      const f = logged();
      const decision = await nodeAdmission(async () => {
        f.times.push(f.timer.now());
        return offer;
      }, { candidate: async () => { await f.timer.pause(spent); return true; }, waitForCapacitySeconds: 10 }, f.timer);
      expect(f.times).toHaveLength(requests);
      expect(f.timer.now()).toBe(spent === 4000 ? 5500 : spent);
      if (spent === 10000) expect(decision).toBe("timeout");
      else expect(decision).toEqual({ ...offer, dynamic: "open" });
    }
  });
  it.each([1, 2, 3])("stops a cancellation at pause %i before the next read", async at => {
    const controller = new AbortController();
    const f = logged();
    const readings = [offer, busy, offer, offer];
    let steps = 0;
    const timer = { ...f.timer, pause: async (by: number, signal?: AbortSignal) => {
      expect(signal).toBe(controller.signal);
      if (++steps === at) { controller.abort(); throw new Error("cancel"); }
      await f.timer.pause(by);
    }};
    expect(await nodeAdmission(async () => readings.shift(), {
      candidate, waitForCapacitySeconds: 120, signal: controller.signal
    }, timer)).toBe("cancelled");
    expect(readings).toHaveLength(4 - at);
  });
  it("keeps a second read mandatory and a failed snapshot final", async () => {
    const f=logged();
    await expect(f.run([offer, { ...offer, version: 99 }, offer], 24)).rejects.toThrow("availability unknown");
    expect(f.times).toEqual([0, 1500]);
    const g=logged();
    expect(await g.run([offer, busy, full], 10)).toBe("timeout");
    expect(g.times).toEqual([0, 1500, 4900]);
  });
});

describe("using the remaining first-preview wait", () => {
  function run(seconds: number, reply: (ms: number, n: number) => unknown, delay = 0, jitter = 0) {
    const dates: number[] = [];
    const timer = { ...clock(), jitter: () => jitter };
    const result = nodeAdmission(async () => {
      dates.push(timer.now());
      await timer.pause(delay);
      return reply(timer.now(), dates.length);
    }, {candidate, waitForCapacitySeconds: seconds}, timer);
    return { dates, result, timer };
  }

  it.each([busy, full])("uses a ten-second budget even when the ordinary cadence is longer %#", async blocked => {
    for (const jitter of [0, 500, 1000]) {
      const t = run(10, ms => ms < 5000 ? blocked : free, 100, jitter);
      expect(await t.result).toEqual(free);
      expect(t.dates).toEqual([0, 8000 - 3 * jitter]);
    }
  });
  it.each([10, 20, 30, 120, 200, 320, 480, 600])("can still check near the end of %i seconds", async seconds => {
    const t = run(seconds, ms => ms >= seconds * 1000 - 4000 ? free : full, 0, 0);
    expect(await t.result).toEqual(free);
    expect(t.dates.at(-1)).toBe(seconds * 1000 - 2000);
    expect(t.dates.length).toBeLessThanOrEqual(seconds <= 300 ? 30 : 60);
  });
  it("uses the last opening on the isolated lane only after two valid observations", async () => {
    const t = run(10, (_, n) => n === 1 ? full : offer);
    expect(await t.result).toEqual({ ...offer, dynamic: "open" });
    expect(t.dates).toEqual([0, 8000, 8000]);
    const g = run(10, (_, n) => n === 2 ? offer : full);
    expect(await g.result).toBe("timeout");
    expect(g.dates).toEqual([0, 8000, 8000]);
  });
  it("does not squeeze in a last check without time for a useful response", async () => {
    for (const [seconds, jitter, delay] of [[1, 0, 0], [3, 0, 0], [5, 0, 0], [6, 1000, 1], [10, 500, 4001]]) {
      const t = run(seconds!, () => full, delay!, jitter!);
      expect(await t.result).toBe("timeout");
      expect(t.dates).toEqual([0]);
    }
  });
  it("never asks a third time after a final denial or an error", async () => {
    for (const value of [full, busy, { ...full, anonymous: false }, { ...full, version: 3 }]) {
      const t = run(10, (_, n) => n === 1 ? full : n === 2 ? value : free);
      if (value.version !== 1) await expect(t.result).rejects.toThrow("availability unknown");
      else expect(await t.result).toEqual(value.anonymous ? "timeout" : value);
      expect(t.dates).toEqual([0, 8000]);
    }
  });
  it.each([6, 7, 8, 9, 10, 300, 301, 600, 900])("leaves a response window with jitter, budget %i", async seconds => {
    for (const jitter of [0, 1, 237, 500, 999, 1000]) {
      const t = run(seconds, () => full, 0, jitter);
      expect(await t.result).toBe("timeout");
      expect(t.dates.length).toBeLessThanOrEqual(seconds > 300 ? 60 : 30);
      for (let i = 1; i < t.dates.length; i++) {
        const previous = t.dates[i - 1]!, gap = t.dates[i]! - previous;
        const normal = (previous < 300000 ? 10000 : 20000) + jitter;
        if (gap === normal) continue;
        expect(i).toBe(t.dates.length - 1);
        expect(previous + normal).toBeGreaterThanOrEqual(seconds * 1000);
        expect(gap).toBeGreaterThanOrEqual(4000);
        expect(t.dates[i]!).toBeLessThanOrEqual(seconds * 1000 - 2000);
      }
    }
  });
  it("respects the original deadline and cancellation inside or after the final pause", async () => {
    const f = run(10, (_, n) => n === 1 ? full : free, 2000);
    expect(await f.result).toBe("timeout");
    expect(f.dates).toEqual([0, 8000]);
    for (const step of ["sleep", "read", "late"]) {
      const abort = new AbortController();
      let n = 0;
      const timer = clock();
      const result = await nodeAdmission(async () => {
        if (++n === 1) return full;
        if (step === "read") abort.abort();
        return free;
      }, {candidate, waitForCapacitySeconds: 10, signal: abort.signal},
      { ...timer, pause: async (by: number) => {
        if (step === "sleep") abort.abort();
        await timer.pause(step === "late" ? 10000 : by);
      } });
      expect(result).toBe(step === "late" ? "timeout" : "cancelled");
      expect(n).toBe(step === "read" ? 2 : 1);
    }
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
  it.each([10, 20, 120, 600])("checks a late opening with exactly one authenticated target at %i", async seconds => {
    const t = clock(), dates: number[] = [];
    const result = await revisionAdmission(async s => {
      expect(s.aborted).toBe(false);
      dates.push(t.now());
      return t.now() >= seconds * 1000 - 4000 ? "open" : "full";
    }, seconds, undefined, t);
    expect(result).toBe("open");
    expect(dates.at(-1)).toBe(seconds * 1000 - 2000);
    expect(dates.length).toBeLessThanOrEqual(60);
  });
  it("only waits for the same ordinary lane when the earlier host has no exact route", async () => {
    const t = clock(), dates: number[] = [];
    let privateReads = 0;
    const result = await revisionAdmission(async () => { privateReads++; return "hosted-legacy"; },
      10, undefined, t, async () => { dates.push(t.now()); return offer; });
    expect(result).toBe("timeout");
    expect(privateReads).toBe(1);
    expect(dates).toEqual([0, 8000]);
  });
  it("preserves the original target deadline during the last owner check", async () => {
    for (const cancelled of [false, true]) {
      const t = clock(), controller = new AbortController();
      let reads = 0;
      const result = await revisionAdmission(async () => {
        if (++reads === 1) return "busy";
        if (cancelled) controller.abort();
        await t.pause(2000);
        return "open";
      }, 10, controller.signal, t);
      expect(reads).toBe(2);
      expect(result).toBe(cancelled ? "cancelled" : "timeout");
    }
  });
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
    for (let i = 1; i < at.length; i++) {
      const start = at[i-1]!, normal = start < 300000 ? 10000 : 20000;
      expect(at[i]).toBe(start + normal < seconds * 1000 ? start + normal : seconds * 1000 - 2000);
    }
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
