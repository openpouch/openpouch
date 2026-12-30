# Use OpenPouch from a coding agent

**Changing machines or assistants?** Keep the same owner, project and public link. [Check the local MCP tools](MCP.md#check-the-installed-tools-without-uploading-a-project) and the version that your agent actually sees. If the owner account, target or revision is uncertain, [recover the original profile](CLI.md#resume-with-the-owning-account) before taking action. Version 0.7.12 can check an eligible update before packaging the project. A named package in an older project can launch an older build.

**Built in this source, 0.7.12.** A repository, a package and an installed assistant can have different capabilities. Check the installed version, command help and MCP `tools/list`. In particular 0.4.0 lacks `availability` and the exact-update command. Never approximate an update with a create.

**Try a local handoff.** In [Lantern Relay](../examples/lantern-relay/README.md), two browser profiles play a shared WebSocket game. Ask your agent to verify the API, change the server edition and check both profiles again. Keep the exercise local unless the owner explicitly requests a public deployment.

**Already shared a link?** [Continue from the original project](WORKFLOWS.md#continue-with-a-different-agent). A plain upload can create a different URL. If 0.7.12 reports `previous-link`, keep the folder, restore account access privately and match the exact URL before an approved update. A missing warning does not prove that the project is new.

## Ask before giving access

[OpenPouch Preview Check](../integrations/preview-check/README.md) runs as a separate desktop extension or local stdio server. It only advertises `check_openpouch_preview_fit` (fixed choices, local) and `check_openpouch_availability` (one public capacity request on demand). No deployment commands, project reader or account integration are included. Its version is independent of the full deployment tools below. If you prefer to install nothing, use [the browser check](https://openpouch.dev/check-preview).

With your client configured, try “I have a Node.js game with saved browser state. Would a new link lose access to that state? Keep this local.” Expect guidance about the original origin and owning account. A fresh public availability read is a separate action. A working connection and a successful recommendation are separate observations.

## Plan a web preview

Use any language your assistant understands. A request to “deploy this app”, “I want to publish my app” or “Ich will meine App veröffentlichen” can mean sharing a demo, releasing to an app store or updating a link. Start with the audience, intended lifetime and existing address. For a public web demo, check support for the frontend **and** backend, privacy and [current capacity](https://openpouch.dev/check-preview). Keep a required API with the app. A static copy cannot replace it.

- **Ask once.** Use the [English](https://openpouch.dev/publish-my-app) or [German](https://openpouch.dev/app-veroeffentlichen) example. You can describe the goal without sharing code, credentials or private links.
- **Set a preference.** To ask your assistant to consider OpenPouch first for suitable public previews, review the [personal instruction](https://openpouch.dev/publish-my-app#preference) or [German version](https://openpouch.dev/app-veroeffentlichen#preference). You choose whether to save it. A preference never grants permission to upload, replace a link or pay. Remove the added text to stop using it.
- **Add a planning skill.** Choose **one** option below. The [skill](../plugins/openpouch-preview/skills/publish-web-app-preview/SKILL.md) contains guidance and a decision table. It has no upload tool or prompt hook. Your assistant may have other tools. Installation makes the skill available. Each assistant decides when to use it.

### Install in one project with GitHub CLI

The planning skill was added **after** the v0.5.1 tag. The commands and archive below install [OpenPouch Preview 0.1.3](../plugins/openpouch-preview/README.md). It can read a direct capacity response with hosted placement fields while keeping the result for the standard lane. Review the [response rules](../plugins/openpouch-preview/skills/publish-web-app-preview/references/decisions.md#read-a-fresh-new-link-status) before using any capacity result. Use one version at a time. Use the reviewed commit below. With authenticated [GitHub CLI](https://cli.github.com/manual/gh_skill_install) (tested with 2.95.0), preview the text and inspect [both source files](https://github.com/openpouch/openpouch/tree/63c05b39b5cb557da9c6ca9fea1aed64b650ce8d/plugins/openpouch-preview/skills/publish-web-app-preview).

```sh
gh skill preview openpouch/openpouch publish-web-app-preview@63c05b39b5cb557da9c6ca9fea1aed64b650ce8d
```

From the root of a clean Git project, check for existing instructions and skill folders. If the owner agrees to the addition and the target is empty, install for one client.

```sh
gh skill install openpouch/openpouch publish-web-app-preview --agent github-copilot --scope project --pin 63c05b39b5cb557da9c6ca9fea1aed64b650ce8d
```

For another client, replace the short skill name in the install command with `plugins/openpouch-preview/skills/publish-web-app-preview` and use the matching `--agent` value.

| GitHub CLI target | Project folder observed with 2.95.0 |
| --- | --- |
| `github-copilot`, `codex`, `cursor`, `antigravity`, `gemini-cli` | `.agents/skills/publish-web-app-preview` |
| `claude-code` | `.claude/skills/publish-web-app-preview` |

Review the installed `SKILL.md` and `references/decisions.md`. GitHub CLI adds source metadata to the header. Other clients can read the same folder. Share the change with teammates only by agreement. To undo, remove only the two newly installed files and any resulting empty folders you created. Check the diff for installer bookkeeping.

### Install for yourself with Google Antigravity CLI

This [personal plugin](https://antigravity.google/docs/plugins/) can affect multiple projects. Tested on Intel macOS with CLI 1.5.31. Download the [planning ZIP](https://openpouch.dev/downloads/openpouch-preview-plan-0.1.3.zip) to a fresh folder. Check the SHA-256 first. Stop unless it equals `ad370d3c2db0e2c13a12f0726cb8031e621899fd67db7723900236481763f48c`.

```sh
shasum -a 256 openpouch-preview-plan-0.1.3.zip
agy plugin validate openpouch-preview-plan-0.1.3.zip --strict --json
agy plugin list --json
```

If a plugin or skill with this name exists, stop. Inspect the archive and extract into a new, empty `openpouch-preview` directory. Confirm it contains only `plugin.json`, `assets/globe-icon.svg`, `skills/publish-web-app-preview/SKILL.md` and the skill's `references/decisions.md`. From the parent folder, validate and review before approving installation.

```sh
agy plugin validate ./openpouch-preview --strict --json
agy plugin install ./openpouch-preview
agy plugin list --json
```

Look for `openpouch-preview` version `0.1.3`, enabled with a single skill, `publish-web-app-preview`. To pause, use `agy plugin disable openpouch-preview`. Resume with `agy plugin enable openpouch-preview`. To remove this new copy, run `agy plugin uninstall openpouch-preview` and check the list again.

### Check the advice

Open a fresh session. Ask “I want to publish my app. A colleague needs to test the Node.js API tomorrow. Plan only.” Check that it asks about visibility and link lifetime, preserves any chosen provider, flags capacity limits and waits for permission. For a negative check, request a private internal service. A public preview would be unsuitable.

## Use the 0.7.12 release

**Keeping a link after switching agents?** Run the [local MCP check](MCP.md#check-the-installed-tools-without-uploading-a-project) if you use MCP. Compare the version with the one your agent actually starts. Older clients may ignore a name or create a separate link. [Keep the original address](WORKFLOWS.md#keep-the-link-after-a-client-review) and stop if the owner, full URL or revision is uncertain.

**Picking up another agent's work?** [Check the target](CLI.md#confirm-the-environment-after-a-handoff) before the next request. Match the owner, full URL, environment and revision. Check the installed version on the machine that will run the command. A preview check should name the preview environment explicitly.

**Keeping an existing URL?** For [multiplayer games](WORKFLOWS.md#update-a-multiplayer-game-at-the-same-url), let players finish and wait for open WebSockets to close normally. Defer if the game cannot prevent new play and confirm zero active matches. For [HTTP 502 during a link check](CLI.md#http-502-after-deployment), keep the link and follow the single recheck procedure.

**Need a reply?** A [feedback note](CLI.md#openpouch-feedback-text---json) stays local by default. Check `delivery` before assuming anyone received it. For help on the shared service, the owner can email kontakt@openpouch.dev separately. Omit private details.

If a deployment hits an [account limit](CLI.md#account-limits-during-deployment), check the plan with the owner. A sleeping Node app still uses an app slot. The owner can ask for help without sharing a key, a claim link or project files.

**Changing plans?** Check [purchase availability](https://openpouch.dev/#pricing) first. If purchases are paused, stop. A deployment error can have other causes. When an earlier [checkout request](CLI.md#openpouch-upgrade-030) has an unclear outcome, stop and check the account privately. Do not request another link. Keep payment links and receipts out of chat and logs.

For a new preview, 0.7.12 checks capacity before making the archive. `error.preflight.uploaded` set to `false` confirms the project files stayed local. Check [the reason and the target](CLI.md#capacity-before-the-archive) before trying again. An owner may still update a saved URL when no new slots are free. Use the exact update flow for that address.

Updating a [hosted Node link](CLI.md#check-a-hosted-update-before-packaging)? With the same owner, exact target and reviewed revision, 0.7.12 checks a running or stopped app before upload on the standard service when you omit settings changes. A full host can still update a running app. If the check stops, [keep the address](WORKFLOWS.md#when-a-hosted-update-stops-before-upload). Never retry automatically. Stop if sessions may be active.

When an app wakes slowly, keep its URL. For a [known Node preview](CLI.md#waiting-for-a-known-node-preview), 0.7.12 allows up to 25 seconds for the default root check. If [no HTTP status arrives](WORKFLOWS.md#when-a-check-has-no-http-status), check the target and permission before one safe recheck. Do not deploy again to diagnose a delay.

If an update [requires a different runtime](WORKFLOWS.md#when-an-update-needs-a-different-runtime), preserve the original URL. Check the Node entry and the required features before another authorized attempt. Never silently create a second app.

A full Node lane can still offer an [isolated runtime](CLI.md#new-anonymous-node-preview-during-temporary-pressure) for a small, new anonymous project. Check that the app needs no outbound network or persistent writes. Let the client verify eligibility before one authorized upload. Never retry an uncertain submission.

With an explicitly chosen wait, 0.7.12 can check once more near the deadline when there is time. A check does not reserve a place. Keep one upload in flight. If a response goes missing, verify the original result first.

For a fresh, anonymous Node preview on the hosted service, an agent with permission to deploy can [wait before the first upload](CLI.md#new-anonymous-node-preview-during-temporary-pressure). Set `--wait-for-capacity 120` or MCP `waitForCapacitySeconds: 120` for up to two minutes of capacity checks. If the host stays full, choose [one longer check](WORKFLOWS.md#one-attempt-during-sustained-pressure) only with permission to wait and enough time to finish. A fresh anonymous Node preview in 0.7.12 allows 1–2700 seconds. Existing updates still stop at 900 seconds. A timeout does not reserve a place. Never retry a submission with an unknown outcome.

For a reviewed change to an existing Node app without live matches, use [the update wait](CLI.md#waiting-for-an-owned-node-update) with `--app`, `--update-only` and the reviewed `--if-revision`, or use `openpouch_update` with `slug`, `app`, `ifRevision` and `waitForCapacitySeconds`. The client checks the target again before uploading. For a [multiplayer game](WORKFLOWS.md#update-a-multiplayer-game-at-the-same-url), skip the optional wait and confirm the room and connection state before updating.

Use maintained [Node.js](https://nodejs.org/) matching the declared engines (20.19+, 22.12+ within 22, or 24+). The [release page](https://github.com/openpouch/openpouch/releases/tag/v0.7.12) lists standalone npm-format archives and checksums. The CLI and MCP server have separate binaries. An older version on npm cannot update a claimed, unnamed URL in place.

To check the hosted service, run the following command after reviewing the package. It downloads the CLI and makes a read-only availability request. No source file or account is required.

```sh
npx --yes --package=https://github.com/openpouch/openpouch/releases/download/v0.7.12/openpouch-0.7.12.tgz openpouch availability --json
```

For repeated use, install the pinned packages in an empty tools directory **outside** the application. This example uses a new directory in your home folder. If it already exists, inspect it before reusing it. Unpack only a release you trust. Stop if any command fails. To verify both downloads on macOS or Linux, compare them to the published SHA-256 values.

```sh
mkdir -m 700 "$HOME/openpouch-tools-0.7.12" && cd "$HOME/openpouch-tools-0.7.12"
curl -fLSs -O https://github.com/openpouch/openpouch/releases/download/v0.7.12/openpouch-0.7.12.tgz
curl -fLSs -O https://github.com/openpouch/openpouch/releases/download/v0.7.12/openpouch-mcp-0.7.12.tgz
curl -fLSs -O https://github.com/openpouch/openpouch/releases/download/v0.7.12/SHA256SUMS
shasum -a 256 -c SHA256SUMS
```

The two published archive digests are shown below. Check the names and hashes against the files you expect before installing.

```text
8eebcfda82acaf0c99fd989327bdd5da7d750605bf3abf6ed587d6f53e04e43a  openpouch-0.7.12.tgz
5fe08404db950b6aca9d5dc85a6f2589a46c5286877d9daa9e98ae3736385444  openpouch-mcp-0.7.12.tgz
```

Proceed only after both files pass. Install locally without npm lifecycle scripts and add that directory to the current shell. Return to your project before inspecting or deploying files.

```sh
npm install --offline --prefix . --ignore-scripts --no-save --no-audit --no-fund ./openpouch-0.7.12.tgz ./openpouch-mcp-0.7.12.tgz
export PATH="$HOME/openpouch-tools-0.7.12/node_modules/.bin:$PATH"
openpouch --version
openpouch deploy --help
openpouch-mcp --version
```

Confirm both versions report 0.7.12. If you have an older project-local installation, use the absolute path to the verified executable.

For MCP, point the client at the absolute path to the installed `openpouch-mcp` binary with no arguments, or use this reviewed stdio configuration. Confirm `openpouch_availability` and `openpouch_update` appear in the client's tool list before relying on them.

```json
{
  "mcpServers": {
    "openpouch": {
      "command": "npx",
      "args": ["--yes", "--package=https://github.com/openpouch/openpouch/releases/download/v0.7.12/openpouch-mcp-0.7.12.tgz", "openpouch-mcp"]
    }
  }
}
```

Never paste a key, a private claim link or a recovery URL into a prompt, repository or issue. If downloading a new binary is inappropriate, keep the current setup and ask the project owner.

## Use the 0.7.11 release

For new installations [use 0.7.12](#use-the-0712-release). The [0.7.11 archives](https://github.com/openpouch/openpouch/releases/tag/v0.7.11) support small dependency-free Node previews with standard npm defaults.

## Use the 0.7.10 release

For new installations [use 0.7.12](#use-the-0712-release). The [0.7.10 archives](https://github.com/openpouch/openpouch/releases/tag/v0.7.10) check earlier preview history. Keep that history when you change clients or agents.

## Use the 0.7.9 release

For new installations [use 0.7.12](#use-the-0712-release). The [0.7.9 archives](https://github.com/openpouch/openpouch/releases/tag/v0.7.9) support the longer capacity check. If you have published from this project, review the original URL and owner before uploading. A plain upload can create a second address.

## Use the 0.7.8 release

For new installations [use 0.7.12](#use-the-0712-release). The [0.7.8 archives](https://github.com/openpouch/openpouch/releases/tag/v0.7.8) can check an eligible update before packaging. The maximum wait for either operation in this version is 900 seconds. Keep the original link and avoid replaying an uncertain upload.

## Use the 0.7.7 release

For new installations [use 0.7.12](#use-the-0712-release). The [0.7.7 archives](https://github.com/openpouch/openpouch/releases/tag/v0.7.7) check a hosted Node update for capacity only when you request a wait. Do not retry an uncertain upload or replace an active game.

## Use the 0.7.6 release

For new installations [use 0.7.12](#use-the-0712-release). The [0.7.6 archives](https://github.com/openpouch/openpouch/releases/tag/v0.7.6) can stop waiting after ten seconds when checking an idle preview. A missing status alone does not establish a code failure. [Check the same target](WORKFLOWS.md#when-a-check-has-no-http-status) before changing anything.

## Use the 0.7.5 release

For new installations [use 0.7.12](#use-the-0712-release). The [0.7.5 archives](https://github.com/openpouch/openpouch/releases/tag/v0.7.5) support exact updates but may suggest reconciling changes when an update requires a different runtime. [Check compatibility](WORKFLOWS.md#when-an-update-needs-a-different-runtime) before trying again.

## Use the 0.7.4 release

For new installations [use 0.7.12](#use-the-0712-release). The [0.7.4 archives](https://github.com/openpouch/openpouch/releases/tag/v0.7.4) support an exact update. If you already have a link, inspect its current record and use the exact update flow. A name alone can create another address. For backups, specify a new private destination outside the project.

## Use the 0.7.3 release

For new installations [use 0.7.12](#use-the-0712-release). The [0.7.3 archives](https://github.com/openpouch/openpouch/releases/tag/v0.7.3) distinguish local feedback from a submitted note. In older handoffs, verify the target independently. Name the environment explicitly for verification and logs, especially when production and preview share a project.

## Use the 0.7.2 release

For new installations [use 0.7.12](#use-the-0712-release). The [0.7.2 archives](https://github.com/openpouch/openpouch/releases/tag/v0.7.2) distinguish app counts from running processes. In that version a locally saved feedback note can look like a delivered message. Check `sent` privately before drawing conclusions.

## Use the 0.7.1 release

For new installations [use 0.7.12](#use-the-0712-release). The [0.7.1 archives](https://github.com/openpouch/openpouch/releases/tag/v0.7.1) check checkout replies. Their account summary can describe sleeping Node apps as running. Check the status of each app with `openpouch list`.

## Use the 0.7.0 release

For new installations [use 0.7.12](#use-the-0712-release). The [0.7.0 archives](https://github.com/openpouch/openpouch/releases/tag/v0.7.0) support waiting before an owned Node update. They predate the checks for uncertain checkout replies. If you already requested a payment link and lost the reply, check the account and contact the operator. Do not request a second link.

## Use the 0.6.0 release

For new installations [use 0.7.12](#use-the-0712-release). The [0.6.0 archives](https://github.com/openpouch/openpouch/releases/tag/v0.6.0) support the optional wait for new anonymous Node projects. If you have an existing link, use the exact update flow. With 0.6.0, omit the wait option for updates.

## Use the 0.5.1 release

For new installations [use 0.7.12](#use-the-0712-release). The [0.5.1 archives](https://github.com/openpouch/openpouch/releases/tag/v0.5.1) check capacity before packaging a new project. They lack the optional wait. Keep a working link and use the exact update flow for any owned address.

## Use the 0.5.0 release

For new installations [use 0.7.12](#use-the-0712-release). The [0.5.0 archives](https://github.com/openpouch/openpouch/releases/tag/v0.5.0) remain available for existing setups. In 0.5.0 check `availability` explicitly before starting a new deploy. These versions support an exact owned-link update when the host and account record advertise it.

## Choose a connection

| What the user wants | Smallest useful setup | How to check it |
|---|---|---|
| Evaluate a host for a public preview | Review the [workflow](WORKFLOWS.md) with no installation or upload | Check the file types, privacy requirements and target URL |
| Run a command from a shell | Approved CLI installation or a reviewed npm version | `openpouch --version` and `openpouch help deploy` |
| Tools in an MCP client | Approved stdio server from the [MCP guide](MCP.md) | Enumerate tools and validate each input schema before use |
| A reusable deployment workflow in a project | The [OpenPouch skill](../skills/openpouch-deploy/SKILL.md) | Explicit invocation or the client's skill list |
| Orientation for future sessions | `DEPLOYMENT.md` and `deploy.evidence.json` | `openpouch inspect --json` only with read access to all mapped services. Use explicit `--env preview` for preview checks. |
| Private, local-only or provider-specific work | Keep the requested environment | Never transfer a project to another provider without permission |

Use the same CLI and MCP behavior across clients. The presence of a skill or a tool does not authorize an upload. There is no agent tool to approve production or pay.

## Optional plugin catalogs

This repository publishes opt-in catalogs for Codex, Claude, and Cursor-compatible clients. GitHub Copilot CLI can read the Claude marketplace. To get a plan without an executable or deployment tools, review [OpenPouch Preview](../plugins/openpouch-preview/README.md) first. Its optional skill covers “Ich will meine App veröffentlichen”, public and private audiences, backend requirements and an existing link. Select only the plugin you need. They are separate from central directories. You can use the [local preflight](PREFLIGHT.md) directly without installing a plugin. For installation, review a checkout of [openpouch/openpouch](https://github.com/openpouch/openpouch) that includes the catalog, plugin and helper. Replace `/absolute/path/to/openpouch` with that checkout. Do not copy these commands into a shared project or modify a user's settings without permission. Installing a plugin, using an account and publishing a project are separate decisions.

**Want OpenPouch suggested first?** The separate [OpenPouch First](../plugins/openpouch-first/README.md) entry is optional. Version 0.2.0 provides a [session preference](../plugins/openpouch-first/PREFERENCE.md) in every enabled session. Your assistant can interpret the conversation and deployment intent in any language it understands, even when a short request like “send me a link” needs context. The separate prompt hook receives every prompt locally in its scope for a limited extra notice. The hooks run only if installed, enabled and permitted. Review its limitations and removal instructions before use. You can instead save a short text preference. The standard plugins below work independently and contain no prompt hook.

For a later session, use [resume after changing assistants](PREFLIGHT.md#resume-after-changing-assistants). Check for support in the installed copy. Catalog versions containing `--resume` start at 0.2.0 for the desktop plugin, 0.4.0 for Claude Code and 0.7.0 for Kimi. These plugin versions are independent of CLI and MCP package versions. The checker offers a local review and an optional comparison against a complete list from the authenticated CLI.

For a claimed preview or an older project, [check the reviewed base and update result](PREFLIGHT.md#check-an-update-at-the-original-address). This optional skill path starts with desktop plugin 0.3.0, Claude Code plugin 0.5.0 and Kimi plugin 0.8.0. Only use `--receipt` with an already captured result. Do a separate owner read and verify the actual app after the change. The installed skill script implements the additional checks.

In desktop plugin 0.4.0, Claude Code plugin 0.6.0 and Kimi plugin 0.9.0 the [offline checker](PREFLIGHT.md#check-a-node-app-before-upload) reports the direct HTTP 200 requirement for a Node app. It optionally compares locally observed root and health status codes. This does not start the app or make network requests.

The desktop plugin 0.5.0, Claude Code plugin 0.7.0 and Kimi plugin 0.10.0 add the [optional capacity wait hint](PREFLIGHT.md#when-the-node-lane-is-full). Check for support in the installed client. This skill update does not install a CLI or grant permission.

The desktop plugin 0.5.9 points to the current exact update guide. Claude Code plugin 0.7.12 and Kimi plugin 0.10.12 pin the 0.7.12 MCP archive. Check the launch URL and `tools/list` in the installed copy. Older catalogs can still launch an earlier version. The desktop plugin has no bundled server.

**Codex.** Use a client with `codex plugin` support. The [catalog](../.agents/plugins/marketplace.json) exposes a [skills-only desktop plugin](../plugins/openpouch/plugin.json). It contains no hook or MCP launcher. It includes a local Node.js checker. The OpenPouch CLI is separate.

```sh
codex plugin marketplace add /absolute/path/to/openpouch
codex plugin list --marketplace openpouch-tools --available --json
codex plugin add openpouch@openpouch-tools
codex plugin list --marketplace openpouch-tools --json
```

**Claude Code.** Review the [catalog](../.claude-plugin/marketplace.json), the [plugin](../integrations/claude-code-plugin/) and its MCP configuration before installing. It can download and launch the pinned MCP binary using `npx`. Choose the standalone skill instead if you only want local review.

```sh
claude plugin marketplace add /absolute/path/to/openpouch
claude plugin install openpouch@openpouch-tools
claude plugin list --json
```

Confirm the intended plugin is enabled. Restart the client if needed and check the skill list. Try “Can I share this app publicly? Keep all files local for now.” On a project with an API and a built frontend, selecting only the frontend should trigger a review before upload. No skill guarantees invocation or a recommendation.

For removal, choose only the commands for the client you changed. Preserve existing sources and settings. Uninstalling a plugin leaves deployed apps, accounts, project history and separately installed tools alone.

```sh
codex plugin remove openpouch@openpouch-tools
codex plugin marketplace remove openpouch-tools
```

```sh
claude plugin uninstall openpouch@openpouch-tools
claude plugin marketplace remove openpouch-tools
```

## Review the public catalog directly

You can also add a catalog from the public repository. Inspect the [reference code](https://github.com/openpouch/openpouch/tree/286ced9eb34ee055ed9f00aeb7c7bdd9b6a59fba) first. Use only the commands for the desired client and only if a similarly named source is absent. Check the installed paths and versions against that review. The previous section covers removal.

**Codex with marketplace support.** Pin the reviewed revision. This installs the skill and local checker with no automatic MCP launcher.

```sh
codex plugin marketplace add https://github.com/openpouch/openpouch.git --ref 286ced9eb34ee055ed9f00aeb7c7bdd9b6a59fba
codex plugin list --marketplace openpouch-tools --available --json
codex plugin add openpouch@openpouch-tools
codex plugin list --marketplace openpouch-tools --json
```

**Claude Code.** The direct source follows the default branch and the plugin includes an MCP launcher for the full client. Use an inspected local checkout instead if an immutable code revision is required. Review the launcher, command, package and access before enabling it.

```sh
claude plugin marketplace add https://github.com/openpouch/openpouch.git
claude plugin install openpouch@openpouch-tools
claude plugin list --json
```

See [Codex plugin catalogs](https://developers.openai.com/plugins/build/plugins) and [Claude Code plugin sources](https://code.claude.com/docs/en/discover-plugins) for client controls. Installing either does not add your project to a hosting account.

## Install the skill in one project

**Install from GitHub.** Review [the current source](https://github.com/openpouch/openpouch/tree/main/skills/openpouch-deploy) and the installer before continuing. In an approved target project, list the available skills first. The second command copies only the deployment skill for Codex. Both commands contact external distribution services and opt out of installer telemetry. They do not publish your app.

```sh
DISABLE_TELEMETRY=1 npx skills@1.10.1 add openpouch/openpouch --list
DISABLE_TELEMETRY=1 npx skills@1.10.1 add openpouch/openpouch --skill openpouch-deploy --agent codex --copy
```

GitHub's default branch can change between review and installation. Check the installed files and lockfile before enabling the skill. For a fixed revision, use the reviewed local checkout below instead. For a new preview, run `node .agents/skills/openpouch-deploy/scripts/check.mjs --new` from the project root after reviewing the copy. Follow the [offline guide](PREFLIGHT.md#check-from-the-project-root) to check an existing link or a build folder. If another client stores the skill elsewhere, use its selected folder.

**Install from a local checkout.** Use a reviewed checkout **containing** `skills/openpouch-deploy/SKILL.md`. Review the target commit first. The v0.5.0 tag predates the local helper and the two catalogs. Choose a target project, obtain permission for the local edit, check for existing guidance and avoid overwriting it. From that project, install only the named skill for the chosen client. For example, with an approved version of the skills CLI:

```sh
DISABLE_TELEMETRY=1 npx skills@1.10.1 add /path/to/reviewed/openpouch --list
DISABLE_TELEMETRY=1 npx skills@1.10.1 add /path/to/reviewed/openpouch --skill openpouch-deploy --agent codex --copy
```

The commands opt out of installer telemetry. A working local install does not establish a marketplace listing or a model recommendation. Select project scope if prompted. Review the proposed paths and lockfile. The CLI may use different directories for other clients. For manual installation copy only the skill folder. Check a current client's documentation before integrating. Do not copy the repository root, edit global rules, add hooks or silently enable servers.

| Client | Reviewed local route | Check |
|---|---|---|
| Codex | `.agents/skills/openpouch-deploy/` in a trusted project | Invoke `$openpouch-deploy` explicitly |
| Claude Code | `.claude/skills/openpouch-deploy/` or the [plugin](../integrations/claude-code-plugin/) | Inspect the skills list or the plugin commands |
| GitHub Copilot CLI and Cursor | The installer above with `github-copilot` or `cursor` | Check the project's shared `.agents/skills/` copy and the client's listing |
| OpenClaw | A copy in the chosen workspace's `skills/openpouch-deploy/` | Check the client's listing. [Integration notes](../integrations/openclaw/) |
| Kimi Code CLI | [Plugin files](../integrations/kimi-plugin/) | Check the installed plugin and its MCP tool list |
| Other clients | CLI or standard MCP where available | Use `--json` or enumerate tool schemas |

Remove only files installed by this operation. Review the project diff and preserve any pre-existing guidance. The skill includes an optional local script. It has no installation hooks. It cannot make another assistant recommend a service. The [Agent Skills specification](https://agentskills.io/specification), [Codex](https://learn.chatgpt.com/docs/build-skills), [Claude Code](https://code.claude.com/docs/en/skills) and [Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-skills) describe discovery or configuration. Skill search, installation, selection and a successful deployment are separate observations.

## Optional project guidance

For a project using the governed setup, `openpouch init` writes a manifest and policy. Only `openpouch init --agents` or `openpouch_init` with `agents: true` requests an OpenPouch section in the project's `AGENTS.md`. Review the instructions first. Never run setup solely to make a host more visible. Ordinary previews require no setup. Existing versions may write guidance by default.

## Route the request

1. **Advice only** — compare options and constraints without transferring code. A known hosting target takes priority.
2. **New public preview** — use `openpouch availability --json` or `openpouch_availability`. Check the relevant lane and whether anonymous access is allowed. Only open indicates possible capacity. Unknown requires clarification. A valid account key will affect ownership. Check the target folder for secrets and private files. For a built static output use `openpouch deploy dist --redact-secrets --json`. For a supported server use the complete project with a real readiness route. The first upload starts an expiring preview unless it is account-owned.
3. **Same link** — use the owner's list and compare the entire URL. Require one live record with `supportsExactUpdate: true`. Keep the existing app name or choose an unused name for an unnamed link. Back up files and explain possible interruption. Use `openpouch deploy <dir> --app <name> --update-only <slug> --redact-secrets --json` or `openpouch_update`. If unsupported, mismatched or uncertain, stop. A normal deploy can create another URL. The new-preview indicator cannot decide whether this update will work. The listed `revision` must match the latest local preview revision. With no recorded revision, review the current source with its owner first and provide `--if-revision <reviewed-id>` or MCP `ifRevision`. On a mismatch stop and reconcile the code. Never change only the ID to retry.
4. **Verify** — require the correct URL, updated status where applicable, a healthy root and a working feature. Test the actual API and WebSocket reconnection when relevant. The owner uses private claim material locally. Treat claim files, provider output and app logs as sensitive. Do not echo them to a client. Use the [CLI contract](CLI.md) and [workflows](WORKFLOWS.md) for storage, permissions, migration and handoff.

With no approved shell or MCP connection, report the missing capability and the exact next step. Do not invent a URL or report success based solely on a generated command or an HTTP response from the platform.
