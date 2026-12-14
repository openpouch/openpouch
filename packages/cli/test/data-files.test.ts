import { execFileSync } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildDataTarball, saveDataBackup } from "../src/data-files.js";

const dirs: string[] = [];
async function temp() { const dir = await mkdtemp(join(tmpdir(), "op-data-boundary-")); dirs.push(dir); return dir; }
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
const stream = (...chunks: string[]) => async function* () { for (const chunk of chunks) yield Buffer.from(chunk); };

describe("lossless data transfer boundary", () => {
  it("round-trips dotfiles, build/dependency directories, empty folders and arbitrary regular filenames", async () => {
    const dir = await temp(), out = await temp();
    const names = [".env", "dist/data", "build/db-wal", "node_modules/kept", "empty content", "--option", "line\nbreak"];
    for (const name of names) {
      const parent = name.includes("/") ? name.slice(0, name.lastIndexOf("/")) : ".";
      await mkdir(join(dir, parent), { recursive: true }); await writeFile(join(dir, name), `fictional:${name}`);
    }
    await mkdir(join(dir, "empty-dir"));
    const tar = await buildDataTarball(dir);
    execFileSync("tar", ["-xzf", "-", "-C", out], { input: tar });
    for (const name of names) expect(await readFile(join(out, name), "utf8")).toBe(`fictional:${name}`);
    expect(await readdir(join(out, "empty-dir"))).toEqual([]);
  });

  it.each(["symlink", "hardlink", "fifo"])("refuses %s instead of excluding or dereferencing it", async (kind) => {
    const dir = await temp(), outside = await temp(); const target = join(outside, "marker"); await writeFile(target, "fictional");
    if (kind === "symlink") await symlink(target, join(dir, "linked"));
    if (kind === "hardlink") await link(target, join(dir, "linked"));
    if (kind === "fifo") execFileSync("mkfifo", [join(dir, "pipe")]);
    await expect(buildDataTarball(dir)).rejects.toThrow("link or special");
  });

  it("enforces unpacked and compressed limits without truncation", async () => {
    const dir = await temp(); await writeFile(join(dir, "data"), "1234567890");
    await expect(buildDataTarball(dir, { unpacked: 9, compressed: 1024, entries: 10 })).rejects.toThrow("unpacked");
    await expect(buildDataTarball(dir, { unpacked: 10, compressed: 1, entries: 10 })).rejects.toThrow("compressed");
  });

  it("streams to a completed private backup without ever replacing an existing destination", async () => {
    const dir = await temp(), dest = join(dir, "backup.tgz"); let called = false;
    const size = await saveDataBackup(dest, async () => stream("one", "two")());
    expect(size).toBe(6); expect(await readFile(dest, "utf8")).toBe("onetwo");
    expect((await stat(dest)).mode & 0o777).toBe(0o600);
    await expect(saveDataBackup(dest, async () => { called = true; return stream("bad")(); })).rejects.toThrow("already exists");
    expect(called).toBe(false); expect(await readdir(dir)).toEqual(["backup.tgz"]);
  });

  it.each(["stream-error", "limit", "late-conflict"])("keeps incomplete %s downloads out of the final path", async (fault) => {
    const dir = await temp(), dest = join(dir, "backup.tgz");
    const download = async function* () {
      yield Buffer.from("start");
      if (fault === "stream-error") throw new Error("synthetic disconnected download");
      if (fault === "late-conflict") await writeFile(dest, "keep-existing");
      yield Buffer.from("end");
    };
    await expect(saveDataBackup(dest, async () => download(), fault === "limit" ? 4 : 100)).rejects.toThrow();
    expect(await readdir(dir)).toEqual(fault === "late-conflict" ? ["backup.tgz"] : []);
    if (fault === "late-conflict") expect(await readFile(dest, "utf8")).toBe("keep-existing");
  });
});
