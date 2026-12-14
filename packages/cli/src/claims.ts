import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, isAbsolute } from "node:path";
import { inspectProjectFile } from "@openpouch/core";
import { atomicPrivateWrite, existingPrivateDirectory, privateDirectory, readRegular, withPrivateLock } from "./private-files.js";
import { ensureGitignored } from "./approvals.js";

export interface PrivateClaim { slug: string; url: string; claimUrl: string; claimToken: string; expiresAt: string }
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const inside = (parent: string, child: string) => { const rel = relative(parent, child); return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)); };
function validClaim(value: unknown): value is PrivateClaim {
  if (!value || typeof value !== "object") return false;
  const c = value as Record<string, unknown>;
  return ["slug", "url", "claimUrl", "claimToken", "expiresAt"].every(k => typeof c[k] === "string" && (c[k] as string).length > 0);
}
/** A previous anonymous CLI may have left its private file in the project
 * before the owner verified the account. Never create state for a clean
 * authenticated checkout. Never read through an untrusted parent link. */
export async function hasProjectClaim(cwd: string): Promise<boolean> {
  const local = join(await realpath(cwd), ".openpouch");
  return await existingPrivateDirectory(local) && (await inspectProjectFile(join(local, "claim.json"))) !== undefined;
}

/** Preflight before an anonymous upload or an upgrade. Values live outside the project,
 * the gitignored compatibility path contains only a secret-free pointer. */
export async function prepareClaimStorage(cwd: string, env: Record<string, string | undefined>): Promise<(claim: PrivateClaim) => Promise<string>> {
  const project = await realpath(cwd);
  const home = await realpath(env["OPENPOUCH_HOME"] ?? homedir());
  const root = join(home, ".openpouch");
  if (inside(project, root)) throw new Error("private claim storage must be outside the project");
  await privateDirectory(root);
  const claims = join(root, "claims"); await privateDirectory(claims);
  const dir = join(claims, hash(project)); await privateDirectory(dir);
  await privateDirectory(join(project, ".openpouch")); await ensureGitignored(project);
  const pointer = join(project, ".openpouch/claim.json");
  const store = async (claim: PrivateClaim): Promise<string> => {
    if (!validClaim(claim)) throw new Error("invalid private claim response");
    const key = hash(`${new URL(claim.url).origin}\n${claim.slug}`);
    const privateFile = join(dir, `${key}.json`);
    await atomicPrivateWrite(privateFile, `${JSON.stringify({ version: 1, ...claim }, null, 2)}\n`);
    await atomicPrivateWrite(pointer, `${JSON.stringify({ version: 1, slug: claim.slug, url: claim.url, expiresAt: claim.expiresAt, privateFile }, null, 2)}\n`);
    return privateFile;
  };
  // Migrate the previous plaintext-in-project runtime record without printing it.
  await withPrivateLock(join(project, ".openpouch"), "claims.lock", async () => {
    const raw = await readRegular(pointer);
    if (raw === undefined) return;
    let old: unknown; try { old = JSON.parse(raw); } catch { throw new Error("invalid claim state; preserve and recover it before deploying"); }
    if (validClaim(old)) { await store(old); return; }
    if (!old || typeof old !== "object") throw new Error("invalid claim pointer");
    const p = old as Record<string, unknown>;
    if (p.version !== 1 || typeof p.privateFile !== "string" || !isAbsolute(p.privateFile) || !["slug", "url", "expiresAt"].every(k => typeof p[k] === "string") || Object.keys(p).some(k => !["version", "slug", "url", "expiresAt", "privateFile"].includes(k))) throw new Error("invalid claim pointer");
  });
  return claim => withPrivateLock(join(project, ".openpouch"), "claims.lock", () => store(claim));
}
