import { chmod, cp, lstat, mkdir, mkdtemp, readdir, rename, rm, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isObject, readState, StateWriter } from "./persistence.js";
import { assertSafeTree } from "./tar.js";

/** A single run-d owns its registries. One mutation lease keeps quota checks,
 * app updates, data operations and expiry decisions from interleaving. Reads
 * and ordinary application traffic remain independent. Never queue uploads. */
export class MutationLease {
  private busy = false;
  recoveryRequired = false;
  get inProgress(): boolean { return this.busy; }
  acquire(): (() => void) | undefined {
    if (this.busy || this.recoveryRequired) return undefined;
    this.busy = true;
    let released = false;
    return () => { if (!released) { this.busy = false; released = true; } };
  }
}

async function transactionRoot(dataDir: string): Promise<string> {
  await mkdir(dataDir, { recursive: true });
  const root = join(dataDir, "transactions");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("unsafe transaction directory");
  await chmod(root, 0o700);
  return root;
}

/** Refuse automatic startup on an interrupted mutation. Private journals and
 * backups are preserved for deterministic operator recovery; never guess which
 * code/data generation should start. Completed cleanup is safe to resume. */
export async function assertNoInterruptedTransactions(dataDir: string): Promise<void> {
  const root = await transactionRoot(dataDir);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const dir = join(root, entry.name);
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("unsafe transaction entry");
    const state = await readState(join(dir, "journal.json"));
    if (isObject(state) && state.version === 0 && state.phase === "committed"
      && ["app-update", "data-push", "data-pull", "data-list"].includes(String(state.operation))
      && typeof state.slug === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(state.slug)
      && isObject(state.record) && state.record.id === state.slug) {
      await rm(dir, { recursive: true, force: true });
    } else {
      throw new Error(`Interrupted operation at ${dir}; restore it using the recovery runbook before starting run-d`);
    }
  }
}

export class FileTransaction {
  readonly directory: string;
  private readonly writer: StateWriter;
  private readonly metadata: Record<string, unknown>;
  private constructor(directory: string, metadata: Record<string, unknown>) {
    this.directory = directory;
    this.metadata = metadata;
    this.writer = new StateWriter(join(directory, "journal.json"));
  }
  static async begin(dataDir: string, metadata: Record<string, unknown>): Promise<FileTransaction> {
    const directory = await mkdtemp(join(await transactionRoot(dataDir), "tx-"));
    await chmod(directory, 0o700);
    const transaction = new FileTransaction(directory, metadata);
    await transaction.phase("prepared");
    return transaction;
  }
  path(name: string): string {
    if (!/^[a-z-]+$/.test(name)) throw new Error("invalid transaction component");
    return join(this.directory, name);
  }
  phase(phase: string, extra?: Record<string, unknown>): Promise<void> {
    if (extra) Object.assign(this.metadata, extra);
    return this.writer.save(() => ({ version: 0, ...this.metadata, phase }));
  }
  async commit(): Promise<void> { await this.phase("committed"); }
  async discard(): Promise<void> { await rm(this.directory, { recursive: true, force: true }); }
}

/** Caller has stopped EVERY container that mounts this volume and blocked wakes. */
export async function snapshotVolume(volume: string, backup: string): Promise<void> {
  await assertSafeTree(volume);
  let bytes = 0, entries = 0;
  const measure = async (path: string): Promise<void> => {
    const info = await lstat(path); entries++;
    if (info.isDirectory()) { for (const name of await readdir(path)) await measure(join(path, name)); }
    else bytes += info.size;
  };
  await measure(volume);
  const space = await statfs(dirname(backup));
  if (space.bavail * space.bsize < bytes + 64 * 1024 * 1024 || (space.ffree > 0 && space.ffree < entries + 128)) {
    throw new Error("insufficient free space for a safe volume snapshot");
  }
  await cp(volume, backup, { recursive: true, force: false, errorOnExist: true, preserveTimestamps: true });
  await chmod(backup, 0o700);
}

/** Keep the bind-mount root inode; rename each entry from a prepared private tree. */
export async function installVolume(source: string, volume: string): Promise<void> {
  await assertSafeTree(source);
  await assertSafeTree(volume);
  for (const name of await readdir(volume)) await rm(join(volume, name), { recursive: true, force: true });
  for (const name of await readdir(source)) await rename(join(source, name), join(volume, name));
}

/** Keep the intact backup until rollback and runtime health are both confirmed. */
export async function restoreVolume(backup: string, volume: string): Promise<void> {
  await assertSafeTree(backup);
  for (const name of await readdir(volume)) await rm(join(volume, name), { recursive: true, force: true });
  for (const name of await readdir(backup)) await cp(join(backup, name), join(volume, name), {
    recursive: true, force: false, errorOnExist: true, preserveTimestamps: true,
  });
}
