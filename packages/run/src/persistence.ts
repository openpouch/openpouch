import { constants } from "node:fs";
import { randomBytes } from "node:crypto";
import { open, rename, rm } from "node:fs/promises";

/** Only a missing file is an empty first start. Corrupt/unreadable state stops boot. */
export async function readState(path: string): Promise<unknown | undefined> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > 128 * 1024 * 1024) throw new Error("state must be a bounded regular file");
      const raw = await file.readFile("utf8");
      if (Buffer.byteLength(raw) > 128 * 1024 * 1024) throw new Error("state exceeds size limit");
      return JSON.parse(raw) as unknown;
    } finally { await file.close(); }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    // Parser messages may include state content (capabilities/identities). Never echo it.
    throw new Error(`Cannot load state file ${path}; restore a valid backup before restarting`);
  }
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** One process owns a registry. Serialize snapshots and atomically replace with mode 0600. */
export class StateWriter {
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly path: string) {}

  save(snapshot: () => unknown): Promise<void> {
    const run = this.chain.then(async () => {
      const tmp = `${this.path}.${randomBytes(12).toString("hex")}.tmp`;
      const data = JSON.stringify(snapshot());
      const file = await open(tmp, "wx", 0o600);
      try {
        try {
          await file.writeFile(data, "utf8");
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(tmp, this.path);
      } finally {
        await rm(tmp, { force: true });
      }
    });
    // A failed write is reported to its caller but cannot poison future writes.
    this.chain = run.catch(() => {});
    return run;
  }
}
