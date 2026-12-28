import { parseArgs } from "node:util";
import { environmentNameSchema, type EnvironmentName } from "@openpouch/core";
import { activateCommand } from "./commands/activate.js";
import { approveCommand } from "./commands/approve.js";
import { deleteCommand } from "./commands/delete.js";
import { deployCommand } from "./commands/deploy.js";
import { feedbackCommand } from "./commands/feedback.js";
import { initCommand } from "./commands/init.js";
import { instantCommand } from "./commands/instant.js";
import { inspectCommand } from "./commands/inspect.js";
import { dataCommand } from "./commands/data.js";
import { availabilityCommand } from "./commands/availability.js";
import { listCommand } from "./commands/list.js";
import { logsCommand } from "./commands/logs.js";
import { planCommand } from "./commands/plan.js";
import { rollbackCommand } from "./commands/rollback.js";
import { signupCommand } from "./commands/signup.js";
import { verifyCommand } from "./commands/verify.js";
import { upgradeCommand } from "./commands/upgrade.js";
import { whoamiCommand } from "./commands/whoami.js";
import { feedbackHint } from "./feedback.js";
import { EXIT, errorResult, isProviderApiError, targetEnvironment, type CliContext, type CommandResult } from "./shared.js";

export type { CliContext, CommandResult } from "./shared.js";
export { targetEnvironment, EXIT, errorResult, isProviderApiError } from "./shared.js";

// Command functions are exported for programmatic embedding (MCP server,
// future SDKs) — same logic, no shell round-trip.
export { activateCommand } from "./commands/activate.js";
export { approveCommand } from "./commands/approve.js";
export { deleteCommand } from "./commands/delete.js";
export { deployCommand } from "./commands/deploy.js";
export { initCommand } from "./commands/init.js";
export { instantCommand } from "./commands/instant.js";
export { inspectCommand } from "./commands/inspect.js";
export { dataCommand } from "./commands/data.js";
export { availabilityCommand } from "./commands/availability.js";
export { listCommand } from "./commands/list.js";
export { logsCommand } from "./commands/logs.js";
export { planCommand } from "./commands/plan.js";
export { rollbackCommand } from "./commands/rollback.js";
export { signupCommand } from "./commands/signup.js";
export { verifyCommand } from "./commands/verify.js";
export { upgradeCommand } from "./commands/upgrade.js";
export { whoamiCommand } from "./commands/whoami.js";

export interface CliResult {
  exitCode: number;
  output: string;
}

const USAGE = [
  "openpouch 🦘 — agent-native deployment control plane",
  "",
  "usage: openpouch <command> [--json]",
  "",
  "commands:",
  "  deploy [dir]   zero-config instant preview on openpouch's own infra — deploys ./<dir> (e.g. `deploy dist`) or the current folder (anonymous, or under your account if a key is set)",
  "  availability   check new preview capacity without an account, project or upload",
  "  list           list your instant-lane apps (name, kind, status, live URL, expiry) — needs your API key",
  "  delete <name>  remove an owned app and its URL (requires permission for the exact slug)",
  "  data           push/pull/ls a named app's persistent /data: `data push <app> <dir>` replaces it (app restarts), `data pull <app> [dest]` downloads a backup, `data ls <app>` lists files (account key and permission to interrupt shared writers required)",
  "  signup         create an openpouch account: --email <addr> or --github (gives you an API key)",
  "  activate       finish an email signup: --account <id> --token <token> (saves your API key)",
  "  whoami         show the account behind your API key: tier + current usage",
  "  upgrade        get a checkout link for a paid tier (--plan <name>) — a human completes payment in the browser",
  "  init           detect the project, write manifest and policy. Add --agents for optional project guidance",
  "  inspect        answer: what is deployed, where, on which commit, which env vars are missing",
  "  plan           per environment: policy decision, blockers, readiness, next steps",
  "  preview        deploy the preview environment (autonomous if policy allows)",
  "  prod           deploy production — creates an approval request if policy requires one",
  "  approve [id]   list pending requests, or approve one (interactive terminal required — agents cannot approve)",
  "  verify         run the healthcheck/smoke against the live URL, append results to evidence",
  "  logs           structured runtime logs of the mapped service",
  "  rollback       redeploy the recorded rollback anchor commit (approval-gated like any write)",
  '  feedback       save a local note with openpouch feedback "<text>". OPENPOUCH_FEEDBACK_URL enables posting. Omit private details.',
  "",
  "flags:",
  "  --version, -v  print the openpouch version and exit (also: `openpouch version`)",
  "  --json         machine-readable output (single JSON object on stdout)",
  "  --force        (init) overwrite existing manifest/policy",
  "  --env <name>   (verify/logs/rollback) select preview, staging or production. Defaults to production when mapped.",
  "  --limit <n>    (logs) number of log lines, default: 50",
  "  --var K=V      (deploy) set an env var in the deployed app (repeatable); the value never appears in output/logs/evidence",
  "  --app <name>   (deploy) create or update by account name",
  "  --wait-for-capacity <seconds> (deploy) new anonymous Node 1–2700, exact owned Node 1–900",
  "  --update-only <slug> (deploy) require this exact owned link with --app, never create",
  "  --if-revision <id>   (deploy) reviewed code revision for --update-only, required without a recorded revision",
  "  --env-file <f> (deploy) load env vars from a dotenv file (KEY=value per line)",
  "  --health-path <p> (deploy/verify) also require GET <p> → 200 (e.g. /api/health) — catches a live shell with a dead API",
  "  --redact-secrets (deploy) compatibility flag: claim links are always omitted; .openpouch/claim.json points to private storage outside the project",
  "  --email <addr> (signup) create an account anchored to this email",
  "  --recover      (signup --email) request a key-replacement link for an existing account",
  "  --github       (signup) create an account via GitHub (prints the authorize URL)",
  "  --account <id> (activate) the account id from signup",
  "  --token <tok>  (activate) the verification token from the signup email",
  "  --key-file <p> (activate) where to save the issued key (default ~/.openpouch/openpouch-run.key; never overwrites a non-openpouch file)",
  "",
  "account key: deploys send Authorization: Bearer from OPENPOUCH_API_KEY or ~/.openpouch/openpouch-run.key (override the path with OPENPOUCH_KEY_FILE; optional — no key = anonymous)",
  "exit codes: 0 ok · 1 unexpected · 2 usage · 3 manifest/policy missing or invalid · 4 auth · 5 provider · 6 policy gate (approval required/denied/human required) · 7 deploy failed · 8 verify failed",
].join("\n");

// Re-exported from shared.ts (it moved there so commands can record the version
// without an import cycle); the MCP server imports it from here.
export { VERSION } from "./shared.js";
import { VERSION } from "./shared.js";

/**
 * Command-specific help (OpenClaw 2026-07-04: `<cmd> --help` printed the global
 * page for every command — an agent probing for exact syntax had to infer).
 * Shown for `openpouch <cmd> --help` and `openpouch help <cmd>`; each entry:
 * usage line, what it does, flags that apply, one example, and the most common
 * failure with the next command to run.
 */
const COMMAND_HELP: Record<string, string[]> = {
  availability: [
    "usage: openpouch availability [--json]",
    "",
    "Read current capacity for new static, build-only and Node.js previews. No account or upload.",
    "Only open means there may be room. Nothing is reserved. For existing URLs check list --json.",
  ],
  deploy: [
    "usage: openpouch deploy [dir] [--json] [--wait-for-capacity <seconds>] [--app <name> [--update-only <slug> [--if-revision <id>]]] [--var K=V]... [--env-file <f>] [--health-path <p>] [--redact-secrets]",
    "",
    "Zero-config instant preview on openpouch's own infra. Deploys ./<dir> (e.g.",
    "`deploy dist`) or the current folder. Anonymous by default; a saved API key",
    "deploys under your account. Source trees build on deploy (server-side).",
    "Before a new upload, the CLI checks capacity without sending project data.",
    "A full new-preview lane can still allow an owned update. Use --update-only",
    "to keep the original link. A normal deploy can create another URL.",
    "In the original project, an ordinary hosted upload checks the earlier public",
    "preview before replacing its local records. If saved, verify the owner first.",
    "Multiplayer updates can end live games. Stop if matches are active or unknown.",
    "Proceed only with new joins blocked and after the game confirms zero live",
    "matches on the current server. Capacity cannot tell you this.",
    "",
    "flags:",
    "  --app <name>     account required. A fresh project can create a URL. A prior preview must match the name and revision.",
    "                   A previous-link or exact-required stop means no upload. Check the owning account and original URL privately.",
    "  --update-only <slug>  update one exact live link from openpouch list --json. Requires --app and a compatible server. Never creates a new URL.",
    "                   A conflicting project mapping or latest preview record stops the update. Keep local history.",
    "                   Use the current app name or choose an unused name for an unnamed link. Back up files first. Updates can interrupt service.",
    "  --if-revision <id>  for a fresh or legacy folder, review the live source with its owner first. Use the reviewed revision from openpouch list --json.",
    "                   A conflicting local revision stops the update. Never change only the ID or erase history to retry.",
    "                   Example  openpouch deploy . --app studio --update-only studio-abc123 --if-revision <reviewed-id> --json",
    "  --var K=V        set an env var in the deployed app (repeatable; value never surfaces)",
    "  --always-on      request a Node app that stays awake when idle. Check plan limits privately with openpouch whoami --json.",
    "  --volume         request persistent /data for a new Node app on an eligible plan. Exact updates cannot add storage.",
    "                   Neither option can be combined with --wait-for-capacity. Changing a live app can interrupt sessions.",
    "  --wait-for-capacity <seconds>  New anonymous hosted Node preview 1–2700 seconds. Above 900, confirm ordinary room twice. Owned Node --update-only target 1–900. One upload. No queue or replay.",
    "                   A supported hosted Node --update-only with unchanged settings checks the exact target once by default.",
    "                   Never retry automatically. Wait only with permission, a stable project and safe session conditions.",
    "  --env-file <f>   load env vars from a dotenv file (KEY=value per line)",
    "  --health-path <p> extra health check: after `/` answers, GET <p> must return 200 too (e.g. /api/health); recorded in the manifest so `verify` re-checks it",
    "  --redact-secrets compatibility flag: claim links are always omitted; .openpouch/claim.json is a secret-free pointer",
    "  --json           machine-readable result (top-level url, summary, healthStatus, pending)",
    "",
    "example: openpouch deploy . --json --health-path /api/health",
    "common failure: \"refusing to deploy what looks like unbuilt frontend source\"",
    "  → deploy the build output (`openpouch deploy dist`) or force with `openpouch deploy .`",
  ],
  data: [
    "usage: openpouch data <push|pull|ls> <app> [dir|dest] [--json]",
    "",
    "The data channel for a named app's persistent /data volume (account key",
    "required). Get permission first. Even pull and ls can pause shared writers.",
    "A download leaves recovery unverified. Keep the original and test a copy",
    "in an isolated environment. Push takes an offline directory, never a .tgz.",
    "Uploads have a 25 MiB compressed limit. Server limits, archive overhead",
    "and other data on the account can prevent a restore. Do not split a push.",
    "",
    "  push <app> <dir>   REPLACE the app's /data with the folder's contents —",
    "                     the app is stopped for the write and restarted health-gated",
    "  pull <app> [dest]  download /data outside the working folder",
    "                     (default: ~/.openpouch/backups/<app>-data.tgz)",
    "  ls <app>           list stored files (names/sizes only, never contents)",
    "",
    "example: openpouch data push my-shop ./data-export",
    "If there is no /data volume, stop and check storage with the owner. Back up files before changes.",
    "An exact --update-only cannot add new storage. Keep the original URL and do not retry as a create.",
  ],
  list: [
    "usage: openpouch list [--json]",
    "",
    "Show live apps on the signed-in account (name, kind, status, URL, expiry).",
    "authenticated: false means no account was checked. An empty list cannot rule out an existing link.",
    "For an existing URL, stop until the owner confirms the original profile.",
    "Check local settings privately. OPENPOUCH_API_KEY takes priority over",
    "OPENPOUCH_KEY_FILE or the default ~/.openpouch/openpouch-run.key.",
    "Never paste keys or private links in chat.",
    "",
    "example: openpouch list --json",
    "common failure: 401 unauthorized. Stop and confirm the owning account locally.",
  ],
  delete: [
    "usage: openpouch delete <name> [--json]",
    "",
    "Delete an app on your account. This ends its URL without another prompt.",
    "Confirm the exact slug, permission and backups first. Needs your API key.",
    "",
    "example: openpouch delete my-app-x7k2p --json",
    "common failure: 404 not found → the name isn't one of your apps; `openpouch list` shows what you own",
  ],
  signup: [
    "usage: openpouch signup --email <addr> [--recover] | --github",
    "",
    "Create an openpouch account (gives you an API key). Email: you get a",
    "verification mail, then finish with `openpouch activate`. GitHub: prints an",
    "authorize URL a HUMAN opens in a browser (agents: hand it to your human).",
    "",
    "example: openpouch signup --email you@example.com",
    "Lost access: add --recover to receive a link that replaces existing keys after inbox confirmation.",
    "common failure: 409 already registered → use `openpouch whoami` or `openpouch signup --email <addr> --recover`",
  ],
  activate: [
    "usage: openpouch activate --account <id> --token <token> [--key-file <p>]",
    "",
    "Finish an email signup: exchanges the mailed token for your API key and",
    "saves it (default ~/.openpouch/openpouch-run.key; never overwrites a",
    "non-openpouch file).",
    "",
    "example: openpouch activate --account acct_123 --token tok_456",
    "common failure: token expired/used → request a new signup mail, or add --recover for an active account",
  ],
  upgrade: [
    "usage: openpouch upgrade --plan <name> [--json]",
    "",
    "Only request one private link for the exact plan the owner chose.",
    "Check availability first. Only the owner reviews the price and pays in a browser.",
    "If the service is paused or the reply is unclear, stop. Do not retry.",
    "Check the account privately with openpouch whoami and compare any payment receipt.",
  ],
  whoami: [
    "usage: openpouch whoami [--json]",
    "",
    "Show the signed-in account, tier, quotas and usage.",
    "authenticated: false means no account was checked.",
    "For an existing URL, stop until the owner confirms the original profile.",
    "Check local settings privately. OPENPOUCH_API_KEY takes priority over",
    "OPENPOUCH_KEY_FILE or the default ~/.openpouch/openpouch-run.key.",
    "Never paste keys or private links in chat.",
    "",
    "example: openpouch whoami --json",
    "common failure: 401 unauthorized. Stop and confirm the owning account locally.",
  ],
  init: [
    "usage: openpouch init [--agents] [--force] [--json]",
    "Add --agents only when asked to create or refresh a marked section in this project’s AGENTS.md.",
    "",
    "Detect the project and write deploy.manifest.json + deploy.policy.json",
    "(idempotent; --force regenerates). This is the entry to the GOVERNED lanes",
    "(Render/Vercel with your own provider key) — the instant lane (`openpouch",
    "deploy`) needs no init.",
    "",
    "example: openpouch init --json",
  ],
  inspect: [
    "usage: openpouch inspect [--json]",
    "",
    "Answer: what is deployed, where, on which commit, which env vars are",
    "missing. Reads deploy.manifest.json + the provider APIs. Env vars passed at",
    "deploy time via --var/--env-file appear as `deployProvided` (names only,",
    "from local evidence) — the instant lane never exposes them via the API.",
    "",
    "Confirm read access to all mapped services first.",
    "example: openpouch inspect --json",
    "common failure: \"no deploy.manifest.json\" → run `openpouch init` (governed) or deploy first (instant)",
  ],
  plan: [
    "usage: openpouch plan [--json]",
    "",
    "Per environment: policy decision, blockers, readiness, next steps —",
    "without deploying anything. No staging deployment command is available.",
    "",
    "Confirm read access to all mapped services first.",
    "example: openpouch plan --json",
  ],
  preview: [
    "usage: openpouch preview [--json]",
    "",
    "Deploy the preview environment of a CONFIGURED project (governed lane,",
    "autonomous if policy allows). For the zero-config instant preview use",
    "`openpouch deploy`.",
    "",
    "Fixed preview target. Do not pass --env.",
    "example: openpouch preview --json",
  ],
  prod: [
    "usage: openpouch prod [--json]",
    "",
    "Deploy production (governed lane) — creates an approval request when policy",
    "requires one; a HUMAN approves in an interactive terminal (`openpouch",
    "approve`). Agents cannot approve (by design).",
    "",
    "Fixed production target. Staging is not supported. Do not pass --env.",
    "example: openpouch prod --json",
    "common failure: exit 6 (approval required) → ask your human to run `openpouch approve`",
  ],
  approve: [
    "usage: openpouch approve [id]",
    "",
    "List pending approval requests, or approve one. Interactive terminal",
    "required — this is the human gate; agents cannot run it (by design).",
  ],
  verify: [
    "usage: openpouch verify [--env <name>] [--health-path <p>] [--json]",
    "",
    "Check the live URL. Append results only to the same unchanged local",
    "deployment. Default: manifest healthcheck or GET / expects 200.",
    "With --health-path (or a non-/ manifest healthcheck) it checks BOTH `/` and",
    "the given path — a full-stack app can serve `/` while its API is broken.",
    "",
    "flags:",
    "  --env <name>      select preview, staging or production. Production wins when mapped.",
    "  --health-path <p> one-off extra path to check, e.g. /api/health",
    "",
    "example: openpouch verify --env preview --health-path /api/health --json",
    "exit 8 (check failed): on HTTP 502 keep the same URL. If authorized, pause",
    "and verify once with the same checks. Stop on repeated failure. Investigate",
    "privately before changing anything. Do not retry an upload on this signal.",
  ],
  logs: [
    "usage: openpouch logs [--env <name>] [--limit <n>] [--json]",
    "",
    "Structured runtime logs ({timestamp, message}) of the deployed app —",
    "install/build/app phases are tagged [install]/[build]/[app]. Review privately.",
    "A failed health check alone does not establish an app defect.",
    "",
    "flags:",
    "  --env <name>   select preview, staging or production. Production wins when mapped.",
    "  --limit <n>    number of log lines (default 50)",
    "",
    "example: openpouch logs --env preview --json --limit 120",
  ],
  rollback: [
    "usage: openpouch rollback [--env <name>] [--json]",
    "",
    "Redeploy the recorded rollback anchor commit (approval-gated like any",
    "write). Instant previews have no Git anchor. Match the existing URL in",
    "openpouch list and restore a verified version with --update-only.",
    "",
    "example: openpouch rollback --env production --json",
  ],
  feedback: [
    "usage: openpouch feedback \"<text>\"",
    "",
    "Save a local note (up to 2,000 UTF-16 code units). Omit private details.",
    "Only OPENPOUCH_FEEDBACK_URL enables posting the current note and time.",
    "Set DO_NOT_TRACK=1 or OPENPOUCH_NO_FEEDBACK=1 to disable feedback.",
    "",
    "example: openpouch feedback \"verify should support retries\"",
  ],
};
COMMAND_HELP["help"] = ["usage: openpouch help [command]", "", "Show the global help, or a command's specific help."];

/** Render a command's help (human lines + a machine shape for --json). */
function helpResult(command: string, json: boolean): CliResult {
  const lines = COMMAND_HELP[command];
  if (lines === undefined) {
    return {
      exitCode: EXIT.USAGE,
      output: json
        ? JSON.stringify({ ok: false, error: `unknown command: ${command}`, fix: "Run `openpouch --help` for the command list." }, null, 2)
        : `unknown command: ${command}\n\n${USAGE}`,
    };
  }
  return {
    exitCode: EXIT.OK,
    output: json ? JSON.stringify({ ok: true, command, help: lines }, null, 2) : lines.join("\n"),
  };
}

function render(result: CommandResult, json: boolean, env?: Record<string, string | undefined>): CliResult {
  // R10.3: at a friction moment (an error/dead-end, where the agent pauses anyway)
  // invite optional feedback — an agent-legible JSON field only, never on success
  // (R10.1), suppressed entirely when the user opted out (R10.5a).
  let out = result;
  if (env !== undefined && result.json.ok === false && result.json["feedbackHint"] === undefined) {
    const hint = feedbackHint(env);
    if (hint !== undefined) out = { ...result, json: { ...result.json, feedbackHint: hint } };
  }
  return {
    exitCode: out.exitCode,
    output: json ? JSON.stringify(out.json, null, 2) : out.human.join("\n"),
  };
}

export async function run(argv: string[], ctx: CliContext): Promise<CliResult> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      tokens: true,
      options: {
        json: { type: "boolean", default: false },
        force: { type: "boolean", default: false },
        agents: { type: "boolean", default: false },
        help: { type: "boolean", default: false },
        version: { type: "boolean", short: "v", default: false },
        github: { type: "boolean", default: false },
        recover: { type: "boolean", default: false },
        env: { type: "string" },
        limit: { type: "string" },
        email: { type: "string" },
        account: { type: "string" },
        token: { type: "string" },
        "key-file": { type: "string" },
        "env-file": { type: "string" },
        "wait-for-capacity": { type: "string" },
        var: { type: "string", multiple: true },
        "redact-secrets": { type: "boolean", default: false },
        "health-path": { type: "string" },
        plan: { type: "string" },
        volume: { type: "boolean", default: false },
        "always-on": { type: "boolean", default: false },
        app: { type: "string" },
        "update-only": { type: "string" },
        "if-revision": { type: "string" },
      },
      allowPositionals: true,
    });
  } catch (e) {
    return render(
      errorResult(EXIT.USAGE, "usage", (e as Error).message, "Run `openpouch --help` for usage."),
      argv.includes("--json"),
    );
  }

  const json = parsed.values.json === true;
  const command = parsed.positionals[0];

  if (parsed.values.version === true || command === "version") {
    return { exitCode: EXIT.OK, output: json ? JSON.stringify({ ok: true, version: VERSION }) : `openpouch ${VERSION}` };
  }

  if (parsed.values.help === true || command === undefined || command === "help") {
    // `<cmd> --help` and `help <cmd>` get the command's SPECIFIC help (OpenClaw
    // 2026-07-04) — bare `--help` / `help` keep the global page.
    const helpTarget = command === "help" ? parsed.positionals[1] : command;
    if (helpTarget !== undefined && helpTarget !== "help") return helpResult(helpTarget, json);
    return { exitCode: command === undefined && parsed.values.help !== true ? EXIT.USAGE : EXIT.OK, output: USAGE };
  }

  if (command === "upgrade") {
    const options = parsed.tokens.filter(t => t.kind === "option");
    if (parsed.positionals.length !== 1 || options.filter(t => t.name === "plan").length > 1 ||
        options.some(t => t.name !== "plan" && t.name !== "json")) {
      return render(errorResult(EXIT.USAGE, "usage", "ambiguous checkout request",
        "Use upgrade with one --plan and optionally --json. Confirm the exact plan with the owner first."), json);
    }
  }

  if (parsed.values.agents && command !== "init") {
    return render(errorResult(EXIT.USAGE, "usage", "--agents is only for init", "Use openpouch init --agents with project permission."), json);
  }
  const wait = parsed.values["wait-for-capacity"];
  if (parsed.positionals.some(v => v === "--wait-for-capacity" || v.startsWith("--wait-for-capacity=")) ||
      (wait !== undefined && (command !== "deploy" || parsed.positionals.length > 2 || !/^[1-9][0-9]{0,3}$/.test(wait) ||
        Number(wait) > (parsed.values["update-only"] === undefined ? 2700 : 900) || parsed.tokens.filter(t => t.kind === "option" && t.name === "wait-for-capacity").length !== 1))) {
    return render(errorResult(EXIT.USAGE, "usage", "invalid capacity wait",
      "Use --wait-for-capacity once with whole seconds. New anonymous Node preview 1 to 2700. Exact owned Node update 1 to 900."), json);
  }
  const updateOnly = parsed.values["update-only"];
  const ifRevision = parsed.values["if-revision"];
  if (parsed.positionals.some((v) => v === "--if-revision" || v.startsWith("--if-revision=")) ||
      (ifRevision !== undefined && (!updateOnly || !/^[a-f0-9]{32}$/.test(ifRevision) ||
        parsed.tokens.filter((t) => t.kind === "option" && t.name === "if-revision").length !== 1))) {
    return render(errorResult(EXIT.USAGE, "usage", "one reviewed code revision requires --update-only",
      "Check the owning account and the reviewed source. Never copy a newer revision just to bypass a conflict."), json);
  }
  const misplacedTarget = parsed.positionals.some((value) => value === "--update-only" || value.startsWith("--update-only="));
  if (misplacedTarget || (updateOnly !== undefined && (command !== "deploy" || parsed.positionals.length > 2 ||
      ["app", "update-only"].some((name) => parsed.tokens.filter((t) => t.kind === "option" && t.name === name).length !== 1)))) {
    return render(errorResult(EXIT.USAGE, "usage", "an exact update needs one app name, one slug and at most one folder",
      "Use openpouch deploy [dir] --app <name> --update-only <slug>."), json);
  }

  if (command === "availability") {
    if (parsed.positionals.length !== 1 || parsed.tokens.some(t => t.kind === "option" && t.name !== "json")) {
      return render(errorResult(EXIT.USAGE, "usage", "availability takes no input", "Use openpouch availability [--json]."), json);
    }
    return render(await availabilityCommand(ctx), json, ctx.env);
  }

  // Never silently ignore a requested environment. parseArgs normally
  // accepts extra positionals and keeps only the last repeated option.
  const selectsEnvironment = command === "verify" || command === "logs" || command === "rollback";
  const fixedTarget = command === "prod" || command === "preview";
  const allTargets = command === "inspect" || command === "plan";
  const options = parsed.tokens.filter(t => t.kind === "option");
  const targetOptions = options.filter(t => t.name === "env");
  if (targetOptions.length > 1 || (targetOptions.length !== 0 && !selectsEnvironment) ||
      parsed.positionals.some(value => value === "--env" || value.startsWith("--env=")) ||
      ((selectsEnvironment || fixedTarget || allTargets) &&
        (parsed.positionals.length !== 1 || options.some(t =>
          t.name !== "json" && t.name !== "env" &&
          !(t.name === "limit" && command === "logs") &&
          !(t.name === "health-path" && command === "verify"))))) {
    return render(errorResult(EXIT.USAGE, "usage", "unsupported option or ambiguous deployment target",
      "Only verify, logs and rollback accept one --env. Use preview or prod only for that named target. " +
      "There is no staging deploy command. Inspect and plan cover all mappings. Check the command's --help."), json, ctx.env);
  }

  // --health-path (deploy/verify): an origin-relative path like /api/health.
  const healthPath = parsed.values["health-path"];
  if (healthPath !== undefined && !healthPath.startsWith("/")) {
    return render(
      errorResult(EXIT.USAGE, "usage", `invalid --health-path: ${healthPath}`, "Pass an origin-relative path starting with '/', e.g. `--health-path /api/health`."),
      json,
    );
  }

  // Target environment for verify/logs/rollback. An explicit --env is validated and
  // used verbatim; omitted → the manifest's smart default via targetEnvironment() —
  // the SAME helper the MCP server uses, so the CLI and MCP defaults can never
  // diverge again (R9.8). The instant lane (only a `preview` env) thus just works.
  let explicitEnv: EnvironmentName | undefined;
  if (parsed.values.env !== undefined) {
    const parsedEnv = environmentNameSchema.safeParse(parsed.values.env);
    if (!parsedEnv.success) {
      return render(
        errorResult(EXIT.USAGE, "usage", `invalid --env: ${parsed.values.env}`, "Valid values: preview, staging, production."),
        json,
      );
    }
    explicitEnv = parsedEnv.data;
  }
  const targetEnv = await targetEnvironment(ctx.cwd, explicitEnv);

  try {
    switch (command) {
      case "deploy":
        return render(
          await instantCommand(ctx, parsed.positionals[1], {
            ...(wait !== undefined ? { waitForCapacitySeconds: Number(wait) } : {}),
            envFile: parsed.values["env-file"],
            vars: parsed.values.var,
            redactSecrets: parsed.values["redact-secrets"] === true,
            healthPath,
            volume: parsed.values.volume === true,
            alwaysOn: parsed.values["always-on"] === true,
            app: parsed.values.app,
            updateOnly, ifRevision,
          }),
          json,
          ctx.env,
        );
      case "signup":
        return render(await signupCommand(ctx, { email: parsed.values.email, github: parsed.values.github === true, recover: parsed.values.recover === true }), json, ctx.env);
      case "activate":
        return render(
          await activateCommand(ctx, {
            account: parsed.values.account,
            token: parsed.values.token,
            keyFile: parsed.values["key-file"],
          }),
          json,
          ctx.env,
        );
      case "whoami":
        return render(await whoamiCommand(ctx), json, ctx.env);
      case "upgrade":
        // Keep private billing questions out of the generic feedback outbox.
        return render(await upgradeCommand(ctx, typeof parsed.values.plan === "string" ? parsed.values.plan : undefined), json);
      case "data":
        return render(await dataCommand(ctx, parsed.positionals[1], parsed.positionals[2], parsed.positionals[3]), json, ctx.env);
      case "list":
        return render(await listCommand(ctx), json, ctx.env);
      case "delete":
        return render(await deleteCommand(ctx, parsed.positionals[1]), json, ctx.env);
      case "init":
        return render(await initCommand(ctx, { force: parsed.values.force === true, agents: parsed.values.agents === true }), json, ctx.env);
      case "inspect":
        return render(await inspectCommand(ctx), json, ctx.env);
      case "plan":
        return render(await planCommand(ctx), json, ctx.env);
      case "preview":
        return render(await deployCommand(ctx, "preview"), json, ctx.env);
      case "prod":
        return render(await deployCommand(ctx, "production"), json, ctx.env);
      case "approve":
        return render(await approveCommand(ctx, parsed.positionals[1]), json, ctx.env);
      case "verify":
        return render(await verifyCommand(ctx, targetEnv, healthPath), json, ctx.env);
      case "feedback":
        return render(await feedbackCommand(ctx, parsed.positionals[1]), json);
      case "logs": {
        const limit = Number(parsed.values.limit ?? "50");
        if (!Number.isInteger(limit) || limit <= 0) {
          return render(errorResult(EXIT.USAGE, "usage", `invalid --limit: ${parsed.values.limit}`, "Use a positive integer."), json, ctx.env);
        }
        return render(await logsCommand(ctx, targetEnv, limit), json, ctx.env);
      }
      case "rollback":
        return render(await rollbackCommand(ctx, targetEnv), json, ctx.env);
      default:
        return render(
          errorResult(EXIT.USAGE, "usage", `unknown command: ${command}`, "Run `openpouch --help` for usage."),
          json,
          ctx.env,
        );
    }
  } catch (e) {
    // A classified adapter error (auth/quota/provider/network) that a command
    // didn't catch itself keeps its category + targeted fix — a network drop
    // must not degrade into a generic "re-run and report" (Codex 2026-07-04).
    if (isProviderApiError(e)) {
      return render(
        errorResult(e.category === "auth" ? EXIT.AUTH : EXIT.PROVIDER, e.category, e.message, e.fix),
        json,
        ctx.env,
      );
    }
    return render(
      errorResult(
        EXIT.UNEXPECTED,
        "provider",
        (e as Error).message,
        "Unexpected failure — re-run with --json and report the output.",
      ),
      json,
      ctx.env,
    );
  }
}
