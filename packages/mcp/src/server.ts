import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  approveCommand,
  availabilityCommand,
  dataCommand,
  deleteCommand,
  deployCommand,
  initCommand,
  inspectCommand,
  instantCommand,
  isProviderApiError,
  listCommand,
  logsCommand,
  planCommand,
  rollbackCommand,
  targetEnvironment,
  verifyCommand,
  upgradeCommand,
  whoamiCommand,
  VERSION,
  EXIT,
  errorResult,
  type CliContext,
  type CommandResult,
} from "@openpouch/cli";

/**
 * openpouch MCP server — the same governed capabilities as the CLI, as
 * standard MCP tools over stdio. Works with ANY MCP client (harness
 * neutrality, SSOT D13).
 *
 * Deliberately absent: an approve tool. Approving production actions is
 * human-only (interactive terminal / hosted approval later) — an agent must
 * never be able to approve its own deploys, in no harness.
 */

// The two environments openpouch actually creates and governs: preview
// (autonomous) and production (approval-gated). We deliberately don't offer
// other names an agent could pick but nothing here produces (e.g. "staging") —
// R9.9, no tempting non-existent doors. The core model still permits manually
// authored env names for governed lanes; the MCP enum just doesn't advertise them.
const ENV_VALUES = ["preview", "production"] as const;

/**
 * Every command's JSON carries a top-level `summary` (PRD R3) — plain-language
 * text meant for a non-technical human. We surface it as a leading text block
 * (in addition to keeping it inside the JSON, so the CLI/MCP contract stays
 * identical, D13) so the agent sees the relay-ready text first and passes it on.
 */
function toolResult(cmd: CommandResult): {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
} {
  const summary = typeof cmd.json.summary === "string" ? cmd.json.summary : undefined;
  return {
    content: [
      ...(summary !== undefined ? [{ type: "text" as const, text: `Relay this to your human:\n${summary}` }] : []),
      { type: "text" as const, text: JSON.stringify(cmd.json, null, 2) },
    ],
    ...(cmd.exitCode === 0 ? {} : { isError: true }),
  };
}

/**
 * Run a command and shape it for MCP. A command may THROW a non-provider error
 * (e.g. `fetch failed` on a network drop) instead of returning a structured
 * result — the CLI catches that at its top level and still emits
 * `{ok:false, summary, error{category,message,fix}}`. Mirror that here so an MCP
 * client never gets a bare SDK error string: the CLI/MCP contract stays identical
 * (docs/MCP.md — "byte-identical to CLI --json"), just wrapped as a tool result.
 */
async function runTool(run: () => Promise<CommandResult>): Promise<ReturnType<typeof toolResult>> {
  try {
    return toolResult(await run());
  } catch (e) {
    // Keep a classified adapter error's category + targeted fix (network/auth/
    // quota/provider) — same contract as the CLI's top-level catch.
    if (isProviderApiError(e)) {
      return toolResult(errorResult(e.category === "auth" ? EXIT.AUTH : EXIT.PROVIDER, e.category, e.message, e.fix));
    }
    return toolResult(
      errorResult(
        EXIT.UNEXPECTED,
        "internal",
        (e as Error).message,
        "Check the original target and any completed action before retrying. Keep credentials and logs private.",
      ),
    );
  }
}

export interface ServerOptions {
  /** Base context; tool calls may override cwd per call. Test seam included. */
  baseCtx?: Partial<CliContext>;
}

export function createOpenpouchServer(options: ServerOptions = {}): McpServer {
  // Report the published package version (injected into the release bundle by
  // esbuild `define`, same source as `openpouch --version`). Dev/test builds
  // resolve to "0.0.0-dev". A hard-coded "0.0.0" would tell every MCP client the
  // wrong version for a 0.2.x release.
  const server = new McpServer({ name: "openpouch", version: VERSION });

  const makeCtx = (cwd?: string): CliContext => ({
    cwd: cwd ?? options.baseCtx?.cwd ?? process.cwd(),
    env: options.baseCtx?.env ?? (process.env as Record<string, string | undefined>),
    ...(options.baseCtx?.createAdapter !== undefined ? { createAdapter: options.baseCtx.createAdapter } : {}),
    ...(options.baseCtx?.probeUrl !== undefined ? { probeUrl: options.baseCtx.probeUrl } : {}),
  });

  // Hint to harnesses that a tool only reads — lets a client auto-approve it
  // without a write-permission prompt (R9 agent-legibility). Only the genuinely
  // side-effect-free tools carry it; init/deploy/rollback/delete are writes.
  const readOnly = { readOnlyHint: true } as const;

  const cwdField = {
    cwd: z.string().optional().describe("Project directory containing deploy.manifest.json (default: server cwd)"),
  };
  // A raw shape strips unknown keys in the SDK. Reject a conflicting
  // environment before reaching the adapter or an approval request.
  const projectInput = z.object(cwdField).strict();
  const envField = {
    environment: z
      .enum(ENV_VALUES)
      .optional()
      .describe(
        "Select the confirmed target explicitly. If omitted, production wins whenever mapped, even after a preview. Otherwise the CLI default applies, including preview for a single instant deployment.",
      ),
  };

  server.registerTool(
    "openpouch_init",
    {
      description:
        "Initialize a project for openpouch: detects framework/build/env vars, writes deploy.manifest.json + deploy.policy.json (default policy: previews autonomous, production requires human approval), auto-matches an existing provider service by name. Idempotent. Only enable agents with permission to edit this project’s AGENTS.md.",
      inputSchema: { ...cwdField, force: z.boolean().optional().describe("Overwrite existing manifest/policy"),
        agents: z.boolean().optional().describe("Opt in to a marked project-local AGENTS.md section. Default false.") },
    },
    async ({ cwd, force, agents }) => runTool(() => initCommand(makeCtx(cwd), { force: force === true, agents: agents === true })),
  );

  server.registerTool(
    "openpouch_inspect",
    {
      description:
        "Requires read access to all mapped services. Answer: what is deployed, where, on which commit, which required env vars are missing (names only — never values), and what drift exists between manifest and provider. Env vars passed at deploy time (--var/--env-file) appear as `deployProvided` (names from local evidence — the instant lane never exposes them via the API). Read-only. The result carries a plain-language `summary` you can relay directly to a non-technical human.",
      inputSchema: projectInput,
      annotations: readOnly,
    },
    async ({ cwd }) => runTool(() => inspectCommand(makeCtx(cwd))),
  );

  server.registerTool(
    "openpouch_plan",
    {
      description:
        "Requires read access to all mapped services. Per environment: the policy decision (allowed / requires-approval / denied), blockers, readiness, and concrete next steps including the human-approval path. Reports all mappings. No staging deployment command. Never substitute production.",
      inputSchema: projectInput,
      annotations: readOnly,
    },
    async ({ cwd }) => runTool(() => planCommand(makeCtx(cwd))),
  );

  const name = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/);
  const instantInput = z.object({
    ...cwdField,
    dir: z.string().optional().describe("Subfolder to deploy (e.g. `dist` for a built frontend) — default: the project folder itself (source trees build server-side)"),
    envFile: z.string().optional().describe("Protected local dotenv file path. Use this for secrets, outside the project; values stay out of tool arguments."),
    env: z
      .record(z.string(), z.string())
      .optional()
      .describe("Env vars for the deployed app as NAME→value. Use this only for nonsecret configuration: tool arguments enter model context. Pass secrets through envFile. PORT/HOME are reserved."),
    healthPath: z
      .string()
      .startsWith("/", "must be an origin-relative path like /api/health")
      .optional()
      .describe("Extra health check: after `/` answers, GET <path> must return 200 too (e.g. /api/health); recorded in the manifest so verify re-checks it"),
    redactSecrets: z
      .boolean()
      .optional()
      .describe("Compatibility option; claim links are always omitted, even if false. .openpouch/claim.json points to a protected file outside the project."),
    volume: z
      .boolean()
      .optional()
      .describe("Paid tiers: mount the account's persistent /data volume (keyed to account+project — survives redeploys). Dynamic apps only; denied with an honest fix on free tiers."),
    alwaysOn: z
      .boolean()
      .optional()
      .describe("Set true to require an idle exemption on an eligible Node app. Omit to use server behavior. A named deploy or update rejects false. Omission on an older host can lose a reservation by name. Use the reviewed exact update. An ended plan can allow sleep."),
  }).strict();
  const runInstant = ({ cwd, dir, app, envFile, env, healthPath, redactSecrets, volume, alwaysOn, slug, ifRevision, waitForCapacitySeconds }:
    z.infer<typeof instantInput> & { app?: string; slug?: string; ifRevision?: string; waitForCapacitySeconds?: number },
    extra: { signal: AbortSignal }) =>
    runTool(async () => {
      if (alwaysOn === false && app !== undefined) {
        return errorResult(EXIT.USAGE, "usage", "alwaysOn: false is ambiguous for a named app",
          "No upload. Check the original account and link. Set true to require idle protection. Omit only after reviewing the intended behavior. Never use false to release a reservation.");
      }
      return instantCommand(makeCtx(cwd), dir, {
        signal: extra.signal,
        ...(waitForCapacitySeconds !== undefined ? { waitForCapacitySeconds } : {}),
        ...(envFile !== undefined ? { envFile } : {}),
        ...(env !== undefined ? { vars: Object.entries(env).map(([k, v]) => `${k}=${v}`) } : {}),
        redactSecrets: redactSecrets !== false,
        ...(healthPath !== undefined ? { healthPath } : {}),
        ...(volume === true ? { volume: true } : {}),
        ...(alwaysOn === true ? { alwaysOn: true } : {}),
        ...(app !== undefined ? { app } : {}),
        ...(slug !== undefined ? { updateOnly: slug } : {}),
        ...(ifRevision !== undefined ? { ifRevision } : {}),
      });
    });

  // A separate tool prevents an older server from dropping an unfamiliar field
  // on a normal deploy. Keep both inputs strict to catch a misrouted update.
  server.registerTool(
    "openpouch_deploy",
    {
      description:
        "Publish a public preview of a reviewed folder with permission. For advice use openpouch_availability. Before a new upload this tool also checks capacity. If error.preflight.uploaded is false, no archive went to the host. Anonymous access depends on the host. This tool can create a new URL or replace an existing named app. Use openpouch_list and openpouch_update to preserve an existing link. Never replace a game with active or unknown matches. Check url, healthStatus and the actual feature before sharing. Keep keys, private claim material, runtime values and logs out of chat. The local .openpouch/claim.json pointer is private. Prefer envFile over inline values.",
      annotations: { destructiveHint: true, readOnlyHint: false },
      inputSchema: instantInput.extend({
        waitForCapacitySeconds: z.number().int().min(1).max(2700).optional().describe("Only for a new anonymous hosted Node preview with no local history, account, environment or persistence. Checks before a single upload. Above 900 seconds, confirm ordinary capacity twice. Use a tool timeout covering the authorized wait plus deployment and verification. Never repeat an uncertain upload."),
        app: name.optional().describe("Account-owned name. A fresh folder can create a link. If a previous preview conflicts or has no name, stop. Review it with openpouch_list and use openpouch_update only for an authorized same-link change."),
      }),
    },
    runInstant,
  );

  server.registerTool(
    "openpouch_update",
    {
      description: "Update one owned URL. Match project, latest preview and URL to openpouch_list. Stop on conflicts and keep history. Without a local revision, review live source with the owner and pass ifRevision. Never substitute a newer ID. Name unnamed links uniquely. Back up files. Sessions can disconnect. For multiplayer games, check live rooms. Stop if matches are active or unknown. Proceed only with new joins blocked after the game confirms zero live matches. Capacity cannot tell you this. Eligible hosted Node updates check capacity once by default. Wait only with permission. Never replay an uncertain upload or fall back to openpouch_deploy.",
      annotations: { destructiveHint: true, readOnlyHint: false },
      inputSchema: instantInput.extend({
        app: name.describe("Current app name or an unused name for an unnamed link."),
        slug: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/).describe("Exact owned deployment slug from openpouch_list, without a domain or URL."),
        ifRevision: z.string().regex(/^[a-f0-9]{32}$/).optional().describe("Reviewed code revision from openpouch_list. Required without a local base. Cannot override a mismatch."),
        waitForCapacitySeconds: z.number().int().min(1).max(900).optional().describe("Only for an authorized, exact owned Node update with unchanged settings. Check that target before one upload. Recheck the account and revision. Never repeat an uncertain upload."),
        volume: z.boolean().optional().describe("May only confirm an existing mount. Cannot attach new storage."),
      }),
    },
    runInstant,
  );

  server.registerTool(
    "openpouch_deploy_preview",
    {
      description:
        "Deploy the preview environment only through the governed pipeline (policy check → deploy → poll → smoke → evidence). Default policy allows previews autonomously. For the zero-config instant preview (no manifest/provider key) use openpouch_deploy instead. On success the live URL is returned at top-level `url`, plus a plain-language `summary` to relay to your human.",
      inputSchema: projectInput,
    },
    async ({ cwd }) => runTool(() => deployCommand(makeCtx(cwd), "preview")),
  );

  server.registerTool(
    "openpouch_deploy_production",
    {
      description:
        "Deploy production only. No staging or preview override. If policy requires approval, this returns approvalRequest{id} with isError — ask your HUMAN to run `openpouch approve <id>` in their own terminal, then call this tool again. Agents cannot approve; there is intentionally no approve tool. Every result carries a plain-language `summary` to relay to your human; on a live deploy the URL is at top-level `url`.",
      inputSchema: projectInput,
    },
    async ({ cwd }) => runTool(() => deployCommand(makeCtx(cwd), "production")),
  );

  server.registerTool(
    "openpouch_verify",
    {
      description:
        "Select the intended environment. Production is the default when configured. Check the manifest URL and append results only to an unchanged matching deployment. Use healthPath for a read-only API route alongside the home page. A pass means the expected HTTP statuses matched. User actions are untested. On unexpected HTTP 502 keep the same URL. With permission, pause and verify the same read-only checks once. Stop on repeated failure. Do not replay actions, upload, roll back or share based on a 502. Relay the summary.",
      inputSchema: z.object({
        ...cwdField,
        ...envField,
        healthPath: z
          .string()
          .startsWith("/", "must be an origin-relative path like /api/health")
          .optional()
          .describe("Extra path that must ALSO return 200 (e.g. /api/health) — checked in addition to /"),
      }).strict(),
    },
    async ({ cwd, environment, healthPath }) => {
      const ctx = makeCtx(cwd);
      return runTool(async () => verifyCommand(ctx, await targetEnvironment(ctx.cwd, environment), healthPath));
    },
  );

  server.registerTool(
    "openpouch_logs",
    {
      description:
        "Structured runtime logs ({timestamp, message}) of the mapped service. Select the intended environment explicitly. Read-only. Inspect privately for evidence of a specific install, build or app problem. HTTP 502 can also originate outside the app. Follow the bounded verification advice from openpouch_verify. Only change code or retry a deployment with a confirmed reason and authorization.",
      inputSchema: z.object({
        ...cwdField,
        ...envField,
        limit: z.number().int().positive().max(500).optional().describe("Max log lines (default 50)"),
      }).strict(),
      annotations: readOnly,
    },
    async ({ cwd, environment, limit }) => {
      const ctx = makeCtx(cwd);
      return runTool(async () => logsCommand(ctx, await targetEnvironment(ctx.cwd, environment), limit ?? 50));
    },
  );

  server.registerTool(
    "openpouch_rollback",
    {
      description:
        "Redeploy the recorded rollback anchor commit. Confirm the environment and repeat that exact target after human approval. Hosted previews have no Git rollback.",
      inputSchema: z.object({ ...cwdField, ...envField }).strict(),
    },
    async ({ cwd, environment }) => {
      const ctx = makeCtx(cwd);
      return runTool(async () => rollbackCommand(ctx, await targetEnvironment(ctx.cwd, environment)));
    },
  );

  server.registerTool(
    "openpouch_whoami",
    {
      description:
        "Privately check the configured account, plan and usage. With authenticated: false no account was checked. For an existing link, stop and have the owner confirm access locally before using openpouch_list. Never request keys or send private account details in chat. Read-only.",
      inputSchema: {},
      annotations: readOnly,
    },
    async () => runTool(() => whoamiCommand(makeCtx())),
  );

  server.registerTool(
    "openpouch_upgrade",
    {
      description:
        "Request a paid-plan checkout link only on the owner's explicit request for that plan. A link does not confirm capacity, payment or activation. Keep it private. The owner handles payment in the browser. Confirm activation via openpouch_whoami. If paused or unconfirmed, stop. Do not retry or start a checkout to bypass a quota.",
      inputSchema: { plan: z.string().describe("Exact paid plan explicitly chosen by the owner") },
      annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ plan }) => runTool(() => upgradeCommand(makeCtx(), plan)),
  );

  server.registerTool(
    "openpouch_availability",
    {
      description: "Check new preview capacity before uploading. No project, key or upload. Only open indicates possible room. When dynamic is full, isolatedNode=open can still allow a new anonymous self-contained Node preview via the same deploy. No secrets, dependencies or outbound access. For the same URL, check the exact owned record with openpouch_list even if new capacity is full.",
      inputSchema: z.object({}).strict(),
      annotations: readOnly,
    },
    async () => runTool(() => availabilityCommand(makeCtx())),
  );

  server.registerTool(
    "openpouch_list",
    {
      description:
        "Read live apps on the signed-in account. With authenticated: false no account was checked. If the link is missing, stop and confirm the owning account privately. Never replace an existing link with a fresh deployment. Match the exact URL, current name, revision and supportsExactUpdate before a change.",
      inputSchema: {},
      annotations: readOnly,
    },
    async () => runTool(() => listCommand(makeCtx())),
  );

  server.registerTool(
    "openpouch_delete",
    {
      description:
        "Remove a specific account-owned app. This ends its public URL and may affect data or availability. Requires explicit permission to delete this exact slug. Verify the owner and URL with openpouch_list, check backups and stop if uncertain. Never remove an app to retry a deploy.",
      annotations: { destructiveHint: true, readOnlyHint: false },
      inputSchema: {
        slug: z.string().describe("The app name (slug / subdomain) to delete — exactly as shown by openpouch_list"),
      },
    },
    async ({ slug }) => runTool(() => deleteCommand(makeCtx(), slug)),
  );

  server.registerTool(
    "openpouch_data_push",
    {
      description:
        "Replace all files in a named app's persistent /data with an offline directory, including dotfiles. Get explicit permission from the owner for the exact target and interruption. Updated servers stop shared writers and check restarts. Confirm recovery with an isolated copy first. Each push replaces the previous contents. Never split the upload. Check the 25 MiB compressed limit, archive overhead and account usage. A failed rollback requires operator recovery. Use an account key. File contents stay out of tool results.",
      annotations: { destructiveHint: true, readOnlyHint: false },
      inputSchema: {
        app: z.string().describe("The named app (created with deploy --app <name> --volume)"),
        dir: z.string().describe("Local directory whose contents REPLACE the app's /data"),
      },
    },
    async ({ app, dir }) => runTool(() => dataCommand(makeCtx(), "push", app, dir)),
  );

  server.registerTool(
    "openpouch_data_pull",
    {
      description:
        "Download a named app's /data to a new private .tgz file outside the working folder. Get owner permission for a cold snapshot. Updated servers stop shared writers temporarily. Requires an account key. Returns a local path and compressed bytes. Restore is unverified even for small downloads. Keep the original and test an isolated copy before any replacement. Push takes a directory, with a 25 MiB compressed upload limit and separate server limits.",
      inputSchema: {
        app: z.string().describe("The named app whose /data to back up"),
        dest: z.string().optional().describe("New local file outside all upload folders (default: ~/.openpouch/backups/<app>-data.tgz)"),
      },
      // No readOnlyHint: it WRITES the backup archive to the local filesystem.
    },
    async ({ app, dest }) => runTool(() => dataCommand(makeCtx(), "pull", app, dest)),
  );

  server.registerTool(
    "openpouch_data_ls",
    {
      description:
        "List names, sizes and timestamps in a named app's persistent /data volume. Get permission for a cold inventory. Updated servers briefly stop all shared writers, affecting availability. Requires the owner's account key. File contents stay out of the result.",
      inputSchema: { app: z.string().describe("The named app whose /data to list") },
      // No readOnlyHint: taking a cold inventory stops/resumes runtime writers.
    },
    async ({ app }) => runTool(() => dataCommand(makeCtx(), "ls", app)),
  );

  server.registerTool(
    "openpouch_list_approvals",
    {
      description:
        "List pending approval requests (read-only). Approving itself is human-only via `openpouch approve <id>` in an interactive terminal — by design not available to agents.",
      inputSchema: cwdField,
      annotations: readOnly,
    },
    async ({ cwd }) => runTool(() => approveCommand(makeCtx(cwd), undefined)),
  );

  return server;
}

/** Only the build-time package version may select a release archive. */
export function installationHelp(version: string): string[] {
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    return ["Use the reviewed local build over stdio. See docs/MCP.md for local registration."];
  }
  const base = `https://github.com/openpouch/openpouch/releases/download/v${version}/`;
  return [
    "After reviewing the release and getting permission to install, register this stdio server.",
    `  claude mcp add openpouch -- npx --yes --package=${base}openpouch-mcp-${version}.tgz openpouch-mcp`,
    "For the matching CLI, check its help first.",
    `  npx --yes --package=${base}openpouch-${version}.tgz openpouch --help`,
    "If the download fails, stop. A package name alone can select an older version.",
  ];
}

/**
 * `--version`/`--help` answers for the bin entrypoints. Without flags the
 * binary speaks MCP over stdio and is deliberately silent until a client
 * connects — but an agent probing `openpouch-mcp --version` used to get
 * silent exit 0, which reads as broken (OpenClaw 2026-07-06). Returns
 * undefined when the process should start the actual server.
 */
export function mcpCliResponse(argv: readonly string[]): string | undefined {
  if (argv.includes("--version") || argv.includes("-v")) {
    return `@openpouch/mcp ${VERSION}`;
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    return [
      `@openpouch/mcp ${VERSION} — openpouch 🦘 MCP server (stdio).`,
      ``,
      "Run without flags to speak the Model Context Protocol over stdin and stdout.",
      ...installationHelp(VERSION),
      "19 tools include openpouch_availability, openpouch_deploy, openpouch_update and openpouch_verify.",
      "Production approval is human-only. No MCP tool can grant it.",
      "Check tools/list before use. https://openpouch.dev/docs/MCP.md",
    ].join("\n");
  }
  return undefined;
}

export async function startStdioServer(): Promise<void> {
  const cliAnswer = mcpCliResponse(process.argv.slice(2));
  if (cliAnswer !== undefined) {
    process.stdout.write(cliAnswer + "\n");
    return;
  }
  const server = createOpenpouchServer();
  await server.connect(new StdioServerTransport());
}
