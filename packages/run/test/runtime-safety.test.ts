import { mkdtemp, mkdir, readFile, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Orchestrator } from "../src/orchestrator.js";
import { PortPool } from "../src/ports.js";
import { RuntimeEnv } from "../src/runtime-env.js";
import { Store } from "../src/store.js";
import { FakeEngine, FakeRouter } from "./fakes.js";

const plan = { kind: "dynamic" as const, startCmd: "npm start", hasLockfile: true, reason: "test" };
async function setup(cap = 2, probe: (port: number, path?: string) => Promise<boolean> = async () => true) {
  const dataDir = await mkdtemp(join(tmpdir(), "op-runtime-safety-"));
  const store = new Store({ dataDir }); await store.init();
  const engine = new FakeEngine();
  const orch = new Orchestrator({ store, engine, router: new FakeRouter(), ports: new PortPool(26000, 26020), probe,
    config: { baseDomain: "test.invalid", idleMs: 10, healthTimeoutMs: 0, maxRunningDynamic: cap } });
  return { dataDir, store, engine, orch };
}

describe("runtime boundaries", () => {
  it("cleans orphan build containers before removing shadow files on restart", async () => {
    const { store, engine, orch } = await setup();
    const parent = await store.create({ bytes: 1, fileCount: 1, now: 1 });
    const shadow = await store.create({ bytes: 1, fileCount: 1, now: 1, kind: "dynamic", shadowFor: parent.id });
    await store.update(shadow.id, { containerId: "orphan", runtimeStatus: "building", hostPort: 26000 });
    engine.states.set("orphan", "running");
    Object.assign(engine, { cancelBuild: async (slug: string) => { engine.calls.push(`cancelBuild:${slug}`); } });
    await orch.reconcile(2);
    expect(engine.calls.slice(0, 2)).toEqual([`cancelBuild:${shadow.slug}`, "remove:orphan"]);
    expect(store.get(shadow.id)).toBeUndefined();
    expect(store.get(parent.id)).toBeDefined();
  });

  it("recreates with the original volume key and private environment after reload", async () => {
    const { dataDir, store, engine, orch } = await setup();
    const rec = await store.create({ bytes: 1, fileCount: 1, now: 1, kind: "dynamic", accountId: "acct_test", volumeProject: "shop" });
    const env = { FIXTURE_PASSWORD: "fictional-runtime-proof", EMPTY: "", EQUALS: "a=b" };
    await orch.deployDynamic(rec, plan, store.siteDir(rec.slug), env);
    await engine.remove(rec.containerId!);
    const reloaded = new Store({ dataDir }); await reloaded.init();
    const after = new Orchestrator({ store: reloaded, engine, router: new FakeRouter(), ports: new PortPool(26000, 26020), probe: async () => true,
      config: { baseDomain: "test.invalid", idleMs: 10, healthTimeoutMs: 0, maxRunningDynamic: 2 } });
    await after.reconcile(10);
    expect(engine.createSpecs.get(rec.slug)).toMatchObject({ env, volumeKey: "acct_test/shop" });
    expect(reloaded.get(rec.id)?.runtimeStatus).toBe("stopped");
    expect(await readFile(join(dataDir, "registry.json"), "utf8")).not.toContain(env.FIXTURE_PASSWORD);
    expect((await stat(join(dataDir, "runtime-env", `${rec.slug}.json`))).mode & 0o777).toBe(0o600);
    expect((await stat(join(dataDir, "runtime-env"))).mode & 0o777).toBe(0o700);
  });

  it("does not recreate a lost legacy container by silently dropping its environment", async () => {
    const { store, engine, orch } = await setup();
    const rec = await store.create({ bytes: 1, fileCount: 1, now: 1, kind: "dynamic" });
    await store.update(rec.id, { containerId: "missing", hostPort: 26000, startCmd: "npm start", runtimeStatus: "running" });
    await orch.reconcile(10);
    expect(store.get(rec.id)?.runtimeStatus).toBe("failed");
    expect(engine.calls.some((v) => v.startsWith("create:"))).toBe(false);
  });

  it("refuses linked private state and linked volume ancestors", async () => {
    const { dataDir, store, orch } = await setup();
    const outside = await mkdtemp(join(tmpdir(), "op-outside-"));
    await symlink(outside, join(dataDir, "runtime-env"));
    await expect(new RuntimeEnv(dataDir).save("app", {})).rejects.toThrow("unsafe runtime");
    await mkdir(join(dataDir, "volumes"));
    await symlink(outside, join(dataDir, "volumes", "acct_test"));
    const rec = await store.create({ bytes: 1, fileCount: 1, now: 1, kind: "dynamic", accountId: "acct_test", volumeProject: "shop" });
    await expect(orch.ensureVolumeDir(rec)).rejects.toThrow("unsafe volume");
  });

  it("protects always-on capacity and rejects another start without stopping it", async () => {
    const { store, engine, orch } = await setup(1);
    const keep = await store.create({ bytes: 1, fileCount: 1, now: 1, kind: "dynamic", alwaysOn: true });
    await orch.deployDynamic(keep, plan, store.siteDir(keep.slug));
    const next = await store.create({ bytes: 1, fileCount: 1, now: 2, kind: "dynamic" });
    await expect(orch.deployDynamic(next, plan, store.siteDir(next.slug))).rejects.toThrow("capacity reserved");
    expect(engine.states.get(keep.containerId!)).toBe("running");
    expect(engine.calls).not.toContain(`stop:${keep.containerId}`);
  });

  it("serializes concurrent starts so a cap of one remains a cap of one", async () => {
    const { store, engine, orch } = await setup(1);
    const records = await Promise.all([1, 2, 3].map((now) => store.create({ bytes: 1, fileCount: 1, now, kind: "dynamic" })));
    await Promise.all(records.map((rec) => orch.deployDynamic(rec, plan, store.siteDir(rec.slug))));
    expect([...engine.states.values()].filter((state) => state === "running")).toHaveLength(1);
    expect(store.list().filter((rec) => rec.runtimeStatus === "running")).toHaveLength(1);
  });

  it("deduplicates concurrent wakes and denies public wake during maintenance", async () => {
    const { store, engine, orch } = await setup();
    const rec = await store.create({ bytes: 1, fileCount: 1, now: 1, kind: "dynamic" });
    await orch.deployDynamic(rec, plan, store.siteDir(rec.slug));
    await orch.stopContainer(rec, 2);
    const before = engine.calls.filter((v) => v.startsWith("start:")).length;
    await Promise.all([1, 2, 3].map(() => orch.ensureRunning(rec, 3)));
    expect(engine.calls.filter((v) => v.startsWith("start:")).length).toBe(before + 1);
    orch.setMaintenance([rec.slug], true);
    await expect(orch.ensureRunning(rec, 4)).rejects.toThrow("maintenance");
  });

  it("requires the custom health path before accepting the container", async () => {
    const paths: string[] = [];
    const { store, engine, orch } = await setup(2, async (_port, path) => { paths.push(path!); return path === "/"; });
    const rec = await store.create({ bytes: 1, fileCount: 1, now: 1, kind: "dynamic" });
    await store.update(rec.id, { healthPath: "/api/health" });
    await expect(orch.deployDynamic(rec, plan, store.siteDir(rec.slug))).rejects.toThrow("did not answer HTTP");
    expect(paths).toEqual(["/", "/api/health"]);
    expect([...engine.states.values()]).not.toContain("running");
  });

  it("redacts supplied environment values from persisted and returned failure logs", async () => {
    const { store, engine, orch, dataDir } = await setup();
    const rec = await store.create({ bytes: 1, fileCount: 1, now: 1, kind: "dynamic" });
    const fictional = "fixture-private-credential";
    engine.buildOk = false; engine.buildLogs = `npm error ${fictional}`;
    try { await orch.deployDynamic(rec, plan, store.siteDir(rec.slug), { FIXTURE_KEY: fictional }); throw new Error("expected failure"); }
    catch (error) { expect(JSON.stringify(error)).not.toContain(fictional); }
    expect(await readFile(join(dataDir, "registry.json"), "utf8")).not.toContain(fictional);
    expect(rec.events.some((event) => event.message.includes("[REDACTED]"))).toBe(true);
  });

  it("keeps state running after a failed stop instead of authorizing data writes", async () => {
    const { store, engine, orch } = await setup();
    const rec = await store.create({ bytes: 1, fileCount: 1, now: 1, kind: "dynamic" });
    await orch.deployDynamic(rec, plan, store.siteDir(rec.slug));
    engine.stop = async () => { throw new Error("fixture stop failure"); };
    await expect(orch.stopContainer(rec, 2)).rejects.toThrow("fixture stop failure");
    expect(rec.runtimeStatus).toBe("running");
  });
});


describe("connection failure hints", () => {
  const err = (code = "ECONNREFUSED") => Object.assign(new Error("synthetic"), { code });
  async function app() {
    const { store, engine, orch } = await setup();
    const rec = await store.create({ bytes: 1, fileCount: 1, now: Date.now(), kind: "dynamic" });
    await orch.deployDynamic(rec, plan, store.siteDir(rec.slug));
    const signal = orch.trackRefusal(rec, rec.hostPort!);
    const state = vi.spyOn(engine, "state");
    const start = vi.spyOn(engine, "start");
    return { store, engine, orch, rec, signal, state, start };
  }

  it("does not consult the engine for ordinary traffic or timeout hints", async () => {
    const { orch, rec, signal, state, start } = await app();
    signal(); signal(err("ETIMEDOUT")); signal(new Error("ECONNREFUSED"));
    orch.trackRefusal(rec, rec.hostPort! + 1)(err());
    expect(await orch.ensureRunning(rec, Date.now())).toBe(rec.hostPort);
    expect(state).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it("keeps a still-running server in place on reset, even under a burst of hints", async () => {
    const { orch, rec, signal, state, start } = await app();
    signal(err("ECONNRESET"));
    await Promise.all(Array.from({ length: 10 }, async () => {
      signal(err());
      expect(await orch.ensureRunning(rec, Date.now())).toBe(rec.hostPort);
    }));
    signal(err());
    await orch.ensureRunning(rec, Date.now());
    expect(state).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
    expect(rec.runtimeStatus).toBe("running");
  });

  it.each(["missing", "unknown"])("does not recreate, stop or restart a %s runtime on traffic", async (why) => {
    const { engine, orch, rec, signal, state, start } = await app();
    const calls = [...engine.calls];
    if (why === "missing") state.mockResolvedValue("missing");
    else state.mockRejectedValue(new Error("private diagnostic detail"));
    signal(err());
    await expect(orch.ensureRunning(rec, Date.now())).rejects.toThrow("unavailable");
    await expect(orch.ensureRunning(rec, Date.now())).rejects.toThrow("unavailable");
    expect(state).toHaveBeenCalledTimes(1);
    expect(engine.calls).toEqual(calls);
    expect(start).not.toHaveBeenCalled();
    expect(rec.runtimeStatus).toBe("running");
    expect(JSON.stringify(rec.events)).not.toContain("private diagnostic");
  });

  it("discards delayed errors after the same ID and port are reused", async () => {
    const { orch, rec, signal, state, start } = await app();
    await orch.stopContainer(rec, Date.now());
    await orch.ensureRunning(rec, Date.now());
    signal(err());
    expect(await orch.ensureRunning(rec, Date.now())).toBe(rec.hostPort);
    expect(state).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("does not let a stale revision or a maintenance request mark the live replacement", async () => {
    const { store, orch, rec, signal, state } = await app();
    await store.update(rec.slug, { revision: "f".repeat(32) });
    signal(err());
    const next = orch.trackRefusal(rec, rec.hostPort!);
    orch.setMaintenance([rec.slug], true);
    next(err());
    orch.setMaintenance([rec.slug], false);
    await orch.ensureRunning(rec, Date.now());
    expect(state).not.toHaveBeenCalled();
  });

  it.each(["maintenance", "revision"])("rechecks %s after the state read", async (reason) => {
    const { store, orch, rec, signal, state, start } = await app();
    state.mockImplementation(async () => {
      if (reason === "maintenance") orch.setMaintenance([rec.slug], true);
      else await store.update(rec.slug, { revision: "d".repeat(32) });
      return "stopped";
    });
    signal(err());
    await expect(orch.ensureRunning(rec, Date.now())).rejects.toThrow(/changed|maintenance/);
    expect(start).not.toHaveBeenCalled();
    expect(rec.runtimeStatus).toBe("running");
  });

  it("checks again after the cooldown and never blocks a subsequent idle wake", async () => {
    const { engine, orch, rec, signal, state, start } = await app();
    signal(err());
    state.mockRejectedValueOnce(new Error("synthetic read failure"));
    await expect(orch.ensureRunning(rec, Date.now())).rejects.toThrow("unavailable");
    engine.states.set(rec.containerId!, "stopped");
    const now = Date.now();
    await expect(orch.ensureRunning(rec, now + 29_000)).rejects.toThrow("unavailable");
    expect(await orch.ensureRunning(rec, now + 30_001)).toBe(rec.hostPort);
    expect(state).toHaveBeenCalledTimes(2);
    expect(start).toHaveBeenCalledTimes(1);
    expect(await orch.idleSweep(now + 31_000)).toEqual([rec.slug]);
    expect(await orch.ensureRunning(rec, now + 31_001)).toBe(rec.hostPort);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("fails closed with a bounded wait even if a wrapper never returns", async () => {
    const { orch, rec, signal, state, start } = await app();
    state.mockImplementation(() => new Promise<never>(() => {}));
    vi.useFakeTimers();
    try {
      signal(err());
      const rejected = expect(orch.ensureRunning(rec, Date.now())).rejects.toThrow("unavailable");
      await vi.advanceTimersByTimeAsync(3501);
      await rejected;
      await expect(orch.ensureRunning(rec, Date.now())).rejects.toThrow("unavailable");
      expect(state).toHaveBeenCalledTimes(1);
      expect(start).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("does not proxy a captured record after replacement even at the same port", async () => {
    const { store, orch, rec, state, start } = await app();
    await store.restoreRecord(structuredClone(rec));
    await expect(orch.ensureRunning(rec, Date.now())).rejects.toThrow("changed");
    expect(state).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it("cancels a wake if maintenance starts before the health probe", async () => {
    const { engine, orch, rec, signal } = await app();
    engine.states.set(rec.containerId!, "stopped");
    signal(err());
    const start = engine.start.bind(engine);
    engine.start = async (id) => {
      await start(id);
      orch.setMaintenance([rec.slug], true);
    };
    await expect(orch.ensureRunning(rec, Date.now())).rejects.toThrow("maintenance");
    expect(await engine.state(rec.containerId!)).toBe("stopped");
    expect(rec.runtimeStatus).toBe("stopped");
    orch.setMaintenance([rec.slug], false);
    engine.start = start;
    await expect(orch.ensureRunning(rec, Date.now())).resolves.toBe(rec.hostPort);
  });

  it("retains an uncertain writer until a confirmed stop and protects its reserved slot", async () => {
    let ready = true;
    const { store, engine, orch } = await setup(1, async () => ready);
    const rec = await store.create({ bytes: 1, fileCount: 1, now: 1, kind: "dynamic", alwaysOn: true });
    await orch.deployDynamic(rec, plan, store.siteDir(rec.slug));
    ready = false;
    engine.states.set(rec.containerId!, "stopped");
    orch.trackRefusal(rec, rec.hostPort!)(err());
    const stop = vi.spyOn(engine, "stop").mockRejectedValue(new Error("synthetic stop failure"));
    await expect(orch.ensureRunning(rec, Date.now())).rejects.toThrow("operator recovery");
    await expect(orch.ensureRunning(rec, Date.now() + 60_000)).rejects.toThrow("operator recovery");
    await expect(orch.ensureRunning(rec, Date.now(), "resume")).rejects.toThrow("operator recovery");
    await expect(orch.stopContainer(rec, Date.now())).rejects.toThrow("synthetic stop failure");
    const other = await store.create({ bytes: 1, fileCount: 1, now: 1, kind: "dynamic" });
    await expect(orch.deployDynamic(other, plan, store.siteDir(other.slug))).rejects.toThrow("capacity reserved");
    stop.mockRestore();
    await orch.stopContainer(rec, Date.now());
    expect(engine.states.get(rec.containerId!)).toBe("stopped");
    ready = true;
    expect(await orch.ensureRunning(rec, Date.now(), "resume")).toBe(rec.hostPort);
  });

  it("bounds restart attempts after an unready container and still permits operator recovery", async () => {
    let ready = true;
    const { store, engine, orch } = await setup(1, async () => ready);
    const rec = await store.create({ bytes: 1, fileCount: 1, now: 1, kind: "dynamic" });
    await orch.deployDynamic(rec, plan, store.siteDir(rec.slug));
    const start = vi.spyOn(engine, "start");
    engine.states.set(rec.containerId!, "stopped");
    orch.trackRefusal(rec, rec.hostPort!)(err());
    ready = false;
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => orch.ensureRunning(rec, Date.now())));
    expect(results.every(v => v.status === "rejected")).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
    expect(rec.runtimeStatus).toBe("stopped");
    expect(await engine.state(rec.containerId!)).toBe("stopped");
    ready = true;
    await expect(orch.ensureRunning(rec, Date.now())).rejects.toThrow(/cooling/);
    await orch.ensureRunning(rec, Date.now(), "resume");
    expect(start).toHaveBeenCalledTimes(2);
    expect(rec.runtimeStatus).toBe("running");
  });
});

describe("boot state read barrier", () => {
  async function inventory(n: number) {
    const { dataDir, store, engine } = await setup();
    const router = new FakeRouter(), ports = new PortPool(26000, 26100);
    const orch = new Orchestrator({ store, engine, router, ports, probe: async () => true,
      config: { baseDomain: "test.invalid", idleMs: 1000, healthTimeoutMs: 0, maxRunningDynamic: 12 } });
    const records = [];
    for (let i = 0; i < n; i++) {
      const r = await store.create({ kind: "dynamic", bytes: 1, fileCount: 1, now: 1 });
      const runtimeStatus = i % 2 ? "running" : "stopped";
      await store.update(r.id, { runtimeStatus, hostPort: 26000 + i, containerId: r.slug, startCmd: "npm start" });
      await orch.runtimeEnv.save(r.slug, {});
      engine.states.set(r.slug, runtimeStatus);
      records.push(r);
    }
    await store.create({ kind: "static", bytes: 1, fileCount: 1, now: 1 });
    const registry = () => readFile(join(dataDir, "registry.json"));
    const before = await registry();
    const write = vi.spyOn(store, "update");
    return { dataDir, store, router, engine, ports, orch, records, registry, before, write };
  }

  it.each([0, 1, 3, 4, 5, 9])("bounds reads and writes for %i current apps without losing any route", async n => {
    const { engine, router, ports, orch, records, registry, before, write } = await inventory(n);
    const seen: string[] = [];
    let active = 0, peak = 0;
    const state = engine.state.bind(engine);
    engine.state = async id => {
      seen.push(id);
      peak = Math.max(peak, ++active);
      expect(write).not.toHaveBeenCalled();
      expect(router.synced).toHaveLength(0);
      await Promise.resolve();
      active--;
      return state(id);
    };
    Object.assign(engine, { environment: async () => { throw new Error("unexpected import"); } });
    const privateState = vi.spyOn(orch.runtimeEnv, "load");
    await orch.reconcile(5);
    expect(peak).toBe(Math.min(4, n));
    expect(active).toBe(0);
    expect(seen).toEqual(records.map(r => r.slug));
    expect(privateState.mock.calls.map(([id]) => id)).toEqual(seen);
    expect(write).toHaveBeenCalledTimes(n ? 1 : 0);
    expect((await registry()).equals(before)).toBe(true);
    expect(router.synced).toEqual([records.map(r => r.slug + ".test.invalid")]);
    expect(ports.size).toBe(n);
    expect(engine.calls).toEqual([]);
  });

  it("drains the failing group, skips later groups and refuses to publish a partial view", async () => {
    const { engine, router, ports, orch, records, registry, before, write } = await inventory(9);
    const seen: string[] = [], finished: string[] = [];
    const state = engine.state.bind(engine);
    engine.state = async id => {
      seen.push(id);
      if (id === records[4]!.slug) return "missing";
      if (id === records[5]!.slug) throw new Error("state unavailable");
      await new Promise(resolve => setImmediate(resolve));
      finished.push(id);
      return state(id);
    };
    await expect(orch.reconcile(5)).rejects.toThrow("state unavailable");
    expect(seen).toEqual(records.slice(0, 8).map(r => r.slug));
    expect(finished).toEqual([0, 1, 2, 3, 6, 7].map(i => records[i]!.slug));
    expect(write).not.toHaveBeenCalled();
    expect((await registry()).equals(before)).toBe(true);
    expect(router.synced).toEqual([]);
    expect(engine.calls).toEqual([]);
    expect(ports.size).toBe(0);
  });

  it("rechecks a missing result in series and never recreates a reappearing app", async () => {
    const { engine, router, orch, records, registry, before, write } = await inventory(5);
    const state = vi.spyOn(engine, "state").mockResolvedValueOnce("missing");
    await orch.reconcile(5);
    const ids = records.map(r => r.slug);
    expect(state.mock.calls.map(([id]) => id)).toEqual([...ids.slice(0, 4), ...ids]);
    expect(write).toHaveBeenCalledTimes(5);
    expect(engine.calls).toEqual([]);
    expect((await registry()).equals(before)).toBe(true);
    expect(router.last).toHaveLength(5);
  });

  it("persists real drift and reconstructs an absent app exactly once with its original port", async () => {
    const { engine, router, ports, orch, records, registry, store, dataDir } = await inventory(5);
    engine.states.set(records[0]!.slug, "running");
    engine.states.set(records[1]!.slug, "stopped");
    const gone = records[4]!;
    engine.states.delete(gone.slug);
    await orch.reconcile(5);
    expect(engine.calls).toEqual(["create:" + gone.slug]);
    expect(engine.createSpecs.get(gone.slug)?.hostPort).toBe(26004);
    expect(ports.size).toBe(5);
    const next = new Store({ dataDir }); await next.init();
    expect(next.get(records[0]!.slug)?.runtimeStatus).toBe("running");
    expect(next.get(records[1]!.slug)?.runtimeStatus).toBe("stopped");
    expect(next.get(gone.id)?.containerId).not.toBe(gone.slug);
    expect(next.get(gone.id)?.containerId).toBe(store.get(gone.id)?.containerId);
    expect(next.get(gone.id)?.runtimeStatus).toBe("stopped");
    expect(router.last).toHaveLength(5);
    const after = await registry();
    await orch.reconcile(6);
    expect((await registry()).equals(after)).toBe(true);
    expect(engine.calls).toHaveLength(1);
  });

  it("does not mistake the confirmation read failing for a missing app", async () => {
    const { engine, router, orch, registry, before, write } = await inventory(1);
    vi.spyOn(engine, "state").mockResolvedValueOnce("missing").mockRejectedValueOnce(new Error("state unavailable"));
    await expect(orch.reconcile(5)).rejects.toThrow("state unavailable");
    expect(write).not.toHaveBeenCalled();
    expect((await registry()).equals(before)).toBe(true);
    expect(engine.calls).toEqual([]);
    expect(router.synced).toEqual([]);
  });

  it("keeps the boot-time write barrier even on a stable inventory", async () => {
    const { engine, router, orch, registry, before, write } = await inventory(3);
    write.mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(orch.reconcile(5)).rejects.toThrow("storage unavailable");
    expect((await registry()).equals(before)).toBe(true);
    expect(router.synced).toEqual([]);
    expect(engine.calls).toEqual([]);
  });

  it("rejects a later private-state failure even when every status agrees", async () => {
    const { engine, router, orch, records, registry, before } = await inventory(3);
    Object.assign(engine, { environment: async () => ({}) });
    const load = orch.runtimeEnv.load.bind(orch.runtimeEnv);
    orch.runtimeEnv.load = id => id === records[2]!.slug ? Promise.reject(new Error("cannot read private state")) : load(id);
    await expect(orch.reconcile(5)).rejects.toThrow("cannot read private state");
    expect((await registry()).equals(before)).toBe(true);
    expect(router.synced).toEqual([]);
    expect(engine.calls).toEqual([]);
  });

  it("retains the normal wake after validating a stopped always-on app", async () => {
    const { engine, orch, store, records, router } = await inventory(2);
    const first = records[0]!;
    await store.update(first.id, { alwaysOn: true });
    await orch.reconcile(5);
    expect(engine.calls).toEqual(["start:" + first.slug]);
    expect(first.runtimeStatus).toBe("running");
    expect(router.last).toHaveLength(2);
  });

  it("routes an incomplete record through the serial path and omits the failed host", async () => {
    const { engine, orch, store, records, router, write } = await inventory(3);
    const first = records[0]!;
    delete first.containerId;
    await store.update(first.id, { runtimeStatus: "building" });
    write.mockClear();
    const state = vi.spyOn(engine, "state");
    await orch.reconcile(5);
    expect(first.runtimeStatus).toBe("failed");
    expect(state).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledTimes(3);
    expect(router.last).toEqual(records.slice(1).map(r => r.slug + ".test.invalid"));
  });
});
