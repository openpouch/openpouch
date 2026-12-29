# Architecture

## Inspect the saved link before admission

`commands/instant.ts` owns the hosted plain-preview decision for both clients. `claims.ts` checks the local receipt. The anonymous Run adapter only reads public deployment metadata. Compare the selected files, project records, account context and endpoint around preparation and the final check. Reuse the normal service admission and single POST. Two metadata reads reduce a race with a concurrent save. Neither is a lock. Existing exact updates retain their own ownership and revision guards.

## Checking before the first upload

The [verified 0.7.11 CLI and MCP tools](HARNESSES.md#use-the-0711-release) share `instantCommand` and `nodeAdmission`. A caller sets an optional budget on a fresh anonymous hosted Node deployment. Public reads, timing and cancellation stay on the client. A second ordinary observation for budgets above 900 seconds can catch a revoked opening. A separate restricted opportunity must meet its own rules. A check holds no server lock, project or place. The command checks the project and credentials again before the only possible POST. There is no background dispatch, retry, new endpoint, new service or change to runtime admission.

## Hosted exact update check

**Client 0.7.8.** Both clients share `instantCommand` and `revisionAdmission`. A quiet local checkout and a unique project match are prerequisites. Capture [the review state](DATA-MODEL.md#transient-update-review) before listing the owner, check source and authorization around the capacity read, package only after an open decision, then verify the owner again. Require the reviewed, unexpired ID, slug, name binding, origin, revision, idle guarantee, live dynamic type and exact update support. Allow a normal wake or sleep of a known hosted runtime. Missing or failed runtime after that first valid state stops. The [client check](API.md#client-checks-before-an-exact-update) neither locks the filesystem nor grants a runtime. The host enforces admission again when receiving the single exact update.

The CLI and MCP share the validated evidence writer in `packages/core/src/evidence-io.ts`. It derives a [target-specific recovery command](CLI.md#confirm-the-environment-after-a-handoff) from the newest deployment. The release builder injects the client version, and the CLI reuses the same command formatter after instant deployment. The provider selection defaults and service API stay unchanged.

Architecture of the 0.5.0 service and 0.7.11 clients. Availability, account, checkout and runtime settings depend on the target service. Check the running service separately.

The CLI and MCP server run locally. Both call the same command handlers; MCP exposes 19 tools and deliberately no approve tool. The core package defines strict manifest/policy/evidence schemas, policy decisions, signing payloads and the provider interface. Three adapters connect to Render, Vercel and openpouch-run. The instant lane's server, run-d, is included in this repository; the optional governed lane controls the user's own provider service.

```text
CLI / MCP → shared CLI command handlers → core policy + schemas
                                      → Render / Vercel adapters → provider API
                                      → run adapter → run-d HTTP
                                                      ├─ accounts / billing / quotas
                                                      ├─ registry / transaction state
                                                      └─ orchestrator → Docker wrapper
Caddy → public/<slug> static copies or run-d → dynamic app container
```

CLI and MCP share one instant health gate, standalone verifier and human summaries. A final HTTP 502 after a successful upload can come from the upstream app or the host. [Current source](CLI.md#http-502-after-deployment) provides guidance only. The verifier [binds local observations](DATA-MODEL.md#verification-history) before and after the network round trip. Neither this rule nor generated hand-off text initiates another deployment.

Repo files `deploy.manifest.json`, `deploy.policy.json`, `deploy.evidence.json` and generated `DEPLOYMENT.md` preserve project mapping and evidence. They are not a guarantee of current provider health. Credentials and claim capabilities belong in protected local files outside the project; approval state is private project-local runtime state. Server truth is separate: accounts, registry, runtime environment, private source, public copies, volumes, transactions and telemetry.

## Rules and limits

- Governed deploy/rollback evaluates policy before the adapter writes. Default previews may proceed autonomously; production requires a scoped signed single-use local approval. This is a local workflow gate, not adversarial proof of human identity against the same OS user. Instant hosting uses account/ownership/quota checks; it is not protected by a remote production-approval service.
- Adapters report env names/presence. CLI/MCP omit claims and issued keys. Secret values still exist in protected runtime storage and can be emitted by arbitrary user application code; known-value log redaction is not a universal secret detector.
- Vercel deployment sources and URLs are environment-scoped. Render preview and declared production cannot share a service ID. A misleading user mapping is not independent proof that a target is non-production.
- Named apps update a stable URL. Builds run separately without the live writable volume; accepted candidates use cold cutover, snapshot and rollback. Downtime is possible. Uncertain rollback blocks mutations for operator recovery.
- Only `/data` on a confirmed persistent mount survives replacement; `/app` and `/tmp` are ephemeral. Static source is private and never the edge's file root. Accepted output is an independent validated regular-file copy.
- Exactly one daemon owns each data directory. Locks are in-process, not distributed. Damaged state fails closed; incomplete journals block startup. Automatic crash recovery, high availability and physical power-loss durability are not claimed.

## Packages and build

| Package | Responsibility |
|---|---|
| core | Zod schemas, policy, approvals, evidence and adapter types |
| adapter-render | service-scoped Render API |
| adapter-vercel | environment-scoped Vercel API |
| adapter-run | hosted instant API, account and data transfer client |
| cli | command parsing, source/data packing, capability storage, local approval and deploy workflows |
| mcp | stdio tools over CLI handlers; no approve/signup/activation secret exposure |
| run | HTTP/account/billing/abuse APIs, persistence, runtime, publication and transactions; no third-party runtime dependency |

Node≥20; TypeScript strict/NodeNext ES2022 with `noUncheckedIndexedAccess`; npm workspaces. Root typecheck and Vitest use source aliases. `npm run build` uses project references to create each package's `dist/`, declarations and source maps. Launchers import compiled output and fail with a build hint if absent. `npm run build:release` additionally bundles CLI and MCP to standalone ESM with esbuild, including Zod/MCP dependencies and the release version. Build is separate from publication.

`npm test` uses an empty temporary HOME and excludes provider credentials. CI installs the lock with scripts disabled, runs typecheck/tests, builds release bundles and checks all four CLI/MCP artifacts on Node20 and22. Real Docker/provider E2Es are separate authorized acceptance, not implied by green mocks. Dependency advisories are dated checks; the patched lock does not promise absence of future vulnerabilities.

## Serving and migration

Caddy serves `public/<slug>` only. `sites/<slug>` and incoming/publication `staging/` have private parents; build output must pass containment, no-link/no-special-file checks before independent publication. Dynamic hosts route through run-d for wake/proxy and WebSockets. Custom health and root must return HTTP200.

Moving from the old `sites` file-server root requires coordinated offline preparation: stop all writers, retain a protected complete backup, run the public-root preparation helper, validate the Caddy root change, then start matching daemon/wrapper and verify actual apps. An old Caddy root with the new source permissions is incompatible. User-facing runtime behavior is detailed in INSTANT-LANE and ACCOUNTS; internal deployment procedures remain private.

Managed team features, remote identity-backed approvals and multi-writer state are planned, not built. Existing billing and paid volume/always-on mechanisms do not imply that those separate products exist.

## Existing-link control path

The targeting path is separate throughout. The CLI uses `--update-only`, MCP exposes `openpouch_update`, and the adapter uses a distinct POST route with redirects rejected. Both clients call the same account-list preflight and require an exact acceptance before writing project evidence. The server repeats ownership and name checks under the mutation lease. See [API](API.md#exact-link-updates). Owner listings carry code revisions. The client matches local or independently reviewed history, and the server repeats the comparison under the lease. A stale handoff cannot use the exact route to overwrite a newer revision.

Upgraded client traffic updates idle/LRU state for the matching container generation. A checkout pause controls creation of new provider links independently of webhook verification. The hosting limits check is a local snapshot. No new service, external telemetry or data schema version is required.

## Decision before submission

Both the CLI and MCP call the instant command. In client 0.7.5 the command for a new preview derives the lane from the reviewed local members, checks the host without sending account credentials and checks for file changes after the read. A full lane with an explicit app name may require an owner list read. Exact updates instead use the account, identity, kind and revision guard. For a new anonymous hosted Node preview, a bounded wait is optional. New previews can repeat public checks before upload. For a [reviewed update](CLI.md#waiting-for-an-owned-node-update), the client uses authenticated checks with a limited read-only fallback for the older hosted service. It rechecks ownership, revision and local inputs before submission. A confirmed compatible limited runtime can admit a small app. The server independently decides admission under its existing lease. See [the full decision procedure](CLI.md#capacity-before-the-archive).
