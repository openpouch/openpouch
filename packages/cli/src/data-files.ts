import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { chmod, link, lstat, mkdir, mkdtemp, open, readdir, realpath, rm, statfs, utimes } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { existingPrivateDirectory, privateDirectory } from "./private-files.js";

export const DATA_UPLOAD_BYTES = 25 * 1024 * 1024;
export const DATA_TREE_BYTES = 5 * 1024 * 1024 * 1024;
export const DATA_DOWNLOAD_BYTES = DATA_TREE_BYTES + 64 * 1024 * 1024;

/** Snapshot an offline export, including dotfiles/build/dependency directories.
 * Never use the source-deploy exclusion list for customer data. Changed files,
 * links, special files and exceeded bounds abort before the HTTP replacement. */
export async function buildDataTarball(source: string, limits = { compressed: DATA_UPLOAD_BYTES, unpacked: DATA_TREE_BYTES, entries: 100_000 }): Promise<Buffer> {
  const staging = await mkdtemp(join(tmpdir(), "openpouch-data-"));
  await chmod(staging, 0o700);
  const snapshot = join(staging, "snapshot");
  let bytes = 0, entries = 0;
  const copy = async (from: string, to: string): Promise<void> => {
    const before = await lstat(from);
    if (++entries > limits.entries) throw new Error("data export has too many entries");
    if (before.isSymbolicLink() || (!before.isDirectory() && (!before.isFile() || before.nlink !== 1))) {
      throw new Error("data export contains a link or special file; export regular files first");
    }
    if (before.isDirectory()) {
      await mkdir(to, { mode: 0o700 });
      for (const name of (await readdir(from)).sort()) await copy(join(from, name), join(to, name));
    } else {
      bytes += before.size;
      if (bytes > limits.unpacked) throw new Error("data export exceeds the unpacked byte limit");
      const free = await statfs(staging);
      if (free.bavail * free.bsize < before.size + limits.compressed + 64 * 1024 * 1024) throw new Error("not enough free space for a private data snapshot");
      const input = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW);
      let output;
      try {
        const opened = await input.stat();
        if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== before.ino || opened.dev !== before.dev) throw new Error("data export changed while copying");
        output = await open(to, "wx", 0o600);
        const buffer = Buffer.alloc(64 * 1024);
        let total = 0;
        while (true) {
          const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
          if (!bytesRead) break;
          total += bytesRead;
          if (total > before.size) throw new Error("data export changed while copying");
          let offset = 0;
          while (offset < bytesRead) {
            const { bytesWritten } = await output.write(buffer, offset, bytesRead - offset, null);
            if (!bytesWritten) throw new Error("data snapshot write made no progress");
            offset += bytesWritten;
          }
        }
        if (total !== before.size) throw new Error("data export changed while copying");
      } finally { await input.close(); await output?.close(); }
    }
    const after = await lstat(from);
    if (after.ino !== before.ino || after.dev !== before.dev || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new Error("data export changed while copying; stop its writers first");
    await utimes(to, before.atime, before.mtime);
  };
  try {
    await copy(source, snapshot);
    return await new Promise<Buffer>((resolve, reject) => {
      const env: NodeJS.ProcessEnv = { ...process.env, COPYFILE_DISABLE: "1" }; delete env.TAR_OPTIONS;
      const tar = spawn("tar", ["-czf", "-", "-C", snapshot, "."], { env, stdio: ["ignore", "pipe", "ignore"] });
      const chunks: Buffer[] = []; let total = 0, oversized = false;
      const timer = setTimeout(() => tar.kill("SIGKILL"), 120_000);
      tar.stdout.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > limits.compressed) { oversized = true; tar.kill("SIGKILL"); }
        else chunks.push(chunk);
      });
      tar.on("error", (error) => { clearTimeout(timer); reject(error); });
      tar.on("close", (code) => {
        clearTimeout(timer);
        if (oversized) reject(new Error("data archive exceeds the compressed upload limit"));
        else if (code !== 0) reject(new Error("data archive could not be completed"));
        else resolve(Buffer.concat(chunks));
      });
    });
  } finally { await rm(staging, { recursive: true, force: true }); }
}

function within(parent: string, child: string): boolean {
  const part = relative(parent, child);
  return part === "" || (part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part));
}

/** Keep all local placement checks ahead of any request that can pause writers.
 * Resolve both views of the parent. A symlink can point into or out of a project.
 * A caller may also deploy other folders, so never infer that an arbitrary path
 * is outside every possible upload. */
export async function backupDestination(cwd: string, env: Record<string, string | undefined>, app: string, input?: string): Promise<string> {
  const project = await realpath(cwd);
  const unsafe = () => new Error("choose a new private backup file outside the working folder");
  if (input) {
    if (/[\\/]$/.test(input) || /[\u0000-\u001f]/u.test(input)) throw unsafe();
    const file = resolve(cwd, input);
    const parent = dirname(file);
    if (within(cwd, parent) || basename(input) === ".." || basename(input) === ".") throw unsafe();
    const canonical = await realpath(parent);
    if (within(project, canonical) || !(await lstat(parent)).isDirectory()) throw unsafe();
    return join(canonical, basename(file));
  }
  const home = env["OPENPOUCH_HOME"] ?? homedir();
  if (!isAbsolute(home) || within(cwd, join(home, ".openpouch"))) throw unsafe();
  const base = join(await realpath(home), ".openpouch");
  const backups = join(base, "backups");
  if (within(project, base) || within(base, project)) throw unsafe();
  if (!(await existingPrivateDirectory(base))) await privateDirectory(base);
  if (!(await existingPrivateDirectory(backups))) await privateDirectory(backups);
  const st = await lstat(backups);
  if (!st.isDirectory() || (st.mode & 0o077) || await realpath(backups) !== backups) throw unsafe();
  return join(backups, app + "-data.tgz");
}

/** Preflight before asking the server to stop writers. Stream into private
 * staging and publish a completed 0600 file using exclusive link creation;
 * neither an existing target nor one created during download is overwritten. */
export async function saveDataBackup(dest: string, download: () => Promise<AsyncIterable<Uint8Array>>, maxBytes = DATA_DOWNLOAD_BYTES): Promise<number> {
  try { await lstat(dest); throw new Error("backup destination already exists; choose a new path"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const staging = await mkdtemp(join(dirname(dest), ".openpouch-backup-"));
  await chmod(staging, 0o700);
  const path = join(staging, "download");
  try {
    const file = await open(path, "wx", 0o600);
    let total = 0;
    try {
      for await (const chunk of await download()) {
        total += chunk.byteLength;
        if (total > maxBytes) throw new Error("backup exceeds the local download limit");
        let offset = 0;
        while (offset < chunk.byteLength) {
          const { bytesWritten } = await file.write(chunk, offset, chunk.byteLength - offset, null);
          if (!bytesWritten) throw new Error("backup write made no progress");
          offset += bytesWritten;
        }
      }
      if (total === 0) throw new Error("server returned an empty backup");
      await file.sync();
    } finally { await file.close(); }
    await link(path, dest);
    return total;
  } finally { await rm(staging, { recursive: true, force: true }); }
}
