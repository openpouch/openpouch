import { mkdtemp, link, open, readFile, readdir, mkdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AccountStore } from "../src/accounts.js";
import { Store } from "../src/store.js";
import { execFileSync } from "node:child_process";
import { readState, StateWriter } from "../src/persistence.js";
import { assertSafeTree, extractTarball } from "../src/tar.js";

describe("state persistence boundaries", () => {
  for (const kind of ["accounts", "deployments"] as const) {
    it.each(["malformed", "shape", "version", "symlink", "directory"])(`${kind}: refuses %s state without overwriting it`, async (fault) => {
      const dir = await mkdtemp(join(tmpdir(), "op-state-"));
      const path = join(dir, kind === "accounts" ? "accounts.json" : "registry.json");
      const content = fault === "malformed" ? "not-json synthetic-marker" : JSON.stringify(
        fault === "version" ? { version: 99, deployments: [], accounts: [], keys: [] } : { unrelated: [] },
      );
      if (fault === "symlink") {
        await writeFile(join(dir, "target"), content);
        await symlink(join(dir, "target"), path);
      } else if (fault === "directory") await mkdir(path);
      else await writeFile(path, content);
      const store = kind === "accounts" ? new AccountStore({ dataDir: dir }) : new Store({ dataDir: dir });
      await expect(store.init()).rejects.toThrow(/state|registry/);
      if (fault !== "directory") expect(await readFile(path, "utf8")).toBe(content);
    });
  }

  it("reports a failed write, cleans staging and permits a later successful write", async () => {
    const dir = await mkdtemp(join(tmpdir(), "op-writer-"));
    const path = join(dir, "state.json");
    const writer = new StateWriter(path);
    await mkdir(path); // force rename to fail, without OS-specific permission assumptions
    await expect(writer.save(() => ({ value: 1 }))).rejects.toThrow();
    expect(await readdir(dir)).toEqual(["state.json"]);
    await rm(path, { recursive: true });
    await writer.save(() => ({ value: 2 }));
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ value: 2 });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });
});

describe("file tree boundaries", () => {
  it("rejects a symlink root and unreadable/missing subtrees instead of declaring them safe", async () => {
    const dir = await mkdtemp(join(tmpdir(), "op-tree-"));
    await symlink(dir, join(dir, "link"));
    await expect(assertSafeTree(join(dir, "link"))).rejects.toThrow(/symlink/);
    await expect(assertSafeTree(join(dir, "missing"))).rejects.toThrow();
  });

  it("rejects invalid large tar input through its promise without an uncaught stdin error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "op-tar-error-"));
    await expect(extractTarball(Buffer.alloc(1024 * 1024, 120), dir)).rejects.toThrow(/tar exited/);
    expect(await readdir(dir)).toEqual([]);
  });
});


it("refuses hard-linked, oversized and FIFO state without reading their contents", async () => {
  const dir = await mkdtemp(join(tmpdir(), "op-state-types-"));
  const original=join(dir,"original");await writeFile(original,'{"version":0}');const linked=join(dir,"linked");await link(original,linked);await expect(readState(linked)).rejects.toThrow("Cannot load state");
  const large=join(dir,"oversized");const fd=await open(large,"wx",0o600);await fd.truncate(128*1024*1024+1);await fd.close();await expect(readState(large)).rejects.toThrow("Cannot load state");
  const fifo=join(dir,"fifo");execFileSync("mkfifo",[fifo]);await expect(readState(fifo)).rejects.toThrow("Cannot load state");
  expect(await readFile(original,"utf8")).toBe('{"version":0}');await rm(dir,{recursive:true});
});
