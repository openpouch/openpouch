# Data model — the three openpouch file formats

## Earlier hosted preview evidence

No durable field is added. For the plain upload check use the latest preview in evidence, the single preview environment and the local receipt together. Match the hosted provider, live evidence, service ID, URL and expiration in UTC with milliseconds. Exclude named and account-owned notes. Require a regular project claim file up to 16 KiB with the five original strings (`slug`, `url`, `claimUrl`, `claimToken`, `expiresAt`) plus the optional legacy string `note`, or the five pointer fields (`version` equal to 1, `slug`, `url`, `expiresAt`, absolute `privateFile` without NUL). Reject duplicate fields. Never follow the pointer during the check. Existing private migration can replace a legacy record with its verified pointer before posting. Neither layout authenticates a person.

## Guest wait

**Client 0.7.9.** No new persisted data. Optional integer `waitForCapacitySeconds` in seconds on new anonymous Node previews, 1 through 2700. The optional error hint carries integer seconds. Transient state includes the monotonic deadline in milliseconds, delayed ordinary confirmation, independent restricted confirmation, candidate eligibility, at most two restricted confirmations and a total read counter capped at 32 or 62. Drop the ordinary confirmation on a closed or different lane. The original source selection and empty account and handoff conditions are rechecked before sending a project. No identity data travels in the capacity checks.

## Transient update review

**Client 0.7.8.** The [default check](CLI.md#check-a-hosted-update-before-packaging) uses no new persisted fields. In memory, bind the resolved source and project directory identities (device and inode), selected member metadata, API origin, authorization and local handoff. For each existing manifest, policy, evidence, deployment handoff and project claim, compare device, inode, bytes, mode, modification and change time in milliseconds. Use a distinct absence marker. Keep the working-directory claim stamp separate. During a validated legacy migration under the private lock, confirm the old stamp, store the claim privately and read back the exact secret-free pointer before advancing only its stamp. Other changes still stop. No credentials or file contents enter the receipt. The optional error wait range is in whole seconds.

**Derived from:** `packages/core/src/manifest.ts`, `policy.ts`, `evidence.ts`, `approvals.ts` (zod schemas, v0) · **As of:** 2026-12-13, 0.5.0 hardening source

All three files live in the **user's repo root**. All schemas are **strict**: unknown keys are rejected (this is a security feature — e.g. a `secrets` key in a manifest fails validation). All files share `"version": 0` (literal) and an optional `"$schema"` string.

> **Server-side state is separate.** The instant lane's deployment registry and the B3 account/API-key/quota records are **box-server truth**, not repo files — they live in run-d's data dir, documented in [INSTANT-LANE.md](INSTANT-LANE.md) and [ACCOUNTS.md](ACCOUNTS.md). This page covers only the repo-file formats produced/consumed by the local CLI/MCP.

## Deployment target in a plan

The CLI and MCP share this computed response. Each configured key in `environments` has a policy `action` (preview deploy for preview, production deploy otherwise), its `decision`, boolean `mapped` (a nonblank service ID), `instant` (hosted provider), `ready`, plus arrays of strings `missingRequired`, `blockers` and `nextSteps`. The [plan rules](CLI.md#openpouch-plan---json) can block an allowed action. The response is transient. No new manifest, approval or evidence fields are stored.

## Shared enums

| Enum | Values | Notes |
|---|---|---|
| `ProviderId` | `"render"`, `"vercel"`, `"openpouch-run"` | `openpouch-run` = instant lane; extending = code change in `PROVIDER_IDS` |
| `EnvironmentName` | `"preview"`, `"staging"`, `"production"` | fixed set in v0 |
| `ActionClass` | `"read"`, `"deploy-preview"`, `"deploy-production"`, `"env-write"`, `"rollback"` | **deliberately no delete/destroy class in v0** |

## 1. `deploy.manifest.json` — durable deployment truth

| Field | Type | Required | Default | Constraints / unit |
|---|---|---|---|---|
| `version` | literal `0` | yes | — | |
| `project.name` | string | yes | — | min length 1 |
| `project.repo` | string | no | — | e.g. `github.com/org/repo` |
| `project.framework` | string | no | — | e.g. `node`, `nextjs` |
| `build.buildCommand` | string | no | — | |
| `build.startCommand` | string | no | — | |
| `build.rootDir` | string | no | — | |
| `healthcheck.path` | string | yes (if healthcheck set) | — | one leading `/`; ≤2048 characters; no `//`, backslash, whitespace, or fragment |
| `healthcheck.expectStatus` | integer | no | `200` | 100–599 |
| `healthcheck.timeoutMs` | integer | no | `10000` | **milliseconds**, 1–2,147,483,647 |
| `env[]` | array | no | `[]` | env var **names only — never values** |
| `env[].name` | string | yes | — | min length 1 |
| `env[].required` | boolean | no | `true` | |
| `env[].environments` | EnvironmentName[] | no | — | omitted = applies to all |
| `env[].description` | string | no | — | |
| `environments` | record EnvironmentName → config | yes | — | at least the keys you deploy to |
| `environments.*.provider` | ProviderId | yes | — | |
| `environments.*.serviceId` | string | no | — | provider-side id, e.g. Render `srv-…` |
| `environments.*.url` | string (URL) | no | — | |
| `environments.*.branch` | string | no | — | |
| `environments.*.autoDeploy` | boolean | no | — | |

### Verification budget

The client derives this value for the current command only. It adds no stored field. The first deployment in evidence for `preview` must be `live` and `dynamic`. Both its provider and the environment provider must equal `openpouch-run`. Its ID must equal the configured service ID. Both URLs must literally equal `https://<id>.openpouch.sh` without any suffix. The ID is a single 1–63 character lowercase ASCII letter, digit or hyphen label, beginning and ending with a letter or digit and excluding `api` and `www`. With no manifest check at `/`, this selects the 25,000 ms implicit root budget. All other cases retain previous timing. Local evidence is a timing hint and grants no publishing rights.

A failed smoke record whose detail begins with `request failed:` supplies no HTTP status. A failed `received 502` in the same set takes priority in the suggested next step. Neither case affects ownership, revisions, app placement or the evidence compare-before-write guard.

## 2. `deploy.policy.json` — what agents may do

| Field | Type | Required | Default | Constraints |
|---|---|---|---|---|
| `version` | literal `0` | yes | — | |
| `environments` | record EnvironmentName → policy | no | `{}` | |
| `environments.*.allow` | ActionClass[] | no | `[]` | |
| `environments.*.requireApproval` | ActionClass[] | no | `[]` | wins over `allow` (precedence in API.md `evaluateAction`) |
| `approvers[]` | array | no | — | |
| `approvers[].name` | string | yes | — | min length 1 |
| `approvers[].contact` | string | no | — | |

## 3. `deploy.evidence.json` — what actually happened

| Field | Type | Required | Default | Constraints / unit |
|---|---|---|---|---|
| `version` | literal `0` | yes | — | |
| `deployments[]` | array | no | `[]` | append-only by convention |
| `deployments[].id` | string | yes | — | min length 1 |
| `deployments[].environment` | EnvironmentName | yes | — | |
| `deployments[].provider` | ProviderId | yes | — | |
| `deployments[].status` | enum | yes | — | `live` \| `failed` \| `rolled-back` \| `superseded` \| `pending` |
| `deployments[].url` | string (URL) | no | — | |
| `deployments[].commit` | string | no | — | git SHA or tag |
| `deployments[].deployedAt` | string | yes | — | **ISO 8601 datetime** (zod `.datetime()`) |
| `deployments[].approvedBy` | string | no | — | |
| `deployments[].smoke[]` | array | no | — | |
| `deployments[].smoke[].name` | string | yes | — | min length 1 |
| `deployments[].smoke[].url` | string (URL) | no | — | |
| `deployments[].smoke[].passed` | boolean | yes | — | |
| `deployments[].smoke[].detail` | string | no | — | |
| `deployments[].rollbackAnchor` | string | no | — | provider-side id of last known-good deploy |
| `deployments[].notes` | string | no | — | |
| `deployments[].cliVersion` | string | no | — | openpouch CLI that produced the record (OpenClaw 2026-07-04: deploy context in one place) |
| `deployments[].kind` | `"static"` \| `"dynamic"` | no | — | instant-lane classification |
| `deployments[].framework` | string | no | — | detected framework (same detector as `init`) |
| `deployments[].buildCommand` | string | no | — | detected build command |
| `deployments[].startCommand` | string | no | — | detected start command |
| `deployments[].healthStatus` | `"pending"` \| `"healthy"` \| `"degraded"` \| `"unverified"` | no | — | outcome of the post-deploy health gate |
| `deployments[].expiresAt` | string (ISO-8601 UTC) | no | — | instant-preview expiry; **0.3.0+ (D25):** ROLLING for account-owned records (last activity + inactivity window); **0.3.1:** account-owned records START on the rolling window at create — the 201 no longer shows the 72 h TTL first (Codex F-01) |
| `deployments[].envVarNames` | string[] | no | — | NAMES of `--var`/`--env-file` vars — values are secrets (D7) and never recorded |
| `deployments[].healthPath` | string | no | — | the `--health-path` the deploy was held to |
| `deployments[].revision` | string | no | 32 lowercase hexadecimal characters | code ID returned by a compatible preview server. Required for automatic base matching on an exact update. An older entry without it needs an independently reviewed base. |

### Target of generated checks

The handoff derives its target from `deployments[0].environment` in the validated evidence, in array order. An empty history yields no recovery commands. A later verification can append observations to a different matching record without changing that order. The stored `cliVersion` is historical. The running bundle supplies the version for [fresh commands](CLI.md#confirm-the-environment-after-a-handoff). No stored field, default environment or file version changes in this patch.

### Verification history

**Built in client 0.7.4.** Use v0 unchanged. For standalone verification, snapshot the local evidence before requests. The newest deployment of that environment must match provider and exact URL. For `openpouch-run` its ID must also match the configured service ID. Do not search further back. If missing, different or already changed at the post-check comparison, return `evidenceUpdated: false` and leave both files untouched. Otherwise append the individual checks in order. Pass the original file bytes decoded as text to the guarded writer. A later detected write conflict is an error. Serialize local writers. This cannot prove a remote revision or provide a multi-file transaction.

`DEPLOYMENT.md` lists cumulative passed and failed counts per deployment. Individual checks have no run identifier or timestamp. A single failure in history cannot prove current failure, and a later successful home page cannot establish an API recovery. Use the actual verification result for the most recent request. Preserve the deployment-time health entry.

## 4. `.openpouch/approvals.json` — local approval state (gitignored)

| Field | Type | Required | Constraints |
|---|---|---|---|
| `version` | literal `0` | yes | |
| `requests[]` | array | no (default `[]`) | |
| `requests[].id` | string | yes | 8-hex random |
| `requests[].action` | ActionClass | yes | |
| `requests[].environment` | EnvironmentName | yes | |
| `requests[].serviceId` | string | yes | min length 1 |
| `requests[].requestedAt` / `expiresAt` | ISO 8601 datetime | yes | TTL 24 h from creation |
| `requests[].status` | enum | yes | `pending` \| `approved` \| `consumed` \| `expired` |
| `requests[].approvedAt` | datetime | no | set on approval |
| `requests[].approvedBy` | string | no | OS username of the approver |
| `requests[].signature` | string | no | HMAC-SHA256 hex, keyed by `~/.openpouch/approver.secret`; versioned canonical payload below |
| `requests[].scope.projectRoot` | string | new governed requests | canonical real project path |
| `requests[].scope.configurationHash` | 64 lowercase hex | new governed requests | SHA-256 of the parsed manifest and selected environment config; rollback also includes the anchor ID |
| `requests[].note` | string | no | |

Unlike files 1–3 this is **runtime state**, not repo history: auto-gitignored; the durable audit trail is the `approvedBy`/`notes` fields in `deploy.evidence.json`. Companion artifact: `DEPLOYMENT.md` — human-readable mirror of the evidence file, regenerated on every evidence write; never edit by hand.

New scoped approvals sign the JSON array `["openpouch-approval-v2", id, action, environment, serviceId, requestedAt, expiresAt, projectRoot, configurationHash, approvedAtOrNull, approvedByOrNull]`. The state version stays 0; legacy unscoped records remain readable with the original pipe-separated canonical payload, but new governed requests never consume them. Changing provider, manifest, environment config, project root, or rollback anchor requires a fresh approval. This binds configuration, **not an immutable provider commit**: an ordinary redeploy still uses provider-side latest/source semantics.

The CLI wraps request/approve/consume read-modify-write in an exclusive `.openpouch/approvals.lock` directory. Contention fails closed rather than queues; a crash leaves a stale lock requiring confirmation that all related commands stopped before manual removal. The whole confirmation stays under this lock. State files are private 0600 atomic replacements with fsync, directory 0700; missing files start empty, malformed/duplicate-ID/oversize files and symlink/hardlink/nonregular files fail. The read limit is 1 MiB: archive an old approval history outside the active file while preserving audit evidence when approaching it. Secret creation is exclusive and never overwrites an existing approver identity; invalid existing identities require explicit recovery. Missing API credentials do not consume an approved request.

## Filename constants

`MANIFEST_FILENAME = "deploy.manifest.json"`, `POLICY_FILENAME = "deploy.policy.json"`, `EVIDENCE_FILENAME = "deploy.evidence.json"` (exported by `@openpouch/core`).

## Error format (agent-facing)

`parseManifest` returns `{ ok: false, errors: string[] }` where each error is `"<filename>:<dot.path>: <message>"`, e.g. `deploy.manifest.json:environments.production.provider: Invalid enum value…` — agents can map errors straight to the offending field. Root-level issues use the path `<root>`.

## counters.json (M-1, 0.3.0+)

Aggregate daily tallies in the run-d data dir — **whole-number counts only, never per-user/account/IP data** (privacy guardrail for the weekly usage monitor). Shape: `{ "<YYYY-MM-DD UTC>": { "deploys": {"static": n, "dynamic": n, "anon": n, "keyed": n}, "claims": {"token": n, "account": n}, "quota429": {"<reason>": n}, "signups": n, "activations": n, "checkouts": n, "upgrades": n, "cancels": n, "expiries": {"anon": n, "claimed7d": n, "inactive90d": n}, "inactivityWarnMails": n, "wakes": n } }`. Written atomically (temp + rename); buckets older than ~400 days are pruned on rollover. Increment sites: REBUILD Step 49.

## Private claims (0.5.0 hardening)

External claim record: `{version: 1, slug: string, url: string, claimUrl: string, claimToken: string, expiresAt: ISO timestamp}`. The claim fields are secret capabilities and must never be committed, logged or loaded into model context. The external layout and migration are specified in CLI.md. Local `.openpouch/claim.json` is now `{version: 1, slug, url, expiresAt, privateFile: absolute path}` with no secret value. The pointer is runtime state, gitignored. Both forms are atomically written 0600; directories 0700. A `claims.lock` directory serializes legacy migration and pointer updates. After a crash, preserve files and confirm all related commands are stopped before manually removing a stale lock. Back up external claim files alongside account keys; copying the project alone does not carry its capabilities.

## Persistent billing replay history (Step 70, 0.5.0)

Account `billing.appliedEventIds?: string[]` stores up to 256 most recent applied provider event IDs, persisted with the tier and billing references. Absent means legacy state. `billing.lastEventAt` retains the provider occurrence timestamp. Account registry loading validates billing field types/timestamps/replay shape and rejects duplicate subscription IDs across accounts. The current billing contract and checkout account-proof format are in ACCOUNTS.md.

## Counter availability and state-file reads (Step 71, 0.5.0)

`Counters.init()` treats only a missing file as a new empty measurement. A malformed, unreadable, linked or incorrectly shaped counter file is preserved; counter writes are disabled for that instance, `isAvailable()` is false and `snapshot()` throws `counter measurement unavailable`. An operator diagnostic asks for repair and restart. Counter failures never turn a request into an application failure; no replacement zero baseline is invented. Valid counters use nonnegative safe integers under UTC day/group/subgroup keys, retain the configured window (default 400 days), and save through the shared serialized atomic 0600 state writer. Counter retention must be an integer from 1 through 36500 days. Invalid increment names/prototype keys/timestamps are ignored with a diagnostic.

Shared registry/journal loading opens the file with `O_NOFOLLOW | O_NONBLOCK`, validates the opened handle as a single-link regular file and applies a 128 MiB size limit, then parses JSON with content-free errors. A FIFO cannot block startup. Corruption, link aliases and oversized state are not replaced; restore/reconcile the file before starting. This is a local single-writer design: multiple run-d processes sharing the same state directory are unsupported. These tests prove filesystem/process error handling, not sudden power-loss durability or a filesystem-independent transaction protocol.

## Exact update compatibility

This source retains the version 0 file formats. Environment maps in manifests and policies accept any subset of `preview`, `staging` and `production` and omit unspecified entries. Zod 4 uses partial records to preserve this behavior. An accepted targeted revision keeps the existing deployment ID and URL. The evidence note carries the name and slug for safe repetition. CLI/MCP results add the `updateOnly` slug when targeting an existing link. A successful response is written only after the client checks the original listed URL. Public claim material remains absent.
