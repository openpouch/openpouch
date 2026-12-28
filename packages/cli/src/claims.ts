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
/** Opaque file metadata only. A pointer and an old private record both
 * require a regular, unlinked file in a real directory. */
export async function projectClaimStamp(cwd: string): Promise<string> {
  const local = join(await realpath(cwd), ".openpouch");
  const file = await existingPrivateDirectory(local) && await inspectProjectFile(join(local, "claim.json"));
  return file ? [file.dev, file.ino, file.size, file.mode, file.mtimeMs, file.ctimeMs].join(":") : "-";
}

/** Validate a local pointer or an older receipt in place. Never follow a path in it. */
export async function matchesPreview(cwd: string, preview: { slug: string; url: string; expiresAt: string }): Promise<boolean> {
  const local = join(await realpath(cwd), ".openpouch");
  if (!await existingPrivateDirectory(local)) return false;
  const raw = await readRegular(join(local, "claim.json"), 16384);
  if (!raw) return false;
  const p: unknown = JSON.parse(raw);
  if (!p || typeof p !== "object" || Array.isArray(p)) return false;
  const fields = p as Record<string, unknown>;
  if (fields.slug !== preview.slug || fields.url !== preview.url || fields.expiresAt !== preview.expiresAt) return false;
  // 0.4.0 also added a non-secret reminder alongside the five receipt
  // fields. Never render it. Stripping JSON strings before counting separators
  // rejects duplicate fields, including spellings that differ only by escapes.
  const length = Object.keys(fields).length;
  if (length !== 5 && !(length === 6 && validClaim(p) && typeof fields.note === "string")) return false;
  if (raw.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length !== length + 1) return false;
  return validClaim(p) || (fields.version === 1 && typeof fields.privateFile === "string" &&
    !fields.privateFile.includes("\0") && isAbsolute(fields.privateFile));
}

export async function hasProjectClaim(cwd: string): Promise<boolean> {
  return await projectClaimStamp(cwd) !== "-";
}

/** Preflight before an anonymous upload or an upgrade. Values live outside the project,
 * the gitignored compatibility path contains only a secret-free pointer. */
export async function prepareClaimStorage(cwd: string, env: Record<string, string | undefined>, review?: { claim: string }): Promise<(claim: PrivateClaim) => Promise<string>> {
  const project = await realpath(cwd);
  const home = await realpath(env["OPENPOUCH_HOME"] ?? homedir());
  const root = join(home, ".openpouch");
  if (inside(project, root)) throw new Error("private claim storage must be outside the project");
  await privateDirectory(root);
  const claims = join(root, "claims"); await privateDirectory(claims);
  const dir = join(claims, hash(project)); await privateDirectory(dir);
  await privateDirectory(join(project, ".openpouch")); await ensureGitignored(project);
  const pointer = join(project, ".openpouch/claim.json");
  const store = async (claim: PrivateClaim, migrating = false): Promise<string> => {
    if (!validClaim(claim)) throw new Error("invalid private claim response");
    const key = hash(`${new URL(claim.url).origin}\n${claim.slug}`);
    const privateFile = join(dir, `${key}.json`);
    await atomicPrivateWrite(privateFile, `${JSON.stringify({ version: 1, ...claim }, null, 2)}\n`);
    const next = `${JSON.stringify({ version: 1, slug: claim.slug, url: claim.url, expiresAt: claim.expiresAt, privateFile }, null, 2)}\n`;
    await atomicPrivateWrite(pointer, next);
    if (migrating && review) {
      // Only our own verified migration can update this one reviewed stamp.
      // Source, destination, policy and any other handoff remain bound.
      const mark = await projectClaimStamp(project);
      if (mark === "-" || await readRegular(pointer) !== next) throw new Error("claim migration changed");
      review.claim = mark;
    }
    return privateFile;
  };
  // Migrate the previous plaintext-in-project runtime record without printing it.
  await withPrivateLock(join(project, ".openpouch"), "claims.lock", async () => {
    const raw = await readRegular(pointer);
    if (raw === undefined) return;
    let old: unknown; try { old = JSON.parse(raw); } catch { throw new Error("invalid claim state; preserve and recover it before deploying"); }
    if (validClaim(old)) {
      if (review && await projectClaimStamp(project) !== review.claim) throw new Error("project claim changed");
      await store(old, true);
      return;
    }
    if (!old || typeof old !== "object") throw new Error("invalid claim pointer");
    const p = old as Record<string, unknown>;
    if (p.version !== 1 || typeof p.privateFile !== "string" || !isAbsolute(p.privateFile) || !["slug", "url", "expiresAt"].every(k => typeof p[k] === "string") || Object.keys(p).some(k => !["version", "slug", "url", "expiresAt", "privateFile"].includes(k))) throw new Error("invalid claim pointer");
  });
  return claim => withPrivateLock(join(project, ".openpouch"), "claims.lock", () => store(claim));
}
