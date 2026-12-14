import { mkdir, mkdtemp, readFile, readdir, rename, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { configFromEnv, createRunServer } from "../src/server.js";
import { Store } from "../src/store.js";
import { FileTransaction, MutationLease, assertNoInterruptedTransactions, installVolume, restoreVolume, snapshotVolume } from "../src/transactions.js";

describe("filesystem transaction recovery", () => {
  it("blocks startup after an interrupted swap and preserves evidence until restoration", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "op-crash-recovery-"));
    const store = new Store({ dataDir }); await store.init();
    const record = await store.create({ bytes: 1, fileCount: 1, now: 1 });
    const site = store.siteDir(record.slug); await mkdir(site); await writeFile(join(site, "index.html"), "old-site");
    const volume = join(dataDir, "volumes", "fixture", "app"); await mkdir(volume, { recursive: true }); await writeFile(join(volume, "data.txt"), "old-data");
    const transaction = await FileTransaction.begin(dataDir, { operation: "app-update", slug: record.slug, record });
    await snapshotVolume(volume, transaction.path("previous-volume"));
    await rename(site, transaction.path("previous-site"));
    await mkdir(site); await writeFile(join(site, "index.html"), "new-site"); await writeFile(join(volume, "data.txt"), "new-data");
    await transaction.phase("new-site-installed");
    const before = await readFile(join(dataDir, "registry.json"), "utf8");
    await expect(createRunServer({ ...configFromEnv({}), dataDir })).rejects.toThrow("Interrupted operation");
    expect(await readFile(join(dataDir, "registry.json"), "utf8")).toBe(before);
    expect(await readFile(join(transaction.path("previous-volume"), "data.txt"), "utf8")).toBe("old-data");
    expect((await stat(transaction.directory)).mode & 0o777).toBe(0o700);
    expect((await stat(join(transaction.directory, "journal.json"))).mode & 0o777).toBe(0o600);
    // Execute the documented recovery primitives against the isolated fixture.
    await restoreVolume(transaction.path("previous-volume"), volume);
    await rename(site, transaction.path("rejected-site"));
    await rename(transaction.path("previous-site"), site);
    await store.restoreRecord(record);
    await transaction.commit();
    await assertNoInterruptedTransactions(dataDir); // completed cleanup can resume
    expect(await readdir(join(dataDir, "transactions"))).toEqual([]);
    expect(await readFile(join(site, "index.html"), "utf8")).toBe("old-site");
    expect(await readFile(join(volume, "data.txt"), "utf8")).toBe("old-data");
  });

  it("replaces every data entry, retains the mount inode and keeps rollback intact", async () => {
    const dir = await mkdtemp(join(tmpdir(), "op-volume-swap-"));
    const volume = join(dir, "volume"), incoming = join(dir, "incoming"), backup = join(dir, "backup");
    await mkdir(volume); await mkdir(incoming); await writeFile(join(volume, "old"), "before");
    await writeFile(join(incoming, ".env"), "fictional-data"); await mkdir(join(incoming, "build")); await writeFile(join(incoming, "build", "data"), "after");
    const inode = (await stat(volume)).ino;
    await snapshotVolume(volume, backup); await installVolume(incoming, volume);
    expect((await stat(volume)).ino).toBe(inode);
    expect(await readdir(volume)).toEqual([".env", "build"]);
    await restoreVolume(backup, volume);
    expect((await stat(volume)).ino).toBe(inode);
    expect(await readFile(join(backup, "old"), "utf8")).toBe("before");
    expect(await readdir(volume)).toEqual(["old"]);
  });

  it("preserves files and registry when the pre-removal stop fails, including expiry", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "op-remove-boundary-"));
    const store = new Store({ dataDir }); await store.init();
    const record = await store.create({ bytes: 1, fileCount: 1, now: 1 });
    await mkdir(store.siteDir(record.slug)); await writeFile(join(store.siteDir(record.slug), "index.html"), "intact");
    store.beforeRemove = async () => { throw new Error("fixture stop refused"); };
    await expect(store.remove(record.id, { force: true })).rejects.toThrow("fixture stop refused");
    await expect(store.sweep(Date.now())).rejects.toThrow("fixture stop refused");
    expect(store.get(record.id)).toBeDefined();
    expect(await readFile(join(store.siteDir(record.slug), "index.html"), "utf8")).toBe("intact");
  });

  it("rejects an unsafe volume before taking or installing a snapshot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "op-snapshot-boundary-"));
    const volume = join(dir, "volume"), incoming = join(dir, "incoming");
    await mkdir(volume); await mkdir(incoming); await writeFile(join(volume, "old"), "intact");
    await symlink("/outside-fixture", join(incoming, "link"));
    await expect(installVolume(incoming, volume)).rejects.toThrow("symlink");
    expect(await readFile(join(volume, "old"), "utf8")).toBe("intact");
    await symlink("/outside-fixture", join(volume, "link"));
    await expect(snapshotVolume(volume, join(dir, "backup"))).rejects.toThrow("symlink");
  });

  it("does not let a double release unlock another operation", () => {
    const lease = new MutationLease();
    const first = lease.acquire()!; expect(lease.acquire()).toBeUndefined(); first();
    const second = lease.acquire()!; first(); expect(lease.acquire()).toBeUndefined(); second();
    lease.recoveryRequired = true; expect(lease.acquire()).toBeUndefined();
  });
});
