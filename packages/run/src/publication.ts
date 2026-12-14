import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { classifyUpload } from "./detect.js";
import { Store } from "./store.js";
import { assertProjectTree } from "./tar.js";
import { assertNoInterruptedTransactions } from "./transactions.js";

async function fileHash(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

// Only for offline, previously validated trees with every writer stopped.
// Compare the path set, shapes, modes needed by the edge and actual bytes.
// Never repair or overwrite an unexpected publication during a migration.
async function assertSamePublication(source: string, output: string): Promise<void> {
  const a = await lstat(source);
  const b = await lstat(output);
  if (a.isDirectory() && b.isDirectory() && (b.mode & 0o555) === 0o555) {
    const left = (await readdir(source)).sort();
    const right = (await readdir(output)).sort();
    if (left.length === right.length && left.every((name, i) => right[i] === name)) {
      for (const name of left) await assertSamePublication(join(source, name), join(output, name));
      return;
    }
  } else if (a.isFile() && b.isFile() && (b.mode & 0o444) === 0o444 && a.size === b.size) {
    if (await fileHash(source) === await fileHash(output)) return;
  }
  throw new Error("Public output is unreadable or differs from accepted static files; reconcile the complete generation offline");
}

/** Offline preparation for the public-root rollout. Existing private site paths,
 * container mounts, accounts and volumes remain stable. No caller may run this
 * concurrently with run-d; the operator script requires explicit offline mode. */
export async function preparePublicRoot(dataDir: string): Promise<{ published: string[]; unchanged: string[] }> {
  // Unlike first boot, a migration requires a real existing instance.
  if (!(await lstat(dataDir)).isDirectory() || !(await lstat(join(dataDir, "registry.json"))).isFile()
      || !(await lstat(join(dataDir, "sites"))).isDirectory()) throw new Error("Expected an existing offline instance");
  await assertNoInterruptedTransactions(dataDir);
  const store = new Store({ dataDir });
  await store.init();
  const records = store.list();
  if (records.some((r) => r.shadowFor !== undefined || r.runtimeStatus === "building")) {
    throw new Error("Unfinished build or replacement; reconcile the instance before publication");
  }
  const eligible = records.filter((r) => r.status === "live" && r.kind === "static");
  const expected = new Set(eligible.map((r) => r.slug));
  const present = new Set(await readdir(store.publicDir));
  if ([...present].some((name) => !expected.has(name))) throw new Error("Unexpected entry in the public root; reconcile offline");
  const published: string[] = [], unchanged: string[] = [];

  // Finish inventory and source validation before creating even the first copy.
  for (const record of eligible) {
    const source = store.siteDir(record.slug);
    if (record.runtimeStatus !== undefined || !record.events.some((event) => event?.message === "status: live"
        && Number.isFinite(Date.parse(event.timestamp)))) {
      throw new Error("Static deployment has no confirmed output; reconcile offline");
    }
    if (!(await lstat(source)).isDirectory()) throw new Error("Expected a static output directory");
    await assertProjectTree(source);
    if ((await classifyUpload(source)).kind !== "static") throw new Error("Static app contains unbuilt/server source; reconcile offline");
    if (present.has(record.slug)) {
      const output = store.publicSiteDir(record.slug);
      await assertProjectTree(output);
      await assertSamePublication(source, output);
      unchanged.push(record.slug);
    }
  }
  for (const { slug } of eligible) {
    if (present.has(slug)) continue;
    await store.publishStatic(slug);
    await assertSamePublication(store.siteDir(slug), store.publicSiteDir(slug));
    published.push(slug);
  }
  return { published, unchanged };
}
