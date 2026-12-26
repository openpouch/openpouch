import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dataCommand } from "../src/commands/data.js";
import type { CliContext } from "../src/shared.js";

/** L13 data channel CLI: push/pull/ls wrap the adapter, key-gated, D7-clean. */

function mockAdapter() {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const adapter = {
    dataPush: async (app: string, tarball: Uint8Array) => {
      calls.push({ method: "push", args: [app, tarball.byteLength] });
      return { app, files: 2, restarted: true };
    },
    dataPull: async (app: string) => {
      calls.push({ method: "pull", args: [app] });
      return new TextEncoder().encode("fake-tgz-bytes");
    },
    dataList: async (app: string) => {
      calls.push({ method: "ls", args: [app] });
      return { app, files: [{ path: "inventory.db", bytes: 42, mtime: "2026-07-17T00:00:00.000Z" }], totalBytes: 42 };
    },
  };
  return { adapter, calls };
}

const ctxWith = (cwd: string, adapter: unknown, env: Record<string, string | undefined> = { OPENPOUCH_API_KEY: "op_live_k" }): CliContext => ({
  cwd,
  env,
  createAdapter: () => adapter as never,
});

describe("openpouch data (L13)", () => {
  it("needs an account key — anonymous gets an auth error with the signup fix, adapter never called", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "opdata-anon-"));
    const { adapter, calls } = mockAdapter();
    const result = await dataCommand(ctxWith(cwd, adapter, { OPENPOUCH_HOME: cwd }), "ls", "shop");
    expect(result.exitCode).toBe(4);
    expect((result.json.error as { fix: string }).fix).toContain("signup");
    expect(calls).toHaveLength(0);
  });

  it("rejects an unknown verb and a missing app as usage", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "opdata-usage-"));
    const { adapter } = mockAdapter();
    expect((await dataCommand(ctxWith(cwd, adapter), "sync", "shop")).exitCode).toBe(2);
    expect((await dataCommand(ctxWith(cwd, adapter), "ls")).exitCode).toBe(2);
  });

  it("push tars the given directory and relays counts only — file contents never appear in the output", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "opdata-push-"));
    const dataDir = join(cwd, "export");
    await writeFile(join(cwd, "unrelated.txt"), "x");
    const { adapter, calls } = mockAdapter();
    // missing dir → usage
    expect((await dataCommand(ctxWith(cwd, adapter), "push", "shop")).exitCode).toBe(2);
    expect((await dataCommand(ctxWith(cwd, adapter), "push", "shop", "missing-dir")).exitCode).toBe(2);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(dataDir);
    await writeFile(join(dataDir, "inventory.db"), "SECRET-ROW-CONTENT");
    const result = await dataCommand(ctxWith(cwd, adapter), "push", "shop", "export");
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({ ok: true, app: "shop", files: 2, restarted: true });
    expect(calls.at(-1)?.method).toBe("push");
    // D7: contents never surface
    expect(JSON.stringify(result.json) + result.human.join("\n")).not.toContain("SECRET-ROW-CONTENT");
    expect(String(result.json.summary)).toContain("restarted");
  });

  describe("backup receipt", () => {
    it.each([1, 25 * 1024 * 1024 - 1, 25 * 1024 * 1024, 25 * 1024 * 1024 + 1])(
      "keeps a download of %i bytes separate from proof of recovery",
      async bytes => {
        const { rm } = await import("node:fs/promises");
        const root = await mkdtemp(join(tmpdir(), "opdata-size-"));
        const cwd = join(root, "project");
        await mkdir(cwd);
        const { adapter, calls } = mockAdapter();
        const source = {
          ...adapter,
          async dataPullStream(app: string) {
            calls.push({ method: "stream", args: [app] });
            return (async function* () {
              const chunk = Buffer.alloc(Math.min(bytes, 64 * 1024), 65);
              for (let count = 0; count < bytes; count += chunk.length) yield chunk.subarray(0, Math.min(chunk.length, bytes - count));
            })();
          },
        };
        try {
          const ctx = ctxWith(cwd, source);
          ctx.env["OPENPOUCH_HOME"] = root;
          const result = await dataCommand(ctx, "pull", "shop");
          expect(result.exitCode).toBe(0);
          expect(calls).toEqual([{ method: "stream", args: ["shop"] }]);
          expect(Object.keys(result.json).sort()).toEqual(["app", "bytes", "file", "ok", "summary"]);
          expect(result.json).toMatchObject({ ok: true, bytes });
          const summary = String(result.json.summary);
          expect(result.human.at(-1)).toBe(summary);
          expect(summary).toContain("Restore is unverified");
          expect(summary).toContain("25 MiB");
          expect(summary).toContain("isolated");
          expect(summary).toContain("permission");
          expect(summary).toContain("Keep");
          expect(summary).toMatch(/above/i.test(summary) ? /repack/i : /limits/i);
          expect(/above/i.test(summary)).toBe(bytes > 25 * 1024 * 1024);
          expect(summary).not.toMatch(/pushed back any time|guaranteed|safe to replace|AAAAAAAA|already verified/i);
          expect(result.json).not.toHaveProperty("next");
        } finally { await rm(root, { force: true, recursive: true }); }
      },
    );

    it("never promises a restore on a buffered fallback or an interrupted transfer", async () => {
      const { rm } = await import("node:fs/promises");
      const root = await mkdtemp(join(tmpdir(), "opdata-buffer-"));
      const cwd = join(root, "project");
      await mkdir(cwd);
      const { adapter, calls } = mockAdapter();
      try {
        const result = await dataCommand(ctxWith(cwd, adapter), "pull", "shop", "../copy.tgz");
        expect(result.json.summary).toContain("Restore is unverified");
        expect(result.human.join(" ")).not.toContain("pushed back any time");
        const conflict = await dataCommand(ctxWith(cwd, adapter), "pull", "shop", "../copy.tgz");
        expect(conflict.json.ok).toBe(false);
        expect(calls).toHaveLength(1);
        const failed = await dataCommand(ctxWith(cwd, {
          ...adapter,
          async dataPullStream() {
            return (async function* () { yield Buffer.from("sample"); throw new Error("interrupted"); })();
          },
        }), "pull", "shop", "../new.tgz");
        expect(failed.json.ok).toBe(false);
        expect(failed.json.summary).not.toContain("I saved");
        await expect(readFile(join(root, "new.tgz"))).rejects.toMatchObject({ code: "ENOENT" });
        expect(await readFile(join(root, "copy.tgz"), "utf8")).toBe("fake-tgz-bytes");
      } finally { await rm(root, { force: true, recursive: true }); }
    });
  });

  it.each(["default", "explicit", "empty", "alias", "linked-home", "inside", "nested", "collision", "linked-store", "outside"])(
    "backup receipt destination %s is preflighted before interrupting writers", async kind => {
      const { mkdir, realpath, rm, stat, symlink } = await import("node:fs/promises");
      const root = await realpath(await mkdtemp(join(tmpdir(), "opdata-dest-")));
      const cwd = join(root, "project"), home = join(root, "home");
      const inside = join(cwd, "local");
      const sibling = join(root, "project-other");
      const storage = join(home, ".openpouch");
      const file = join(storage, "backups", "shop-data.tgz");
      try {
        for (const dir of [cwd, home, inside, sibling]) await mkdir(dir);
        if (kind === "linked-home") await symlink(sibling, storage);
        if (kind === "linked-store") { await mkdir(storage); await symlink(sibling, join(storage, "backups")); }
        if (kind === "alias") await symlink(inside, join(root, "alias"));
        if (kind === "collision") {
          await mkdir(join(storage, "backups"), { recursive: true });
          await writeFile(file, "previous");
        }
        const dest = kind === "empty" ? "" : kind === "inside" ? "export.tgz" : kind === "nested" ? join(inside, "a.tgz") :
          kind === "alias" ? join(root, "alias", "a.tgz") : kind === "explicit" ? "../copy.tgz" : kind === "outside" ? join(sibling, "a.tgz") : undefined;
        const { adapter, calls } = mockAdapter();
        const ctx = ctxWith(cwd, adapter); ctx.env["OPENPOUCH_HOME"] = home;
        const out = await dataCommand(ctx, "pull", "shop", dest);
        const expected = ["default", "empty", "explicit", "outside"].includes(kind);
        expect(calls.length).toBe(Number(expected));
        expect(out.json.ok).toBe(expected);
        if (expected) {
          expect(out.json.file).toBe(!dest ? file : kind === "explicit" ? join(root, "copy.tgz") : dest);
          expect((await stat(String(out.json.file))).mode & 0o777).toBe(0o600);
          if (!dest) {
            const backups = join(storage, "backups");
            expect((await stat(backups)).mode & 0o777).toBe(0o700);
            expect((await dataCommand({ ...ctx, cwd: home }, "pull", "other")).exitCode).toBe(3);
            expect((await dataCommand({ ...ctx, cwd: backups }, "pull", "other")).exitCode).toBe(3);
            expect(calls).toHaveLength(1);
          }
        } else {
          expect(out.exitCode).toBe(3);
          expect(out.json).not.toHaveProperty("file");
          if (kind === "collision") expect(await readFile(file, "utf8")).toBe("previous");
        }
      } finally { await rm(root, { force: true, recursive: true }); }
    },
  );

  it("pull writes the backup file and reports its path + size", async () => {
    const root = await mkdtemp(join(tmpdir(), "opdata-pull-"));
    const cwd = join(root, "project");
    await mkdir(cwd);
    const { adapter } = mockAdapter();
    const ctx = ctxWith(cwd, adapter);
    ctx.env["OPENPOUCH_HOME"] = root;
    const result = await dataCommand(ctx, "pull", "shop");
    expect(result.exitCode).toBe(0);
    const file = String(result.json.file);
    expect(file.endsWith("shop-data.tgz")).toBe(true);
    expect(await readFile(file, "utf8")).toBe("fake-tgz-bytes");
    expect(String(result.json.summary)).toContain("backup");
    await rm(root, { recursive: true, force: true });
  });

  it("ls lists names/sizes and a relayable summary", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "opdata-ls-"));
    const { adapter } = mockAdapter();
    const result = await dataCommand(ctxWith(cwd, adapter), "ls", "shop");
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({ ok: true, app: "shop", count: 1, totalBytes: 42 });
    expect(result.human.join("\n")).toContain("inventory.db");
  });
});
