import { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { preparePublicRoot } from "../src/publication.js";
import { Store } from "../src/store.js";
import { FileTransaction } from "../src/transactions.js";

const dirs: string[] = [];
async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), "op-publication-")); dirs.push(dataDir);
  const store = new Store({ dataDir }); await store.init();
  const record = await store.create({ hint: "fixture", kind: "static", bytes: 10, fileCount: 1, now: Date.now() });
  await store.appendEvent(record.id, "status: live", Date.now());
  const source = store.siteDir(record.slug);
  await mkdir(source); await writeFile(join(source, "index.html"), "accepted-output");
  return { dataDir, store, record, source, publicSite: store.publicSiteDir(record.slug) };
}
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

describe("public file-server boundary", () => {
  it("refuses a local skill bundle but permits the published discovery endpoint", async () => {
    const f = await fixture();
    const publicFile = join(".well-known", "skills", "sample", "SKILL.md");
    await mkdir(join(f.source, ".well-known", "skills", "sample"), { recursive: true });
    await writeFile(join(f.source, publicFile), "reviewed");
    await mkdir(join(f.source, "skills", "sample"), { recursive: true });
    await writeFile(join(f.source, "skills", "sample", "SkILL.md"), "local");
    await expect(f.store.publishStatic(f.record.slug)).rejects.toThrow("private project metadata");
    await rm(join(f.source, "skills"), { recursive: true });
    await f.store.publishStatic(f.record.slug);
    expect(await readFile(join(f.publicSite, publicFile), "utf8")).toBe("reviewed");
  });

  it.each([".env", ".EnV.local", ".git", ".npmrc", ".openpouch", "AGENTS.md", ".codex", ".ssh",
    "deploy.evidence.json", ".git-credentials", ".mcp.json", ".hermes", "SKILLS-LOCK.JSON", ".openclaw",
    ".skill-lock.json", ".pi", ".gemini", ".opencode", ".clawhub", "MeMory.md", "SKILL.md"])("refuses private metadata %s before publishing a static tree", async (name) => {
    const f = await fixture();
    await mkdir(join(f.source, "docs"));
    await writeFile(join(f.source, "docs", name), "fixture");
    await expect(f.store.publishStatic(f.record.slug)).rejects.toThrow("private project metadata");
    expect(await readdir(f.store.publicDir)).toEqual([]);
    expect(await readdir(f.store.stagingDir)).toEqual([]);
  });

  it.each(["user.md", "identity.md"])("blocks agent memory alongside %s without reserving the word memory", async (name) => {
    const f = await fixture();
    await mkdir(join(f.source, "memory"));
    await writeFile(join(f.source, name), "fixture");
    await expect(f.store.publishStatic(f.record.slug)).rejects.toThrow("private project metadata");
    await rm(join(f.source, name));
    await f.store.publishStatic(f.record.slug);
    expect((await stat(join(f.publicSite, "memory"))).isDirectory()).toBe(true);
  });

  it("allows unrelated public files, including well-known paths", async () => {
    const f = await fixture();
    await mkdir(join(f.source, ".well-known"));
    await writeFile(join(f.source, ".well-known", "info.json"), "{}");
    await writeFile(join(f.source, "agents.md.html"), "public");
    await f.store.publishStatic(f.record.slug);
    expect(await readFile(join(f.publicSite, ".well-known", "info.json"), "utf8")).toBe("{}");
    expect(await readFile(join(f.publicSite, "agents.md.html"), "utf8")).toBe("public");
  });

  it("keeps upload/build trees private and publishes an independent readable copy", async () => {
    const f = await fixture();
    expect((await stat(f.store.sitesDir)).mode & 0o777).toBe(0o700);
    expect((await stat(f.store.stagingDir)).mode & 0o777).toBe(0o700);
    expect((await stat(f.store.publicDir)).mode & 0o777).toBe(0o755);
    expect(await readdir(f.store.publicDir)).toEqual([]);
    await f.store.publishStatic(f.record.slug);
    await writeFile(join(f.source, "index.html"), "later-private-write");
    await writeFile(join(f.source, "server.js"), "private-source");
    expect(await readFile(join(f.publicSite, "index.html"), "utf8")).toBe("accepted-output");
    expect(await readdir(f.publicSite)).toEqual(["index.html"]);
    expect((await stat(join(f.publicSite, "index.html"))).mode & 0o444).toBe(0o444);
    await expect(f.store.publishStatic(f.record.slug)).rejects.toThrow("already exists");
    expect((await f.store.remove(f.record.slug, { claimToken: f.record.claimToken })).ok).toBe(true);
    expect(await readdir(f.store.publicDir)).toEqual([]);
    expect(await readdir(f.store.sitesDir)).toEqual([]);
  });

  it.each(["symlink", "hardlink", "linked-root"])("refuses %s before publication", async (kind) => {
    const f = await fixture();
    const outside = join(f.dataDir, "fictional-marker"); await writeFile(outside, "fixture-only");
    if (kind === "symlink") await symlink(outside, join(f.source, "probe"));
    if (kind === "hardlink") await link(outside, join(f.source, "probe"));
    if (kind === "linked-root") { await rm(f.source, { recursive: true }); await symlink(f.dataDir, f.source); }
    await expect(f.store.publishStatic(f.record.slug)).rejects.toThrow();
    expect(await readdir(f.store.publicDir)).toEqual([]);
    expect(await readdir(f.store.stagingDir)).toEqual([]);
  });

  it.each(["sites", "public", "staging"])("refuses a linked managed %s root", async (name) => {
    const f = await fixture();
    await rm(join(f.dataDir, name), { recursive: true });
    await symlink(f.dataDir, join(f.dataDir, name));
    await expect(new Store({ dataDir: f.dataDir }).init()).rejects.toThrow("unsafe managed");
  });

  it("prepares legacy static output offline, leaves dynamic trees private and is idempotent", async () => {
    const f = await fixture();
    const dynamic = await f.store.create({ kind: "dynamic", bytes: 0, fileCount: 0, now: Date.now() });
    await mkdir(f.store.siteDir(dynamic.slug));
    await writeFile(join(f.store.siteDir(dynamic.slug), "server.js"), "server-source");
    expect(await preparePublicRoot(f.dataDir)).toEqual({ published: [f.record.slug], unchanged: [] });
    expect(await preparePublicRoot(f.dataDir)).toEqual({ published: [], unchanged: [f.record.slug] });
    expect(await readdir(f.store.publicDir)).toEqual([f.record.slug]);
  });

  it.each(["content", "extra", "missing", "file-as-root", "unreadable", "shape", "wrong-directory-name"])(
    "stops rather than reporting a divergent public copy as unchanged (%s)", async (fault) => {
      const f = await fixture();
      await mkdir(join(f.source, "folder"));
      await writeFile(join(f.source, "folder", "data.txt"), "abc");
      await preparePublicRoot(f.dataDir);
      const leaf = join(f.publicSite, "folder", "data.txt");
      if (fault === "content") await writeFile(leaf, "def");
      if (fault === "extra") await writeFile(join(f.publicSite, "extra.txt"), "extra");
      if (fault === "missing") await rm(leaf);
      if (fault === "file-as-root") {
        await rm(f.publicSite, { recursive: true });
        await writeFile(f.publicSite, "not a directory");
      }
      if (fault === "unreadable") await chmod(leaf, 0o600);
      if (fault === "shape") { await rm(leaf); await mkdir(leaf); }
      if (fault === "wrong-directory-name") {
        await rm(join(f.publicSite, "folder"), { recursive: true });
        await mkdir(join(f.publicSite, "folder2"));
      }
      await expect(preparePublicRoot(f.dataDir)).rejects.toThrow();
      expect(await readFile(join(f.source, "folder", "data.txt"), "utf8")).toBe("abc");
      if (fault === "content") expect(await readFile(leaf, "utf8")).toBe("def");
    });

  it.each(["orphan", "dynamic", "shadow", "unconfirmed", "malformed-source", "missing-source", "unsafe-later", "private-later"])(
    "validates the entire inventory before copying any sites (%s)", async (fault) => {
      const f = await fixture();
      const other = await f.store.create({ hint: "other", bytes: 10, fileCount: 1, now: Date.now(),
        kind: fault === "dynamic" ? "dynamic" : "static", ...(fault === "shadow" ? { shadowFor: f.record.slug } : {}) });
      const src = f.store.siteDir(other.slug);
      if (fault !== "unconfirmed") await f.store.appendEvent(other.id, "status: live", Date.now());
      if (fault === "malformed-source") await writeFile(src, "not a site directory");
      else if (fault !== "missing-source") {
        await mkdir(src);
        await writeFile(join(src, "index.html"), "fixture");
      }
      if (fault === "unsafe-later") await symlink("index.html", join(src, "linked.html"));
      if (fault === "private-later") await writeFile(join(src, ".env.local"), "fixture");
      const prior = fault === "orphan" ? "orphan" : fault === "dynamic" ? other.slug : undefined;
      if (prior) await mkdir(f.store.publicSiteDir(prior));
      await expect(preparePublicRoot(f.dataDir)).rejects.toThrow();
      expect(await readdir(f.store.publicDir)).toEqual(prior ? [prior] : []);
      expect(await readdir(f.store.stagingDir)).toEqual([]);
    });

  it("does not turn a missing registry into a successful empty migration", async () => {
    const f = await fixture();
    await rm(join(f.dataDir, "registry.json"));
    await expect(preparePublicRoot(f.dataDir)).rejects.toThrow();
    expect(await readdir(f.store.publicDir)).toEqual([]);
  });

  it("refuses a wrong data path without initializing it", async () => {
    const f = await fixture();
    const wrong = join(f.dataDir, "absent");
    await expect(preparePublicRoot(wrong)).rejects.toThrow();
    await expect(stat(wrong)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["unbuilt", "unfinished-build", "interrupted-transaction"])("blocks offline publication of %s state", async (fault) => {
    const f = await fixture();
    if (fault === "unbuilt") await writeFile(join(f.source, "package.json"), JSON.stringify({ scripts: { start: "node server.js" } }));
    if (fault === "unfinished-build") await f.store.update(f.record.slug, { runtimeStatus: "building" });
    if (fault === "interrupted-transaction") await FileTransaction.begin(f.dataDir, { operation: "app-update", slug: f.record.slug, record: f.record });
    await expect(preparePublicRoot(f.dataDir)).rejects.toThrow();
    expect(await readdir(f.store.publicDir)).toEqual([]);
  });
});
