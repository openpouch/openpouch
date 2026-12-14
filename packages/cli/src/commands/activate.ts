import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, open, readFile, rename, rm, type FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { RunAdapter } from "@openpouch/adapter-run";
import {
  EXIT,
  errorResult,
  isProviderApiError,
  makeAdapter,
  runKeyPath,
  summarized,
  type CliContext,
  type CommandResult,
} from "../shared.js";
import { activateSummary } from "../summary.js";

/** The non-secret public prefix of an op_live_<keyId>_<secret> key. */
function keyPublicPrefix(key: string): string {
  const m = /^(op_live_[0-9a-f]+)_/.exec(key);
  return m ? m[1]! : "op_live_…";
}

/**
 * True only for content we are confident *we* wrote: a single-line
 * op_live_/op_test_ token (optionally with a trailing newline). Everything else
 * — PEM/OpenSSH private keys, arbitrary files, anything multi-line — is foreign
 * and must never be overwritten. An empty file has nothing to lose.
 *
 * The 2026-06-21 incident: `activate` clobbered an SSH private key that happened
 * to sit at the default key path, locking the owner out of the production box.
 * This guard makes that impossible — only our own key shape is ever replaced.
 */
function looksLikeOpenpouchKey(content: string): boolean {
  const t = content.trim();
  if (t.length === 0) return true; // empty/whitespace → nothing to lose
  if (t.includes("\n")) return false; // multi-line → PEM/OpenSSH/etc., never ours
  return /^op_(?:live|test)_[0-9a-f]{6,}_[A-Za-z0-9_-]+$/.test(t);
}

/** Best-effort PEM/OpenSSH private-key sniff — only to phrase the refusal precisely. */
function looksLikePrivateKey(content: string): boolean {
  return /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/.test(content);
}

/** Activate only after preflighting local storage. Secrets never enter command
 * output. An issued key survives a late target conflict in private staging. */
export async function activateCommand(
  ctx: CliContext,
  opts: { account?: string | undefined; token?: string | undefined; keyFile?: string | undefined },
): Promise<CommandResult> {
  const account = opts.account?.trim();
  const token = opts.token?.trim();
  if (!account || !token) {
    return errorResult(
      EXIT.USAGE,
      "usage",
      "activate needs --account and --token",
      "Run `openpouch signup --email <you@example.com>` first; the verification email contains both.",
    );
  }

  const adapter = makeAdapter(ctx, "openpouch-run", "anonymous") as Partial<RunAdapter>;
  if (typeof adapter.verifyEmail !== "function") {
    return errorResult(EXIT.UNEXPECTED, "provider", "activation unavailable", "This is an internal wiring error.");
  }
  const keyPath = resolve(ctx.cwd, opts.keyFile?.trim() || runKeyPath(ctx.env));
  let stagingDir: string | undefined;
  let file: FileHandle | undefined;
  let lock: FileHandle | undefined;
  let existing: string | null = null;
  let fingerprint: string | undefined;
  let issued = false;
  const lockPath = `${keyPath}.activate.lock`;
  const inspect = async (): Promise<string | undefined> => {
    try {
      const info = await lstat(keyPath);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error("key path must be a regular, unlinked file");
      return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
  };
  try {
    // All predictable local failures happen before consuming the one-time token.
    try {
      await mkdir(dirname(keyPath), { recursive: true, mode: 0o700 });
      lock = await open(lockPath, "wx", 0o600);
      fingerprint = await inspect();
      if (fingerprint !== undefined) {
        existing = await readFile(keyPath, "utf8");
        if (!looksLikeOpenpouchKey(existing)) {
          throw new Error(looksLikePrivateKey(existing) ? "refusing to overwrite an existing private key" : "refusing to overwrite a non-openpouch file");
        }
      }
      stagingDir = await mkdtemp(join(dirname(keyPath), ".openpouch-activation-"));
      await chmod(stagingDir, 0o700);
      file = await open(join(stagingDir, "key"), "wx+", 0o600);
      // Reserve a block before activation; key writes normally need no extra allocation.
      await file.write(Buffer.alloc(4096), 0, 4096, 0);
      await file.sync();
    } catch (e) {
      const message = (e as NodeJS.ErrnoException).code === "EEXIST"
        ? "another activation may be in progress; key-path lock already exists"
        : (e as Error).message;
      return errorResult(EXIT.MANIFEST, "env", `Activation did not run: ${message}`,
        "Choose a free --key-file path and retry with the same verification token. If a previous activation crashed, inspect its local lock before removing it.");
    }

    const res = await adapter.verifyEmail(account, token);
    issued = true;
    const bytes = Buffer.from(`${res.key}\n`, "utf8");
    let written = 0;
    while (written < bytes.length) {
      const result = await file.write(bytes, written, bytes.length - written, written);
      if (result.bytesWritten === 0) throw new Error("key storage write made no progress");
      written += result.bytesWritten;
    }
    await file.truncate(bytes.length);
    await file.sync();
    await file.close();
    file = undefined;

    let savedPath = join(stagingDir, "key");
    let targetUpdated = false;
    let reason: string | undefined;
    let backupPath: string | undefined;
    try {
      if ((await inspect()) !== fingerprint || (fingerprint !== undefined && await readFile(keyPath, "utf8") !== existing)) {
        throw new Error("the target changed during activation; it was left untouched");
      }
      if (existing !== null && existing.trim()) {
        // Never overwrite an older backup or follow a backup symlink.
        backupPath = `${keyPath}.bak`;
        let backup: FileHandle;
        try { backup = await open(backupPath, "wx", 0o600); }
        catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
          backupPath = `${keyPath}.bak-${randomBytes(8).toString("hex")}`;
          backup = await open(backupPath, "wx", 0o600);
        }
        try { await backup.writeFile(existing, "utf8"); await backup.sync(); }
        finally { await backup.close(); }
      }
      await rename(savedPath, keyPath);
      savedPath = keyPath;
      targetUpdated = true;
    } catch (e) {
      reason = (e as Error).message;
    }
    if (targetUpdated) await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    // The protected fallback is a usable credential, never stdout recovery.
    const configured = targetUpdated && savedPath === resolve(ctx.cwd, runKeyPath(ctx.env)) && !ctx.env.OPENPOUCH_API_KEY?.trim();
    const activated = configured ? activateSummary(true)
      : "Your account is activated. Your key is saved securely; use the saved file for the next command.";
    const bound = typeof res.boundDeployment === "string" && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(res.boundDeployment)
      ? res.boundDeployment : undefined;
    const issue = res.previewNotSaved === "capacity" ? "capacity" : res.previewNotSaved !== undefined ? "unavailable" : undefined;
    const handoff = issue
      ? "The preview was not saved by this request. " +
        (issue === "capacity" ? "Check your available app slots before retrying the original save link." : "Check the original link before publishing again.")
      : bound ? "Your preview is saved. Check its address in openpouch list before changing it. A new upload can create another URL." : "";
    const summary = handoff ? activated + " " + handoff : activated;
    return summarized(EXIT.OK, {
      ok: true, account: res.account, keyPrefix: keyPublicPrefix(res.key), saved: true,
      ...(issue ? { previewNotSaved: issue } : bound ? { boundDeployment: bound } : {}),
      keyPath: savedPath, targetUpdated, configured, ...(backupPath ? { backupPath } : {}),
      ...(!configured ? { ...(reason ? { reason } : {}), nextStep: "Set OPENPOUCH_KEY_FILE to keyPath and remove any old OPENPOUCH_API_KEY override for future commands." } : {}),
    }, summary, [
      `openpouch activate ✓ ${res.account.id} [${res.account.tier}]`,
      `  saved your key to ${savedPath} (chmod 600)`,
      ...(configured ? ["  deploys now run under your account"] : ["  set OPENPOUCH_KEY_FILE to the saved path and remove any old OPENPOUCH_API_KEY override before deploying", ...(reason ? [`  target unchanged: ${reason}`] : [])]),
      ...(handoff ? ["  " + handoff] : []),
      `  key: ${keyPublicPrefix(res.key)}…`,
    ]);
  } catch (e) {
    if (isProviderApiError(e)) return errorResult(e.category === "auth" ? EXIT.AUTH : EXIT.PROVIDER, e.category, e.message, e.fix);
    // Do not echo provider data or key-write error objects after issuance.
    if (issued) return errorResult(EXIT.MANIFEST, "env", "Activation succeeded but secure key storage did not complete",
      `Keep the protected activation directory ${stagingDir} for recovery. Request a new email recovery link if the saved key is incomplete.`);
    throw e;
  } finally {
    await file?.close().catch(() => {});
    if (stagingDir && !issued) await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    // Only remove a lock owned by this invocation.
    if (lock) { await lock.close().catch(() => {}); await rm(lockPath, { force: true }).catch(() => {}); }
  }
}
