import { mkdtemp, mkdir, readFile, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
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
