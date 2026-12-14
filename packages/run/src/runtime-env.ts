import { chmod, lstat, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { isObject, readState, StateWriter } from "./persistence.js";

/** Private operator state, outside served sites and customer volumes. Never log
 * values or serialize them into deployment records, evidence or API responses. */
export class RuntimeEnv {
  private readonly root: string;
  private readonly writers = new Map<string, StateWriter>();
  constructor(dataDir: string) { this.root = join(dataDir, "runtime-env"); }

  private async path(slug: string): Promise<string> {
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(slug)) throw new Error("invalid runtime identity");
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const info = await lstat(this.root);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("unsafe runtime state directory");
    await chmod(this.root, 0o700);
    return join(this.root, `${slug}.json`);
  }

  async save(slug: string, env: Record<string, string>): Promise<void> {
    const path = await this.path(slug);
    let writer = this.writers.get(slug);
    if (!writer) { writer = new StateWriter(path); this.writers.set(slug, writer); }
    await writer.save(() => ({ version: 0, env }));
  }

  async exists(slug: string): Promise<boolean> {
    try { await lstat(await this.path(slug)); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  }

  async load(slug: string): Promise<Record<string, string>> {
    const path = await this.path(slug);
    const value = await readState(path);
    if (!isObject(value) || value.version !== 0 || !isObject(value.env)
      || Object.entries(value.env).some(([key, val]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof val !== "string")) {
      throw new Error("private runtime configuration unavailable; redeploy with the complete environment to recover");
    }
    const info = await lstat(path);
    if (info.nlink !== 1) throw new Error("unsafe runtime state file");
    await chmod(path, 0o600);
    return { ...value.env } as Record<string, string>;
  }

  async remove(slug: string): Promise<void> {
    await rm(await this.path(slug), { force: true });
    this.writers.delete(slug);
  }
}
