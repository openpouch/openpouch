import { mkdtemp, realpath, mkdir, readFile, writeFile, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { prepareClaimStorage } from "../src/claims.js";
const fixture = { slug: "fixture-a", url: "https://fixture-a.invalid", claimUrl: "https://fixture.invalid/claim?token=fictional-marker", claimToken: "fictional-marker", expiresAt: "2026-09-09T00:00:00Z" };
async function setup() { const root = await mkdtemp(join(tmpdir(), "op-claims-")); const cwd=join(root,"project"),home=join(root,"home"); await mkdir(cwd);await mkdir(home);return {cwd,home}; }
describe("private claim storage", () => {
  it("keeps every capability outside the project and publishes only a pointer", async () => {
    const {cwd,home}=await setup();const save=await prepareClaimStorage(cwd,{OPENPOUCH_HOME:home});
    const first=await save(fixture);const second=await save({...fixture,slug:"fixture-b",url:"https://fixture-b.invalid"});
    expect(first.startsWith(await realpath(home)+"/")).toBe(true);expect(second).not.toBe(first);
    expect(JSON.parse(await readFile(first,"utf8")).claimToken).toBe(fixture.claimToken);
    const pointer=await readFile(join(cwd,".openpouch/claim.json"),"utf8");expect(pointer).not.toContain(fixture.claimToken);expect(JSON.parse(pointer).privateFile).toBe(second);
    expect((await stat(first)).mode&0o777).toBe(0o600);expect((await stat(join(home,".openpouch/claims"))).mode&0o777).toBe(0o700);
  });
  it("migrates legacy plaintext claims before accepting another deployment", async () => {
    const {cwd,home}=await setup();await mkdir(join(cwd,".openpouch"));await writeFile(join(cwd,".openpouch/claim.json"),JSON.stringify(fixture));
    await prepareClaimStorage(cwd,{OPENPOUCH_HOME:home});const pointer=JSON.parse(await readFile(join(cwd,".openpouch/claim.json"),"utf8"));
    expect(pointer.claimToken).toBeUndefined();expect(JSON.parse(await readFile(pointer.privateFile,"utf8")).claimToken).toBe(fixture.claimToken);
  });
  it("refuses in-project home, linked storage and corrupt state without overwriting", async () => {
    const {cwd,home}=await setup();await expect(prepareClaimStorage(cwd,{OPENPOUCH_HOME:cwd})).rejects.toThrow("outside the project");
    await mkdir(join(cwd,".openpouch"));const state=join(cwd,".openpouch/claim.json");await writeFile(state,"corrupt-fixture");
    await expect(prepareClaimStorage(cwd,{OPENPOUCH_HOME:home})).rejects.toThrow("invalid claim state");expect(await readFile(state,"utf8")).toBe("corrupt-fixture");
    const s=await setup();await symlink(cwd,join(s.home,".openpouch"));await expect(prepareClaimStorage(s.cwd,{OPENPOUCH_HOME:s.home})).rejects.toThrow();
  });
});
