import { constants } from "node:fs";
import { link, lstat, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

/** The caller chooses a trusted project directory. Never follow or mutate
 * linked project files. A read failure is not an absent file. */
export async function inspectProjectFile(path: string) {
  let st;
  try { st = await lstat(path); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error("cannot check project file");
  }
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw new Error("unsafe project file");
  return st;
}

export async function readProjectFile(path: string, limit = 16 * 1024 * 1024): Promise<string | undefined> {
  const prior = await inspectProjectFile(path);
  if (!prior) return;
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await fd.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size > limit || prior.dev !== st.dev || prior.ino !== st.ino) {
      throw new Error("invalid or changed project file");
    }
    const data = await fd.readFile();
    if (data.length > limit || data.includes(0)) throw new Error("invalid project text file");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } finally { await fd.close(); }
}

/** Replace a single file without truncating earlier content. Callers must
 * still serialize edits to the project. This is not a multi-file transaction. */
export async function writeProjectFile(path: string, value: string, options?: { expected: string | undefined }): Promise<void> {
  const prior = await inspectProjectFile(path);
  if (prior && !(prior.mode & 0o222)) throw new Error("read-only project file");
  const tmp = join(dirname(path), `.write-${randomBytes(16).toString("hex")}`);
  const fd = await open(tmp, "wx", 0o600);
  try {
    await fd.writeFile(value);
    if (prior) await fd.chmod(prior.mode & 0o777);
    await fd.sync();
    await fd.close();
    if (options && await readProjectFile(path) !== options.expected) throw new Error("concurrent project edit");
    if (!prior) await link(tmp, path);
    else {
      const current = await inspectProjectFile(path);
      if (!current || prior.dev !== current.dev || prior.ino !== current.ino ||
          prior.mtimeMs !== current.mtimeMs || prior.size !== current.size) throw new Error("concurrent project edit");
      await rename(tmp, path);
    }
  } finally {
    await fd.close().catch(() => undefined);
    await rm(tmp, { force: true });
  }
}
