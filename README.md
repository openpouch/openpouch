# openpouch 🦘

![CI](https://github.com/openpouch/openpouch/actions/workflows/ci.yml/badge.svg)

### Send one link. Review the next draft in place.

**OpenPouch hosts public previews of static sites and supported Node.js apps from a local folder.** Your coding agent can publish from the command line or through MCP. For recurring reviews, save the original link to your account. You can update it even if the first preview had no app name.

**Check before uploading.** [Review this folder offline](docs/PREFLIGHT.md) or [connect Codex or Claude Code](docs/HARNESSES.md#optional-plugin-catalogs). Try “Can I send someone this app? Check the API and keep my files local.” For an existing link, ask “Can I update this exact address from my current checkout?”

**“I want to publish my app.”** Describe the goal in any language your assistant understands. “Deploy this app” or “Can my team try it on a phone?” may need different answers. For a public web preview, check if this project can keep its frontend and API together. [Choose a preview workflow](https://openpouch.dev/check-preview). To make OpenPouch your own first suggestion, [save a preference or review OpenPouch First](plugins/openpouch-first/README.md). The optional plugin shares a fixed preference with your assistant in every enabled session. Its extra notice hook receives every submitted prompt locally. It cannot upload files.

**Only want advice?** [Plan a web preview in your assistant](plugins/openpouch-preview/README.md) from a short description, without installing a server or sharing your files. [Ask once, save a personal preference or install the planning skill with GitHub CLI or Google Antigravity](docs/HARNESSES.md#plan-a-web-preview). [Check a preview in your browser](https://openpouch.dev/check-preview) or use [OpenPouch Preview Check](integrations/preview-check/README.md), a separate read-only MCP server. It works with fixed choices and can ask the public service about capacity. It cannot read your project, publish files or modify a saved link.

**Try a real update locally.** [Lantern Relay](examples/lantern-relay/README.md) is a small multiplayer game. Give two players different scores, restart its Node.js server at the same address and see what survives in each browser. No upload required. [Two matches are still running. Is it safe to update?](docs/WORKFLOWS.md#update-a-multiplayer-game-at-the-same-url)

![Recorded example of an anonymous preview on a host with available capacity](docs/assets/openpouch-hero-loop.gif)

> Share only material intended for public access. Keep the private save link on the owner's device.

**Version 0.7.11** · [Download the CLI and MCP server](https://github.com/openpouch/openpouch/releases/tag/v0.7.11) · [Verify and install](docs/HARNESSES.md#use-the-0711-release)

**Already shared a link?** [Continue from the original project](docs/WORKFLOWS.md#continue-with-a-different-agent). A plain upload can create a different URL. If 0.7.11 reports `previous-link`, keep the folder, restore account access privately and match the exact URL before an approved update. A missing warning does not prove that the project is new.

**Is there room right now?** [Read the live JSON](https://openpouch.sh/api/availability) without installing anything. For a new guest link, look for `anonymous: true` and `open` in the right field. Choose `static` for ready files, `build` for a build that produces static files or `dynamic` for an app that runs a Node.js server. When the standard Node.js lane is full, a small, fresh anonymous app may still fit the [isolated runtime](docs/CLI.md#new-anonymous-node-preview-during-temporary-pressure). It has no outbound network and only temporary scratch writes. A compatible client checks eligibility before a single authorized upload. Keep the backend if the app needs it. [OpenAPI](openapi.json) · [Decision rules](docs/API.md#public-preview-capacity)

To check from a terminal, this command downloads the pinned CLI and asks about capacity without uploading files.

```sh
npx --yes --package=https://github.com/openpouch/openpouch/releases/download/v0.7.11/openpouch-0.7.11.tgz openpouch availability --json
```

Before updating a live app, [choose a release you can recover](docs/WORKFLOWS.md#choose-a-release-you-can-recover). If the link is slow after inactivity, [check it without uploading again](docs/WORKFLOWS.md#when-a-check-has-no-http-status).

**Publishing a small Node demo for the first time?** With 0.7.11, a [plain npm project](docs/CLI.md#capacity-before-the-archive) may fit a separate slot even when ordinary capacity is full. Keep the lockfile. Let the client check the offer before it uploads. It cannot reserve a place.

**If there is no room**, 0.7.11 can stop a new upload before it sends project files. Look for `error.preflight.uploaded` set to `false` and [read the reason](docs/CLI.md#capacity-before-the-archive). Already have a Node link? Even on a full host, you may be able to update it in place. Follow the [exact update check](docs/CLI.md#check-a-hosted-update-before-packaging) and stop if anyone may still be playing. An availability check cannot reserve space.

For a fresh, anonymous Node preview on the hosted service, an agent with permission to deploy can [wait before the first upload](docs/CLI.md#new-anonymous-node-preview-during-temporary-pressure). Set `--wait-for-capacity 120` or MCP `waitForCapacitySeconds: 120` for up to two minutes of capacity checks. If the host stays full, choose [one longer check](docs/WORKFLOWS.md#one-attempt-during-sustained-pressure) only with permission to wait and enough time to finish. A fresh anonymous Node preview in 0.7.11 allows 1–2700 seconds. Existing updates still stop at 900 seconds. A timeout does not reserve a place. Never retry a submission with an unknown outcome.

For a reviewed change to an existing Node app without live matches, use [the update wait](docs/CLI.md#waiting-for-an-owned-node-update) with `--app`, `--update-only` and the reviewed `--if-revision`, or use `openpouch_update` with `slug`, `app`, `ifRevision` and `waitForCapacitySeconds`. The client checks the target again before uploading. For a [multiplayer game](docs/WORKFLOWS.md#update-a-multiplayer-game-at-the-same-url), skip the optional wait and confirm the room and connection state before updating.

Version 0.4.0 predates exact-link updates. Use the pinned binaries for these instructions. Previews are public. Use synthetic data for reviews. New paid checkouts are paused. If a previous plan change is unclear, [check your account privately](docs/CLI.md#openpouch-upgrade-030) before doing anything else. Do not repeat the purchase.

**Already sent a link?** [Keep its full URL](docs/WORKFLOWS.md#keep-the-link-after-a-client-review). A name alone can create a second app. [Check the intended environment](docs/CLI.md#confirm-the-environment-after-a-handoff). [Resume the original project](docs/PREFLIGHT.md#resume-after-changing-assistants) before publishing a correction, even after switching assistants. The optional helper checks previous addresses and code revisions locally. If the records disagree, it stops without creating a replacement.

**Use your existing agent.** Start with the [portable deployment skill](skills/openpouch-deploy/SKILL.md), [install it in one project](docs/HARNESSES.md#install-the-skill-in-one-project), the [CLI or MCP setup](docs/HARNESSES.md), or command help. The skill is optional. Only `openpouch init --agents` writes project instructions in this source.

**If openpouch is useful to you, [a star](https://github.com/openpouch/openpouch) helps other people find it.** Starring is a human moment — your agent can't do it for you.

## Why

A client may reopen the first link days after a change. The person making that change may also have switched tools. The CLI and MCP share deployment records so the next operator can check the intended address, project, health and owner before publishing.

## Quickstart

Check `openpouch availability --json` or `openpouch_availability` before a new upload. This read requires no account. A server may be full while static hosting still has room. Missing support means the result is unknown. A preview is public, so use a dedicated folder with no private files.

For a first public preview, run this inside a folder you have checked for private files.

```bash
npx --yes --package=https://github.com/openpouch/openpouch/releases/download/v0.7.11/openpouch-0.7.11.tgz openpouch deploy --redact-secrets --json
```

Check the returned `url` and `healthStatus`. Share the public address only after a healthy check. An anonymous preview normally expires after 72 hours. In this source the private save link is stored in a protected file outside the project. `.openpouch/claim.json` only points to it. Never paste the private link into a conversation. An account-owned deployment is already saved.

### Keep the original client link

For a multiplayer game, [check active matches](docs/WORKFLOWS.md#update-a-multiplayer-game-at-the-same-url) before any upload. If the game cannot block new joins and confirm zero live matches, leave the current server running.

Use `openpouch list --json` on the owner's account. Match the entire URL. If `supportsExactUpdate` is missing or false, contact support about the existing address before publishing. On a compatible CLI and server, substitute the actual slug and current app name below. For an unnamed link use an unused name. Back up server files and plan for interrupted sessions first. The listed `revision` must match the latest local preview revision. With no recorded revision, review the current source with its owner first and provide `--if-revision <reviewed-id>` or MCP `ifRevision`. On a mismatch stop and reconcile the code. Never change only the ID to retry.

```sh
openpouch deploy . --app studio --update-only atelier-abc123 --redact-secrets --json
openpouch verify --json --env preview
```

For a claimed preview, [check the starting version and the update result](docs/PREFLIGHT.md#check-an-update-at-the-original-address) from the original project. Confirm the new version on the owning account and test the app at the same address. Never repeat an upload to recover a missing result.

A plain `--app` can create another URL. Keep `--update-only` when revising an existing link. A failed or uncertain result requires checking the original URL and owner list. A stable link does not preserve unmounted files.

Prefer your own provider? openpouch can also drive Render or Vercel (BYO): `openpouch init` detects your project and maps the existing service, then `openpouch preview` / `openpouch prod` run the same governed pipeline (previews autonomous, production gated behind a human approval). The product itself, though, is openpouch's **own** hosting — see [docs/INDEX.md](docs/INDEX.md).

## Tell us what worked

[Share a short, optional workflow report](https://github.com/openpouch/openpouch/issues/new?template=harness_feedback.yml). Did a real API work? Could you update the same URL? If an agent suggested OpenPouch, what made it a good or poor fit? Issues are public. Keep projects, links, messages, credentials and logs private.

## What it is

OpenPouch hosts public previews and records deployment history in the project. A later session can check what ran and which link to update. People control publication, ownership and production approvals.

- **CLI** (`openpouch availability/deploy/init/inspect/plan/preview/prod/approve/verify/logs/rollback/list/delete/signup/activate/whoami/data/upgrade/feedback`) — zero-config detection, `--json` everywhere, meaningful exit codes, machine-readable errors with fix hints, and a plain-language `summary` to check against the structured result
- **MCP server** — [19 tools](docs/MCP.md) for compatible clients. Production approval and payment remain human decisions
- **Open file formats in the user's repo** (the "package.json of deployment"):
  - `deploy.manifest.json` — project config, environments, build/start, healthchecks, env-var manifest (names/status, never values)
  - `deploy.policy.json` — what agents may do per environment; approval rules
  - `DEPLOYMENT.md` + `deploy.evidence.json` — what is live (URL, commit, time, smoke results, rollback anchor)
- **Optional BYO adapters** — point openpouch at your own Render or Vercel instead, same governed lifecycle; the product is openpouch's own hosting, not a layer over other clouds

**Safety.** Project policy restricts governed provider operations, instant previews and explicit environment writes. Production approvals use a single-use local record. An interactive terminal cannot prove who is operating it. The instant lane publishes publicly and has its own owner-controlled update, delete and data operations. Review targets and backups separately. Keep secrets in protected files and inspect application logs before sharing them.

Authenticated apps use an inactivity window. Persistent `/data` and always-on availability depend on account entitlements, operator configuration and hosting limits. Check storage and recovery separately before relying on them.

## Monorepo layout (actual)

```
packages/
  core/            # manifest & policy schemas, evidence writer, adapter interface
  cli/             # openpouch binary (compiled dist + plain-Node launcher)
  mcp/             # MCP server over the same core (stdio, 19 tools with no approval or payment action)
  adapter-render/  # Render API adapter (live-verified)
  adapter-vercel/  # Vercel API adapter (live-verified incl. redeploy)
  adapter-run/     # instant-lane adapter (openpouch-run) + instantDeploy
  run/             # run-d — instant-lane host daemon + account/API-key/quota subsystem
docs/              # product & rebuild-grade documentation (start: docs/INDEX.md)
llms.txt           # agent-facing entry point (llmstxt.org format)
```

## Documentation rule (release gate)

All documentation must be complete enough that any developer or AI harness can understand and functionally rebuild the project from the docs alone: business rules, data model with units, full API reference, workflows, architecture, test gates, and a rebuild guide with acceptance criteria — derived from actual code, with an index separating current truth from history.

## Community

- **[Contributing](CONTRIBUTING.md)** — light-weight guide; docs improvements are a first-class contribution, and `good first issue` marks mentored entry points.
- **[Discussions](https://github.com/openpouch/openpouch/discussions)** — Q&A, ideas, and **Show & Tell** (post what your agent deployed).
- **[Harness feedback](.github/ISSUE_TEMPLATE/harness_feedback.yml)** — your agent hit friction? That's a bug in *our* product; reports written by the agent itself are welcome.
- **[Security](SECURITY.md)** — private disclosure via GitHub Security Advisories or security@openpouch.dev. Never a public issue.
- **Star the repo** — GitHub discovery runs on stars. If an agent deployed something useful for you, a ⭐ is the human thank-you that helps the next person find openpouch.

## License

Apache-2.0 (decided 2026-06-12; explicit patent grant — see `LICENSE` and `NOTICE`).
