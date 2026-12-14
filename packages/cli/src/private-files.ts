import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, link } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

export function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
export async function existingPrivateDirectory(path: string): Promise<boolean> {
  let st; try { st = await lstat(path); } catch (e) { if (missing(e)) return false; throw e; }
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("unsafe local state directory");
  return true;
}
export async function privateDirectory(path: string): Promise<void> {
  try { await mkdir(path, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  const st = await lstat(path);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("unsafe local state directory");
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { await fd.chmod(0o700); } finally { await fd.close(); }
}
export async function readRegular(path: string, maxBytes = 1024 * 1024): Promise<string | undefined> {
  let fd;
  try { fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (e) { if (missing(e)) return undefined; throw new Error("cannot safely open local state"); }
  try {
    const st = await fd.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size > maxBytes) throw new Error("invalid local state file");
    const value = await fd.readFile("utf8");
    if (Buffer.byteLength(value) > maxBytes) throw new Error("local state exceeds size limit");
    return value;
  } finally { await fd.close(); }
}
export async function atomicPrivateWrite(path: string, value: string, exclusive = false): Promise<void> {
  const parent = dirname(path);
  // Inspect an existing destination without following a link. Atomic rename
  // replaces the entry itself; the containing private directory is trusted.
  try { const st = await lstat(path); if (!st.isFile() || st.nlink !== 1) throw new Error("unsafe local state destination"); }
  catch (e) { if (!missing(e)) throw e; }
  const tmp = join(parent, `.write-${randomBytes(16).toString("hex")}`);
  const fd = await open(tmp, "wx", 0o600);
  try {
    await fd.writeFile(value); await fd.sync(); await fd.close();
    if (exclusive) await link(tmp, path); else await rename(tmp, path);
    const dir = await open(parent, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { await dir.sync(); } finally { await dir.close(); }
  } finally { await fd.close().catch(() => {}); await rm(tmp, { force: true }); }
}
export async function withPrivateLock<T>(dir: string, name: string, action: () => Promise<T>): Promise<T> {
  await privateDirectory(dir);
  const lock = join(dir, name);
  try { await mkdir(lock, { mode: 0o700 }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Error("local state is locked; wait for the other command, or recover the stale lock after confirming it has stopped"); throw e; }
  try { return await action(); } finally { await rm(lock, { recursive: true }); }
}
