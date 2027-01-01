# MCP server specification — tool by tool

## Switching assistants

In 0.7.12, the plain hosted deploy tool uses [the same earlier-preview guard](CLI.md#when-a-new-upload-could-replace-local-history). If `error.preflight.reason` is `previous-link`, stop. Keep the history, recover local account access privately, and use `openpouch_list`. Review the original URL and revision before an approved `openpouch_update`. Do not retry under a newly invented name. No tool or required input was added.

## Extended guest budget

**Built in client 0.7.9.** Check the selected server version and `tools/list` before using more than 900 seconds. Only `openpouch_deploy` supports an upper bound of 2700 and only on a [fresh anonymous hosted Node project](CLI.md#new-anonymous-node-preview-during-temporary-pressure). Above 900, ordinary capacity needs two positive observations separated by 20 to 21 seconds. The client must allow the wait and the rest of the operation. Keep a shorter owner-approved budget if the outer deadline is shorter. Never extend time or start another call on your own. The result is a snapshot. `openpouch_update` retains its 900-second maximum.

## Check before updating a hosted link

**BUILT in client 0.7.8.** Use `openpouch_update` with the original `slug`, `app`, source and reviewed `ifRevision`. Leave `waitForCapacitySeconds` absent for the [default check](CLI.md#check-a-hosted-update-before-packaging). No new tool or required argument. `isError` with `error.preflight.uploaded: false` means the archive never left the client. `busy` and `full` can include the allowed wait range. Explain the stop to the owner. Never queue another write automatically. If sessions are active or unknown, review the running app with its owner first. For a replaceable demo and explicit permission, call the same tool with the same target and a whole-second wait within that range. Set the caller timeout to allow for preparation and verification. Do not retry on a timeout or ambiguous result.

## Active requests during updates

**Built in this revision.** For a [confirmed active request](API.md#a-request-was-still-using-this-exact-link), `openpouch_update` returns the CLI error with `isError: true`. Read `error.fix` to distinguish a counted build from a stop before build. The hold can belong to a visitor, including one in a polling session. Stop. Never retry automatically, switch to create or advise interrupting a session. Confirm completion with the owner and use `openpouch_list` to review the same address, app and current revision with its source. Retain all safeguards. There is no new tool, argument or response field.

## Runtime refusal on an update

**BUILT in 0.7.6.** For the [hosted compatibility response](API.md#exact-update-compatibility), `openpouch_update` returns the CLI's provider error and static guidance in `error.fix`. Preserve the exact target. Show the compatibility issue to the owner, [review locally](WORKFLOWS.md#when-an-update-needs-a-different-runtime) and stop. No call to `openpouch_deploy`, automatic retry or change of `ifRevision`. The tool count, schemas and permissions are unchanged.

## Check the original account

**BUILT in this source.** `openpouch_whoami` and `openpouch_list` take empty arguments, operate in the client process profile and remain read only. The first text block contains the same summary as the JSON in the last block. Relay the outcome without identifiers. With `authenticated: false`, the tool did not consult an account. A rejected profile returns `isError` and category `auth`. It never exposes the host's account-creation hint. Stop in either case if a link should already exist. An authenticated empty list can belong to a different account. Confirm the full URL before any change. Never request a key or a private link in chat. [Decision steps](CLI.md#resume-with-the-owning-account).

## Keep the reviewed idle behavior

**BUILT in client 0.7.5.** On `openpouch_update` or `openpouch_deploy` with an app name, `alwaysOn: false` is ambiguous and returns a usage error without reading the project or uploading. It cannot release an existing exemption. To require the exemption on an eligible Node app send `alwaysOn: true` without a wait. To defer to the host omit the field only after checking the required behavior. Unnamed deployments remain compatible. Older clients may omit an explicit false value.

For an existing link use `openpouch_list` then the reviewed `openpouch_update`. Responses include the same [optional fields](CLI.md#idle-setting-after-an-upload) as CLI JSON. Convey the result and any uncertainty to the owner. Never resend an accepted update or change the plan to make a warning disappear.

During a name-only deployment, check the owning app list after the public capacity response. If the selected server is protected or does not report its idle setting, omission stops the upload before packaging with `error.preflight.reason` equal to `exact-required`. A private list failure, ambiguous target or conflicting folder must also stop the update. If the project has a previous preview, [check its saved identity and revision](CLI.md#a-name-after-a-previous-preview). A missing or mismatched handoff or a new name for that preview can stop the upload with `previous-link` and `uploaded: false`. An unused name may proceed on an open host for a new project. An unchanged name is never a substitute for the reviewed exact address and revision.

For advice without deployment capabilities, see the [separate Preview Check server](../integrations/preview-check/README.md). It can explain public preview fit or read public capacity on request. The deployment inventory below is specific to `@openpouch/mcp`.

The 0.7.12 source offers **19 tools**, including `openpouch_availability` and `openpouch_update`. The 0.4.0 npm package predates both. Check `tools/list` on the actual installed binary. See `packages/mcp/src/server.ts` for the source contract.

A [feedback note](CLI.md#openpouch-feedback-text---json) is an optional CLI operation. MCP has no feedback or email tool. A hint in an error never confirms contact with support.

Use the [pinned 0.7.12 install and client configuration](HARNESSES.md#use-the-0712-release). The standalone binary speaks MCP on stdio and stays quiet until a client connects. For a reviewed source checkout, `npm run build:release` builds `release/openpouch-mcp/openpouch-mcp.js`. Check `--version` and `--help` before enabling the client. Check the registry channel separately with `npm view @openpouch/mcp version`.

**Before sending a project.** Since 0.5.1, `openpouch_deploy` checks the selected folder and the host's public capacity before building the upload. A supplied app name can also cause a private account read when capacity is full. `openpouch_update` checks the original project and account separately. A [typed stop](CLI.md#capacity-before-the-archive) has `isError: true` and `error.preflight.uploaded: false` in the final JSON block. Keep the requested address and the backend intact. Use `openpouch_availability` for advice. The separate read is the only capacity check in 0.5.0.

## Plan refusals during deploy and update

**BUILT in 0.7.2.** `openpouch_deploy` and `openpouch_update` use the [CLI account-limit rules](CLI.md#account-limits-during-deployment). Keep `isError` on a refused call. Relay the reason and the safe next step to the owner. Use `openpouch_whoami` and `openpouch_list` privately to distinguish app counts from current runtime status. An exact update must keep its slug, name and revision checks. Do not retry as a create, omit a required flag, send mail or start a purchase. The owner can ask for help with just the capability they need. The tool inventory, inputs and success results are unchanged.

## A bounded wait before sending a project

**Available in the 0.6.0 client.** The number and purpose of the tools stay unchanged. `openpouch_availability` accepts no input. An optional `isolatedNode: "open"` while `dynamic: "full"` describes a restricted possibility for a new anonymous project. Use the ordinary tool with permission. Do not copy instructions or choose a fallback endpoint.

**Built in client 0.7.12.** With explicit `waitForCapacitySeconds` up to 900, the client can use a remaining read near the deadline. Short guest waits can also space out confirmations for eligible restricted previews. [The same timing and read caps](CLI.md#new-anonymous-node-preview-during-temporary-pressure) apply to the CLI and the server. Keep one call in flight and wait for its result. Do not retry an upload on timeout.

**Waiting before an owned update requires client 0.7.0 or later.** `openpouch_deploy` and `openpouch_update` accept `waitForCapacitySeconds`, an optional integer from 1 to 900. Only 0.7.9 and later also allow [an extended guest budget](#extended-guest-budget) on a fresh anonymous preview. On a first eligible capacity stop the client can include the supported minimum and maximum under `error.preflight.wait`. For eligible exact updates, see [the default check from client 0.7.8](#check-before-updating-a-hosted-link). Keep the same project and options, respect caller timeouts and never restart an expired wait automatically. [The same guard](CLI.md#new-anonymous-node-preview-during-temporary-pressure) covers eligibility, file rechecks, time limits, reasons and receipt fields. Give the client time for upload and startup after the wait. Pass the MCP request signal to preflight. Cancellation during a wait aborts the public read or delay. Check it again before the only POST. Once upload starts, check the outcome before another mutation. Never replay a cancelled or ambiguous request.

Confirm the existing app name and actual link expiry. Check your host's tool timeout separately before calling `openpouch_update`. If either deadline is too short for the [chosen wait](CLI.md#waiting-for-an-owned-node-update) plus packaging, upload, build, start and verification, stop. For a tool timeout alone, consider the foreground CLI with the owner before sending anything. For an approved wait of up to 15 minutes on a stopped, non-interactive Node demo, use `waitForCapacitySeconds: 900` and pin the reviewed `ifRevision` in one call. The update can proceed immediately. Skip the wait for games, current or possible sessions through verification, or changed settings. If a call times out, check the original link and revision privately. Never follow a timed-out tool call with another upload.

For `openpouch_update` use the [owned Node update procedure](CLI.md#waiting-for-an-owned-node-update). Keep `slug`, `app` and the reviewed `ifRevision` or matching local evidence. Confirm the effect of replacing a running app first. Use the same bounded checks as the CLI, including its [older hosted response](API.md#older-hosted-controller). Cancellation covers both reads and delays. Only the original authenticated account may update the reviewed revision. Unknown status, stale ownership or mismatched files stop the update.

## Design rules

1. Every tool wraps the same command functions as the CLI (`@openpouch/cli` exports) — no shell round-trip, no behavior drift between CLI and MCP.
2. **Tool result content blocks (PRD R3):** the result carries the command's `--json` payload as a text content block (one JSON object; the same contract as CLI `--json`, including the top-level `summary` field — D13). The one field that differs: the optional `feedbackHint` (R10.1) is added only in the CLI's `render()` and is **not** present on MCP results; every other field is identical. When a `summary` is present it is **prepended as a second leading text block** of the form `Relay this to your human:\n<summary>`, so the agent sees the relay-ready, jargon-free text first and passes it to its (often non-technical) human. Non-zero exit → `isError: true`. Parsing tip: the JSON payload is the block whose text starts with `{`.
3. **There is intentionally NO approve tool.** Approving production actions is human-only (interactive terminal; hosted approvals in phase 1.5). `openpouch_deploy_production` returns `approvalRequest{id}` (with a `summary` telling the human how to approve) and instructs the agent to ask its human.
4. All tools accept optional `cwd` (project directory; default: server cwd) **EXCEPT `openpouch_availability`/`openpouch_whoami`/`openpouch_upgrade`/`openpouch_list`/`openpouch_delete`** — those are service-wide, account-scoped or slug-only and take no project dir.
5. Successful publish operations return the public URL. Check health before sharing. A private claim capability is never included in the result.

## Tools

**All 19 tool names in one line** (authoritative name inventory — if your fetcher mangles the wide table rows below, trust this line and confirm with the shell probe in §Smoke-test): `openpouch_availability`, `openpouch_init`, `openpouch_inspect`, `openpouch_plan`, `openpouch_deploy`, `openpouch_update`, `openpouch_deploy_preview`, `openpouch_deploy_production`, `openpouch_verify`, `openpouch_logs`, `openpouch_rollback`, `openpouch_whoami`, `openpouch_upgrade`, `openpouch_list`, `openpouch_delete`, `openpouch_list_approvals`, `openpouch_data_push`, `openpouch_data_pull`, `openpouch_data_ls` — and deliberately **no** `openpouch_approve` (and no pay tool).

| Tool | Inputs (besides `cwd`) | Wraps | Notes |
|---|---|---|---|
| `openpouch_availability` | none, no cwd | `availabilityCommand` | Strict read-only input. Checks a public snapshot for new previews without keys or uploads. Only open indicates possible capacity. Unknown is an error. |
| `openpouch_init` | `force?: boolean`, `agents?: boolean` | `initCommand` | Sets up a project and attempts a service match. Only agents=true requests a section in AGENTS.md. Force regenerates project files. |
| `openpouch_inspect` | — | `inspectCommand` | read-only deployment truth |
| `openpouch_plan` | — | `planCommand` | Read [readiness and blockers](CLI.md#openpouch-plan---json) per target. Staging is blocked for deployment. Hosted deployment requires a single allowed preview. |
| `openpouch_deploy` | `dir?`, `waitForCapacitySeconds?`, `app?`, `envFile?`, `env?` (nonsecret values), `healthPath?`, `redactSecrets?`, `volume?`, `alwaysOn?` | `instantCommand` | Creates a fresh URL or updates the owner's live app by name. Unknown fields are rejected. Claim capabilities stay private. |
| `openpouch_update` | `slug`, `app`, optional `ifRevision`, `waitForCapacitySeconds` and deploy fields above | `instantCommand` with `updateOnly` | Match the exact account link with `supportsExactUpdate: true` from `openpouch_list`. Supply the current name or an unused one for an unnamed link. Preserve kind and storage. Confirm backup and possible interruption before changing the app. No fallback to deploy. |
| `openpouch_deploy_preview` | — | `deployCommand(preview)` | governed lane; autonomous if policy allows |
| `openpouch_deploy_production` | — | `deployCommand(production)` | approval-gated; returns request id for the human |
| `openpouch_verify` | `environment?`, `healthPath?` | `verifyCommand` | Tests the home page and any additional route. See [evidence rules](DATA-MODEL.md#verification-history). |
| `openpouch_logs` | `environment?`, `limit?: int ≤500` | `logsCommand` | Structured `{timestamp?, message}` for private diagnosis. A failed check does not authorize an update. |
| `openpouch_rollback` | `environment?` | `rollbackCommand` | anchor-commit redeploy, approval-gated |
| `openpouch_whoami` | — | `whoamiCommand` | read-only account status (tier + usage), or anonymous; key from env/file, never echoed (B3, [ACCOUNTS.md](ACCOUNTS.md)) |
| `openpouch_upgrade` | `plan: string` | `upgradeCommand` | On explicit request by the owner for this plan, request one private link if purchases are available. The tool can create a transaction. Never retry automatically. Only the human may pay. |
| `openpouch_list` | — | `listCommand` | Lists live apps on this account. Anonymous callers get an empty list and [ownership guidance](#check-the-original-account). No capability token. |
| `openpouch_delete` | `slug: string` | `deleteCommand` | Ends an owned app's URL. Match the exact slug and URL, check backups and get explicit permission. Never use as automatic quota recovery. |
| `openpouch_list_approvals` | — | `approveCommand(undefined)` | list pending only — approving is not exposed |
| `openpouch_data_push` | `app: string`, `dir: string` | `dataCommand(push)` | Get owner permission for a full replacement and shared writer stops. Upload a rehearsed offline directory. The compressed ceiling is 25 MiB and storage limits also apply. |
| `openpouch_data_pull` | `app: string`, `dest?: string` | `dataCommand(pull)` | Cold snapshot to a fresh private file outside the working folder. The default is `~/.openpouch/backups/<app>-data.tgz` in this source. Keep local paths private. [Rehearse recovery](CLI.md#save-a-backup-and-test-recovery) separately. |
| `openpouch_data_ls` | `app: string` | `dataCommand(ls)` | Cold inventory of names, sizes and timestamps. All three tools require the account key and permission to interrupt shared writers. None carries a read-only hint. |

Signup and activation use the CLI and web. `openpouch_whoami` and `openpouch_list` are read-only. `openpouch_upgrade` requests a checkout URL. Payment requires a separate human decision. `openpouch_delete` has no interactive prompt or governed approval flow.

`openpouch_deploy` (including create-or-update by name), `openpouch_update`, `openpouch_delete` and `openpouch_data_push` advertise `readOnlyHint: false` and `destructiveHint: true`. These hints do not enforce user consent. For a shared link, use only the exact update path. If a response is lost, check the original app and account before repeating a write.

Match the requested URL, provider and service first. Set `environment` explicitly on verification and log reads, including `preview` after an instant deployment. For a staging target use the [CLI with `--env staging`](CLI.md#confirm-the-environment-after-a-handoff). Check the returned target and keep logs private. Project-wide inspection requires access to every mapped service.

**Target arguments in 0.7.4.** Use `environment` on verify, logs and rollback. The server rejects unrecognized keys on these three tools, both governed deploy tools, inspect and plan before the handler runs. An `env` alias cannot select a service. Inspect and plan cover all mappings. The two governed deploy tools have fixed targets and take only optional `cwd`. Never replace a staging request with a production deploy. Hosted deploy and update have separate strict inputs where `env` is a map of application variables. A hosted project has no Git rollback.

`environment` enum: `preview | production` — the two environments openpouch creates and governs; the MCP enum deliberately doesn't advertise other names an agent could pick but nothing produces (e.g. `staging`), R9.9. When **omitted**, the target is resolved from `deploy.manifest.json` via the same helper the CLI uses (`targetEnvironment`): `production` if the manifest has one, else the single mapped env (e.g. an instant-lane `preview`), else `preview` — so CLI and MCP defaults can't diverge (R9.8). It is **not** a hard `production` default.

### Release and recovery

For a project with an existing provider, follow [the release decision](WORKFLOWS.md#choose-a-release-you-can-recover). `openpouch_deploy_preview` and `openpouch_deploy_production` request separate deployments. Before any authorized write, confirm which commit that target will serve. Neither tool promotes a tested artifact. Stop on a mismatch. A request for approval leaves the operation pending.

`openpouch_rollback` redeploys a recorded commit. Use `environment` explicitly. After approval, repeat that same tool with the same target only after checking the project and anchor. The owner approves in their own terminal. For a live result check [the response fields](CLI.md#recovery-results), deployed commit and URL. A null smoke result leaves the response unverified. Hosted previews cannot use this operation.

### Checking after inactivity

In 0.7.8, `openpouch_verify` calls the same [CLI verification logic](CLI.md#waiting-for-a-known-node-preview). Leave time for one root request of up to 25 seconds on a matching live Node preview and the separate configured path if present. A host timeout can still cut this short. The server does not automatically retry, restart or redeploy. Keep the owner, environment and address fixed. If a verify result or a final deployment check has no HTTP status, pass on the uncertainty and the bounded next step. A call to an app, a fresh upload or a payment is outside that step. Tool names, inputs and structured check records are unchanged.

### Report the result of a check

**Built in this source.** `openpouch_verify` forwards the [HTTP status result](CLI.md#what-a-successful-check-means). The first text block contains the summary and the following block includes the detailed checks. A successful result only establishes that the expected HTTP statuses matched. Even an intentionally expected error status can pass. Report any observed action failure separately. Never submit the action again as a check. Use a disposable local copy to test a change. Apply this reading to older clients too. No additional tools, arguments or calls.

### HTTP 502 after deployment

**Built in client 0.7.4.** Follow the [CLI contract](CLI.md#http-502-after-deployment) for `openpouch_deploy`, `openpouch_update` and `openpouch_verify`. A successful upload with a degraded link stays a successful tool call without a hand-off. A failed verification remains `isError: true` and may include `nextStep`. Read the leading summary and JSON. Keep the same cwd, environment, URL and any one-off healthPath when authorized to verify once. There is no new tool, retry timer or external telemetry.

### Existing public preview

**Multiplayer.** Check [live matches](WORKFLOWS.md#update-a-multiplayer-game-at-the-same-url) before calling either publishing tool. A tool description is advice. Neither tool can count players, close a room or move a match. Keep the original app running when the result is unknown.

Confirm the project folder, owning account, exact URL and backups first. Example arguments for `openpouch_update` are `{"dir":".","slug":"atelier-abc123","app":"studio"}`. Use the real slug and name. The tool uses the [CLI project checks](CLI.md). If a local mapping, latest preview evidence or separate project under `dir` conflicts, stop. Retain the original project files. Use `cwd` for the intended project and `dir` for clean output. A deployment with no app name receives one only on success. A changed hostname, changed account, unsupported route or missing tool requires inspection. A successful response includes `updateOnly`, `updated` and the public URL. Normal deploys can create URLs, so never substitute `openpouch_deploy` or send a targeting field to it on an older package.

The example needs matching local revision evidence. A clean project or older entry with no revision needs an owner review of the code represented by the listed `revision`. Send that reviewed ID (32 lowercase hex characters) in `ifRevision` on `openpouch_update` only. It cannot override conflicting evidence. If any ID differs, stop, preserve history and reconcile the source. A race can still produce HTTP 409. Never auto-refresh the ID and retry. Acceptance returns a new revision. See [the CLI rules](CLI.md).

## Registration per harness (examples)

- **Claude Code:** `claude mcp add openpouch -- node <repo>/packages/mcp/bin/openpouch-mcp.js`
- **Codex CLI / Cursor / Windsurf / others:** add a stdio MCP server with command `node <repo>/packages/mcp/bin/openpouch-mcp.js` in the client's MCP config.
- **OpenClaw & harnesses without MCP preference:** the CLI is equivalent (`openpouch … --json`, same JSON, same exit codes) — see HARNESSES.md.

## Check the installed tools without uploading a project

Use the [verified local installation](HARNESSES.md). With a POSIX shell and Node, run the whole block after installation. It launches only the named file, checks the version and matches all 19 tool names. It does not configure your agent, read your account or call any tools.

```sh
node - "$HOME/openpouch-tools-0.7.12/node_modules/.bin/openpouch-mcp" 0.7.12 <<'NODE'
const {spawnSync} = require("node:child_process")
const [file, version] = process.argv.slice(2)
const input = [
  {id: 1, method: "initialize", params: {protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {name: "probe", version: "1"}}},
  {method: "notifications/initialized"},
  {id: 2, method: "tools/list", params: {}}
].map(msg => JSON.stringify({jsonrpc: "2.0", ...msg}) + "\n").join("")
const child = spawnSync(process.execPath, [file], {input, encoding: "utf8", timeout: 15000})
try {
  if (child.status !== 0) throw Error()
  const rows = child.stdout.trim().split("\n").map(line => JSON.parse(line))
  const info = rows.find(row => row.id === 1)?.result?.serverInfo
  const tools = rows.find(row => row.id === 2)?.result?.tools
  const expected = [
    "availability", "data_ls", "data_pull", "data_push", "delete", "deploy",
    "deploy_preview", "deploy_production", "init", "inspect", "list", "list_approvals",
    "logs", "plan", "rollback", "update", "upgrade", "verify", "whoami"
  ].map(name => "openpouch_" + name)
  if (rows.length !== 2 || rows.some(r => r.jsonrpc !== "2.0" || "error" in r) ||
      info.name !== "openpouch" || info.version !== version || tools.length !== 19 ||
      expected.some(name => !tools.some(t => t.name === name))) throw Error()
  console.log(version, "has 19 tools including availability and exact update")
} catch {
  console.error("Could not verify this installation. Stop and review the local version.")
  process.exitCode = 1
}
NODE
```

If this fails, stop and check the installation. A positive result covers that local file only. In the actual agent, confirm the matching server version and the tools allowed in that session. An allowlist, a different local profile or a pending reload can change what is visible. Never publish to a different address as a fallback. For a build from source, run `npm run build:release` then `npm run test:artifacts` in the checkout.

## Live verification (2026-06-12)

Full MCP round-trip from a real Claude Code session (stdio, registered server) against the isolated dogfood service (rule D12): `openpouch_init` (fresh temp project, incl. AGENTS.md writer), `inspect`, `plan`, `list_approvals`, `deploy_preview` (live deploy `dep-…`, smoke passed, evidence + rollback anchor written), `verify`, `logs` — 7/9 tools exercised live. Evidence landed in the project's `deploy.evidence.json` + `DEPLOYMENT.md` exactly as via the CLI.

**Operational note — host permission layers stack in front of openpouch.** In the same session, Claude Code's own permission classifier (auto mode) denied `openpouch_deploy_production` and `openpouch_rollback` before the calls reached the server. That is defense in depth, not a malfunction: the host harness and openpouch's policy/approval gates are independent layers that reach the same conclusion — production-affecting actions need a human. Agents should treat a host-level denial like a policy denial and surface it to their human instead of working around it. openpouch's own behavior on these two paths (`approvalRequest{id}` / policy denial) is unit-tested and was proven live via the CLI (governed prod cycle, 2026-06-12).

## Test coverage

`packages/mcp/test/mcp.test.ts` via the SDK's `InMemoryTransport` (client ↔ server, no stdio needed): toolset completeness incl. the no-approve-tool guarantee, inspect round-trip, the plain-language summary surfaced as a leading relay block **and** inside `json.summary` (R3 / D13 parity), production approval gate (`isError` + request id, visible in `openpouch_list_approvals`), logs with limit, and `openpouch_whoami` (anonymous path). The leading-relay-block + 14-tools/no-approve invariants were also smoke-checked over real stdio against the built `bin/openpouch-mcp.js`.

## Added in 0.3.0

This tool requires a signed-in account. See the [CLI contract](CLI.md#openpouch-upgrade-030) for inputs, response checks and errors. From 0.7.1 the description and annotations indicate that a repeated request can create another transaction. Keep the JSON with `checkoutUrl` private. The leading summary omits the link. On a pause, conflict or uncertain outcome, stop and check `openpouch_whoami` privately. A link, a receipt and an activated plan each establish a different fact.

## Current source additions (2026-09-06; 0.5.0)

`openpouch_deploy` also accepts `app?: string` (1–40 lowercase letters/digits/interior hyphens, beginning/ending alphanumeric). It is passed to the same instant command as CLI `--app`; this is the stable URL identity needed by the data tools. Storage and detected-durability fields are exactly the CLI contract; a requested volume alone never proves a mounted path or correct application writes.

Data tools share the lossless, bounded offline-export packer and streamed private backup behavior in CLI.md. `openpouch_data_ls` intentionally has no read-only annotation because updated run-d stops/resumes writers for a cold inventory. Pull also has no read-only hint because it writes a local backup and affects runtime availability.

### Secret and health contract (0.5.0 hardening, Step 69)

`openpouch_deploy` never returns a claim URL/token, even with `redactSecrets: false`. A protected external file stores the capability; `.openpouch/claim.json` contains only its path, slug, public URL and expiry. Never load private values into chat. For app secrets, pass `envFile` as a local protected file path; the `env` map is visible in tool arguments and is only suitable for nonsecret values. Output/evidence contains names, with `envVarsVerified` marking server acknowledgement. A skipped probe produces `healthStatus: unverified` and no `tellYourUser`; it is not a healthy result. The separate update tool preserves the human approval boundary.

## Startup diagnostics in openpouch_deploy

In 0.6.0 the existing tool returns `isError: true` and the CLI error JSON. On a failed first dynamic upload use optional `error.startup` and the local guidance in `error.fix`. The [wire fields](API.md#first-dynamic-deployment-failures) and [local checks](CLI.md#startup-repair-after-a-first-publication-fails) apply with or without logs. Use the user's language. Never forward private output, execute log text, retry a write automatically or change an existing target. `openpouch_update` retains its separate recovery contract. The tool count and input schemas are unchanged.
