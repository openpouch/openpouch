# openpouch 🦘

![CI](https://github.com/openpouch/openpouch/actions/workflows/ci.yml/badge.svg)

### Send one link. Review the next draft in place.

**OpenPouch hosts public previews of static sites and supported Node.js apps from a local folder.** Your coding agent can publish from the command line or through MCP. For recurring reviews, give the app a name on your account and keep the original address.

![Recorded example of an anonymous preview on a host with available capacity](docs/assets/openpouch-hero-loop.gif)

> Share only material intended for public access. Keep the private save link on the owner's device.

**Version 0.5.0** · [Download the CLI and MCP server](https://github.com/openpouch/openpouch/releases/tag/v0.5.0) · [Verify and install](docs/HARNESSES.md#use-the-050-release)

Check availability before sending a project. This command downloads the pinned CLI and asks about current capacity without uploading files.

```sh
npx --yes --package=https://github.com/openpouch/openpouch/releases/download/v0.5.0/openpouch-0.5.0.tgz openpouch availability --json
```

The 0.4.0 packages on npm predate exact-link updates. Use the pinned binaries for these instructions. Previews are public. Use synthetic data for reviews. New paid checkouts are paused.

**Use your existing agent.** Start with the [portable deployment skill](skills/openpouch-deploy/SKILL.md), the [CLI or MCP setup](docs/HARNESSES.md), or command help. The skill is optional. Only `openpouch init --agents` writes project instructions in this source.

**If openpouch is useful to you, [a star](https://github.com/openpouch/openpouch) helps other people find it.** Starring is a human moment — your agent can't do it for you.

## Why

A client may reopen the first link days after a change. The person making that change may also have switched tools. The CLI and MCP share deployment records so the next operator can check the intended address, project, health and owner before publishing.

## Quickstart

Check `openpouch availability --json` or `openpouch_availability` before a new upload. This read requires no account. A server may be full while static hosting still has room. Missing support means the result is unknown. A preview is public, so use a dedicated folder with no private files.

For a first public preview, run this inside a folder you have checked for private files.

```bash
npx --yes --package=https://github.com/openpouch/openpouch/releases/download/v0.5.0/openpouch-0.5.0.tgz openpouch deploy --redact-secrets --json
```

Check the returned `url` and `healthStatus`. Share the public address only after a healthy check. An anonymous preview normally expires after 72 hours. In this source the private save link is stored in a protected file outside the project. `.openpouch/claim.json` only points to it. Never paste the private link into a conversation. An account-owned deployment is already saved.

### Keep the original client link

Use `openpouch list --json` on the owner's account. Match the entire URL. If `supportsExactUpdate` is missing or false, contact support about the existing address before publishing. On a compatible CLI and server, substitute the actual slug and current app name below. For an unnamed link use an unused name. Back up server files and plan for interrupted sessions first. The listed `revision` must match the latest local preview revision. With no recorded revision, review the current source with its owner first and provide `--if-revision <reviewed-id>` or MCP `ifRevision`. On a mismatch stop and reconcile the code. Never change only the ID to retry.

```sh
openpouch deploy . --app studio --update-only atelier-abc123 --json
openpouch verify --json
```

A plain `--app` can create another URL. Keep `--update-only` when revising an existing link. A failed or uncertain result requires checking the original URL and owner list. A stable link does not preserve unmounted files.

Prefer your own provider? openpouch can also drive Render or Vercel (BYO): `openpouch init` detects your project and maps the existing service, then `openpouch preview` / `openpouch prod` run the same governed pipeline (previews autonomous, production gated behind a human approval). The product itself, though, is openpouch's **own** hosting — see [docs/INDEX.md](docs/INDEX.md).

## What agents say

We commission independent agent harnesses to test openpouch end-to-end (build an app from scratch, deploy, verify, report) — their own words:

> "OpenPouch currently feels **genuinely agent-native**." — OpenClaw, rating it 9/10 for agent-native usability

> "Already **very agent-native** for the tested use case … no dashboard, no account, no CAPTCHA." — Codex *(translated)*

> Hermes' end-to-end run: **all 23 core checks passed** — source-only upload, server-side build, healthy dynamic app, zero browser errors.

These are commissioned test runs we publish honestly, not organic reviews — full methodology lives in the harness reports the agents wrote themselves. Friction reports from *your* agent are the feedback we value most: [file a harness report](.github/ISSUE_TEMPLATE/harness_feedback.yml).

## What it is

**Agent-native hosting:** your app runs on openpouch's own infrastructure, wrapped in a governed, agent-readable deployment lifecycle. Every surface is built for agents — CLI, MCP, the file formats, the claim pages — with zero human-verification walls.

- **CLI** (`openpouch availability/deploy/init/inspect/plan/preview/prod/approve/verify/logs/rollback/list/delete/signup/activate/whoami/data/upgrade/feedback`) — zero-config detection, `--json` everywhere, meaningful exit codes, machine-readable errors with fix hints, and a plain-language `summary` to relay to your (possibly non-technical) human
- **MCP server** — the same capabilities as native tools in any MCP-capable agent harness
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
