import { mkdir, mkdtemp, readFile, stat, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ProviderAdapter } from "@openpouch/core";
import { RunApiError } from "@openpouch/adapter-run";
import { describe, expect, it } from "vitest";
import { activateCommand } from "../src/commands/activate.js";
import { signupCommand } from "../src/commands/signup.js";
import { whoamiCommand } from "../src/commands/whoami.js";
import { listCommand } from "../src/commands/list.js";
import { resolveProviderApiKey, type CliContext } from "../src/shared.js";

const ISSUED_KEY = "op_live_deadbeefdeadbeef_theSecretPart";

function fakeRun(extra: Record<string, unknown> = {}) {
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
    getDeploy: async (_s, id) => ({ id, status: "live" as const, createdAt: "t" }),
  };
  return {
    ...base,
    whoami: async () => ({
      account: { id: "acct_1", status: "active", tier: "pro", identities: [{ kind: "email", value: "joey@example.com" }], createdAt: "t" },
      tier: { name: "pro", deploysPerHour: 120, deploysPerDay: 1000, maxLiveDeployments: 500, maxBytes: 1, maxDynamic: 100 },
      usage: { liveDeployments: 3, dynamicDeployments: 1, deploysLastHour: 2, deploysLastDay: 5 },
    }),
    signupEmail: async (_email: string) => ({ accountId: "acct_new", message: "check your email" }),
    verifyEmail: async (account: string, _token: string) => ({ key: ISSUED_KEY, account: { id: account, status: "active", tier: "free", identities: [], createdAt: "t" } }),
    githubStartUrl: () => "https://openpouch.sh/api/auth/github/start",
    ...extra,
  };
}

async function emptyHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "openpouch-home-"));
}

describe("account handoff", () => {
  for (const [command, read] of [["list", listCommand], ["whoami", whoamiCommand]] as const) {
    it.each(["missing", "empty"])("%s access makes no ownership claim in " + command, async state => {
      const home = await emptyHome();
      const f = join(home, "profile");
      if (state === "empty") await writeFile(f, "\n", { mode: 0o600 });
      const reply = await read({
        cwd: home, env: { OPENPOUCH_HOME: home, OPENPOUCH_KEY_FILE: f },
        createAdapter: () => { throw new Error("No provider read expected"); },
      });
      expect(reply.exitCode).toBe(0);
      expect(reply.json.authenticated).toBe(false);
      if (command === "list") expect(reply.json).toMatchObject({ count: 0, deployments: [] });
      for (const output of [String(reply.json.summary), reply.human.join(" ")]) {
        expect(output).toMatch(/no account was checked/i);
        expect(output).toMatch(/stop.*owning account/i);
        expect(output).toMatch(/existing link/i);
        expect(output).toMatch(/only for a new account.*openpouch signup/i);
        expect(output.toLowerCase().indexOf("owning account")).toBeLessThan(output.indexOf("openpouch signup"));
        expect(output).not.toMatch(/--recover|you don't have|no apps|send.+key/i);
      }
    });

    it("does not relay signup or access-change instructions on " + command + " denial", async () => {
      const denied = async () => { throw new RunApiError(401, "unverified profile", "create one via /api/accounts"); };
      const reply = await read({
        cwd: ".", env: { OPENPOUCH_API_KEY: "fixture" },
        createAdapter: () => fakeRun({ whoami: denied, listDeployments: denied }),
      });
      expect(reply.exitCode).toBe(4);
      expect(reply.json.error).toMatchObject({ category: "auth" });
      expect(reply.json.error).not.toHaveProperty("suggestedCommand");
      for (const output of [JSON.stringify(reply.json), reply.human.join(" ")]) {
        expect(output).toMatch(/stop.*owning account/i);
        expect(output).toMatch(/locally|privately/i);
        expect(output).not.toMatch(/unverified profile|\/api\/accounts|signup|bearer|--recover/i);
      }
    });

    it("retains a service failure for " + command, async () => {
      const down = async () => { throw new RunApiError(503, "not available", "Check service status."); };
      const reply = await read({
        cwd: ".", env: { OPENPOUCH_API_KEY: "fixture" },
        createAdapter: () => fakeRun({ whoami: down, listDeployments: down }),
      });
      expect(reply.exitCode).toBe(5);
      expect(reply.json.error).toMatchObject({ category: "provider", fix: "Check service status." });
      expect(reply.json).not.toHaveProperty("authenticated");
    });
  }
});

describe("openpouch whoami", () => {
  it("reports anonymous when no key is configured", async () => {
    const ctx: CliContext = { cwd: ".", env: { OPENPOUCH_HOME: await emptyHome() }, createAdapter: () => fakeRun() };
    const result = await whoamiCommand(ctx);
    expect(result.exitCode).toBe(0);
    expect(result.json.authenticated).toBe(false);
    expect(typeof result.json.summary).toBe("string");
    expect((result.json.summary as string).toLowerCase()).toContain("account");
  });

  it("threads the API key to the adapter and reports tier + usage", async () => {
    let seenKey: string | undefined;
    const ctx: CliContext = {
      cwd: ".",
      env: { OPENPOUCH_HOME: await emptyHome(), OPENPOUCH_API_KEY: "op_live_abcdef0123456789_sek" },
      createAdapter: (_provider, apiKey) => {
        seenKey = apiKey;
        return fakeRun();
      },
    };
    const result = await whoamiCommand(ctx);
    expect(result.exitCode).toBe(0);
    expect(result.json.authenticated).toBe(true);
    expect(seenKey).toBe("op_live_abcdef0123456789_sek");
    expect((result.json.tier as { name: string }).name).toBe("pro");
    expect((result.json.usage as { liveDeployments: number }).liveDeployments).toBe(3);
    const details = result.human.join("\n");
    expect(details).toContain("1 dynamic");
    expect(details).not.toContain("1 running");
    expect(details).toContain("openpouch list");
  });
});

describe("openpouch signup", () => {
  it("starts an email signup", async () => {
    const ctx: CliContext = { cwd: ".", env: {}, createAdapter: () => fakeRun() };
    const result = await signupCommand(ctx, { email: "joey@example.com" });
    expect(result.exitCode).toBe(0);
    expect(result.json.method).toBe("email");
    expect(result.json.accountId).toBe("acct_new");
    expect(result.json.summary as string).toContain("joey@example.com");
  });

  it("prints the GitHub authorize URL for --github", async () => {
    const ctx: CliContext = { cwd: ".", env: {}, createAdapter: () => fakeRun() };
    const result = await signupCommand(ctx, { github: true });
    expect(result.exitCode).toBe(0);
    expect(result.json.method).toBe("github");
    expect(result.json.startUrl).toContain("/api/auth/github/start");
  });

  it("errors with usage when no method is given", async () => {
    const ctx: CliContext = { cwd: ".", env: {}, createAdapter: () => fakeRun() };
    const result = await signupCommand(ctx, {});
    expect(result.exitCode).toBe(2);
  });

  it("gives an actionable message when the email is already registered — 409, not 'deployment expired' (cross-harness 2026-07-01, Befund K)", async () => {
    const ctx: CliContext = {
      cwd: ".",
      env: {},
      createAdapter: () =>
        fakeRun({
          signupEmail: async () => {
            throw new RunApiError(409, "exists");
          },
        }),
    };
    const result = await signupCommand(ctx, { email: "taken@example.com" });
    expect(result.exitCode).toBe(2); // usage conflict — NOT a provider outage (5)
    const err = result.json.error as { message: string; fix: string };
    expect(err.message).toContain("already exists");
    expect(err.fix).toContain("openpouch whoami");
    // the misleading deployment-expiry wording must be gone entirely
    const out = JSON.stringify(result.json);
    expect(out).not.toContain("deployment may have expired");
    expect(out).not.toContain("72h");
  });
});

describe("openpouch activate", () => {
  it.each(["saved", "capacity", "unavailable"] as const)("separates key capture from preview status (%s)", async (outcome) => {
    const home = await emptyHome();
    const response = outcome === "saved" ? { boundDeployment: "studio-123" } : { previewNotSaved: outcome };
    const adapter = fakeRun({ verifyEmail: async (account: string) => ({
      ...response, key: ISSUED_KEY, account: { id: account, status: "active", tier: "free", identities: [], createdAt: "t" },
    }) });
    const result = await activateCommand({ cwd: ".", env: { OPENPOUCH_HOME: home }, createAdapter: () => adapter },
      { account: "acct_new", token: "local" });
    expect(result.exitCode).toBe(0);
    expect(result.json.saved).toBe(true);
    expect(result.json.boundDeployment).toBe(outcome === "saved" ? "studio-123" : undefined);
    expect(result.json.previewNotSaved).toBe(outcome === "saved" ? undefined : outcome);
    for (const text of [String(result.json.summary), result.human.join(" ")]) {
      expect(text.includes(ISSUED_KEY)).toBe(false);
      expect(text).toContain(outcome === "saved" ? "openpouch list" : outcome === "capacity" ? "available app slots" : "original link");
    }
  });

  it("activates, saves the key to a 0600 file, and keeps the secret out of the JSON", async () => {
    const home = await emptyHome();
    const ctx: CliContext = { cwd: ".", env: { OPENPOUCH_HOME: home }, createAdapter: () => fakeRun() };
    const result = await activateCommand(ctx, { account: "acct_new", token: "tok" });
    expect(result.exitCode).toBe(0);
    expect(result.json.saved).toBe(true);
    expect(result.json.keyPrefix).toBe("op_live_deadbeefdeadbeef");
    // R7/global rule 7: the raw secret is NOT in the structured output on success.
    expect(JSON.stringify(result.json)).not.toContain("theSecretPart");

    const keyPath = join(home, ".openpouch", "openpouch-run.key");
    expect((await readFile(keyPath, "utf8")).trim()).toBe(ISSUED_KEY);
    const mode = (await stat(keyPath)).mode;
    expect(mode & 0o077).toBe(0); // owner-only — no group/other access
  });

  it("errors with usage when account/token are missing", async () => {
    const ctx: CliContext = { cwd: ".", env: {}, createAdapter: () => fakeRun() };
    const result = await activateCommand(ctx, { account: "acct_new" });
    expect(result.exitCode).toBe(2);
  });

  // ── data-loss guard (2026-06-21 incident: activate clobbered an SSH key) ──────

  it("refuses to overwrite a private key sitting at the key path (no data loss)", async () => {
    const home = await emptyHome();
    const keyPath = join(home, ".openpouch", "openpouch-run.key");
    await mkdir(dirname(keyPath), { recursive: true });
    // Obvious fake — a PKCS#8 header (no algo tag) still triggers the activate
    // private-key sniff (`looksLikePrivateKey`), but it never matches a real-secret
    // scanner that looks for RSA/OPENSSH/EC/PGP keys (keeps the D19 pre-public scan clean).
    const PEM =
      "-----BEGIN PRIVATE KEY-----\nFAKE-TEST-KEY-not-a-real-secret\n-----END PRIVATE KEY-----\n";
    await writeFile(keyPath, PEM, { mode: 0o600 });

    const ctx: CliContext = { cwd: ".", env: { OPENPOUCH_HOME: home }, createAdapter: () => fakeRun() };
    const result = await activateCommand(ctx, { account: "acct_new", token: "tok" });

    expect(await readFile(keyPath, "utf8")).toBe(PEM); // foreign file untouched
    expect(result.exitCode).toBe(3);
    expect(String((result.json.error as { message: string }).message)).toContain("private key");
    expect(JSON.stringify(result.json)).not.toContain(ISSUED_KEY);
    expect(result.human.join("\n")).not.toContain(ISSUED_KEY);
  });

  it("refuses to overwrite any non-openpouch file at the key path", async () => {
    const home = await emptyHome();
    const keyPath = join(home, ".openpouch", "openpouch-run.key");
    await mkdir(dirname(keyPath), { recursive: true });
    const FOREIGN = "some-important-credential-value";
    await writeFile(keyPath, FOREIGN, { mode: 0o600 });

    const ctx: CliContext = { cwd: ".", env: { OPENPOUCH_HOME: home }, createAdapter: () => fakeRun() };
    const result = await activateCommand(ctx, { account: "acct_new", token: "tok" });

    expect(await readFile(keyPath, "utf8")).toBe(FOREIGN); // untouched
    expect(result.exitCode).toBe(3);
    expect(JSON.stringify(result.json)).not.toContain(ISSUED_KEY);
  });

  it("replaces an existing openpouch key and backs the old one up to .bak (0600)", async () => {
    const home = await emptyHome();
    const keyPath = join(home, ".openpouch", "openpouch-run.key");
    await mkdir(dirname(keyPath), { recursive: true });
    const OLD = "op_live_0123456789abcdef_oldSecretValue\n";
    await writeFile(keyPath, OLD, { mode: 0o600 });

    const ctx: CliContext = { cwd: ".", env: { OPENPOUCH_HOME: home }, createAdapter: () => fakeRun() };
    const result = await activateCommand(ctx, { account: "acct_new", token: "tok" });

    expect(result.json.saved).toBe(true);
    expect((await readFile(keyPath, "utf8")).trim()).toBe(ISSUED_KEY);
    expect(await readFile(`${keyPath}.bak`, "utf8")).toBe(OLD); // prior key recoverable
    expect((await stat(`${keyPath}.bak`)).mode & 0o077).toBe(0); // 0600
  });

  it("honours OPENPOUCH_KEY_FILE for both writing (activate) and reading (resolve)", async () => {
    const home = await emptyHome();
    const custom = join(home, "nested", "creds", "my-openpouch-key");
    const env = { OPENPOUCH_HOME: home, OPENPOUCH_KEY_FILE: custom };
    const ctx: CliContext = { cwd: ".", env, createAdapter: () => fakeRun() };

    const result = await activateCommand(ctx, { account: "acct_new", token: "tok" });
    expect(result.json.saved).toBe(true);
    expect(result.json.keyPath).toBe(custom);
    expect((await readFile(custom, "utf8")).trim()).toBe(ISSUED_KEY);

    // the reader resolves from the same override → deploys find the key again
    expect(await resolveProviderApiKey(env, "openpouch-run")).toBe(ISSUED_KEY);
  });

  it("honours --key-file for the write path", async () => {
    const home = await emptyHome();
    const custom = join(home, "flag-located.key");
    const ctx: CliContext = { cwd: ".", env: { OPENPOUCH_HOME: home }, createAdapter: () => fakeRun() };

    const result = await activateCommand(ctx, { account: "acct_new", token: "tok", keyFile: custom });
    expect(result.json.saved).toBe(true);
    expect(result.json.keyPath).toBe(custom);
    expect((await readFile(custom, "utf8")).trim()).toBe(ISSUED_KEY);
  });
});

describe("activation file boundaries", () => {
  it.each(["foreign", "symlink"])("rejects a %s target before calling the verification API", async (kind) => {
    const home = await emptyHome();
    const path = join(home, "key");
    if (kind === "foreign") await writeFile(path, "preserve this document");
    else await symlink(join(home, "missing"), path);
    let calls = 0;
    const adapter = fakeRun();
    const original = adapter.verifyEmail;
    adapter.verifyEmail = async (...args) => { calls++; return original(...args); };
    const result = await activateCommand({ cwd: home, env: {}, createAdapter: () => adapter }, { account: "acct_new", token: "unused", keyFile: path });
    expect(result.exitCode).toBe(3);
    expect(calls).toBe(0);
    expect(JSON.stringify(result)).not.toContain(ISSUED_KEY);
  });

  it("replaces an empty 0644 file with a 0600 file", async () => {
    const home = await emptyHome();
    const path = join(home, "key");
    await writeFile(path, "", { mode: 0o644 });
    const result = await activateCommand({ cwd: home, env: {}, createAdapter: () => fakeRun() }, { account: "acct_new", token: "t", keyFile: path });
    expect(result.json.saved).toBe(true);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(result.json.configured).toBe(false); // --key-file is not a persistent config change
    expect(result.json.nextStep).toBeDefined();
  });

  it("retains a late-conflict key privately without replacing the changed target or echoing it", async () => {
    const home = await emptyHome();
    const path = join(home, "key");
    const adapter = fakeRun();
    const original = adapter.verifyEmail;
    adapter.verifyEmail = async (...args) => { await writeFile(path, "another process owns this file"); return original(...args); };
    const result = await activateCommand({ cwd: home, env: {}, createAdapter: () => adapter }, { account: "acct_new", token: "t", keyFile: path });
    expect(result.json.saved).toBe(true);
    expect(result.json.targetUpdated).toBe(false);
    expect(await readFile(path, "utf8")).toBe("another process owns this file");
    const fallback = result.json.keyPath as string;
    expect(fallback).not.toBe(path);
    expect((await readFile(fallback, "utf8")).trim()).toBe(ISSUED_KEY);
    expect((await stat(fallback)).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(fallback))).mode & 0o777).toBe(0o700);
    expect(JSON.stringify(result)).not.toContain(ISSUED_KEY);
  });

  it("never overwrites a foreign backup file", async () => {
    const home = await emptyHome();
    const path = join(home, "key");
    const old = "op_live_0123456789abcdef_oldSyntheticValue";
    await writeFile(path, old);
    await writeFile(`${path}.bak`, "foreign backup");
    const result = await activateCommand({ cwd: home, env: {}, createAdapter: () => fakeRun() }, { account: "acct_new", token: "t", keyFile: path });
    expect(await readFile(`${path}.bak`, "utf8")).toBe("foreign backup");
    const backup = result.json.backupPath as string;
    expect(backup).not.toBe(`${path}.bak`);
    expect(await readFile(backup, "utf8")).toBe(old);
    expect((await stat(backup)).mode & 0o777).toBe(0o600);
  });

  it("requests recovery without issuing or exposing a key", async () => {
    let sent = "";
    const result = await signupCommand({ cwd: ".", env: {}, createAdapter: () => fakeRun({ recoverEmail: async (email: string) => { sent = email; return { message: "Check your inbox" }; } }) }, { email: "recover@example.invalid", recover: true });
    expect(result.exitCode).toBe(0);
    expect(sent).toBe("recover@example.invalid");
    expect(result.json.method).toBe("email-recovery");
    expect(JSON.stringify(result)).not.toContain(ISSUED_KEY);
  });
});
