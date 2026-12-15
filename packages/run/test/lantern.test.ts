import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { classifyUpload } from "../src/detect.js";

const sample = fileURLToPath(new URL("../../../examples/lantern-relay/", import.meta.url));
const checker = fileURLToPath(new URL("../../../skills/openpouch-deploy/scripts/check.mjs", import.meta.url));

describe("Lantern Relay walkthrough", () => {
  it("keeps its Node server despite a root index.html", async () => {
    expect(await classifyUpload(sample)).toEqual({
      kind: "dynamic", startCmd: "npm start", hasLockfile: true, reason: "scripts.start",
    });
  });

  it("the agent preflight stops before upload on a host with only static and build capacity", async () => {
    // Use a clean copy even if a contributor has already deployed their copy of the demo.
    const dir = await mkdtemp(join(tmpdir(), "op-lantern-"));
    try {
      await mkdir(join(dir, "test"));
      for (const name of ["index.html", "server.js", "edition.json", "trail.js", "trail.css",
        "lantern.svg", "package.json", "package-lock.json", "jsconfig.json", "test/package.json",
        "test/package-lock.json", "test/relay.check.js", "README.md"]) {
        await copyFile(join(sample, name), join(dir, name));
      }
      const state = { ok: true, version: 1, scope: "new", anonymous: true, supportsExactUpdate: true,
        static: "open", build: "open", dynamic: "full" };
      const run = (dynamic: string) => {
        const result = spawnSync(process.execPath, [checker, "--new", "--capacity"], {
          cwd: dir, env: {}, input: JSON.stringify({ ...state, dynamic }), encoding: "utf8", timeout: 5000,
        });
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(dynamic === "open" ? 0 : 2);
        return JSON.parse(result.stdout);
      };
      const review = { lane: "dynamic", uploaded: false, writes: false, network: false, permissionGranted: false };
      expect(run("full")).toMatchObject({ ...review, ok: false, reason: "lane-full", next: "stop-before-upload" });
      expect(run("open")).toMatchObject({ ...review, ok: true, next: "review-public-files-and-permission" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
