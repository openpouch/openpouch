import { createRunAdapter } from "@openpouch/adapter-run";
import { execFileSync } from "node:child_process";
import { readdir, lstat, link, symlink, unlink, mkdtemp, readFile, realpath, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defaultPolicy, type ProviderAdapter } from "@openpouch/core";
import { describe, expect, it } from "vitest";
import { collectDotenvExcludes, instantCommand } from "../src/commands/instant.js";
import type { CliContext } from "../src/shared.js";
import { run } from "../src/main.js";

/** A ProviderAdapter mock that also carries the instant-lane primitive. */
function mockRunAdapter() {
  const base: ProviderAdapter = {
    id: "openpouch-run",
    listServices: async () => [],
    getService: async (id) => ({ id, name: id }),
    getRecentDeploys: async () => [],
    getEnvVarNames: async () => [],
    getLogs: async () => [],
    triggerDeploy: async () => {
      throw new Error("unsupported");
    },
    getDeploy: async (_s, id) => ({ id, status: "live", createdAt: "2026-06-12T00:00:00.000Z" }),
  };
  return {
    ...base,
    listDeployments: async () => [],
    availability: async () => ({ ok: true, version: 1, scope: "new", anonymous: true,
      static: "open", build: "open", dynamic: "open", supportsExactUpdate: true }),
    instantDeploy: async (_tarball: Uint8Array, opts?: { projectHint?: string }) => ({
      id: `${opts?.projectHint ?? "joey"}-zzz999`,
      slug: `${opts?.projectHint ?? "joey"}-zzz999`,
      url: `https://${opts?.projectHint ?? "joey"}-zzz999.openpouch.sh`,
      claimUrl: "https://openpouch.sh/claim/x-zzz999?token=tok",
      claimToken: "tok",
      expiresAt: "2026-06-15T00:00:00.000Z",
      status: "live" as const,
    }),
  };
}

/** A deterministic post-deploy health probe — GET / returns 200 (no network). */
const healthyProbe = async () => ({ healthy: true, status: 200, detail: "received 200" });

async function tmpProject(name: string) {
  const dir = await mkdtemp(join(tmpdir(), "opdeploy-"));
  await writeFile(join(dir, "package.json"), JSON.stringify({ name }));
  await writeFile(join(dir, "index.html"), "<h1>hi</h1>");
  return dir;
}

describe("openpouch deploy (instant lane)", () => {
  it("deploys, then writes manifest + policy + evidence back into the repo", async () => {
    const cwd = await tmpProject("@scope/cool-site");
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    const result = await instantCommand(ctx);

    expect(result.exitCode).toBe(0);
    expect(result.json.ok).toBe(true);
    const dep = result.json.deployment as { slug?: string; url: string; claimUrl: string };
    expect(dep.url).toBe("https://cool-site-zzz999.openpouch.sh"); // scope stripped from hint

    // R5: the live link is the primary result — promoted to the top level, ready to share.
    expect(result.json.url).toBe("https://cool-site-zzz999.openpouch.sh");
    expect(result.json.claimUrl).toBeUndefined();
    expect(result.json.claimUrlRedacted).toBe(true);
    // The claim link carries a secret token — flagged private so agents don't leak it (OpenClaw 2026-06-29).
    expect(result.json.claimUrlIsPrivate).toBe(true);
    // A live (static) deploy is reachable immediately — not flagged pending (R9.10),
    // and the post-deploy GET / check confirms it's healthy (P0).
    expect(result.json.pending).toBe(false);
    expect(result.json.healthStatus).toBe("healthy");
    expect(result.json.nextStep).toBeUndefined();
    expect(result.json.dataDurability).toBeUndefined(); // this app writes no local data (L10)
    // R3: a plain-language summary the agent relays to a non-technical human.
    expect(typeof result.json.summary).toBe("string");
    expect(result.json.summary as string).toContain("https://cool-site-zzz999.openpouch.sh");
    expect(result.json.summary as string).toContain("cool-site"); // the app name, in plain words
    expect(result.human.join("\n")).toContain(result.json.summary as string); // echoed to terminal users too
    // Field-named hand-off (user feedback #1, 2026-07-15/16): agents trimmed the
    // summary in free runs — `tellYourUser` carries URL, exact expiry date, every
    // keep option incl. the price, and never the claim link/token.
    const tell = result.json.tellYourUser as string;
    expect(tell).toContain("https://cool-site-zzz999.openpouch.sh");
    expect(tell).toContain("$15/month");
    expect(tell).toContain("openpouch.dev/pricing");
    expect(tell).not.toContain("token");
    expect(tell).not.toContain("openpouch.sh/claim");

    const manifest = JSON.parse(await readFile(join(cwd, "deploy.manifest.json"), "utf8"));
    expect(manifest.environments.preview.provider).toBe("openpouch-run");
    expect(manifest.environments.preview.serviceId).toBe("cool-site-zzz999");

    const evidenceRaw = await readFile(join(cwd, "deploy.evidence.json"), "utf8");
    const evidence = JSON.parse(evidenceRaw);
    expect(evidence.deployments[0].provider).toBe("openpouch-run");
    expect(evidence.deployments[0].environment).toBe("preview");
    // Fix B: the claim token must NOT be committed to evidence — the notes redact
    // it to a pointer, and the real link is persisted privately in .openpouch/claim.json.
    expect(evidenceRaw).not.toContain("token=");
    expect(evidence.deployments[0].notes).toContain(".openpouch/claim.json");
    const pointer = JSON.parse(await readFile(join(cwd, ".openpouch", "claim.json"), "utf8"));
    expect(pointer.claimToken).toBeUndefined();
    const claim = JSON.parse(await readFile(pointer.privateFile, "utf8"));
    expect(claim.claimUrl).toBe("https://openpouch.sh/claim/x-zzz999?token=tok");
    expect(claim.claimToken).toBe("tok");
    // …and .openpouch/ is gitignored so the private link never enters git history.
    const gitignore = await readFile(join(cwd, ".gitignore"), "utf8");
    expect(gitignore).toContain(".openpouch/");

    const md = await readFile(join(cwd, "DEPLOYMENT.md"), "utf8");
    expect(md).toContain("cool-site-zzz999.openpouch.sh");
    // H4: DEPLOYMENT.md carries a resume checklist so an agent recovers after context loss.
    expect(md).toContain("## Resume after context loss");
    // Source builds use the installed command. The release rehearsal covers
    // npx with the exact archived version and a clean tools directory.
    expect(md).toContain("openpouch verify --json --env preview");
    expect(md).toContain(".openpouch/claim.json");
  });

  it("--redact-secrets omits the claim link from the result but still saves it privately (Codex/OpenClaw 2026-07-02)", async () => {
    const cwd = await tmpProject("redacted");
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    const result = await instantCommand(ctx, undefined, { redactSecrets: true });

    expect(result.exitCode).toBe(0);
    // The claim token is gone from the machine result (top-level + nested)…
    expect(result.json.claimUrl).toBeUndefined();
    expect(result.json.claimUrlRedacted).toBe(true);
    expect(result.json.claimUrlIsPrivate).toBe(true);
    expect((result.json.deployment as { claimUrl?: string }).claimUrl).toBeUndefined();
    // …so the whole result (and the human lines) is safe to paste — no token anywhere…
    expect(JSON.stringify(result.json)).not.toContain("token=");
    expect(result.human.join("\n")).not.toContain("token=");
    expect(result.human.join("\n")).toContain(".openpouch/claim.json");
    // …and the relayable summary SAYS the link was redacted + where it lives (Codex 2026-07-04)
    expect(result.json.summary as string).toContain("deliberately left out");
    expect(result.json.summary as string).toContain(".openpouch/claim.json");
    // …but the real link is still saved locally (0600) so nothing is lost.
    const pointer = JSON.parse(await readFile(join(cwd, ".openpouch", "claim.json"), "utf8"));
    expect(pointer.claimToken).toBeUndefined();
    const claim = JSON.parse(await readFile(pointer.privateFile, "utf8"));
    expect(claim.claimUrl).toBe("https://openpouch.sh/claim/x-zzz999?token=tok");
  });

  it("account-owned deploy (run-d 0.3.1+): no claim fields, account summary, no claim.json (Codex F-01, 2026-07-12)", async () => {
    const cwd = await tmpProject("owned");
    const ownedAdapter = {
      ...mockRunAdapter(),
      instantDeploy: async () => ({
        id: "owned-abc123",
        slug: "owned-abc123",
        url: "https://owned-abc123.openpouch.sh",
        ownership: "account" as const,
        expiryPolicy: "rolling-while-used" as const,
        expiresAt: "2026-10-10T00:00:00.000Z",
        status: "live" as const,
      }),
    };
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => ownedAdapter, probeUrl: healthyProbe };
    const result = await instantCommand(ctx);

    expect(result.exitCode).toBe(0);
    // Ownership + expiry semantics pass straight through from the server.
    expect(result.json.ownership).toBe("account");
    expect(result.json.expiryPolicy).toBe("rolling-while-used");
    // NO claim fields on an owned deploy — the app is already saved.
    expect(result.json.claimUrl).toBeUndefined();
    expect(result.json.claimUrlRedacted).toBeUndefined();
    expect(result.json.claimUrlIsPrivate).toBeUndefined();
    expect((result.json.deployment as { claimUrl?: string }).claimUrl).toBeUndefined();
    // The summary tells the rolling account story, never the anonymous one (K11).
    const summary = result.json.summary as string;
    expect(summary).toContain("as long as it's being used");
    expect(summary).not.toContain("72 hours");
    expect(summary).not.toContain("temporary preview");
    // No claim link exists → nothing may be written to .openpouch/claim.json.
    await expect(readFile(join(cwd, ".openpouch", "claim.json"), "utf8")).rejects.toThrow();
    // Human lines: rolling expiry wording, no claim line.
    const human = result.human.join("\n");
    expect(human).toContain("rolls forward");
    expect(human).not.toContain("claim:");
    // Owned hand-off tells the rolling story, pitch-free (user feedback #1).
    const tell = result.json.tellYourUser as string;
    expect(tell).toContain("saved to your openpouch account");
    expect(tell).not.toContain("$15");
    expect(tell).not.toContain("pricing");
  });

  it("resume target binds the next read to the hosted preview", async () => {
    const cwd = await tmpProject("envpin");
    const result = await instantCommand({ cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe });
    expect(result.json.nextCommands).toEqual({
      verify: "openpouch verify --json --env preview",
      logs: "openpouch logs --json --limit 120 --env preview",
      inspect: "openpouch inspect --json",
    });
  });

  it("nextCommands never fetch an unversioned package in a development build", async () => {
    const cwd = await tmpProject("npxform");
    const ctx: CliContext = { cwd, env: { npm_command: "exec" }, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    const result = await instantCommand(ctx);

    expect(result.exitCode).toBe(0);
    const next = result.json.nextCommands as { verify: string; logs: string; inspect: string };
    expect(next.verify).toBe("openpouch verify --json --env preview");
    expect(next.logs).toBe("openpouch logs --json --limit 120 --env preview");
    expect(next.inspect).toBe("openpouch inspect --json");
  });

  it("refuses when a manifest already exists (governed lanes apply)", async () => {
    const cwd = await tmpProject("already");
    await writeFile(
      join(cwd, "deploy.manifest.json"),
      JSON.stringify({ version: 0, project: { name: "already" }, environments: { production: { provider: "render", serviceId: "srv-1" } } }),
    );
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    const result = await instantCommand(ctx);
    expect(result.exitCode).toBe(2); // usage
    expect((result.json.error as { message: string }).message).toContain("already has");
  });

  it("redeploys when the existing manifest is an instant-lane manifest", async () => {
    // After a first `deploy`, the repo holds an instant-lane manifest (provider
    // openpouch-run). A second `deploy` must redeploy, not block — agents
    // iterate deploy -> fix -> deploy, and the instant lane has no separate
    // redeploy primitive.
    const cwd = await tmpProject("iterate");
    await writeFile(
      join(cwd, "deploy.manifest.json"),
      JSON.stringify({ version: 0, project: { name: "iterate" }, environments: { preview: { provider: "openpouch-run", serviceId: "iterate-old", url: "https://iterate-old.openpouch.sh" } } }),
    );
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    const result = await instantCommand(ctx);
    expect(result.exitCode).toBe(0); // redeployed, not blocked
    expect(result.json.url).toBe("https://iterate-zzz999.openpouch.sh");
    const manifest = JSON.parse(await readFile(join(cwd, "deploy.manifest.json"), "utf8"));
    expect(manifest.environments.preview.serviceId).toBe("iterate-zzz999"); // rewritten to the new deploy
  });

  it("deploys an explicit subfolder — `npm run build && openpouch deploy dist`", async () => {
    const cwd = await tmpProject("vite-app");
    await mkdir(join(cwd, "dist"), { recursive: true });
    await writeFile(join(cwd, "dist", "index.html"), "<h1>built</h1>");
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    const result = await instantCommand(ctx, "dist");
    expect(result.exitCode).toBe(0);
    // the project name (hint) comes from the root package.json, not dist/
    expect(result.json.url).toBe("https://vite-app-zzz999.openpouch.sh");
  });

  it("refuses to deploy an unbuilt frontend (no path) and points at the build output", async () => {
    const cwd = await tmpProject("vite-app");
    await writeFile(join(cwd, "index.html"), '<!doctype html><script type="module" src="/src/main.jsx"></script>');
    await mkdir(join(cwd, "dist"), { recursive: true });
    await writeFile(join(cwd, "dist", "index.html"), "<h1>built</h1>");
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    const result = await instantCommand(ctx); // no explicit dir → guard applies
    expect(result.exitCode).toBe(2); // usage
    const err = result.json.error as { message: string; fix: string; suggestedCommand?: string };
    expect(err.message).toContain("unbuilt frontend");
    expect(err.fix).toContain("openpouch deploy dist");
    // R9: machine-readable next command so an agent need not parse the prose fix
    expect(err.suggestedCommand).toBe("openpouch deploy dist");
  });

  it("unbuilt frontend with no build dir suggests `openpouch deploy .` (server-side build)", async () => {
    const cwd = await tmpProject("vite-app");
    await writeFile(join(cwd, "index.html"), '<!doctype html><script type="module" src="/src/main.jsx"></script>');
    // no dist/ — the way forward is build-on-deploy via an explicit path
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    const result = await instantCommand(ctx); // no explicit dir → guard applies
    expect(result.exitCode).toBe(2);
    const err = result.json.error as { suggestedCommand?: string };
    expect(err.suggestedCommand).toBe("openpouch deploy .");
  });

  it("an explicit path bypasses the unbuilt guard (`deploy .` forces the folder)", async () => {
    const cwd = await tmpProject("vite-app");
    await writeFile(join(cwd, "index.html"), '<!doctype html><script type="module" src="/src/main.jsx"></script>');
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    const result = await instantCommand(ctx, "."); // explicit → no guard
    expect(result.exitCode).toBe(0);
  });

  it("a full-stack app (server entry + Vite frontend) is NOT blocked — deploys whole app", async () => {
    // OpenClaw cross-harness finding: Express API + Vite frontend. The dev index.html
    // references /src/, but there is a `start` script + server.js → it's a dynamic app.
    // `deploy dist` would drop the backend, so `openpouch deploy` (no path) must ship
    // the whole folder (run-d builds the frontend + runs the server), not refuse.
    const cwd = await mkdtemp(join(tmpdir(), "opdeploy-"));
    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({ name: "fullstack", devDependencies: { vite: "^5" }, scripts: { build: "vite build", start: "node server.js" } }),
    );
    await writeFile(join(cwd, "index.html"), '<!doctype html><script type="module" src="/src/main.jsx"></script>');
    await writeFile(join(cwd, "server.js"), "// express server");
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    const result = await instantCommand(ctx); // no explicit path → guard must NOT fire
    expect(result.exitCode).toBe(0);
  });

  it("flags a still-building dynamic deploy so the agent waits before sharing (R9.10)", async () => {
    // instantDeploy is a single POST: a dynamic app's container may still be
    // `building`. The deploy succeeds (exit 0, URL returned) but the URL isn't
    // confirmed reachable — surface that instead of handing over a 502 link.
    const cwd = await tmpProject("api");
    const buildingAdapter = {
      ...mockRunAdapter(),
      instantDeploy: async () => ({
        id: "api-bld111",
        slug: "api-bld111",
        url: "https://api-bld111.openpouch.sh",
        claimUrl: "https://openpouch.sh/claim/api-bld111?token=tok",
        claimToken: "tok",
        expiresAt: "2026-06-15T00:00:00.000Z",
        status: "building" as const,
        kind: "dynamic" as const,
      }),
    };
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => buildingAdapter };
    const result = await instantCommand(ctx);

    expect(result.exitCode).toBe(0);
    expect(result.json.url).toBe("https://api-bld111.openpouch.sh"); // URL still returned
    expect(result.json.pending).toBe(true);
    expect(result.json.nextStep as string).toContain("openpouch verify");
    // human + summary both tell the operator/agent it's still coming up
    expect((result.json.summary as string).toLowerCase()).toContain("being deployed");
    expect(result.human.join("\n")).toContain("still starting");
  });

  it("records the source commit when the project is a git repo (P2)", async () => {
    const cwd = await tmpProject("tracked");
    // a local repo with no remote — `git rev-parse HEAD` still resolves
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdio: "ignore" });
    git("init");
    git("add", ".");
    git("commit", "-m", "init");
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    const result = await instantCommand(ctx, ".");
    expect(result.exitCode).toBe(0);

    const evidence = JSON.parse(await readFile(join(cwd, "deploy.evidence.json"), "utf8"));
    expect(evidence.deployments[0].commit).toMatch(/^[0-9a-f]{40}$/);
  });

  it("does NOT record a commit for an untracked deploy dir inside an ancestor repo (OpenClaw 2026-06-29)", async () => {
    // The parent workspace IS a git repo; the app sits in an UNTRACKED subfolder —
    // `git rev-parse HEAD` would resolve to the workspace's commit, which has nothing
    // to do with the deployed files. Recording it = false audit assurance, so it must be absent.
    const workspace = await mkdtemp(join(tmpdir(), "opws-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: workspace, stdio: "ignore" });
    git("init");
    await writeFile(join(workspace, "README.md"), "workspace\n");
    git("add", ".");
    git("commit", "-m", "workspace");
    const cwd = join(workspace, "app");
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, "package.json"), JSON.stringify({ name: "untracked-app" }));
    await writeFile(join(cwd, "index.html"), "<h1>hi</h1>");
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    const result = await instantCommand(ctx, ".");
    expect(result.exitCode).toBe(0);
    const evidence = JSON.parse(await readFile(join(cwd, "deploy.evidence.json"), "utf8"));
    expect(evidence.deployments[0].commit).toBeUndefined();
  });

  it("passes --var env to the deploy but surfaces NAMES only — values never leak (D7)", async () => {
    const cwd = await tmpProject("envapp");
    const m = mockRunAdapter();
    let seenEnv: Record<string, string> | undefined;
    const adapter = {
      ...m,
      instantDeploy: async (t: Uint8Array, o?: { projectHint?: string; env?: Record<string, string> }) => {
        seenEnv = o?.env;
        return m.instantDeploy(t, o);
      },
    };
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => adapter, probeUrl: healthyProbe };
    const result = await instantCommand(ctx, ".", { vars: ["API_KEY=s3cr3t", "DB_URL=postgres://x"] });
    expect(result.exitCode).toBe(0);
    // The values reached the adapter (→ run-d → container).
    expect(seenEnv).toEqual({ API_KEY: "s3cr3t", DB_URL: "postgres://x" });
    // Only NAMES surface; the values appear nowhere in the json or human output.
    expect(result.json.envVars).toEqual(["API_KEY", "DB_URL"]);
    const out = JSON.stringify(result.json) + result.human.join("\n");
    expect(out).not.toContain("s3cr3t");
    expect(out).not.toContain("postgres://x");
    expect(out).toContain("API_KEY"); // the name is fine to show
  });

  it("reads --env-file (dotenv); --var overrides the file; comments/quotes handled", async () => {
    const cwd = await tmpProject("envfile");
    await writeFile(join(cwd, ".env"), '# a comment\nFOO=fromfile\nBAR="quoted"\n\nBAZ=keep\n');
    const m = mockRunAdapter();
    let seenEnv: Record<string, string> | undefined;
    const adapter = {
      ...m,
      instantDeploy: async (t: Uint8Array, o?: { projectHint?: string; env?: Record<string, string> }) => {
        seenEnv = o?.env;
        return m.instantDeploy(t, o);
      },
    };
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => adapter, probeUrl: healthyProbe };
    const result = await instantCommand(ctx, ".", { envFile: ".env", vars: ["FOO=override"] });
    expect(result.exitCode).toBe(0);
    expect(seenEnv).toEqual({ FOO: "override", BAR: "quoted", BAZ: "keep" });
  });

  it("rejects a bad env var name without leaking the value (D7)", async () => {
    const cwd = await tmpProject("badenv");
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    const result = await instantCommand(ctx, ".", { vars: ["1BAD=topsecret"] });
    expect(result.exitCode).toBe(2); // EXIT.USAGE
    expect(JSON.stringify(result.json)).not.toContain("topsecret");
  });

  it("rejects the reserved keys PORT/HOME (the runtime drops them; accepting would mislead)", async () => {
    const cwd = await tmpProject("reservedenv");
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    for (const reserved of ["PORT=3000", "HOME=/tmp"]) {
      const result = await instantCommand(ctx, ".", { vars: [reserved] });
      expect(result.exitCode).toBe(2); // EXIT.USAGE
      expect(JSON.stringify(result.json)).toContain("reserved");
    }
  });

  it("detects and records the framework + build/start (no more framework:null — P1)", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "opdeploy-"));
    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({ name: "shop", devDependencies: { vite: "^5" }, scripts: { build: "vite build", start: "node server.js" } }),
    );
    await writeFile(join(cwd, "index.html"), "<h1>hi</h1>");
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    const result = await instantCommand(ctx, ".");

    expect(result.exitCode).toBe(0);
    const dep = result.json.deployment as { framework?: string | null; buildCommand?: string; startCommand?: string };
    expect(dep.framework).toBe("vite");
    expect(dep.buildCommand).toBe("vite build");
    expect(dep.startCommand).toBe("node server.js");
    // …and the recorded manifest carries it so `openpouch inspect` isn't framework:null.
    const manifest = JSON.parse(await readFile(join(cwd, "deploy.manifest.json"), "utf8"));
    expect(manifest.project.framework).toBe("vite");
    expect(manifest.build).toEqual({ buildCommand: "vite build", startCommand: "node server.js" });
  });

  it("warns that locally-stored data is ephemeral on a preview (L10 detect-and-surface)", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "opdeploy-"));
    await writeFile(join(cwd, "package.json"), JSON.stringify({ name: "notes-api", dependencies: { "better-sqlite3": "^9" } }));
    await writeFile(join(cwd, "index.html"), "<h1>notes</h1>");
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    const result = await instantCommand(ctx, "."); // explicit dir → no unbuilt guard

    expect(result.exitCode).toBe(0);
    const dd = result.json.dataDurability as { storesData: boolean; ephemeral: boolean; signals: string[] };
    expect(dd).toMatchObject({ storesData: true, ephemeral: true });
    expect(dd.signals).toContain("SQLite database (better-sqlite3)");
    // the human-facing summary spells out that the data won't survive (R3)
    expect((result.json.summary as string).toLowerCase()).toContain("saves data");
    expect((result.json.summary as string).toLowerCase()).toContain("not kept");
    expect(result.human.join("\n")).toContain("saves data locally");
  });

  it.each([true, false])("reports only server-confirmed storage, even when --volume was requested (confirmed=%s)", async (confirmed) => {
    const cwd = await tmpProject("data-app");
    await writeFile(join(cwd, "package.json"), JSON.stringify({ name: "data-app", dependencies: { "better-sqlite3": "^9" } }));
    const base = mockRunAdapter();
    const ctx: CliContext = { cwd, env: {}, probeUrl: healthyProbe, createAdapter: () => ({ ...base,
      instantDeploy: async (...args: Parameters<typeof base.instantDeploy>) => ({ ...await base.instantDeploy(...args),
        ...(confirmed ? { storage: { volumeMounted: true, persistentPath: "/data" as const, otherWrites: "ephemeral" as const } } : {}) }),
    }) };
    const result = await instantCommand(ctx, ".", { volume: true });
    expect(result.exitCode).toBe(0);
    expect(result.json.dataDurability).toMatchObject({ mode: confirmed ? "mixed" : "unverified", ephemeral: !confirmed,
      persistentPaths: confirmed ? ["/data"] : [], applicationWritesVerified: false });
    expect(String(result.json.summary)).toContain(confirmed ? "Writes elsewhere are NOT kept" : "not confirmed by the server");
  });

  it.each(["/", "/score"])("cold preview verification without an HTTP status on %s", async path=>{
    const cwd = await tmpProject("no-status");
    const result = await instantCommand({
      cwd,
      env: { OPENPOUCH_INSTANT_SMOKE_TIMEOUT_MS:"1" },
      createAdapter: () => mockRunAdapter(),
      probeUrl: async target => new URL(target).pathname===path
        ? {healthy:false,detail:"request failed: offline FICTITIOUS_DETAIL"}
        : healthyProbe(),
    }, undefined, { healthPath:"/score" });
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({ok:true,healthStatus:"degraded",pending:false});
    expect(result.json.nextStep).toMatch(/same URL.*once.*verify.*stop/i);
    expect(result.json.tellYourUser).toBeUndefined();
    expect(result.json.summary).toMatch(/no HTTP status/i);
    expect(result.json.summary).toContain(path==="/"?"main page":"extra check");
    expect(result.human.join("\n")).toContain(result.json.nextStep);
    expect([result.human.join("\n"),result.json.nextStep,result.json.summary].join(" ")).not.toMatch(
        /fix the (app|backend)|fix it first|redeploy with|FICTITIOUS_DETAIL|paid plans|\$15/i);
  });

  it.each(["/", "/score"])("same-link check after HTTP 502 on %s keeps the public address", async (path) => {
    const cwd = await tmpProject("same-address");
    const result = await instantCommand({
      cwd,
      env: { npm_command: "exec", OPENPOUCH_INSTANT_SMOKE_TIMEOUT_MS: "1" },
      createAdapter: () => mockRunAdapter(),
      probeUrl: async (target) => new URL(target).pathname === path
        ? { healthy: false, status: 502, detail: "received 502" }
        : healthyProbe(),
    }, undefined, { healthPath: "/score" });
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({
      ok: true, healthStatus: "degraded", pending: false, deployment: { httpStatus: 502 },
      nextCommands: { verify: "openpouch verify --json --health-path /score --env preview" },
    });
    expect(result.json.tellYourUser).toBeUndefined();
    expect(result.json.nextStep).toMatch(/502.*same URL.*once.*verify.*stop/i);
    expect(result.json.summary).toContain(path === "/" ? "main page" : "extra check");
    expect(result.json.summary).toContain("72 hours");
    expect(result.json.summary).not.toMatch(/paid plans|\$15|fix it first/i);
    expect(result.human.join("\n")).not.toMatch(/fix the|redeploy with|fix,|try another URL/i);
    expect(result.human.join("\n")).toContain(result.json.nextStep);
    expect(await readFile(join(cwd, "DEPLOYMENT.md"), "utf8")).toContain("HTTP 502");
  });

  it("same-link check avoids constructing a command from a complex health path", async () => {
    const cwd = await tmpProject("same-address-extra");
    const result = await instantCommand({
      cwd, env: {}, createAdapter: () => mockRunAdapter(),
      probeUrl: async (target) => target.includes("/test?") ? { healthy: false, status: 502, detail: "received 502" } : healthyProbe(),
    }, undefined, { healthPath: "/test?one=a&two=b" });
    expect(result.json.nextStep).toMatch(/HTTP 502/);
    expect(result.json.nextStep).not.toContain("/test?");
    expect(result.json.nextCommands).toMatchObject({ verify: "openpouch verify --json --env preview" });
  });

  it("flags a live-but-unhealthy deploy as degraded so the agent fixes it before sharing (P0)", async () => {
    // The container reports `live`, but GET / returns 404 (e.g. an Express server
    // serving an unbuilt React dist/). The deploy "succeeds" — but handing this
    // URL to a human means relaying a dead link. We must surface it.
    const cwd = await tmpProject("broken");
    const ctx: CliContext = {
      cwd,
      // tiny budget so the poll loop exits fast on the (permanent) non-200
      env: { OPENPOUCH_INSTANT_SMOKE_TIMEOUT_MS: "20" },
      createAdapter: () => mockRunAdapter(), // adapter says status: "live"
      probeUrl: async () => ({ healthy: false, status: 404, detail: "received 404" }),
    };
    const result = await instantCommand(ctx);

    expect(result.exitCode).toBe(0); // the container IS live → the deploy didn't fail
    expect(result.json.ok).toBe(true);
    expect(result.json.pending).toBe(false); // it's up, just not healthy (≠ still starting)
    expect(result.json.healthStatus).toBe("degraded");
    expect(result.json.nextStep as string).toContain("openpouch logs");
    expect((result.json.deployment as { httpStatus?: number }).httpStatus).toBe(404);
    // The summary must NOT invite sharing the dead link.
    expect(result.json.summary as string).not.toContain("anyone");
    expect((result.json.summary as string).toLowerCase()).toContain("isn't loading");
    expect(result.human.join("\n")).toContain("verify before sharing");
    expect(result.human.join("\n")).toContain("openpouch verify --json --env preview");
    expect(result.human.join("\n")).toContain("openpouch logs --env preview");
    // No hand-off block on a broken deploy — a dead URL is not handed over (R9).
    expect(result.json.tellYourUser).toBeUndefined();
  });

  it("OPENPOUCH_INSTANT_SMOKE_TIMEOUT_MS=0 disables the health check (reports unverified, no probe)", async () => {
    const cwd = await tmpProject("nocheck");
    let probed = false;
    const ctx: CliContext = {
      cwd,
      env: { OPENPOUCH_INSTANT_SMOKE_TIMEOUT_MS: "0" },
      createAdapter: () => mockRunAdapter(),
      probeUrl: async () => {
        probed = true;
        return { healthy: false, status: 500, detail: "received 500" };
      },
    };
    const result = await instantCommand(ctx);
    expect(result.exitCode).toBe(0);
    expect(result.json.tellYourUser).toBeUndefined();
    expect(result.json.summary).toContain("has not been checked");
    expect(probed).toBe(false); // budget 0 → never probes
    expect(result.json.healthStatus).toBe("unverified");
  });

  it("does not pack openpouch's own deploy artifacts into the upload bundle (Fix F, Codex 2026-07-01)", async () => {
    // A follow-up deploy: artifacts from a prior deploy already sit in the folder.
    // They belong in the repo, but must not be re-uploaded (file count grew 17->20).
    const cwd = await tmpProject("repack");
    await writeFile(join(cwd, "deploy.manifest.json"), JSON.stringify({ version: 0, project: { name: "repack" }, environments: {} }));
    await writeFile(join(cwd, "deploy.policy.json"), JSON.stringify(defaultPolicy()));
    await writeFile(join(cwd, "deploy.evidence.json"), '{"version":0,"deployments":[]}');
    await writeFile(join(cwd, "DEPLOYMENT.md"), "# old");
    let captured: Uint8Array | undefined;
    const m = mockRunAdapter();
    const adapter = {
      ...m,
      instantDeploy: async (t: Uint8Array, o?: { projectHint?: string; env?: Record<string, string> }) => {
        captured = t;
        return m.instantDeploy(t, o);
      },
    };
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => adapter, probeUrl: healthyProbe };
    const result = await instantCommand(ctx, "."); // explicit dir → deploy this folder as-is
    expect(result.exitCode).toBe(0);
    // Inspect the ACTUAL uploaded tarball (real tar, not mocked).
    const tarPath = join(cwd, "captured.tgz");
    await writeFile(tarPath, Buffer.from(captured!));
    const entries = execFileSync("tar", ["-tzf", tarPath], { encoding: "utf8" })
      .split("\n")
      .map((e) => e.replace(/^\.\//, "").replace(/\/$/, ""));
    expect(entries).toContain("package.json"); // real source is still packed
    for (const artifact of ["deploy.manifest.json", "deploy.policy.json", "deploy.evidence.json", "DEPLOYMENT.md"]) {
      expect(entries).not.toContain(artifact);
    }
  });

  it("never packs dotenv secrets (root OR nested) or the --env-file into the upload bundle (would be served publicly)", async () => {
    const cwd = await tmpProject("dotenv");
    await writeFile(join(cwd, ".env"), "STRIPE_SECRET=sk_live_topsecret");
    await writeFile(join(cwd, ".env.production"), "DB_URL=postgres://prod");
    await writeFile(join(cwd, "custom.secrets"), "TOKEN=abc"); // pointed at by --env-file
    // Nested dotenv — the `./.env` glob only anchors at the root on GNU tar, so
    // without exact-path excludes this would leak on a Linux client (verified).
    await mkdir(join(cwd, "packages", "api"), { recursive: true });
    await writeFile(join(cwd, "packages", "api", ".env"), "NESTED_SECRET=sk_live_nested");
    let captured: Uint8Array | undefined;
    const m = mockRunAdapter();
    const adapter = {
      ...m,
      instantDeploy: async (t: Uint8Array, o?: { projectHint?: string; env?: Record<string, string> }) => {
        captured = t;
        return m.instantDeploy(t, o);
      },
    };
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => adapter, probeUrl: healthyProbe };
    const result = await instantCommand(ctx, ".", { envFile: "custom.secrets" });
    expect(result.exitCode).toBe(0);
    const tarPath = join(cwd, "captured-env.tgz");
    await writeFile(tarPath, Buffer.from(captured!));
    const entries = execFileSync("tar", ["-tzf", tarPath], { encoding: "utf8" })
      .split("\n")
      .map((e) => e.replace(/^\.\//, "").replace(/\/$/, ""));
    expect(entries).toContain("package.json"); // real source still packed
    for (const secret of [".env", ".env.production", "custom.secrets", "packages/api/.env"]) {
      expect(entries).not.toContain(secret);
    }
  });

  it("collectDotenvExcludes finds dotenv files at any depth and skips dependency dirs", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "opdotenv-"));
    await writeFile(join(cwd, ".env"), "A=1");
    await writeFile(join(cwd, ".env.production"), "B=2");
    await mkdir(join(cwd, "packages", "api"), { recursive: true });
    await writeFile(join(cwd, "packages", "api", ".env"), "C=3");
    await mkdir(join(cwd, "sub"), { recursive: true });
    await writeFile(join(cwd, "sub", ".env.local"), "D=4");
    // Inside a skipped dependency dir → must NOT be reported (already excluded wholesale).
    await mkdir(join(cwd, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(cwd, "node_modules", "pkg", ".env"), "IGNORED=1");
    // Not a dotenv secret → left alone.
    await writeFile(join(cwd, "src.env.js"), "// not a dotenv file");

    const excludes = (await collectDotenvExcludes(cwd)).sort();
    expect(excludes).toEqual(
      ["./.env", "./.env.production", "./packages/api/.env", "./sub/.env.local"].sort(),
    );
  });

  it("reports authenticated:false for an anonymous deploy (Fix G, Codex 2026-07-01)", async () => {
    const cwd = await tmpProject("anon");
    // Isolate OPENPOUCH_HOME to an empty dir so no real key file on this machine is picked up.
    const home = await mkdtemp(join(tmpdir(), "ophome-"));
    const ctx: CliContext = { cwd, env: { OPENPOUCH_HOME: home }, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    const result = await instantCommand(ctx);
    expect(result.exitCode).toBe(0);
    expect(result.json.authenticated).toBe(false);
  });

  it("reports authenticated:true when an openpouch API key is set — and never echoes it (Fix G)", async () => {
    const cwd = await tmpProject("keyed");
    const ctx: CliContext = { cwd, env: { OPENPOUCH_API_KEY: "op_live_secret" }, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    const result = await instantCommand(ctx);
    expect(result.exitCode).toBe(0);
    expect(result.json.authenticated).toBe(true);
    const out = JSON.stringify(result.json) + result.human.join("\n");
    expect(out).not.toContain("op_live_secret"); // the key itself never appears in output
  });
});

describe("openpouch deploy --health-path (OpenClaw 2026-07-04)", () => {
  it("probes the extra path after `/`, reports it, and records it in manifest + evidence", async () => {
    const cwd = await tmpProject("api-app");
    const probed: string[] = [];
    const ctx: CliContext = {
      cwd,
      env: {},
      createAdapter: () => mockRunAdapter(),
      probeUrl: async (url) => {
        probed.push(url);
        return { healthy: true, status: 200, detail: "received 200" };
      },
    };
    const result = await instantCommand(ctx, undefined, { healthPath: "/api/health" });
    expect(result.exitCode).toBe(0);
    expect(result.json.healthStatus).toBe("healthy");
    expect(result.json.healthPathCheck).toEqual({ path: "/api/health", passed: true, httpStatus: 200 });
    // the extra path was actually probed (same seam as the `/` gate)
    expect(probed).toContain("https://api-app-zzz999.openpouch.sh/api/health");
    // recorded truth: verify re-checks the same path via the manifest healthcheck
    const manifest = JSON.parse(await readFile(join(cwd, "deploy.manifest.json"), "utf8"));
    expect(manifest.healthcheck).toEqual({ path: "/api/health", expectStatus: 200, timeoutMs: 10000 });
    const evidence = JSON.parse(await readFile(join(cwd, "deploy.evidence.json"), "utf8"));
    expect(evidence.deployments[0].healthPath).toBe("/api/health");
  });

  it("degrades when `/` answers but the health path doesn't (live shell, dead API)", async () => {
    const cwd = await tmpProject("shell-up");
    const ctx: CliContext = {
      cwd,
      env: {},
      createAdapter: () => mockRunAdapter(),
      probeUrl: async (url) =>
        url.endsWith("/api/health")
          ? { healthy: false, status: 404, detail: "received 404" }
          : { healthy: true, status: 200, detail: "received 200" },
    };
    const result = await instantCommand(ctx, undefined, { healthPath: "/api/health" });
    expect(result.exitCode).toBe(0); // the deploy itself succeeded — health is reported, not hidden
    expect(result.json.healthStatus).toBe("degraded");
    expect((result.json.healthPathCheck as { passed: boolean }).passed).toBe(false);
    expect(result.json.nextStep as string).toContain("/api/health");
    expect(result.human.join("\n")).toContain("/api/health");
    const evidence = JSON.parse(await readFile(join(cwd, "deploy.evidence.json"), "utf8"));
    expect(evidence.deployments[0].healthStatus).toBe("degraded");
  });
});

describe("copyable next commands + health-path-aware resume (OpenClaw 2026-07-05)", () => {
  it("deploy JSON carries nextCommands, health-path aware, and DEPLOYMENT.md resume uses the exact verify command", async () => {
    const cwd = await tmpProject("next-cmds");
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    const result = await instantCommand(ctx, undefined, { healthPath: "/api/health" });
    expect(result.exitCode).toBe(0);
    // #4: mechanical follow-ups — no flag reconstruction needed in agent loops
    expect(result.json.nextCommands).toEqual({
      verify: "openpouch verify --json --health-path /api/health --env preview",
      logs: "openpouch logs --json --limit 120 --env preview",
      inspect: "openpouch inspect --json",
    });
    // #3: the resume checklist + self-repair runbook name the exact command
    const md = await readFile(join(cwd, "DEPLOYMENT.md"), "utf8");
    const hits = md.split("openpouch verify --json --health-path /api/health --env preview").length - 1;
    expect(hits).toBeGreaterThanOrEqual(2); // resume checklist + self-repair step 4
    expect(md).toContain("A command-line path overrides the manifest path");
  });

  it("without a health path, nextCommands and the resume checklist stay generic", async () => {
    const cwd = await tmpProject("next-cmds-plain");
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    const result = await instantCommand(ctx, undefined, {});
    expect(result.exitCode).toBe(0);
    expect((result.json.nextCommands as { verify: string }).verify).toBe("openpouch verify --json --env preview");
    const md = await readFile(join(cwd, "DEPLOYMENT.md"), "utf8");
    expect(md).toContain("`openpouch verify --json --env preview` checks the home page");
  });
});

describe("evidence deploy context (OpenClaw 2026-07-04)", () => {
  it("records cliVersion/kind/health/expiry/env-var names and renders them in DEPLOYMENT.md", async () => {
    const cwd = await tmpProject("ctx-rich");
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    const result = await instantCommand(ctx, undefined, { vars: ["GREETING=hi"] });
    expect(result.exitCode).toBe(0);
    const evidence = JSON.parse(await readFile(join(cwd, "deploy.evidence.json"), "utf8"));
    const rec = evidence.deployments[0] as Record<string, unknown>;
    expect(rec.cliVersion).toBe("0.0.0-dev"); // the dev fallback; the release bundle injects the real one
    expect(rec.kind).toBe("static");
    expect(rec.healthStatus).toBe("healthy");
    expect(rec.expiresAt).toBe("2026-06-15T00:00:00.000Z");
    expect(rec.envVarNames).toEqual(["GREETING"]); // names only — the value stays out
    expect(JSON.stringify(evidence)).not.toContain("hi\""); // value never lands in evidence
    const md = await readFile(join(cwd, "DEPLOYMENT.md"), "utf8");
    expect(md).toContain("## Deploy details");
    expect(md).toContain("CLI: openpouch 0.0.0-dev");
    expect(md).toContain("Env vars (names only — values never recorded): GREETING");
    expect(md).toContain("Expires: 2026-06-15T00:00:00.000Z");
  });
});

describe("openpouch deploy — failure-path legibility (OpenClaw suite run 2026-07-05)", () => {
  it("stops locally with a usage error when package.json is invalid JSON — nothing is uploaded, no quota spent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opdeploy-brokenpkg-"));
    await writeFile(join(dir, "package.json"), "{ invalid json\n");
    let uploads = 0;
    const adapter = {
      ...mockRunAdapter(),
      instantDeploy: async () => {
        uploads++;
        throw new Error("must not be reached");
      },
    };
    const ctx: CliContext = { cwd: dir, env: {}, createAdapter: () => adapter, probeUrl: healthyProbe };
    const result = await instantCommand(ctx);
    expect(result.exitCode).toBe(2);
    const err = result.json.error as { category: string; message: string; fix: string };
    expect(err.category).toBe("usage");
    expect(err.message).toContain("package.json is not valid JSON");
    expect(err.fix).toContain("Fix the JSON syntax");
    expect(uploads).toBe(0);
  });

  it("stops locally with a usage error for an empty directory — nothing is uploaded", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opdeploy-empty-"));
    let uploads = 0;
    const adapter = {
      ...mockRunAdapter(),
      instantDeploy: async () => {
        uploads++;
        throw new Error("must not be reached");
      },
    };
    const ctx: CliContext = { cwd: dir, env: {}, createAdapter: () => adapter, probeUrl: healthyProbe };
    const result = await instantCommand(ctx);
    expect(result.exitCode).toBe(2);
    const err = result.json.error as { category: string; message: string };
    expect(err.category).toBe("usage");
    expect(err.message).toContain("no files to deploy");
    expect(uploads).toBe(0);
  });

  it("surfaces the server's captured build/startup output as error.failureLogs on a failed dynamic deploy", async () => {
    const dir = await tmpProject("crashy-app");
    class FakeRunApiError extends Error {
      readonly category = "provider";
      readonly status = 422;
      readonly fix =
        "Your app failed while building or starting on the server — the captured output is included in this error. Fix the cause it shows, then rerun the same deploy command (each redeploy gets a fresh URL).";
      readonly serverLogs = "[install] added 94 packages\n[build] vite ok\n[app] Error: boom at server.js:2\n";
      constructor() {
        super("openpouch-run 422: dynamic deploy failed: app did not answer HTTP in time");
      }
    }
    const adapter = {
      ...mockRunAdapter(),
      instantDeploy: async () => {
        throw new FakeRunApiError();
      },
    };
    const ctx: CliContext = { cwd: dir, env: {}, createAdapter: () => adapter, probeUrl: healthyProbe };
    const result = await instantCommand(ctx);
    expect(result.exitCode).toBe(5);
    const err = result.json.error as { category: string; fix: string; failureLogs?: string[] };
    expect(err.category).toBe("provider");
    // the CAUSE travels with the error — the failed record is gone server-side (self-repair, P1)
    expect(err.failureLogs).toBeDefined();
    expect(err.failureLogs!.some((l) => l.includes("Error: boom at server.js:2"))).toBe(true);
    expect(result.human.join("\n")).toContain("Error: boom at server.js:2");
  });

  it("keeps local runtime values out of build failures from an older host", async () => {
    const dir = await tmpProject("private-output");
    const values = ["fictional-private", "fictional-private-extension"];
    class ExampleError extends Error {
      readonly category = "provider";
      readonly fix = "Review " + values[0];
      readonly status = 422;
      readonly serverLogs = "[build] " + values[1] + "\n[app] readable " + values[0] + "\x1b[0m\n";
    }
    const adapter = { ...mockRunAdapter(), instantDeploy: async () => { throw new ExampleError("error " + values[0]); } };
    const ctx: CliContext = { cwd: dir, env: {}, createAdapter: () => adapter, probeUrl: healthyProbe };
    const result = await instantCommand(ctx, undefined, {vars: ["FIRST="+values[0], "SECOND="+values[1]]});
    expect(result.exitCode).toBe(5);
    expect(JSON.stringify(result)).not.toMatch(/fictional-private|extension|\\u001b/);
    expect(result.human.join("\n")).toContain("[app] readable [REDACTED]");
  });

  it("maps the server's empty-upload 400 to a usage error (backstop behind the local preflight)", async () => {
    const dir = await tmpProject("weird-app");
    class FakeNoFilesError extends Error {
      readonly category = "provider";
      readonly status = 400;
      readonly fix = "The uploaded folder contained no deployable files. Point the deploy at a folder with content — an index.html (static site) or a package.json project — then rerun.";
      constructor() {
        super("openpouch-run 400: tarball contained no files");
      }
    }
    const adapter = {
      ...mockRunAdapter(),
      instantDeploy: async () => {
        throw new FakeNoFilesError();
      },
    };
    const ctx: CliContext = { cwd: dir, env: {}, createAdapter: () => adapter, probeUrl: healthyProbe };
    const result = await instantCommand(ctx);
    expect(result.exitCode).toBe(2);
    expect((result.json.error as { category: string }).category).toBe("usage");
  });
});

describe("openpouch deploy --app — stable URLs across redeploys (L12)", () => {
  function appAdapter(echo: { app?: string; updated?: boolean; ownership?: "account" }) {
    const calls: Array<Record<string, unknown>> = [];
    const adapter = {
      ...mockRunAdapter(),
      instantDeploy: async (_t: Uint8Array, opts?: Record<string, unknown>) => {
        calls.push(opts ?? {});
        return {
          id: "shop-a1b2c3",
          slug: "shop-a1b2c3",
          url: "https://shop-a1b2c3.openpouch.sh",
          expiresAt: "2026-10-15T00:00:00.000Z",
          status: "live" as const,
          ...(echo.ownership !== undefined ? { ownership: echo.ownership, expiryPolicy: "rolling-while-used" as const } : {}),
          ...(echo.app !== undefined ? { app: echo.app, updated: echo.updated === true } : {}),
        };
      },
    };
    return { adapter, calls };
  }

  it("refuses --app without an account LOCALLY (usage), before any upload", async () => {
    const cwd = await tmpProject("anon-app");
    const { adapter, calls } = appAdapter({});
    const ctx: CliContext = { cwd, env: { OPENPOUCH_HOME: cwd }, createAdapter: () => adapter, probeUrl: healthyProbe };
    const result = await instantCommand(ctx, undefined, { app: "shop" });
    expect(result.exitCode).toBe(2);
    expect((result.json.error as { category: string; message: string }).message).toContain("need an account");
    expect(calls).toHaveLength(0); // nothing was uploaded
  });

  it("rejects an invalid --app name locally", async () => {
    const cwd = await tmpProject("bad-app");
    const { adapter } = appAdapter({});
    const ctx: CliContext = { cwd, env: { OPENPOUCH_API_KEY: "op_live_k" }, createAdapter: () => adapter, probeUrl: healthyProbe };
    const result = await instantCommand(ctx, undefined, { app: "My_Shop!" });
    expect(result.exitCode).toBe(2);
    expect((result.json.error as { message: string }).message).toContain("invalid --app name");
  });

  it("same-link check preserves an account update without prompting another change", async () => {
    const cwd = await tmpProject("store");
    const { adapter, calls } = appAdapter({ app: "shop", updated: true, ownership: "account" });
    const ctx: CliContext = {
      cwd, env: { OPENPOUCH_API_KEY: "synthetic", OPENPOUCH_INSTANT_SMOKE_TIMEOUT_MS: "1" },
      createAdapter: () => adapter, probeUrl: async () => ({ healthy: false, status: 502, detail: "received 502" }),
    };
    const result = await instantCommand(ctx, undefined, { app: "shop" });
    expect(calls).toHaveLength(1);
    expect(result.json).toMatchObject({ updated: true, app: "shop", urlStability: "stable", healthStatus: "degraded" });
    expect(result.json.nextStep).toContain("same URL");
    expect(result.json.summary).toContain("account");
    expect(result.json.summary).not.toMatch(/stays live|72 hours|link.*keeps working/i);
    expect(result.human.join("\n")).not.toMatch(/--update-only|repeat the original deploy|revise:/);
  });

  it("keyed --app deploy: header threaded, result says stable URL + named app, summary tells the story", async () => {
    const cwd = await tmpProject("keyed-app");
    const { adapter, calls } = appAdapter({ app: "shop", updated: false, ownership: "account" });
    const ctx: CliContext = { cwd, env: { OPENPOUCH_API_KEY: "op_live_k" }, createAdapter: () => adapter, probeUrl: healthyProbe };
    const result = await instantCommand(ctx, undefined, { app: "shop" });
    expect(result.exitCode).toBe(0);
    expect(calls[0]!["app"]).toBe("shop");
    expect(result.json.urlStability).toBe("stable");
    expect(result.json.app).toBe("shop");
    expect(result.json.updated).toBe(false);
    expect((result.json.deployment as { app?: string }).app).toBe("shop");
    // The hand-off block and summary carry the same-URL promise, jargon-free.
    expect(String(result.json.tellYourUser)).toContain("stays the same");
    expect(String(result.json.summary)).toContain('"shop"');
    expect(result.human.join("\n")).toContain("named app");
  });

  it("an UPDATE tells the human the link they shared keeps working", async () => {
    const cwd = await tmpProject("upd-app");
    const { adapter } = appAdapter({ app: "shop", updated: true, ownership: "account" });
    const ctx: CliContext = { cwd, env: { OPENPOUCH_API_KEY: "op_live_k" }, createAdapter: () => adapter, probeUrl: healthyProbe };
    const result = await instantCommand(ctx, undefined, { app: "shop" });
    expect(result.exitCode).toBe(0);
    expect(result.json.updated).toBe(true);
    expect(String(result.json.tellYourUser)).toContain("was updated");
    expect(String(result.json.summary)).toContain("was just updated");
    expect(result.human.join("\n")).toContain("UPDATED behind its stable URL");
  });

  it("version skew: a server that ignores --app is surfaced honestly (fresh URL, no false stability)", async () => {
    const cwd = await tmpProject("skew-app");
    const { adapter } = appAdapter({ ownership: "account" }); // echoes NO app field
    const ctx: CliContext = { cwd, env: { OPENPOUCH_API_KEY: "op_live_k" }, createAdapter: () => adapter, probeUrl: healthyProbe };
    const result = await instantCommand(ctx, undefined, { app: "shop" });
    expect(result.exitCode).toBe(0);
    expect(result.json.urlStability).toBe("fresh-per-deploy");
    expect(result.json.appNotSupportedByServer).toBe(true);
    expect(result.json.app).toBeUndefined();
    expect(result.human.join("\n")).toContain("server ignored --app");
  });
});

describe("openpouch deploy on a governed project — the migration intent fork (L13/G3)", () => {
  async function governedProject(): Promise<string> {
    const cwd = await tmpProject("gov-app");
    await writeFile(
      join(cwd, "deploy.manifest.json"),
      JSON.stringify({
        version: 0,
        project: { name: "gov-app" },
        env: [],
        environments: { production: { provider: "render", serviceId: "srv-1" } },
      }),
    );
    return cwd;
  }

  it("without --app it refuses AND names the migration move (never a dead end)", async () => {
    const cwd = await governedProject();
    const ctx: CliContext = { cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    const result = await instantCommand(ctx);
    expect(result.exitCode).toBe(2);
    const err = result.json.error as { message: string; fix: string };
    expect(err.fix).toContain("--app");
    expect(err.fix).toContain("rollback anchor");
    expect(err.fix).toContain("WORKFLOWS.md");
  });

  it("with --app it DEPLOYS (this IS the migration) and tells the truth about the old host", async () => {
    const cwd = await governedProject();
    const adapter = {
      ...mockRunAdapter(),
      instantDeploy: async () => ({
        id: "gov-a1",
        slug: "gov-a1",
        url: "https://gov-a1.openpouch.sh",
        expiresAt: "2026-10-15T00:00:00.000Z",
        status: "live" as const,
        ownership: "account" as const,
        expiryPolicy: "rolling-while-used" as const,
        app: "gov-app",
        updated: false,
      }),
    };
    const ctx: CliContext = { cwd, env: { OPENPOUCH_API_KEY: "op_live_k" }, createAdapter: () => adapter, probeUrl: healthyProbe };
    const result = await instantCommand(ctx, undefined, { app: "gov-app" });
    expect(result.exitCode).toBe(0);
    expect(result.json.migratingFrom).toEqual(["render"]);
    expect(result.human.join("\n")).toContain("rollback anchor");
    expect(result.human.join("\n")).toContain("data push");
  });
});


describe("harness secret and verification boundaries", () => {
  it("redactSecrets false cannot expose a claim capability in CLI results", async () => {
    const cwd = await tmpProject("always-redacted");
    const result = await instantCommand({ cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe }, undefined, { redactSecrets: false });
    expect(result.exitCode).toBe(0); expect(JSON.stringify(result)).not.toContain("token=tok"); expect(result.json.claimUrl).toBeUndefined();
  });
  it("preflights external claim storage before any upload", async () => {
    const cwd = await tmpProject("unsafe-home"); let uploads=0;
    const adapter = { ...mockRunAdapter(), instantDeploy: async () => { uploads++; return mockRunAdapter().instantDeploy(new Uint8Array()); } };
    const result = await instantCommand({ cwd, env: { OPENPOUCH_HOME: cwd }, createAdapter: () => adapter });
    expect(result.exitCode).toBe(3); expect(uploads).toBe(0);
  });
  it("invalid health paths and malformed secret assignments fail without echoing values", async () => {
    const cwd = await tmpProject("unsafe-args"); let uploads=0;
    const adapter = { ...mockRunAdapter(), instantDeploy: async () => { uploads++; return mockRunAdapter().instantDeploy(new Uint8Array()); } };
    const ctx = { cwd, env: {}, createAdapter: () => adapter };
    const badPath = await instantCommand(ctx, undefined, { healthPath: "//elsewhere.invalid" }); expect(badPath.exitCode).toBe(2);
    const badVar = await instantCommand(ctx, undefined, { vars: ["fictional-private-marker"] }); expect(badVar.exitCode).toBe(2); expect(JSON.stringify(badVar)).not.toContain("fictional-private-marker");
    const home = await mkdtemp(join(tmpdir(), "op-env-fixture-")); const path=join(home,"config"); await writeFile(path, "fictional-private-marker");
    const badFile = await instantCommand(ctx, undefined, { envFile: path }); expect(badFile.exitCode).toBe(2); expect(JSON.stringify(badFile)).not.toContain("fictional-private-marker"); expect(uploads).toBe(0);
  });
  it("uses server-acknowledged environment names and labels old-server evidence unverified", async () => {
    const cwd = await tmpProject("env-ack");
    const adapter = { ...mockRunAdapter(), instantDeploy: async () => ({ ...await mockRunAdapter().instantDeploy(new Uint8Array()), envVarNames: ["RETAINED_NAME"] }) };
    const result = await instantCommand({ cwd, env: {}, createAdapter: () => adapter, probeUrl: healthyProbe });
    expect(result.json.envVars).toEqual(["RETAINED_NAME"]); expect(result.json.envVarsVerified).toBe(true);
    const evidence=JSON.parse(await readFile(join(cwd,"deploy.evidence.json"),"utf8")); expect(evidence.deployments[0].envVarNames).toEqual(["RETAINED_NAME"]);
    // Use the same folder and a confirmed temporary receipt. Do not fork
    // the recorded link just because the test adapter has no status probe.
    let checked = 0;
    const old = await instantCommand({ cwd, env: {}, createAdapter: () => ({ ...mockRunAdapter(),
      stillTemporary: async () => { checked++; return true; } }), probeUrl: healthyProbe });
    expect(checked).toBe(2);
    expect(old.json.envVarsVerified).toBe(false);
  });
});

describe("exact updates via CLI", () => {
  const slug = "atelier-abc123";
  const url = `https://${slug}.openpouch.sh`;
  const item = { id: slug, slug, status: "live", url, supportsExactUpdate: true, revision: "a".repeat(32) as string | undefined };
  const options = { app: "studio", updateOnly: slug };
  const bare = ["deploy", ".", "--app", "studio", "--update-only", slug, "--json"];
  const args = [...bare, "--if-revision", item.revision!];

  it("stops a stale handoff before accepting any local configuration or uploading", async () => {
    const { ctx, calls } = await setup();
    const evidence = join(ctx.cwd, "deploy.evidence.json");
    const saved = JSON.stringify({ version: 0, deployments: [{ id: slug, url, environment: "preview",
      provider: "openpouch-run", status: "live", deployedAt: "2026-07-14T00:00:00.000Z", revision: "c".repeat(32) }] });
    await writeFile(evidence, saved);
    for (const argv of [bare, args]) {
      const result = await run([...argv, "--env-file", "unreadable"], ctx);
      expect(result.exitCode).toBe(2);
      expect(result.output).toContain("revision");
      expect(result.output).toContain("--update-only");
      expect(await readFile(evidence, "utf8")).toBe(saved);
    }
    expect(calls).toHaveLength(0);
  });

  it("requires the reviewed revision for a fresh checkout and verifies the returned revision", async () => {
    const { ctx, calls } = await setup();
    expect((await run(bare, ctx)).exitCode).toBe(2);
    expect((await run([...bare, "--if-revision", "c".repeat(32)], ctx)).exitCode).toBe(2);
    expect(calls).toHaveLength(0);
    const success = await run(args, ctx);
    expect(success.exitCode).toBe(0);
    expect(calls[0]).toMatchObject({ baseRevision: "a".repeat(32), updateOnly: slug });
    const updated = JSON.parse(success.output);
    expect(updated.revision).toBe("b".repeat(32));
    expect(JSON.parse(await readFile(join(ctx.cwd, "deploy.evidence.json"), "utf8")).deployments[0].revision).toBe(updated.revision);
    expect((await run(bare, ctx)).exitCode).toBe(0);
    expect(calls[1]).toMatchObject({ baseRevision: updated.revision });
  });

  it.each([undefined, "abc", "A".repeat(32), "a".repeat(31), "a".repeat(33)])(
    "stops when the owner list lacks a valid revision %#", async (revision) => {
      const { ctx, calls } = await setup([{ ...item, revision }]);
      const result = await run(args, ctx);
      expect(result.exitCode).toBe(5);
      expect(calls).toHaveLength(0);
    });

  it("rejects a missing, invalid or unchanged revision in the acknowledgement", async () => {
    for (const revision of [undefined, "bad", "a".repeat(32)]) {
      const { ctx, calls } = await setup([item], { revision });
      const result = await run(args, ctx);
      expect(result.exitCode).toBe(5);
      expect(calls).toHaveLength(1);
      await expect(readFile(join(ctx.cwd, "deploy.evidence.json"))).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("rejects a misplaced, duplicate or invalid reviewed revision", async () => {
    const { ctx, calls } = await setup();
    for (const argv of [["deploy", "--if-revision", item.revision!], ["list", "--if-revision", item.revision!],
      [...args, "--if-revision", item.revision!], [...bare, "--if-revision", "malformed"],
      ["deploy", "--", "--if-revision=" + item.revision]]) {
      expect((await run(argv, ctx)).exitCode).toBe(2);
    }
    expect(calls).toHaveLength(0);
  });

  async function setup(list = [item] as Array<typeof item & { app?: string }>, change = {}) {
    list = list.map((d) => ({ ...d }));
    const cwd = await tmpProject("test-studio");
    const calls: unknown[] = [];
    const adapter = {
      ...mockRunAdapter(),
      listDeployments: async () => list,
      instantDeploy: async (_tar: Uint8Array, opts: unknown) => {
        calls.push(opts);
        const revision = String.fromCharCode(97+calls.length).repeat(32);
        if (list[0]) list[0].revision = revision;
        return { ...item, revision, ownership: "account", updated: true, app: "studio", expiresAt: "2030-01-02T03:04:05.000Z", ...change };
      },
    };
    const ctx: CliContext = { cwd, env: { OPENPOUCH_API_KEY: "fixture", OPENPOUCH_HOME: cwd }, createAdapter: () => adapter, probeUrl: healthyProbe };
    return { ctx, calls };
  }

  describe("idle handoff", () => {
    const node = async (change: object, pinned?: boolean) => {
      const current = { ...item, app: "studio", kind: "dynamic", expiresAt: "2099-01-02T03:04:05.000Z", alwaysOn: pinned };
      const f = await setup([current], { kind: "dynamic", ...change });
      await writeFile(join(f.ctx.cwd, "server.js"), "// isolated Node fixture");
      return f;
    };
    it.each([
      { previous: false, value: true, required: true, phrase: "will stay awake when idle" },
      { previous: true, value: true, required: false, phrase: "will stay awake when idle" },
      { previous: false, value: false, required: false, phrase: "can sleep when idle" },
    ])("reports confirmed behavior after one upload %#", async ({ previous, value, required, phrase }) => {
      const { ctx, calls } = await node({ alwaysOn: value }, previous);
      const result = await run(required ? [...args, "--always-on"] : args, ctx);
      expect(result.exitCode).toBe(0);
      const out = JSON.parse(result.output);
      expect(out).toMatchObject({ ok: true, updated: true, url, alwaysOn: value });
      expect(out).not.toHaveProperty("alwaysOnEnded");
      expect(out.summary).toContain(phrase);
      expect(out.tellYourUser).toContain(phrase);
      expect(calls).toHaveLength(1);
    });
    it.each([undefined, false])("explains an effective end when the current flag is %s", async alwaysOn => {
      const { ctx, calls } = await node({ alwaysOn, alwaysOnEnded: true }, true);
      const out = JSON.parse((await run(args, ctx)).output);
      expect(out.alwaysOnEnded).toBe(true);
      if (alwaysOn === undefined) expect(out).not.toHaveProperty("alwaysOn");
      else expect(out.alwaysOn).toBe(false);
      for (const message of [out.summary, out.tellYourUser]) {
        expect(message).toContain("Always-on ended");
        expect(message).toContain("can sleep when idle");
        expect(message).not.toMatch(/paid|refund|purchased|billed/i);
      }
      expect(calls).toHaveLength(1);
      expect(JSON.parse(await readFile(join(ctx.cwd, "deploy.evidence.json"), "utf8")).deployments[0].revision).toBe("b".repeat(32));
    });
    it.each([
      { reply: { alwaysOn: true, alwaysOnEnded: true } },
      { reply: { alwaysOn: "UNTRUSTED" } },
      { reply: { alwaysOnEnded: "UNTRUSTED" } },
      { reply: { alwaysOn: false, alwaysOnEnded: false } },
      { reply: { alwaysOn: false } },
      { reply: { alwaysOn: null } },
      { reply: {} },
      { reply: { alwaysOn: false, alwaysOnEnded: true }, required: true },
      { reply: {}, required: true },
      { reply: { alwaysOn: false }, required: true },
      { reply: { alwaysOnEnded: true }, previous: false },
    ])("does not interpret missing or conflicting acknowledgements as a confirmed setting %#", async ({ reply, required, previous }) => {
      const { ctx, calls } = await node(reply, previous ?? true);
      const result = await run(required ? [...args, "--always-on"] : args, ctx);
      const out = JSON.parse(result.output);
      expect(result.exitCode).toBe(0);
      expect(out).toMatchObject({ ok: true, url, idleSettingUnverified: true });
      expect(out).not.toHaveProperty("alwaysOn");
      expect(out).not.toHaveProperty("alwaysOnEnded");
      expect(result.output).not.toContain("UNTRUSTED");
      expect(out.summary).toContain("idle setting is unconfirmed");
      expect(out.tellYourUser).toContain("Do not redeploy");
      expect(calls).toHaveLength(1);
    });
    it("keeps an unrelated legacy reply compatible", async () => {
      const { ctx } = await node({});
      const out = JSON.parse((await run(args, ctx)).output);
      expect(out.ok).toBe(true);
      for (const key of ["alwaysOn", "alwaysOnEnded", "idleSettingUnverified"]) expect(out).not.toHaveProperty(key);
    });
    it("includes the effective setting in the terminal output", async () => {
      const { ctx } = await node({ alwaysOn: true }, true);
      const result = await run(args.filter(arg => arg !== "--json"), ctx);
      expect(result.output).toContain("will stay awake when idle");
    });
    it("avoids a second write after a degraded probe", async () => {
      const { ctx, calls } = await node({ alwaysOn: true }, true);
      ctx.env["OPENPOUCH_INSTANT_SMOKE_TIMEOUT_MS"] = "1";
      ctx.probeUrl = async () => ({ healthy: false, status: 502, detail: "retry health only" });
      const out = JSON.parse((await run(args, ctx)).output);
      expect(out).toMatchObject({ alwaysOn: true, healthStatus: "degraded" });
      expect(out).not.toHaveProperty("tellYourUser");
      expect(calls).toHaveLength(1);
    });
    it("reports the name-based owner response without inferring an exact target", async () => {
      const { ctx, calls } = await node({ alwaysOn: true }, false);
      const out = JSON.parse((await run(["deploy", ".", "--app", "studio", "--json"], ctx)).output);
      expect(out).toMatchObject({ url, alwaysOn: true });
      expect(calls).toHaveLength(1);
      expect(calls[0]).not.toHaveProperty("alwaysOn");
    });
    it.each([
      { app: "another" }, { id: "another" }, { url: "https://another.example" },
      { status: "queued" }, { kind: "static" }, { ownership: "anonymous" },
      { revision: undefined }, { kind: undefined }, { alwaysOnEnded: true },
    ])("ignores unsupported owner metadata on an ordinary reply %#", async change => {
      const { ctx, calls } = await node({ alwaysOn: true, ...change }, false);
      const out = JSON.parse((await run(["deploy", ".", "--app", "studio", "--json"], ctx)).output);
      expect(out).not.toHaveProperty("alwaysOn");
      expect(out).not.toHaveProperty("alwaysOnEnded");
      expect(calls).toHaveLength(1);
      expect(out.summary).not.toContain("will stay awake when idle");
    });
  });

  it.each(["wrong-owner-link", "different-origin", "no-id", "no-url", "other-provider", "extra-environment", "empty"])(
    "stops an exact update before upload when the local manifest shows %s", async (reason) => {
      const { ctx, calls } = await setup();
      const manifest = JSON.stringify({ version: 0, project: { name: "test-studio" },
        environments: reason === "empty" ? {} : {
          preview: {
            provider: reason === "other-provider" ? "render" : "openpouch-run",
            serviceId: reason === "wrong-owner-link" ? "other" : reason === "no-id" ? undefined : slug,
            url: reason === "different-origin" ? `https://${slug}.other.test` : reason === "no-url" ? undefined : url,
          },
          ...(reason === "extra-environment" ? { production: { provider: "vercel" } } : {}),
        } });
      await writeFile(join(ctx.cwd, "deploy.manifest.json"), manifest);
      const result = await run(args, ctx);
      expect(calls).toHaveLength(0);
      expect(result.exitCode).toBe(2);
      expect(result.output).toContain("project");
      expect(result.output).toContain("--update-only");
      expect(await readFile(join(ctx.cwd, "deploy.manifest.json"), "utf8")).toBe(manifest);
    });

  it("migrates the 0.4.0 project claim before the first authenticated exact update and only once", async () => {
    const { ctx, calls } = await setup();
    const home = await mkdtemp(join(tmpdir(), "op-external-"));
    const { claimUrl, claimToken, expiresAt } = await mockRunAdapter().instantDeploy(new Uint8Array());
    const state = join(ctx.cwd, ".openpouch", "claim.json");
    await mkdir(dirname(state));
    await writeFile(state, JSON.stringify({ slug, url, claimUrl, claimToken, expiresAt }), { mode: 0o600 });
    const upgrade = { ...ctx, env: { ...ctx.env, OPENPOUCH_HOME: home } };
    expect((await run(args, upgrade)).exitCode).toBe(0);
    const pointer = await readFile(state, "utf8");
    expect(Boolean(claimToken) && !pointer.includes(claimToken!)).toBe(true);
    const lookup = JSON.parse(pointer);
    expect(lookup.privateFile.startsWith(await realpath(home) + "/")).toBe(true);
    expect(JSON.parse(await readFile(lookup.privateFile, "utf8")).claimToken === claimToken).toBe(true);
    expect((await run(bare, upgrade)).exitCode).toBe(0);
    expect((await readFile(state, "utf8")) === pointer).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it.each(["malformed", "linked", "locked", "unsafe-home"])("rejects a %s legacy claim before an authenticated upload", async (reason) => {
    const { ctx, calls } = await setup();
    const home = await mkdtemp(join(tmpdir(), "op-external-"));
    const state = join(ctx.cwd, ".openpouch", "claim.json");
    const { claimUrl, claimToken, expiresAt } = await mockRunAdapter().instantDeploy(new Uint8Array());
    const input = reason === "malformed" ? "malformed" : JSON.stringify({ slug, url, claimUrl, claimToken, expiresAt });
    await mkdir(dirname(state));
    if (reason === "linked") {
      const file = join(home, "external");
      await writeFile(file, input);
      await symlink(file, state);
    } else await writeFile(state, input);
    if (reason === "locked") await mkdir(join(dirname(state), "claims.lock"));
    const result = await run(args, { ...ctx, env: { ...ctx.env, OPENPOUCH_HOME: reason === "unsafe-home" ? ctx.cwd : home } });
    expect(result.exitCode).toBe(3);
    expect(calls).toHaveLength(0);
    expect((await readFile(state, "utf8")) === input).toBe(true);
    expect(!result.output.includes(input)).toBe(true);
  });

  it("uses the most recent preview evidence and refuses a different link even if the manifest was lost", async () => {
    const { ctx, calls } = await setup();
    const record = { provider: "openpouch-run", environment: "preview", status: "live", id: slug, url, deployedAt: "2026-07-14T00:00:00.000Z" };
    const previous = { ...record, id: "another", url: "https://another.openpouch.sh" };
    const file = join(ctx.cwd, "deploy.evidence.json");
    await writeFile(file, JSON.stringify({ version: 0, deployments: [previous, record] }));
    const result = await run(args, ctx);
    expect(calls).toHaveLength(0);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("project");
    expect(result.output).not.toContain("another.openpouch.sh");
    await writeFile(file, JSON.stringify({ version: 0, deployments: [record, previous] }));
    expect((await run(args, ctx)).exitCode).toBe(0);
    expect((await run(bare, ctx)).exitCode).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it.each(["deploy.manifest.json", "deploy.policy.json", "deploy.evidence.json"])(
    "honors project boundaries when a separate source folder has its own %s", async (name) => {
      const { ctx, calls } = await setup();
      const dest = join(ctx.cwd, "nested");
      await mkdir(dest);
      await writeFile(join(dest, name), "{}");
      await writeFile(join(dest, "index.html"), "fixture");
      const result = await instantCommand(ctx, "nested", { ...options, ifRevision: item.revision, envFile: "must-not-read" });
      expect(calls).toHaveLength(0);
      expect(result.exitCode).toBe(2);
      expect(result.json.error).toMatchObject({ fix: expect.stringContaining("--update-only") });
    });

  it("accepts a separate build output folder without independent deployment files", async () => {
    const { ctx, calls } = await setup();
    const dest = join(ctx.cwd, "dist");
    await mkdir(dest);
    await writeFile(join(dest, "index.html"), "public");
    expect((await instantCommand(ctx, "dist", { ...options, ifRevision: item.revision })).exitCode).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it("rechecks the existing API after an update in a fresh checkout, even without an explicit route", async () => {
    const { ctx } = await setup([item], { healthPath: "/api/status" });
    const checked: string[] = [];
    const result = await run(args, { ...ctx, probeUrl: async url => { checked.push(url); return healthyProbe(); } });
    expect(result.exitCode).toBe(0);
    expect(checked).toContain(url + "/api/status");
    expect(JSON.parse(result.output).healthPathCheck.passed).toBe(true);
    expect(JSON.parse(await readFile(join(ctx.cwd, "deploy.manifest.json"), "utf8")).healthcheck.path).toBe("/api/status");
    const resume = await readFile(join(ctx.cwd, "DEPLOYMENT.md"), "utf8");
    expect(resume).toContain("supportsExactUpdate: true");
    expect(resume).not.toContain("each redeploy gets a NEW");
  });

  it("threads the precise target and records the same link after acceptance", async () => {
    const { ctx, calls } = await setup();
    const result = await run(args, ctx);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({ ok: true, ...options, updated: true, url, urlStability: "stable" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject(options);
    expect(await readFile(join(ctx.cwd, "deploy.evidence.json"), "utf8")).toContain(`--update-only ${slug}`);
    expect((await run(["deploy", "--help"], ctx)).output).toContain("--update-only");
  });

  it("refuses ambiguous CLI input, other commands, bad slugs and missing accounts without uploading", async () => {
    const { ctx, calls } = await setup();
    for (const argv of [["deploy", "--update-only", slug], ["list", "--app", "studio", "--update-only", slug],
      [...args, "--app", "other"], [...args, "--update-only", slug], [...args, "other"],
      ["deploy", "--app", "studio", "--", "--update-only", slug],
      ["deploy", ".", "--app", "studio", "--", "--update-only=" + slug],
      ["deploy", "--app", "studio", "--update-only", "https://site.test"]]) {
      expect((await run(argv, ctx)).exitCode).toBe(2);
    }
    expect((await run(args, { ...ctx, env: { OPENPOUCH_HOME: ctx.cwd } })).exitCode).toBe(4);
    expect(calls).toHaveLength(0);
  });

  it("sends no archive or environment when talking to an older server", async () => {
    const { ctx, calls } = await setup([{ ...item, supportsExactUpdate: false }]);
    const result = await run([...args, "--env-file", "does-not-exist"], ctx);
    expect(result.exitCode).toBe(5);
    expect(result.output).toContain("No files were uploaded");
    expect(calls).toHaveLength(0);
  });

  it("lists first and rejects missing, mismatched and ambiguous targets without uploading", async () => {
    for (const list of [[], [item, item], [{ ...item, status: "expired" }], [{ ...item, app: "other" }],
      [{ ...item, url: "https://other.example.org" }], [item, { ...item, id: "other", slug: "other", app: "studio" }]]) {
      const { ctx, calls } = await setup(list);
      expect((await instantCommand(ctx, ".", options)).exitCode).toBe(2);
      expect(calls).toHaveLength(0);
    }
  });

  it("never saves local success or a claim pointer if the returned URL or ownership changed", async () => {
    for (const change of [{ url: `https://${slug}.different.test` }, { updated: false }, { ownership: "anonymous" }, { claimUrl: "private" }]) {
      const { ctx, calls } = await setup([item], change);
      const result = await run(args, ctx);
      expect(result.exitCode).toBe(5);
      expect(result.output).toContain("Keep --update-only");
      expect(calls).toHaveLength(1);
      for (const file of ["deploy.manifest.json", "deploy.evidence.json", ".openpouch/claim.json"]) {
        await expect(readFile(join(ctx.cwd, file))).rejects.toMatchObject({ code: "ENOENT" });
      }
    }
  });
});

describe("openpouch availability", () => {
  it("uses an anonymous read even with a key, no project, and a full dynamic lane", async () => {
    const calls: string[] = [];
    const adapter = { ...mockRunAdapter(), availability: async () => ({
      ok: true, version: 1, scope: "new", anonymous: true, static: "open", build: "open",
      dynamic: "full", supportsExactUpdate: true,
    }) };
    const ctx: CliContext = { cwd: "/nonexistent", env: { OPENPOUCH_API_KEY: "fixture" },
      createAdapter: (id, key) => { expect(id).toBe("openpouch-run"); calls.push(key); return adapter; } };
    const result = await run(["availability", "--json"], ctx);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({ ok: true, dynamic: "full", static: "open", scope: "new" });
    expect(result.output).toContain("no reservation");
    expect(result.output).not.toContain("fixture");
    expect((await run(["availability"], ctx)).output).toContain("Node.js: full");
    expect(calls).toEqual(["anonymous", "anonymous"]);
  });

  it("fails closed on old servers and suppresses arbitrary network details", async () => {
    const adapter = { ...mockRunAdapter(), availability: async () => { throw Error("opaque detail"); } };
    const result = await run(["availability", "--json"], { cwd: ".", env: {}, createAdapter: () => adapter });
    expect(result.exitCode).toBe(5);
    expect(JSON.parse(result.output)).toMatchObject({ ok: false });
    expect(result.output).toContain("unknown");
    expect(result.output).not.toContain("opaque detail");
  });

  it("rejects extra arguments before any provider or project access", async () => {
    let count = 0;
    for (const extra of [["dist"], ["--app", "demo"], ["--env-file", "never"], ["--force"]]) {
      const result = await run(["availability", "--json", ...extra], { cwd: "/nonexistent", env: {},
        createAdapter: () => { count++; return mockRunAdapter(); } });
      expect(result.exitCode).toBe(2);
    }
    expect(count).toBe(0);
  });
});

describe("local files and public previews", () => {
  it.each(["default", "nested", "staging", "legacy", "unrelated"])(
    "backup receipt and public file selection for %s files", async kind => {
      const { dataCommand } = await import("../src/commands/data.js");
      const { rm } = await import("node:fs/promises");
      const root = await mkdtemp(join(tmpdir(), "op-backup-proof-"));
      const cwd = join(root, "public");
      const home = join(root, "home");
      const captures: Uint8Array[] = [];
      const mock = mockRunAdapter();
      const adapter = {
        ...mock,
        dataPush: async () => { throw new Error("unexpected push"); },
        dataList: async () => { throw new Error("unexpected inventory"); },
        dataPull: async () => Buffer.from("sample private copy"),
        instantDeploy: async (bytes: Uint8Array) => {
          captures.push(bytes);
          const { id, slug, url, status, expiresAt } = await mock.instantDeploy(bytes);
          return { id, slug, url, status, expiresAt, ownership: "account" };
        },
      };
      const ctx = { cwd, env: { OPENPOUCH_HOME: home, OPENPOUCH_API_KEY: "fixture" }, createAdapter: () => adapter, probeUrl: healthyProbe };
      try {
        await mkdir(home);
        await mkdir(cwd);
        await writeFile(join(cwd, "index.html"), "public");
        const pulled = await dataCommand(ctx, "pull", "shop");
        expect(pulled.exitCode).toBe(0);
        const folder = kind === "staging" ? ".openpouch-backup-inprogress" : "downloads";
        const legacy = kind === "nested" || kind === "staging";
        if (kind !== "default") {
          await mkdir(join(cwd, folder));
          const name = kind === "nested" ? "Shop-DATA.TGZ" : kind === "staging" ? "download" : kind === "legacy" ? "shop-data.tgz" : "font.tgz";
          await writeFile(kind === "legacy" ? join(cwd, name) : join(cwd, folder, name), "sample");
        }
        const res = await instantCommand(ctx, ".");
        const entries = captures.flatMap(data => execFileSync("tar", ["-tzf", "-"], { input: data, encoding: "utf8" }).trim().split("\n").map(p => p.replace(/^\.\//, "")));
        expect(entries).not.toContain("shop-data.tgz");
        expect(await readFile(String(pulled.json.file), "utf8")).toBe("sample private copy");
        if (kind === "default" || kind === "staging") {
          const selected = kind === "default" ? dirname(String(pulled.json.file)) : join(cwd, folder);
          const before = captures.length;
          await writeFile(join(selected, "private.txt"), "also private");
          expect((await instantCommand(ctx, selected)).exitCode).toBe(2);
          expect(captures).toHaveLength(before);
        }
        expect(String(pulled.json.file)).toBe(join(await realpath(home), ".openpouch", "backups", "shop-data.tgz"));
        if (legacy || kind === "legacy") {
          expect(res.exitCode).toBe(2);
          expect(captures).toHaveLength(0);
          expect(String((res.json.error as { fix: string }).fix)).toContain("backup");
        } else {
          expect(res.exitCode).toBe(0);
          expect(entries.sort()).toEqual(kind === "default" ? ["index.html"] : ["downloads/font.tgz", "index.html"]);
        }
      } finally { await rm(root, { force: true, recursive: true }); }
    },
  );

  it("omits installed agents and entire skill bundles, retaining unrelated public folders", async () => {
    const cwd = await tmpProject("preview");
    const local = [".heRmes/skills/demo/SKILL.md", ".openclaw/config.json", ".gemini/settings.json",
      ".pi/settings.json", ".opencode/commands/local.md", ".clawhub/lock.json", "skills-lock.json",
      ".skill-lock.json", "skills/demo/sKill.md", "skills/demo/references/private.md", "nested/.other/skills/demo/SKILL.md",
      "nested/.other/skills/demo/scripts/local.sh"];
    const safe = ["memory/game.js", "skills/scores.json", "skills/tools/level.png", ".well-known/skills/sample/SKILL.md"];
    for (const file of [...local, ...safe]) {
      await mkdir(dirname(join(cwd, file)), { recursive: true });
      await writeFile(join(cwd, file), "local fixture");
    }
    let captured: Uint8Array | undefined;
    const mock = mockRunAdapter();
    const adapter = { ...mock, instantDeploy: async (bytes: Uint8Array) => {
      captured = bytes;
      const { id, slug, url, status, expiresAt } = await mock.instantDeploy(bytes);
      return { id, slug, url, status, expiresAt, ownership: "account" };
    } };
    const result = await instantCommand({ cwd, env: { OPENPOUCH_API_KEY: "fixture" }, createAdapter: () => adapter, probeUrl: healthyProbe }, ".");
    expect(result.exitCode).toBe(0);
    const entries = execFileSync("tar", ["-tzf", "-"], { input: captured!, encoding: "utf8" })
      .trim().split("\n").map(name => name.replace(/^\.\//, "")).sort();
    expect(entries).toEqual(["index.html", "package.json", ...safe].sort());
  });

  it.each([["AgENts.md", "identity.md"], ["User.md", "Identity.md"], [".openclaw", "USER.MD"]])(
    "stops before uploading a workspace with %s and %s", async (a, b) => {
      const cwd = await tmpProject("preview");
      for (const name of [a, b]) await writeFile(join(cwd, name), "fixture");
      await expect(collectDotenvExcludes(cwd)).rejects.toThrow("private agent workspace");
    });

  it.each(["SOUL.md", "memory.md", "USER.md", "SKILL.md"])("blocks an agent workspace with %s and stays local", async marker => {
    const cwd = await tmpProject("preview");
    await mkdir(join(cwd, "memory"));
    await writeFile(join(cwd, "memory", "entry.md"), "private");
    await writeFile(join(cwd, marker), "fixture");
    let uploads = 0;
    const adapter = { ...mockRunAdapter(), instantDeploy: async () => { uploads++; throw Error("unexpected upload"); } };
    const result = await instantCommand({ cwd, env: {}, createAdapter: () => adapter }, ".");
    expect(uploads).toBe(0);
    expect(result.exitCode).toBe(2);
  });

  it("ships source files only, with nested agent configuration, credentials and evidence left on disk", async () => {
    const cwd = await tmpProject("preview");
    const hidden = ["AGENTS.md", "CLAUDE.md", ".npmrc", ".git-credentials", ".netrc", ".env.local",
      ".agents/skills/demo/SKILL.md", ".cursor/rules/private.mdc", ".claude/settings.json", ".git/config",
      "deploy.evidence.json", ".openpouch/claim.json", ".ssh/config", ".mcp.json", ".codex/config.toml"];
    const child = "pages/[slug]";
    for (const prefix of ["", child]) {
      for (const entry of hidden) {
        if (!prefix && (entry === ".openpouch/claim.json" || entry === "deploy.evidence.json")) continue;
        const path = join(cwd, prefix, entry);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, "local fixture");
      }
    }
    await writeFile(join(cwd, child, "content.js"), "export default 1");
    await writeFile(join(cwd, "..settings[sample]"), "ABC=fixture");
    let captured: Uint8Array | undefined;
    const mock = mockRunAdapter();
    const adapter = { ...mock, instantDeploy: async (bytes: Uint8Array) => {
      captured = bytes;
      const { id, slug, url, status, expiresAt } = await mock.instantDeploy(bytes);
      return { id, slug, url, status, expiresAt, ownership: "account" };
    } };
    const ctx = { cwd, env: { OPENPOUCH_API_KEY: "fixture" }, createAdapter: () => adapter, probeUrl: healthyProbe };
    const result = await instantCommand(ctx, ".", { envFile: "..settings[sample]" });
    expect(result.exitCode).toBe(0);
    const entries = execFileSync("tar", ["-tzf", "-"], { input: captured!, encoding: "utf8" })
      .trim().split("\n").map(name => name.replace(/^\.\//, "")).filter(name => !name.endsWith("/")).sort();
    expect(entries).toEqual(["index.html", "package.json", child + "/content.js"]);
  });

  it.each(["symlink", "hardlink"])("refuses a %s before the upload", async kind => {
    const cwd = await tmpProject("link");
    await (kind === "symlink" ? symlink : link)(join(cwd, "index.html"), join(cwd, "linked-content"));
    let uploads = 0;
    const adapter = { ...mockRunAdapter(), instantDeploy: async () => { uploads++; throw Error("unexpected upload"); } };
    const failure = await instantCommand({ cwd, env: {}, createAdapter: () => adapter }, ".");
    expect(uploads).toBe(0);
    expect(failure.exitCode).toBe(2);
  });

  it("does not reserve a preview for a directory containing only private metadata", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "op-local-only-"));
    await writeFile(join(cwd, "AGENTS.md"), "private");
    const failure = await instantCommand({ cwd, env: {}, createAdapter: () => mockRunAdapter() }, ".");
    expect(failure.exitCode).toBe(2);
  });
});

describe("guard the project before an upload", () => {
  it.each(["deploy.evidence.json", "deploy.policy.json", "deploy.manifest.json"])("preserves invalid %s without contacting the provider", async artifact => {
    const cwd = await tmpProject("preserve");
    await writeFile(join(cwd, artifact), "invalid private text");
    let uploads = 0;
    const adapter = { ...mockRunAdapter(), instantDeploy: async () => { uploads++; throw Error("unexpected upload"); } };
    const result = await run(["deploy", ".", "--json"], { cwd, env: {}, createAdapter: () => adapter });
    expect(result.exitCode).toBe(3);
    expect(result.output).not.toContain("invalid private text");
    expect(await readFile(join(cwd, artifact), "utf8")).toBe("invalid private text");
    expect(uploads).toBe(0);
  });

  it.each(["deploy.evidence.json", "DEPLOYMENT.md", "deploy.policy.json", "deploy.manifest.json"])("rejects linked %s before upload", async artifact => {
    const cwd = await tmpProject("no-links");
    const external = join(cwd, "other-file");
    await writeFile(external, "keep me");
    await symlink(external, join(cwd, artifact));
    let uploads = 0;
    const adapter = { ...mockRunAdapter(), instantDeploy: async () => { uploads++; throw Error("unexpected upload"); } };
    const result = await run(["deploy", ".", "--json"], { cwd, env: {}, createAdapter: () => adapter });
    expect(result.exitCode).toBe(3);
    expect(await readFile(external, "utf8")).toBe("keep me");
    expect(uploads).toBe(0);
  });

  it("preserves a custom policy and refuses denied or approval-gated actions without a new URL", async () => {
    const cwd = await tmpProject("policy");
    const path = join(cwd, "deploy.policy.json");
    const custom = defaultPolicy();
    custom.environments.preview = { allow: ["deploy-preview"], requireApproval: ["env-write"] };
    custom.environments.production = { allow: [], requireApproval: [] };
    const before = JSON.stringify(custom, null, 3) + "\n";
    await writeFile(path, before);
    const ctx = { cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    expect((await instantCommand(ctx, ".", { vars: ["MODE=test"] })).exitCode).toBe(6);
    expect((await instantCommand(ctx, ".")).exitCode).toBe(0);
    expect(await readFile(path, "utf8")).toBe(before);
    custom.environments.preview.allow = [];
    await writeFile(path, JSON.stringify(custom));
    expect((await instantCommand(ctx, ".")).exitCode).toBe(6);
  });

  it("resume target preserves a query check in the manifest on a non-502 failure", async () => {
    const cwd = await tmpProject("safe-retry");
    const path = "/score?mode=demo&view=both";
    const ctx: CliContext = {
      cwd, env: { OPENPOUCH_INSTANT_SMOKE_TIMEOUT_MS: "1" },
      createAdapter: () => mockRunAdapter(),
      probeUrl: async url => new URL(url).pathname === "/score" ? { healthy: false, status: 404, detail: "received 404" } : healthyProbe(),
    };
    const result = await instantCommand(ctx, ".", { healthPath: path });
    expect(result.json.nextStep).toContain("openpouch verify --json --env preview");
    expect(result.json.nextStep).not.toContain("--health-path /score?");
    expect(result.json.nextCommands).toMatchObject({ verify: "openpouch verify --json --env preview" });
    expect(JSON.parse(await readFile(join(cwd, "deploy.manifest.json"), "utf8")).healthcheck.path).toBe(path);
  });

  it("does not copy arbitrary shell inputs into a suggested command", async () => {
    const cwd = await tmpProject("safe-commands");
    const ctx = { cwd, env: {}, createAdapter: () => mockRunAdapter(), probeUrl: healthyProbe };
    const result = await instantCommand(ctx, ".", { healthPath: "/check?code=one&alt=two" });
    expect(result.exitCode).toBe(0);
    expect(result.json.nextCommands).toMatchObject({ verify: "openpouch verify --json --env preview" });
    expect(await readFile(join(cwd, "DEPLOYMENT.md"), "utf8")).not.toContain("--health-path /check?");
  });
});

describe("before the archive", () => {
  const capacity = { ok: true, version: 1, scope: "new", anonymous: true, static: "open",
    build: "open", dynamic: "full", supportsExactUpdate: true };
  const existing = { id: "studio-123", slug: "studio-123", url: "https://studio-123.openpouch.sh",
    app: "studio", status: "live", kind: "dynamic", expiresAt: "2099-01-01T00:00:00.000Z",
    supportsExactUpdate: true, revision: "a".repeat(32) };
  async function fixture(snapshot: unknown = capacity, rows: unknown = []) {
    const cwd = await tmpProject("private-fixture");
    const home = await mkdtemp(join(tmpdir(), "op-guard-home-"));
    await writeFile(join(cwd, "package.json"), JSON.stringify({ scripts: { start: "never run this" } }));
    const events: string[] = [];
    const published = { ...existing, ownership: "account", updated: true, revision: "b".repeat(32) };
    const ctx: CliContext = { cwd, env: { OPENPOUCH_HOME: home, OPENPOUCH_API_KEY: "local-only" },
      probeUrl: healthyProbe, createAdapter: (_, key) => ({
        ...mockRunAdapter(),
        availability: async () => {
          events.push(key === "anonymous" ? "public" : "private");
          if (snapshot === "throw") throw new Error("never-echo");
          return snapshot;
        },
        listDeployments: async () => {
          events.push(key === "local-only" ? "owner" : "wrong-owner");
          if (rows === "throw") throw new Error("never-echo");
          return rows;
        },
        instantDeploy: async (_tar: Uint8Array, opts?: { updateOnly?: string }) => {
          events.push(opts?.updateOnly ? "exact" : "ordinary");
          return published;
        },
      }) };
    return { events, ctx, cwd, home };
  }
  it.each(["counted", "early", "unexpected", "conflict", "legacy", "unknown", "spoof", "wrongTarget"] as const)(
    "reports only confirmed active update phases without another upload: %s", async kind => {
      const { ctx, events, cwd } = await fixture({ ...capacity, dynamic: "open" }, [existing]);
      const make = ctx.createAdapter!;
      const post = "https://openpouch.sh/api/deployments/" + existing.slug + "/update";
      const error = "active runtime request — drain connections before updating";
      const counted = kind !== "early";
      const fix = (counted ? "The build counted toward your limit. " : "No build was started or counted. ") +
        "The original link is unchanged. Do not retry automatically. Confirm all sessions have ended, then check the exact link and revision before another upload.";
      const data = { ok: false, error, app: existing.app, url: existing.url, updateStarted: counted, fix,
        ...(kind === "legacy" ? { updateStarted: undefined } : {}),
        ...(kind === "unknown" ? { updateStarted: "yes" } : {}),
        ...(kind === "conflict" ? { error: "the live revision changed" } : {}),
        ...(kind === "unexpected" ? { fix: "untrusted upstream steps" } : {}),
        ...(kind === "wrongTarget" ? { url: "https://other.invalid" } : {}),
      };
      const context: CliContext = { ...ctx, createAdapter: (id, key) => {
        const run = createRunAdapter({ apiKey: key, apiBase: "https://openpouch.sh", fetchImpl: async (target, init) => {
          events.push("upload");
          expect(String(target)).toBe(post);
          expect(init?.method).toBe("POST");
          expect(init?.redirect).toBe("error");
          return Object.defineProperty(Response.json(data, {status: 409}), "url", {value: post});
        }});
        return { ...make(id, key), instantDeploy: kind === "spoof" ? async () => {
          events.push("upload");
          throw Object.assign(new Error("openpouch-run 409: " + error), { status: 409, category: "provider", fix, updateStarted: true });
        } : run.instantDeploy };
      } };
      const before = await readdir(cwd);
      const result = await instantCommand(context, ".", { app: existing.app, updateOnly: existing.slug, ifRevision: existing.revision });
      expect(events.filter(e => e === "upload")).toHaveLength(1);
      expect(result.exitCode).toBe(5);
      const issue = result.json.error as { message: string; fix: string; suggestedCommand?: string };
      expect(issue.suggestedCommand).toBeUndefined();
      expect(issue.fix).toContain("--update-only");
      expect(issue.fix).not.toContain("untrusted upstream");
      if (kind === "early" || kind === "counted") {
        expect(issue.fix).toContain(counted ? "The build counted toward your limit." : "No build was started or counted.");
        expect(issue.fix).toContain("Do not retry automatically");
        expect(issue.fix).toContain("openpouch_update");
        expect(issue.fix).toContain("openpouch_list");
        expect(issue.fix).toContain("Polling");
        expect(issue.fix).toContain("Never retry as a create");
      } else {
        expect(issue.fix).not.toMatch(/counted|No build was started|Polling/);
        if (kind === "conflict") expect(issue.fix).toContain("reconcile changes");
      }
      expect(await readdir(cwd)).toEqual(before);
    });

  const needsAwake = "always-on is not part of the free tier";
  const tooMany = "you already run 2 dynamic app(s); the free tier allows 2";
  const tooManyLive = "you already have 25 live deployment(s); the free tier allows 25";
  const occupied = "you already run 1 always-on app(s); the starter tier allows 1";
  const noStorage = "persistent /data volumes are not part of the free tier";
  const ownHost = "https://openpouch.sh";
  const unsupportedRevision = "this revision needs a different runtime";
  it.each([
    [409, unsupportedRevision, "exact", true],
    [409, unsupportedRevision, "trailing-slash", true],
    [409, unsupportedRevision, "custom", false],
    [409, unsupportedRevision, "logs", false],
    [409, unsupportedRevision, "new", false],
    [409, unsupportedRevision + ".", "exact", false],
    [409, unsupportedRevision + " check instructions", "exact", false],
    [409, "the live revision changed", "exact", false],
    [409, "worker publication in progress", "exact", false],
    [403, unsupportedRevision, "exact", false],
    [503, unsupportedRevision, "exact", false],
  ] as const)("isolated revision advice for %i %s (%s)", async (status, detail, path, help) => {
    const { ctx, events } = await fixture({ ...capacity, dynamic: "open" }, [existing]);
    const make = ctx.createAdapter!;
    const custom: CliContext = { ...ctx, env: { ...ctx.env,
      ...(path === "custom" ? { OPENPOUCH_RUN_API: ownHost + ".example.org" } : {}),
      ...(path === "trailing-slash" ? { OPENPOUCH_RUN_API: ownHost + "/" } : {}),
    }, createAdapter: (id, key) => ({
      ...make(id, key),
      instantDeploy: async (_tar: Uint8Array, opts?: { updateOnly?: string }) => {
        events.push(opts?.updateOnly ? "exact-attempt" : "new-attempt");
        throw Object.assign(new Error("openpouch-run " + status + ": " + detail), {
          status, category: "provider", fix: "untrusted upstream steps",
          ...(path === "logs" ? { serverLogs: "log entry" } : {}),
        });
      },
    }) };
    const exact = path !== "new";
    const result = await instantCommand(custom, ".", exact
      ? { app: existing.app, updateOnly: existing.slug, ifRevision: existing.revision } : { app: "peer" });
    expect(events.filter(e => e.endsWith("-attempt"))).toEqual([exact ? "exact-attempt" : "new-attempt"]);
    expect(result.exitCode).toBe(5);
    const error = result.json.error as { message: string; fix: string; suggestedCommand?: string };
    expect(error.message).toBe("openpouch-run " + status + ": " + detail);
    expect(error.suggestedCommand).toBeUndefined();
    if (help) {
      expect(error.fix).toMatch(/self-contained Node/i);
      expect(error.fix).toMatch(/outbound network/i);
      expect(error.fix).toMatch(/--update-only/);
      expect(error.fix).toMatch(/contact support/i);
      expect(error.fix).toMatch(/openpouch_update/);
      expect(error.fix).toContain("require('fs')");
      expect(error.fix).toContain("Do not remove required features");
      expect(error.fix).toContain("could not be confirmed");
      expect(error.fix).not.toMatch(/untrusted|latest source|reconcile|purchase|starter|upgrade|revert/i);
      expect(result.human.join(" ")).toContain(error.fix);
    } else {
      expect(error.fix).not.toMatch(/self-contained Node/i);
      if (detail === "the live revision changed") expect(error.fix).toContain("reconcile changes");
      if (exact) expect(error.fix).toContain("--update-only");
    }
  });
  it.each([
    [403, needsAwake, "exact", true],
    [403, needsAwake, "create", true],
    [403, occupied, "exact", true],
    [403, occupied, "create", true],
    [403, noStorage, "volume", true],
    [429, tooMany, "create", true],
    [429, tooManyLive, "create", true],
    [429, tooMany, "trailing-slash", true],
    [429, tooMany, "anonymous", false],
    [429, tooMany, "custom", false],
    [403, needsAwake, "custom", false],
    [403, needsAwake, "with-output", false],
    [403, needsAwake, "anonymous", false],
    [429, tooMany, "with-output", false],
    [429, tooMany, "exact", true],
    [403, needsAwake, "without-request", false],
    [403, noStorage, "create", false],
    [403, "this operation is not allowed", "exact", false],
    [403, needsAwake + "\nextra", "exact", false],
    [403, "sign in first", "create", false],
    [429, tooMany + " apps", "create", false],
    [429, "too many requests", "create", false],
    [429, "dynamic lane is full", "create", false],
    [429, "you already run 2 dynamic app(s); the special tier allows 2", "create", false],
    [503, tooMany, "create", false],
    [503, "dynamic capacity is full", "exact", false],
    [401, needsAwake, "exact", false],
    [409, "the live revision changed", "exact", false],
    [413, "file too large", "create", false],
    [422, needsAwake, "create", false],
  ] as const)("hosted plan help for %i %s (%s)", async (status, detail, mode, help) => {
    const { ctx, events, cwd, home } = await fixture({ ...capacity, dynamic: "open" }, [existing]);
    const make = ctx.createAdapter!;
    const custom: CliContext = { ...ctx, env: { ...ctx.env,
      ...(mode === "anonymous" ? { OPENPOUCH_API_KEY: "anonymous" } : {}),
      ...(mode === "custom" ? { OPENPOUCH_RUN_API: ownHost + ".example.org" } : {}),
      ...(mode === "trailing-slash" ? { OPENPOUCH_RUN_API: ownHost + "/" } : {}),
    }, createAdapter: (id, key) => ({
      ...make(id, key),
      instantDeploy: async () => {
        events.push("attempt");
        throw Object.assign(new Error("openpouch-run " + status + ": " + detail), {
          status, category: status === 429 || status === 413 ? "quota" : status === 401 ? "auth" : "provider",
          ...(mode === "with-output" ? { serverLogs: "log entry" } : {}),
          fix: "Check openpouch whoami.",
        });
      },
    }) };
    const exact = mode === "exact";
    const args = exact ? { app: existing.app, updateOnly: existing.slug, ifRevision: existing.revision, alwaysOn: true }
      : mode === "anonymous" ? {} : { app: "peer", volume: mode === "volume",
        alwaysOn: mode !== "volume" && mode !== "without-request" && status === 403 };
    const result = await instantCommand(custom, ".", args);
    expect(events.filter(e => e === "attempt")).toHaveLength(1);
    expect(result.exitCode).toBe(5);
    const error = result.json.error as { fix: string; suggestedCommand?: string };
    expect(error.suggestedCommand).toBeUndefined();
    if (help) expect(result.json.error).toMatchObject({
      category: status === 429 ? "quota" : "provider",
      message: "openpouch-run " + status + ": " + detail,
    });
    for (const text of [error.fix, String(result.json.summary), result.human.join("\n")]) {
      expect(text.includes("kontakt@openpouch.dev")).toBe(help);
      expect(text).not.toContain("local-only");
      if (exact) {
        expect(text).toContain("--update-only");
        expect(text).toMatch(status === 409 ? /never retry by changing only the revision/i : /never retry as a create/i);
      }
      if (help) {
        expect(text).toContain("openpouch whoami");
        expect(text).toContain("openpouch list");
        expect(text).toMatch(/owner/i);
        expect(text).toMatch(/private/i);
        expect(text).not.toMatch(/openpouch (upgrade|delete)|https?:|provider ran into a problem/i);
      }
    }
    if (mode === "anonymous") {
      // Anonymous uploads prepare private storage in advance. No receipt is issued on denial.
      await expect(lstat(join(cwd, ".openpouch", "claim.json"))).rejects.toMatchObject({code:"ENOENT"});
    } else await unchanged(cwd, home);
  });

  async function unchanged(cwd: string, home: string) {
    for (const name of ["deploy.manifest.json", "deploy.policy.json", "deploy.evidence.json", "DEPLOYMENT.md", ".openpouch"]) {
      await expect(lstat(join(cwd,name))).rejects.toMatchObject({code:"ENOENT"});
    }
    await expect(lstat(join(home,".openpouch"))).rejects.toMatchObject({code:"ENOENT"});
  }
  it.each(["full", "busy", "unavailable", "disabled"] as const)("stops a %s server before upload and leaves personal files alone", async state => {
    const snapshot = state === "full" ? capacity : { ...capacity, static: state === "disabled" ? "open" : state, build: state, dynamic: state };
    const { ctx, events, cwd, home } = await fixture(snapshot);
    const out = await run(["deploy",".","--json","--var","GREETING=never-echo"], ctx);
    expect(events).toEqual(["public"]);
    expect(out.exitCode).toBe(5);
    expect(JSON.parse(out.output)).toMatchObject({ ok: false, error: {
      category: "provider", preflight: { lane: "dynamic", reason: state, uploaded: false }
    }});
    expect(JSON.parse(out.output).summary).toContain("No project files were uploaded");
    expect(out.output).not.toMatch(/never-echo|local-only|private-fixture|deploy dist|waitForCapacitySeconds|--wait-for-capacity/);
    expect(JSON.parse(out.output).error.preflight.wait).toBeUndefined();
    await unchanged(cwd,home);
  });

  it.each([
    { scripts:{ start:"  ", build:"vite build" } }, { main:"dist/server.js", scripts:{ build:"vite build" } },
    { main:"../server.js", scripts:{ build:"vite build" } }, { scripts:{ build:"vite build" } }
  ])("separates build output from a persistent server %#", async pkg => {
    const { ctx, events, cwd } = await fixture();
    await mkdir(join(cwd,"dist"));
    await writeFile(join(cwd,"dist","server.js"),"not selected");
    await writeFile(join(cwd,"package.json"), JSON.stringify(pkg));
    expect((await instantCommand(ctx,".")).exitCode).toBe(0);
    expect(events).toEqual(["public","ordinary"]);
  });
  it.each(["main","app.mjs","server.js","index.mjs","index.js","app.js","main.js","server.mjs"])("uses a selected %s as a server entry", async entry => {
    const { ctx, events, cwd } = await fixture();
    const main = entry === "main" ? "./lib/../lib/start.mjs" : undefined;
    if (main) await mkdir(join(cwd,"lib"));
    await writeFile(join(cwd,main || entry),"entry");
    await writeFile(join(cwd,"package.json"), JSON.stringify({ main, scripts:{build:"vite build"} }));
    expect((await instantCommand(ctx,".")).json.error).toMatchObject({ preflight:{ lane:"dynamic",reason:"full" } });
    expect(events).toEqual(["public"]);
  });
  it("uses the selected target, checks a static build independently and never executes project scripts",async()=>{
    const { ctx, cwd, events } = await fixture({...capacity,build:"disabled",dynamic:"disabled"});
    await mkdir(join(cwd,"dist"));
    await writeFile(join(cwd,"dist","index.html"),"static");
    await writeFile(join(cwd,"package.json"), JSON.stringify({ scripts:{build:"never run this"} }));
    expect((await instantCommand(ctx,".")).json.error).toMatchObject({ preflight:{lane:"build", reason:"disabled"} });
    expect((await instantCommand(ctx,"dist")).exitCode).toBe(0);
    expect(events).toEqual(["public","public","ordinary"]);
  });
  it("respects anonymous access without querying account data",async()=>{
    const { ctx, events, cwd, home } = await fixture({ ...capacity, anonymous:false, dynamic:"open" });
    delete ctx.env.OPENPOUCH_API_KEY;
    const out = await instantCommand(ctx);
    expect(out.exitCode).toBe(4);
    expect(out.json.error).toMatchObject({ category:"auth",preflight:{lane:"dynamic",reason:"account-required",uploaded:false} });
    expect(events).toEqual(["public"]);
    await unchanged(cwd,home);
    ctx.env.OPENPOUCH_API_KEY="local-only";
    expect((await instantCommand(ctx)).exitCode).toBe(0);
    expect(events).toEqual(["public","public","ordinary"]);
  });
  it.each(["throw",null,{...capacity,ok:false},{...capacity,version:2},{...capacity,static:"full",dynamic:"open"},
    {...capacity,scope:"legacy"},{...capacity,dynamic:"never-echo"},{...capacity,anonymous:"yes"}])("treats a missing or inconsistent snapshot as unknown %#",async snapshot=>{
    const {ctx, events, cwd, home}=await fixture(snapshot);
    const out = await instantCommand(ctx);
    expect(events).toEqual(["public"]);
    expect(out.json.error).toMatchObject({ preflight:{lane:"dynamic",reason:"unknown",uploaded:false} });
    expect(JSON.stringify(out)).not.toContain("never-echo");
    await unchanged(cwd,home);
  });
  it("leaves an exact update independent of new slots, including first naming",async()=>{
    const { ctx,events }=await fixture("throw",[{...existing,app:undefined}]);
    expect((await instantCommand(ctx,".",{app:"studio",updateOnly:existing.slug,ifRevision:existing.revision})).exitCode).toBe(0);
    expect(events).toEqual(["owner","exact"]);
  });
  it("stops a wrong-folder exact update before dropping the backend",async()=>{
    const {ctx,events,cwd,home}=await fixture("throw",[existing]);
    await mkdir(join(cwd,"dist"));
    await writeFile(join(cwd,"dist","index.html"),"only a page");
    expect((await instantCommand(ctx,"dist",{app:"studio",updateOnly:existing.slug,ifRevision:existing.revision})).json.error)
      .toMatchObject({category:"usage",preflight:{lane:"static",reason:"different-kind",uploaded:false}});
    expect(events).toEqual(["owner"]);
    await unchanged(cwd,home);
  });
  describe("same project link", () => {
    async function restore(cwd: string, variant="complete") {
      const row = { provider:"openpouch-run", serviceId:existing.id, url:existing.url };
      const last = { id:existing.id, environment:"preview", provider:row.provider, status:"live",
        deployedAt:"2026-07-01T12:00:00Z", url:row.url, kind:"dynamic", revision:existing.revision };
      if (variant!=="evidence-only") await writeFile(join(cwd,"deploy.manifest.json"),
        JSON.stringify({version:0,project:{name:"studio"},env:[],environments:{preview:row,...variant==="mixed"?{production:{provider:"vercel"}}:{}}}));
      if (variant!=="manifest-only") await writeFile(join(cwd,"deploy.evidence.json"),
        JSON.stringify({version:0,deployments:[{...last,...variant==="older"?{revision:undefined}:variant==="split"?{url:"https://another.invalid"}:{}}]}));
    }
    const plain={...existing,alwaysOn:false};
    const unknown={...existing,app:undefined};
    it.each([
      ["older",[unknown]], ["complete",[unknown]], ["complete",[]], ["manifest-only",[]], ["evidence-only",[]],
      ["mixed",[plain]], ["complete",[{...plain,supportsExactUpdate:false}]],
      ["split",[plain]], ["complete",[{...plain,app:"elsewhere"}]],
      ["complete",[{...plain,slug:"other",id:"other",url:"https://other.example"}]],
      ["complete",[{...plain,revision:"c".repeat(32)}]], ["complete",[{...plain,revision:undefined}]],
      ["complete",[{...plain,url:"https://studio-123.example"}]], ["older",[plain]],
    ] as const)("never forks or replaces a different recorded preview %#",async(variant,list)=>{
      const t=await fixture({...capacity,dynamic:"open"},list);
      await restore(t.cwd,variant);
      const old=await readFile(join(t.cwd,variant==="evidence-only"?"deploy.evidence.json":"deploy.manifest.json"),"utf8");
      const out=await instantCommand(t.ctx,".",{app:"studio"});
      expect(out.exitCode).toBe(5);
      expect(out.json.error).toMatchObject({preflight:{uploaded:false,reason:"previous-link"}});
      expect(out.json.summary).toContain("--update-only");
      expect(out.json.summary).toContain("openpouch_update");
      expect(out.json.summary).toContain("openpouch list --json");
      expect(out.json.summary).not.toContain("studio-123");
      expect(out.json).not.toHaveProperty("suggestedCommand");
      expect(t.events).not.toContain("ordinary");
      expect(t.events).not.toContain("exact");
      expect(await readFile(join(t.cwd,variant==="evidence-only"?"deploy.evidence.json":"deploy.manifest.json"),"utf8")).toBe(old);
    });
    it.each(["full","open"])("keeps the original source and shows the review path at %s capacity",async dynamic=>{
      const t=await fixture({...capacity,dynamic},[existing]);
      await restore(t.cwd);
      const out=await instantCommand(t.ctx,".",{app:"studio"});
      expect(out.json.error).toMatchObject({preflight:{uploaded:false,reason:"exact-required"}});
      for(const field of ["openpouch_list","openpouch_update","--app","--update-only","--if-revision","ifRevision","sessions"])
        expect(out.json.summary).toContain(field);
      expect(t.events).toEqual(["public","owner"]);
    });
    it.each(["claim","history"])("rejects a separate source folder with %s",async variant=>{
      const t=await fixture({...capacity,dynamic:"open"},[]);
      const folder=join(t.cwd,"artifact");
      await mkdir(folder);
      await writeFile(join(folder,"index.html"),"<p>demo</p>");
      if(variant==="history") await restore(folder);
      else {
        await mkdir(join(folder,".openpouch"),{mode:0o700});
        await writeFile(join(folder,".openpouch","claim.json"),"{}",{mode:0o600});
      }
      const out=await instantCommand(t.ctx,"artifact",{app:"studio"});
      expect(out.exitCode).not.toBe(0);
      expect(out.json.summary).toContain("separate project");
      expect(out.json.summary).not.toContain("Keep --update-only");
      expect(t.events).toEqual([]);
    });
    it("still lets a confirmed matching app replace its own version",async()=>{
      const t=await fixture({...capacity,dynamic:"open"},[plain]);
      await restore(t.cwd);
      expect((await instantCommand(t.ctx,".",{app:"studio"})).exitCode).toBe(0);
      expect(t.events).toEqual(["public","owner","ordinary"]);
    });
    it("checks a stable project again after the owner lookup",async()=>{
      const list=[plain], t=await fixture({...capacity,dynamic:"open"},list);
      await restore(t.cwd);
      const create=t.ctx.createAdapter!;
      t.ctx.createAdapter=(...args)=>({...create(...args), listDeployments:async()=>{
        await writeFile(join(t.cwd,"deploy.evidence.json"),"{}");
        return list;
      }});
      const out=await instantCommand(t.ctx,".",{app:"studio"});
      expect(out.json.error).toMatchObject({preflight:{uploaded:false,reason:"files-changed"}});
      expect(t.events).toEqual(["public"]);
    });
    it("a reviewed exact update can name an older unnamed deployment",async()=>{
      const t=await fixture({...capacity,dynamic:"open"},[unknown]);
      await restore(t.cwd,"older");
      expect((await instantCommand(t.ctx,".",{app:"studio",updateOnly:existing.slug,ifRevision:existing.revision})).exitCode).toBe(0);
      expect(t.events).toEqual(["owner","exact"]);
    });
  });
  describe("idle handoff with earlier servers", () => {
    it.each(["open", "full"])("stops a name-only update with unknown protection at %s capacity", async dynamic => {
      const t = await fixture({ ...capacity, dynamic }, [existing]);
      const out = await instantCommand(t.ctx, ".", { app: "studio" });
      expect(out.exitCode).toBe(5);
      expect(out.json.error).toMatchObject({ preflight: { uploaded: false, reason: "exact-required" } });
      expect(out.json.summary).toContain("--update-only");
      expect(t.events).toEqual(["public","owner"]);
      await unchanged(t.cwd,t.home);
    });
    it.each([true, null, "true", 1])("requires an exact target before risking an implicit release %#", async alwaysOn => {
      const t = await fixture({ ...capacity, dynamic: "open" }, [{ ...existing, alwaysOn }]);
      const out = await instantCommand(t.ctx, ".", { app: "studio" });
      expect(out.json.error).toMatchObject({ preflight: { uploaded: false, reason: "exact-required" } });
      expect(t.events).toEqual(["public","owner"]);
      await unchanged(t.cwd,t.home);
    });
    it.each(["throw", null, [existing,existing], [{...existing,kind:undefined}], [{...existing,url:"https://another.invalid"}]].map(rows => ({rows})))(
      "stops when owner or identity cannot be checked on an open host %#", async ({rows}) => {
        const t = await fixture({ ...capacity, dynamic:"open" }, rows);
        const out = await instantCommand(t.ctx, ".", { app: "studio" });
        expect(out.json.error).toMatchObject({ preflight:{ uploaded:false } });
        expect(t.events).toEqual(["public","owner"]);
        await unchanged(t.cwd,t.home);
      });
    it("does not overwrite an existing server with a static build by name", async () => {
      const t = await fixture({ ...capacity, dynamic:"open" }, [{ ...existing, alwaysOn:true }]);
      await mkdir(join(t.cwd,"dist"));
      await writeFile(join(t.cwd,"dist","index.html"),"static");
      const out = await instantCommand(t.ctx, "dist", { app: "studio" });
      expect(out.json.error).toMatchObject({ preflight:{ uploaded:false, reason:"different-kind" } });
      expect(t.events).toEqual(["public","owner"]);
      await unchanged(t.cwd,t.home);
    });
    it.each([{ rows: [] }, { rows: [{ ...existing, alwaysOn:false }] }])("leaves a new name or confirmed ordinary app available %#", async ({ rows }) => {
      const t = await fixture({ ...capacity, dynamic:"open" }, rows);
      const out = await instantCommand(t.ctx, ".", { app: "studio" });
      expect(out.exitCode).toBe(0);
      expect(t.events).toEqual(["public","owner","ordinary"]);
    });
    it("allows an explicit protection request at the original name", async () => {
      const t = await fixture({ ...capacity, dynamic:"open" }, [existing]);
      const out = await instantCommand(t.ctx, ".", { app:"studio", alwaysOn:true });
      expect(out.exitCode).toBe(0);
      expect(out.json).toMatchObject({ idleSettingUnverified:true });
      expect(t.events).toEqual(["public","owner","ordinary"]);
    });
  });

  it("preserves ordinary name-based redeploys when the live server is confirmed unprotected and new places are full",async()=>{
    const {ctx,events}=await fixture(capacity,[{...existing,alwaysOn:false}]);
    expect((await instantCommand(ctx,".",{app:"studio"})).exitCode).toBe(0);
    expect(events).toEqual(["public","owner","ordinary"]);
  });
  it.each([[],[existing,existing],[{...existing,status:"expired"}],[{...existing,expiresAt:"2000-01-01T00:00:00Z"}],
    [{...existing,app:"elsewhere"}],[{...existing,kind:"static"}],[{...existing,id:"unrelated"}],
    [{...existing,url:"https://other.invalid"}],"throw",null])("avoids a new named upload at capacity with no eligible replacement %#",async rows=>{
    const {ctx,events,cwd,home}=await fixture(capacity,rows);
    const out=await instantCommand(ctx,".",{app:"studio"});
    expect(events).toEqual(["public","owner"]);
    expect(out.json.error).toMatchObject({preflight:{lane:"dynamic",uploaded:false}});
    expect(JSON.stringify(out)).not.toContain("never-echo");
    await unchanged(cwd,home);
  });
  it.each(["null","[]","false","42","\"no\""])("refuses invalid package metadata before a service read %#",async raw=>{
    const {ctx,cwd,events}=await fixture();
    await writeFile(join(cwd,"package.json"),raw);
    expect((await instantCommand(ctx)).exitCode).toBe(2);
    expect(events).toEqual([]);
  });
  it.each(["links","new-file","edit","removed"] as const)("rechecks the selected tree after a service read (%s)", async mode=>{
    const {ctx,cwd,home}=await fixture();
    let transfers=0;
    ctx.createAdapter=()=>({
      ...mockRunAdapter(),availability:async()=>{
        if (mode==="links") await symlink("index.html",join(cwd,"linked"));
        if (mode==="new-file") await writeFile(join(cwd,"extra.txt"),"extra");
        if (mode==="edit") await writeFile(join(cwd,"package.json"),"{}");
        if (mode==="removed") await unlink(join(cwd,"index.html"));
        return {...capacity,dynamic:"open"};
      },
      instantDeploy:async()=>{ transfers++; throw Error("unexpected"); }
    });
    const result=await instantCommand(ctx,".");
    expect(result.exitCode).toBe(2);
    expect(result.json.error).toMatchObject({preflight:{lane:"dynamic",reason:"files-changed",uploaded:false}});
    expect(transfers).toBe(0);
    await unchanged(cwd,home);
  });
  it("does the local file checks before the public read",async()=>{
    const {ctx,cwd,events}=await fixture();
    await symlink("index.html",join(cwd,"unsafe"));
    expect((await instantCommand(ctx)).exitCode).toBe(2);
    expect(events).toEqual([]);
  });
});

describe("one authorized ordinary upload when Node slots are scarce", () => {
  const full = { ok: true, version: 1, scope: "new", anonymous: true, static: "open", build: "open",
    dynamic: "full", supportsExactUpdate: true };
  const offer = { ...full, isolatedNode: "open" };
  const free = { ...full, dynamic: "open" };
  async function setup() {
    const cwd = await tmpProject("demo");
    const home = await mkdtemp(join(tmpdir(),"op-budget-"));
    await writeFile(join(cwd,"server.js"), 'require("http").createServer((q,s)=>s.end("ok")).listen(process.env.PORT)');
    const queue:unknown[] = [offer,offer];
    const events:string[] = [];
    let effect = async () => {};
    let accepted = true;
    const ctx: CliContext = {cwd,env: { OPENPOUCH_HOME:home, OPENPOUCH_KEY_FILE:join(home,"none") },
      probeUrl:healthyProbe, createAdapter: (_, key) => ({
        ...mockRunAdapter(),
        availability:async () => {
          events.push(key === "anonymous" ? "read" : "private");
          await effect();
          return queue.shift();
        },
        instantDeploy:async (tar:Uint8Array,opts:{projectHint?:string})=>{
          events.push(key === "anonymous" && Object.keys(opts).join() === "projectHint" ? "ordinary" : "altered");
          if (!accepted) throw new Error("unexpected network disconnect");
          return { ...await mockRunAdapter().instantDeploy(tar,opts), kind:"dynamic",
            runtimeProfile:"isolated-node", updates:"claim-then-compatible-revision" };
        },
      })};
    return {ctx,cwd,home,events,queue, onRead: (fn:()=>Promise<void>)=> {effect=fn;}, fail:()=> {accepted=false;}};
  }
  it.each(["full", "busy"])("offers a bounded optional wait only before a first upload on %s", async state => {
    const t=await setup();
    t.queue[0]=state==="busy" ? {...full,build:state,static:state,dynamic:state} : full;
    const result=await run(["deploy",".","--json"],t.ctx);
    const out=JSON.parse(result.output);
    expect(out.error.preflight).toEqual({lane:"dynamic",reason:state,uploaded:false,wait:{minSeconds:1,maxSeconds:2700}});
    expect(out.error.fix).toContain("--wait-for-capacity");
    expect(out.error.fix).toContain("waitForCapacitySeconds");
    expect(t.events).toEqual(["read"]);
    await expect(lstat(join(t.cwd,".openpouch"))).rejects.toMatchObject({code:"ENOENT"});
  });
  it.each([".env", "DEPLOYMENT.md", ".openpouch", "different-key", "other-host", "changed-files", "cancel"])(
    "suppresses the wait option after a change in %s", async name => {
      const t=await setup();
      const controller=new AbortController();
      t.queue[0]=full;
      t.onRead(async()=>{
        if (name===".openpouch") await mkdir(join(t.cwd,name));
        else if (name==="different-key") await writeFile(join(t.home,"none"), "fixture");
        else if (name==="other-host") t.ctx.env["OPENPOUCH_RUN_API"]="https://example.invalid";
        else if (name==="cancel") controller.abort();
        else await writeFile(join(t.cwd,name),"changed");
      });
      const result=await instantCommand(t.ctx,".",{signal:controller.signal});
      expect(result.json.error).toMatchObject({preflight:{uploaded:false}});
      expect(JSON.stringify(result.json.error)).not.toMatch(/--wait-for-capacity|waitForCapacitySeconds|minSeconds/);
      expect(t.events).toEqual(["read"]);
    });
  it("uses a second public read and a single ordinary POST with a confirmed receipt", async () => {
    const {ctx,events} = await setup();
    const result = await run(["deploy",".","--json"],ctx);
    expect(events).toEqual(["read","read","ordinary"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({ok:true,authenticated:false,
      runtimeProfile:"isolated-node",updates:"claim-then-compatible-revision"});
  });
  it("does not fall back, change the target or replay a failed upload",async () => {
    const {ctx,events,fail} = await setup();
    fail();
    expect((await run(["deploy",".","--wait-for-capacity","120","--json"],ctx)).exitCode).not.toBe(0);
    expect(events).toEqual(["read","read","ordinary"]);
  });
  it("stops when the second check loses the offer", async () => {
    const {ctx,cwd,events,queue}=await setup();
    queue[1]=full;
    const result=await instantCommand(ctx,".");
    expect(result.json.error).toMatchObject({preflight:{reason:"full",uploaded:false}});
    expect(events).toEqual(["read","read"]);
    await expect(lstat(join(cwd,".openpouch"))).rejects.toMatchObject({code:"ENOENT"});
  });
  it.each([".env","DEPLOYMENT.md","deploy.manifest.json","deploy.evidence.json","deploy.policy.json",".openpouch","server.js","new.txt","credential"])(
    "stops if the pause introduces or changes %s", async name => {
      const t=await setup();
      t.onRead(async()=>{
        if(t.events.length!==2) return;
        if(name===".openpouch") await mkdir(join(t.cwd,name));
        else await writeFile(name==="credential"?join(t.home,"none"):join(t.cwd,name),"changed");
      });
      const result=await instantCommand(t.ctx,".",{waitForCapacitySeconds:120});
      expect(result.json.error).toMatchObject({preflight:{reason:"files-changed",uploaded:false}});
      expect(t.events).toEqual(["read","read"]);
    });
  it("propagates cancellation through a capacity read", async () => {
    const t=await setup(), abort=new AbortController();
    t.onRead(async()=>abort.abort());
    const result=await instantCommand(t.ctx,".",{signal:abort.signal,waitForCapacitySeconds:120});
    expect(result.json.error).toMatchObject({preflight:{reason:"cancelled",uploaded:false}});
    expect(t.events).toEqual(["read"]);
  });
  it.each([".env","DEPLOYMENT.md",".openpouch","credential","endpoint","account","source"])(
    "requires a new self-contained unkeyed project at the canonical host, check %s", async name=>{
      const t=await setup();
      if(name===".openpouch") await mkdir(join(t.cwd,name));
      else if(name==="credential") await writeFile(join(t.home,"none"),"fixture");
      else if(name==="account") t.ctx.env["OPENPOUCH_API_KEY"]="fixture";
      else if(name==="endpoint") t.ctx.env["OPENPOUCH_RUN_API"]="https://example.invalid";
      else if(name==="source") await writeFile(join(t.cwd,"server.js"),"not a server");
      else await writeFile(join(t.cwd,name),"fixture");
      const result=await instantCommand(t.ctx,".");
      expect(result.json.error).toMatchObject({preflight:{reason:"full",uploaded:false}});
      expect(t.events).toEqual(["read"]);
    });
  it("permits primary recovery for a dependency-based server using the opt-in budget",async()=>{
    const t=await setup();
    await writeFile(join(t.cwd,"package.json"),JSON.stringify({name:"demo",dependencies:{express:"5"}}));
    t.queue[0]=free;
    const result=await run(["deploy",".","--wait-for-capacity=20","--json"],t.ctx);
    expect(t.events).toEqual(["read","ordinary"]);
    expect(result.exitCode).toBe(0);
  });
  it.each([301,600,900])("accepts a long optional budget of %ss but never delays an available upload",async seconds=>{
    const t=await setup();
    t.queue[0]=free;
    const result=await run(["deploy",".","--wait-for-capacity",String(seconds),"--json"],t.ctx);
    expect(t.events).toEqual(["read","ordinary"]);
    expect(result.exitCode).toBe(0);
  });
  it("a capacity timeout is a typed preflight stop without claim state",async()=>{
    const t=await setup();
    t.queue[0]=full;
    const result=await run(["deploy",".","--wait-for-capacity","1","--json"],t.ctx);
    expect(JSON.parse(result.output).error.preflight).toEqual({lane:"dynamic",reason:"timeout",uploaded:false});
    expect(result.output).not.toContain("--wait-for-capacity");
    expect(t.events).toEqual(["read"]);
    await expect(lstat(join(t.cwd,".openpouch"))).rejects.toMatchObject({code:"ENOENT"});
  });
  it.each([901, 1200, 2700])("uses a confirmed separate opening in a long guest wait (%i)", async n => {
    const t = await setup();
    const result = await run(["deploy", ".", "--wait-for-capacity", String(n), "--json"], t.ctx);
    expect(t.events).toEqual(["read", "read", "ordinary"]);
    expect(result.exitCode).toBe(0);
  });
  it.each([901, 2700])("does not extend the owner budget to %i", async n => {
    const t = await setup();
    const result = await run(["deploy", ".", "--app", "demo", "--update-only", "demo-abc123",
      "--wait-for-capacity", String(n), "--json"], t.ctx);
    expect(result.exitCode).toBe(2);
    expect(t.events).toHaveLength(0);
    const direct = await instantCommand(t.ctx, ".", {app: "demo", updateOnly: "demo-abc123", waitForCapacitySeconds: n});
    expect(direct.exitCode).toBe(2);
    expect(t.events).toHaveLength(0);
  });
  it("stops a long guest wait on a new local file before the one possible upload", async () => {
    const t = await setup();
    t.onRead(async () => { if (t.events.length === 2) await writeFile(join(t.cwd, "extra.js"), "0"); });
    const result = await run(["deploy", ".", "--wait-for-capacity", "2700", "--json"], t.ctx);
    expect(JSON.parse(result.output).error.preflight).toEqual({lane:"dynamic",reason:"files-changed",uploaded:false});
    expect(t.events).toEqual(["read", "read"]);
  });
  it.each(["0","2701","10000","2700.0","1.5","3e2","-1"," 8","", "03"])("bad wait %j causes no network reads",async value=>{
    const t=await setup();
    expect((await run(["deploy",".","--wait-for-capacity="+value,"--json"],t.ctx)).exitCode).not.toBe(0);
    expect(t.events).toEqual([]);
  });
  it.each([["availability"],["verify"],["deploy","--app","game"],["deploy","--update-only","a"],
    ["deploy","--env-file","config"],["deploy","--var","X=1"],["deploy","--wait-for-capacity=10"],
    ["deploy","--volume"],["deploy","--always-on"],["deploy",".","more"]].map(args=>({args})))(
    "no wait for $args",async ({args})=>{
      const t=await setup();
      expect((await run([...args,"--wait-for-capacity=15","--json"],t.ctx)).exitCode).not.toBe(0);
      expect(t.events).toEqual([]);
    });
});

it.each([true, false])("validates startup data even when there are no logs, valid=%s", async valid => {
  const cwd = await tmpProject("boot-test");
  const home = await mkdtemp(join(tmpdir(), "op-cli-start-"));
  await writeFile(join(cwd, "server.js"), 'require("http").createServer((q,s)=>s.end("hi")).listen(process.env.PORT)');
  const issue = { phase: "readiness", target: "root", reason: "status", status: 404 };
  const ctx: CliContext = { cwd, env: { OPENPOUCH_HOME: home }, probeUrl: healthyProbe, createAdapter: () => ({
    ...mockRunAdapter(), instantDeploy: async () => {
      throw Object.assign(new Error("startup not ready"), { category: "provider", status: 422, fix: "Check GET /",
        startup: valid ? issue : { ...issue, path: "untrusted path" } });
    }
  }) };
  const result = await instantCommand(ctx);
  expect(result.exitCode).toBe(5);
  const error = result.json.error as { startup?: unknown; failureLogs?: string[] };
  expect(error.startup).toEqual(valid ? issue : undefined);
  expect(error.failureLogs).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain("untrusted path");
  await expect(lstat(join(cwd, "deploy.manifest.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

describe("owned exact capacity check", () => {
  const slug = "atelier-abc123", app = "studio", revision = "a".repeat(32);
  const url = "https://" + slug + ".openpouch.sh";
  const item = { id: slug, slug, url, status: "live", kind: "dynamic", supportsExactUpdate: true, revision,
    app, expiresAt: "2099-01-02T03:04:05.000Z" };
  const args = ["deploy", ".", "--app", app, "--update-only", slug, "--if-revision", revision, "--wait-for-capacity", "1", "--json"];
  async function setup() {
    const cwd = await tmpProject("test-studio");
    await writeFile(join(cwd, "server.js"), "console.log('demo')");
    const events: string[] = [];
    const fixture = {
      current: [{ ...item }] as Array<Record<string, unknown>>,
      read: async (): Promise<unknown> => "open",
      change: async (): Promise<void> => {},
      failed: false,
    };
    const adapter = {
      ...mockRunAdapter(),
      availability: async () => { events.push("wrong-lane"); throw new Error(); },
      listDeployments: async () => {
        events.push("owner");
        if (events.length > 1) await fixture.change();
        return structuredClone(fixture.current);
      },
      updateAvailability: async (target: unknown, signal: AbortSignal) => {
        expect(target).toEqual({ slug, app, revision, url });
        expect(signal.aborted).toBe(false);
        events.push("read");
        return fixture.read();
      },
      instantDeploy: async (_tar: Uint8Array, opts: unknown) => {
        events.push("update");
        expect(opts).toMatchObject({ updateOnly: slug, app, baseRevision: revision });
        if (fixture.failed) throw new Error("uncertain");
        return { ...item, revision: "b".repeat(32), ownership: "account", updated: true };
      },
    };
    const ctx: CliContext = { cwd, env: { OPENPOUCH_API_KEY: "fixture", OPENPOUCH_HOME: cwd },
      createAdapter: () => adapter, probeUrl: healthyProbe };
    return { fixture, ctx, events, cwd, adapter };
  }
  const fresh = args.slice(0, -3).concat("--json");
  async function hosted(runtimeStatus: string = "stopped") {
    const t = await setup();
    t.fixture.current[0]!["runtimeStatus"] = runtimeStatus;
    return t;
  }
  it.each(["full", "busy", "unavailable", "disabled", "unexpected", "throw"])(
    "hosted admission checks before the default update and sends no archive on %s", async state => {
      const t = await hosted();
      t.fixture.read = async () => {
        if (state === "throw") throw new Error("never-echo");
        return state;
      };
      const out = await run(fresh, t.ctx);
      const error = JSON.parse(out.output).error;
      expect(t.events).toEqual(["owner", "read"]);
      expect(out.exitCode).toBe(5);
      const reason = state === "throw" || state === "unexpected" ? "unknown" : state;
      expect(error.preflight).toMatchObject({ lane: "dynamic", reason, uploaded: false });
      if (state === "busy" || state === "full") {
        expect(error.preflight.wait).toEqual({ minSeconds: 1, maxSeconds: 900 });
        expect(error.fix).toContain("--wait-for-capacity");
        expect(error.fix).toContain("waitForCapacitySeconds");
        expect(error.fix).toMatch(/sessions/i);
        expect(error.fix).toContain("--update-only");
        expect(error.fix).toMatch(/no automatic|never .*automatically/i);
      } else {
        expect(error.preflight.wait).toBeUndefined();
        expect(error.fix).not.toContain("--wait-for-capacity");
      }
      expect(out.output).not.toContain("never-echo");
      await expect(lstat(join(t.cwd,"deploy.evidence.json"))).rejects.toMatchObject({code:"ENOENT"});
    });
  it.each(["default", "explicit", "occupied", "altered", "replaced", "linked", "other-claim"])(
    "hosted admission protects a legacy project when %s", async mode => {
      const t = await hosted();
      const home = await mkdtemp(join(tmpdir(), "op-upgrade-"));
      t.ctx.env["OPENPOUCH_HOME"] = home;
      const state = join(t.cwd, ".openpouch", "claim.json");
      const { claimUrl, claimToken, expiresAt } = await mockRunAdapter().instantDeploy(new Uint8Array());
      const legacy = JSON.stringify({ slug, url, claimUrl, claimToken, expiresAt });
      await mkdir(dirname(state));
      if (mode === "linked") {
        await writeFile(join(home, "other"), legacy, { mode: 0o600 });
        await symlink(join(home, "other"), state);
      } else {
        await writeFile(state, legacy, { mode: 0o600 });
      }
      t.fixture.read = async () => {
        if (mode === "altered") await writeFile(state, legacy + "\n");
        if (mode === "other-claim") await writeFile(state, "{}");
        return mode === "occupied" ? "full" : "open";
      };
      t.fixture.change = async () => {
        if (mode === "replaced") await writeFile(state, "{}");
      };
      const out = await run(mode === "explicit" ? args : fresh, t.ctx);
      const accept = mode === "default" || mode === "explicit";
      expect(out.exitCode).toBe(accept ? 0 : mode === "linked" ? 3 : mode === "occupied" ? 5 : 2);
      expect(t.events.filter(e => e === "update")).toHaveLength(accept ? 1 : 0);
      expect(!out.output.includes(claimToken!)).toBe(true);
      const current = await readFile(state, "utf8");
      if (accept) {
        expect(!current.includes(claimToken!)).toBe(true);
        const { privateFile } = JSON.parse(current);
        expect(privateFile.startsWith(await realpath(home) + "/")).toBe(true);
        expect(JSON.parse(await readFile(privateFile, "utf8")).claimToken === claimToken).toBe(true);
        expect(t.events).toEqual(["owner", "read", "owner", "update"]);
      } else if (mode === "occupied" || mode === "linked") {
        expect(current === legacy).toBe(true);
        await expect(lstat(join(home, ".openpouch"))).rejects.toMatchObject({ code: "ENOENT" });
      }
    });
  it.each(["running", "stopped"])("hosted admission lets the same %s URL replace its own version",async status=>{
    const t=await hosted(status);
    const out=await run(fresh,t.ctx);
    expect(t.events).toEqual(["owner","read","owner","update"]);
    expect(JSON.parse(out.output)).toMatchObject({ok:true,url,updated:true});
  });
  it.each(["source","account","origin","busy-edit","revision","different-name","expiry","record","cancel","ambiguous",
    "failed-runtime","unknown-runtime","changed-idle","lost-idle","invalid-idle","new-reservation"])(
    "hosted admission never resends, retargets or suggests waiting after %s",async cause=>{
      const t=await hosted();
      if(cause==="changed-idle"||cause==="lost-idle") t.fixture.current[0]!["alwaysOn"]=true;
      const ctrl=new AbortController();
      t.fixture.read=async()=>{
        if (cause==="source"||cause==="busy-edit") await writeFile(join(t.cwd,"server.js"),"new");
        if (cause==="account") t.ctx.env["OPENPOUCH_API_KEY"]="changed";
        if (cause==="origin") t.ctx.env["OPENPOUCH_RUN_API"]="https://example.invalid";
        if (cause==="cancel") ctrl.abort();
        if (cause==="ambiguous") t.fixture.failed=true;
        return cause==="busy-edit" ? "busy" : "open";
      };
      t.fixture.change=async()=>{
        const current=t.fixture.current[0]!;
        if (cause==="revision") current["revision"]="c".repeat(32);
        if (cause==="different-name") current["app"]="changed";
        if (cause==="expiry") current["expiresAt"]="2001-01-01T12:00:00Z";
        if (cause==="failed-runtime") current["runtimeStatus"]="failed";
        if (cause==="unknown-runtime") delete current["runtimeStatus"];
        if (cause==="changed-idle") current["alwaysOn"]=false;
        if (cause==="lost-idle") delete current["alwaysOn"];
        if (cause==="invalid-idle") current["alwaysOn"]="true";
        if (cause==="new-reservation") current["alwaysOn"]=true;
        if (cause==="record") await writeFile(join(t.cwd,"DEPLOYMENT.md"),"new");
      };
      const throughCli = async () => {
        const reply=await run(fresh,t.ctx);
        return {exitCode:reply.exitCode,json:JSON.parse(reply.output)};
      };
      const out=cause==="ambiguous" ? await throughCli() :
        await instantCommand(t.ctx,".",{app,updateOnly:slug,ifRevision:revision,signal:ctrl.signal});
      expect(out.exitCode).not.toBe(0);
      expect(t.events.slice(0,2)).toEqual(["owner","read"]);
      expect(t.events.filter(e=>e==="update")).toHaveLength(cause==="ambiguous" ? 1 : 0);
      expect(JSON.stringify(out.json.error)).not.toMatch(/--wait-for-capacity|waitForCapacitySeconds/);
      if (cause==="ambiguous") expect(out.json.error).not.toHaveProperty("preflight");
      else expect(out.json.error).toMatchObject({preflight:{uploaded:false}});
    });
  it.each(["running", "stopped"])("hosted admission permits a normal wake or sleep to %s",async status=>{
    const t=await hosted(status==="running" ? "stopped":"running");
    t.fixture.current[0]!["alwaysOn"]=false;
    t.fixture.change=async()=>{t.fixture.current[0]!["runtimeStatus"]=status;};
    const out=await run(fresh,t.ctx);
    expect(t.events).toEqual(["owner","read","owner","update"]);
    expect(out.exitCode).toBe(0);
  });
  it("hosted admission detects source changes during the first list before a default check",async()=>{
    const t=await hosted();
    const list=t.adapter.listDeployments;
    t.adapter.listDeployments=async()=>{const result=await list();await writeFile(join(t.cwd,"server.js"),"changed");return result;};
    const out=await run(fresh,t.ctx);
    expect(t.events).toEqual(["owner"]);
    expect(JSON.parse(out.output).error.preflight).toMatchObject({reason:"files-changed",uploaded:false});
  });
  it.each(["open", "full"])("hosted admission treats a missing hosted route as a conservative %s check",async capacity=>{
    const t=await hosted();
    t.fixture.read=async()=>"hosted-legacy";
    Object.assign(t.adapter,{availability:async()=>{
      t.events.push("ordinary");
      return {ok:true,version:1,scope:"new",anonymous:true,static:"open",build:"open",dynamic:capacity,
        isolatedNode:"open",supportsExactUpdate:true};
    }});
    const result=await run(fresh,t.ctx);
    expect(t.events).toEqual(["owner","read","ordinary",...(capacity==="open"?["owner","update"]:[])]);
    expect(result.exitCode).toBe(capacity==="open"?0:5);
    if(capacity==="full")expect(JSON.parse(result.output).error.preflight).toMatchObject({reason:"full",uploaded:false});
  });
  it.each(["custom","settings","missing-state"])("hosted admission does not silently wait for %s",async cause=>{
    const t=await hosted();
    if(cause==="custom")t.ctx.env["OPENPOUCH_RUN_API"]="https://example.invalid";
    if(cause==="missing-state")delete t.fixture.current[0]!["runtimeStatus"];
    const result=await run([...fresh,...(cause==="settings"?["--var","X=1"]:[])],t.ctx);
    expect(t.events).toEqual(["owner","update"]);
    expect(result.exitCode).toBe(0);
  });
  it.each(["running", "stopped"])("waits conservatively for a %s link on an earlier hosted release", async runtimeStatus => {
    const t = await setup();
    t.fixture.current[0]!["runtimeStatus"] = runtimeStatus;
    t.fixture.read = async () => "hosted-legacy";
    const snapshot = { ok:true, version:1, scope:"new", anonymous:true, build:"open", static:"open",
      dynamic:"open", supportsExactUpdate:true };
    Object.assign(t.adapter,{availability:async () => { t.events.push("ordinary"); return snapshot; }});
    const result=await run(args,t.ctx);
    expect(JSON.parse(result.output)).toMatchObject({ok:true,url,updated:true});
    expect(t.events).toEqual(["owner","read","ordinary","owner","update"]);
  });
  it.each(["capacity", "identity", "expiry", "origin", "revision", "source", "name", "state", "key", "legacy-owner"])(
    "stops a legacy update on %s without writing or creating another app", async condition => {
      const t=await setup();
      const original=t.fixture.current[0]!;
      original["runtimeStatus"]="stopped";
      if(condition==="state") original["runtimeStatus"]="failed";
      if(condition==="legacy-owner") delete original["supportsExactUpdate"];
      if(condition==="origin") t.ctx.env["OPENPOUCH_RUN_API"]="https://example.invalid";
      t.fixture.read=async () => "hosted-legacy";
      Object.assign(t.adapter,{availability:async () => {
        t.events.push("ordinary");
        if(condition==="identity") t.fixture.current=[];
        if(condition==="expiry")original["expiresAt"]="2000-01-01T00:00:00Z";
        if(condition==="revision")original["revision"]="c".repeat(32);
        if(condition==="source")await writeFile(join(t.cwd,"server.js"),"console.log(1234)");
        if(condition==="name")original["app"]="another";
        if(condition==="key")t.ctx.env["OPENPOUCH_API_KEY"]="changed";
        return {ok:true,version:1,scope:"new",anonymous:true,build:"open",static:"open",supportsExactUpdate:true,
          dynamic:condition==="capacity"?"full":"open",isolatedNode:"open"};
      }});
      const result=await run(args,t.ctx);
      expect(result.exitCode).not.toBe(0);
      expect(t.events).not.toContain("update");
      if(["state","origin","legacy-owner"].includes(condition))expect(t.events).not.toContain("ordinary");
      else expect(t.events).toContain("ordinary");
      if(condition==="capacity")expect(JSON.parse(result.output).error.preflight).toEqual({
        lane:"dynamic",reason:"timeout",uploaded:false,
      });
    });
  it("detects edited source during the first owner read before checking capacity", async () => {
    const t = await setup();
    const before = t.adapter.listDeployments;
    t.adapter.listDeployments = async () => {
      const owned = await before();
      if (t.events.length === 1) await writeFile(join(t.cwd, "server.js"), "console.log('unreviewed')");
      return owned;
    };
    const out = await run(args, t.ctx);
    expect(JSON.parse(out.output)).toMatchObject({ ok: false, error: {
      preflight: { reason: "files-changed", uploaded: false },
    } });
    expect(t.events).toEqual(["owner"]);
  });
  it("rechecks the original owner after packaging and sends exactly one guarded upload", async () => {
    const t = await setup();
    const out = await run(args, t.ctx);
    expect(JSON.parse(out.output)).toMatchObject({ ok: true, url, updated: true, revision: "b".repeat(32) });
    expect(t.events).toEqual(["owner", "read", "owner", "update"]);
    expect(JSON.parse(await readFile(join(t.cwd,"deploy.evidence.json"),"utf8")).deployments[0].revision).toBe("b".repeat(32));
  });
  it("keeps a successful unnamed first update tied to its URL", async () => {
    const t = await setup();
    delete t.fixture.current[0]!["app"];
    expect((await run(args,t.ctx)).exitCode).toBe(0);
    expect(t.events).toEqual(["owner","read","owner","update"]);
  });
  it.each(["full","busy","disabled","unavailable","unsupported","foreign response","old-server","secret"])(
    "stops before uploading on %s", async state => {
      const t = await setup();
      if (state === "old-server") Reflect.deleteProperty(t.adapter,"updateAvailability");
      t.fixture.read = async () => {
        if (state === "secret") throw new Error("private response");
        return state === "foreign response" ? { dynamic:"open" } : state;
      };
      const out = await run(args, t.ctx);
      expect(out.exitCode).not.toBe(0);
      expect(JSON.parse(out.output).error.preflight).toEqual({lane:"dynamic", uploaded:false,
        reason: state === "full" || state === "busy" ? "timeout" :
          state === "disabled" || state === "unavailable" ? state : "unknown"});
      expect(out.output).not.toContain("private response");
      expect(t.events).toEqual(state === "old-server" ? ["owner"] : ["owner","read"]);
      await expect(lstat(join(t.cwd,"deploy.evidence.json"))).rejects.toMatchObject({code:"ENOENT"});
    });
  it.each(["account", "origin", "changed", "policy", "evidence", "unreadable", "during confirmation"])(
    "keeps local settings stable before and after the wait for %s", async condition => {
      const t = await setup();
      t.fixture.read = async () => {
        if (condition === "changed") await writeFile(join(t.cwd, "server.js"),"new");
        if (condition === "account") t.ctx.env["OPENPOUCH_API_KEY"]="other-fixture";
        if (condition === "origin") t.ctx.env["OPENPOUCH_RUN_API"]="https://example.invalid";
        if (condition === "policy") await writeFile(join(t.cwd, "deploy.policy.json"),"{}");
        if (condition === "evidence") await writeFile(join(t.cwd, "deploy.evidence.json"),"{}");
        if (condition === "unreadable") await unlink(join(t.cwd,"package.json"));
        return "open";
      };
      if (condition === "during confirmation") t.fixture.change = async () => writeFile(join(t.cwd,"file.js"),"");
      const out=await run(args,t.ctx);
      expect(out.exitCode).not.toBe(0);
      expect(JSON.parse(out.output).error.preflight).toMatchObject({ uploaded:false, reason:"files-changed" });
      expect(t.events).not.toContain("update");
    });
  it.each(["duplicate","missing","support","revoked","revision","different-kind","relinked","wrong-name","expired","other-id","same-name"])(
    "refuses to upload after a changed target %s", async change => {
      const t=await setup();
      t.fixture.change=async () => {
        const a=t.fixture.current[0]!;
        if(change==="missing") t.fixture.current.length=0;
        if(change==="duplicate") t.fixture.current.push({...a});
        if(change==="same-name") t.fixture.current.push({...a,id:"other",slug:"other",url:"https://other.invalid"});
        if(change==="support") a["supportsExactUpdate"]=false;
        if(change==="revoked") throw new Error("not authorized");
        if(change==="revision") a["revision"]="c".repeat(32);
        if(change==="relinked") a["url"]="https://changed.invalid";
        if(change==="wrong-name") a["app"]="name";
        if(change==="different-kind") a["kind"]="static";
        if(change==="expired") a["expiresAt"]="2020-01-01T00:00:00Z";
        if(change==="other-id") a["id"]="other";
      };
      const out=await run(args,t.ctx);
      expect(JSON.parse(out.output).error.preflight).toMatchObject({ uploaded:false, reason:"check-owner" });
      expect(t.events).toEqual(["owner","read","owner"]);
    });
  it("never repeats a lost update or treats it as a guaranteed preflight failure", async () => {
    const t = await setup();
    t.fixture.failed=true;
    const out=await run(args,t.ctx);
    expect(out.exitCode).not.toBe(0);
    expect(JSON.parse(out.output).error).not.toHaveProperty("preflight");
    expect(t.events).toEqual(["owner","read","owner","update"]);
  });
  it("cancels the owned read and keeps exactly zero uploads",async () => {
    const t=await setup(), c=new AbortController();
    t.fixture.read=async () => { c.abort(); return "open"; };
    const out=await instantCommand(t.ctx,".",{app,updateOnly:slug,ifRevision:revision,signal:c.signal,waitForCapacitySeconds:120});
    expect(out.json).toMatchObject({ error:{preflight:{reason:"cancelled",uploaded:false}} });
    expect(t.events).toEqual(["owner","read"]);
  });
  it.each([["--volume"],["--always-on"],["--var","X=1"],["--env-file","credentials"],["--app",app],["--wait-for-capacity","5"]].map(extra => ({extra})))(
    "rejects unsafe combinations before the private read %j",async ({extra})=>{
      const t=await setup();
      expect((await run([...args,...extra],t.ctx)).exitCode).not.toBe(0);
      expect(t.events).toEqual([]);
    });
});
