import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { atomicPrivateWrite, existingPrivateDirectory, privateDirectory, readRegular, withPrivateLock } from "./private-files.js";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import {
  APPROVALS_DIR,
  APPROVALS_FILENAME,
  approvalsFileSchema,
  canonicalApprovalPayload,
  type ActionClass,
  type ApprovalRequest,
  type ApprovalsFile,
  type EnvironmentName,
} from "@openpouch/core";

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 h

export async function loadApprovals(cwd: string): Promise<ApprovalsFile> {
  if (!await existingPrivateDirectory(join(cwd, APPROVALS_DIR))) return { version: 0, requests: [] };
  const raw = await readRegular(join(cwd, APPROVALS_FILENAME));
  if (raw === undefined) return { version: 0, requests: [] };
  const parsed = approvalsFileSchema.safeParse((() => { try { return JSON.parse(raw); } catch { return null; } })());
  if (!parsed.success || new Set(parsed.data.requests.map(r => r.id)).size !== parsed.data.requests.length) throw new Error("invalid approval state; restore a valid backup before proceeding");
  return parsed.data;
}

export async function saveApprovals(cwd: string, file: ApprovalsFile): Promise<void> {
  await privateDirectory(join(cwd, APPROVALS_DIR));
  await ensureGitignored(cwd);
  await atomicPrivateWrite(join(cwd, APPROVALS_FILENAME), `${JSON.stringify(approvalsFileSchema.parse(file), null, 2)}\n`);
}

export async function withApprovals<T>(cwd: string, action: (file: ApprovalsFile) => Promise<T>): Promise<T> {
  return withPrivateLock(join(cwd, APPROVALS_DIR), "approvals.lock", async () => action(await loadApprovals(cwd)));
}

export async function approvalScope(cwd: string, configuration: unknown): Promise<NonNullable<ApprovalRequest["scope"]>> {
  return { projectRoot: await realpath(cwd), configurationHash: createHash("sha256").update(JSON.stringify(configuration)).digest("hex") };
}

/**
 * Ensure `.openpouch/` is gitignored. That directory holds local runtime state
 * — approval requests, and the private claim link (.openpouch/claim.json) — none
 * of which belongs in repo history. Shared with the instant lane (Fix B).
 */
export async function ensureGitignored(cwd: string): Promise<void> {
  const path = join(cwd, ".gitignore");
  const content = await readRegular(path) ?? "";
  if (!content.split("\n").some((line) => line.trim() === ".openpouch/")) {
    const addition = `${content.length > 0 && !content.endsWith("\n") ? "\n" : ""}.openpouch/\n`;
    await atomicPrivateWrite(path, content + addition);
  }
}

export function newApprovalRequest(
  match: { action: ActionClass; environment: EnvironmentName; serviceId: string; scope?: ApprovalRequest["scope"] },
  now: Date,
): ApprovalRequest {
  return {
    id: randomBytes(4).toString("hex"),
    action: match.action,
    environment: match.environment,
    serviceId: match.serviceId,
    ...(match.scope ? { scope: match.scope } : {}),
    requestedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + DEFAULT_TTL_MS).toISOString(),
    status: "pending",
  };
}

/**
 * The approver secret lives in the HUMAN's home, outside the repo.
 * Signatures make approvals tamper-evident; see BUSINESS-RULES.md for the
 * honest local-soft-gate vs. hosted-hard-gate distinction.
 */
export async function getApproverSecret(createIfMissing: boolean, home?: string): Promise<string | undefined> {
  const dir = join(home ?? homedir(), ".openpouch");
  const path = join(dir, "approver.secret");
  const dirExists = await existingPrivateDirectory(dir);
  const existing = dirExists ? await readRegular(path, 1024) : undefined;
  if (existing !== undefined) {
    if (!/^[a-f0-9]{64}\n?$/.test(existing)) throw new Error("invalid approver secret; explicit recovery is required");
    await privateDirectory(dir);
    // Repair old permissions without following a link or replacing the identity.
    const { open, constants } = await import("node:fs/promises");
    const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { await fd.chmod(0o600); } finally { await fd.close(); }
    return existing.trim();
  }
  if (!createIfMissing) return undefined;
  await privateDirectory(dir);
  const secret = randomBytes(32).toString("hex");
  try { await atomicPrivateWrite(path, `${secret}\n`, true); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") return getApproverSecret(false, home); throw e; }
  return secret;
}

export function signApproval(request: ApprovalRequest, secret: string): string {
  return createHmac("sha256", secret).update(canonicalApprovalPayload(request)).digest("hex");
}

export function signatureValid(request: ApprovalRequest, secret: string): boolean {
  if (request.signature === undefined || !/^[a-f0-9]{64}$/.test(request.signature)) return false;
  const expected = Buffer.from(signApproval(request, secret), "hex");
  const actual = Buffer.from(request.signature, "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function approverName(): string {
  try {
    return userInfo().username;
  } catch {
    return "unknown";
  }
}
