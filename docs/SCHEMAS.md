# JSON Schemas — the machine-readable contract

**Reviewed** 2026-12-21 (0.7.0) · **Location:** [`docs/schemas/`](schemas/) · **Live URLs:** `https://openpouch.dev/docs/schemas/<name>.schema.json`

Use these JSON Schema 2020-12 contracts for the results below. The availability contract is embedded in OpenAPI. Check the command documentation for other operations.

| Schema | Produced by | Notes |
|---|---|---|
| [`deploy.schema.json`](schemas/deploy.schema.json) | `openpouch deploy [dir] --json` · MCP `openpouch_deploy` | success shape; claim fields exist only on ANONYMOUS deploys (there: exactly one of `claimUrl` / `claimUrlRedacted`); `ownership` + `expiryPolicy` since 0.3.1 — account-owned deploys carry no claim fields and `claimUrlIsPrivate` became conditional (was required ≤0.3.0) |
| [`verify.schema.json`](schemas/verify.schema.json) | `openpouch verify --json --env <name>` · MCP `openpouch_verify` | `ok` is the verdict (false = checks failed, exit 8) |
| [`inspect.schema.json`](schemas/inspect.schema.json) | `openpouch inspect --json` · MCP `openpouch_inspect` | the resume surface; optional top-level `url` |
| [`logs.schema.json`](schemas/logs.schema.json) | `openpouch logs --json --env <name>` · MCP `openpouch_logs` | instant lane: `[install]/[build]/[app]`-tagged lines |
| [`whoami.schema.json`](schemas/whoami.schema.json) | `openpouch whoami --json` · MCP `openpouch_whoami` | `account`/`tier`/`usage` present iff `authenticated` |
| [`upgrade.schema.json`](schemas/upgrade.schema.json) | `openpouch upgrade --json` · MCP `openpouch_upgrade` (0.3.0+) | payment is human-only: relay `checkoutUrl`, never pay |
| [`list.schema.json`](schemas/list.schema.json) | `openpouch list --json` · MCP `openpouch_list` | account's own deployments, secret-free |
| [`delete.schema.json`](schemas/delete.schema.json) | `openpouch delete <slug> --json` · MCP `openpouch_delete` | anonymous callers get the error shape (auth) by design |
| [`error.schema.json`](schemas/error.schema.json) | every command on failure | 10-category enum, `fix` always present, optional `suggestedCommand`/`failureLogs` |

## Availability response

The [OpenAPI document](../openapi.json) embeds the response schema at `paths["/api/availability"].get.responses["200"].content["application/json"].schema`. Use that single definition for the eight required fields on the wire and the projected results of CLI and MCP. A successful CLI result also includes `summary`. An error follows [the error schema](schemas/error.schema.json). Check [the decision rules](API.md#public-preview-capacity) before acting. A valid result can report no available space.

`build` follows `static` or is `disabled`. When `build` is `disabled`, `dynamic` must also be `disabled`. Otherwise `dynamic` tracks `build`, except that it can be `full` while `build` is `open`. Version 1 accepts five known strings per field before these cross-field checks. A schema validator works on parsed data. Reject oversized responses, duplicate keys and invalid UTF-8 while reading. Unknown additive fields must never influence the decision. The [optional hosted extension](API.md#ordinary-guest-placement) requires every documented wire indicator and two fresh reads for an isolated deployment decision. It does not change validation of the eight v1 fields. The optional client output isolatedNode is never trusted as an input on the wire.

## The contract rules

1. **`required` fields are the guarantee.** They are stable API — removing or renaming one is a breaking change and will not happen within a minor line.
2. **Results evolve additively.** New OPTIONAL fields may appear at any time — validate with unknown properties ALLOWED (the schemas deliberately do not set `additionalProperties: false`). If your client rejects unknown fields, it will break on releases that only add information.
3. **`summary` is for humans.** Machine logic should branch on the structured fields, never parse the prose.
4. **Exit codes are part of the contract** — documented in [CLI.md](CLI.md) §Invocation.

## Drift protection

[`packages/cli/test/schemas.test.ts`](../packages/cli/test/schemas.test.ts) validates every published schema against REAL command results produced by the actual command code on every CI run (deploy healthy path, verify/inspect/logs on a deployed project, whoami/list anonymous + authenticated, upgrade authenticated, delete success, and error results across `usage`/`quota`/`auth`). A contract change that isn't reflected here fails the build — the schemas cannot drift into fiction.

The current `deploy` schema adds server-confirmed `storage` and expands `dataDurability`: boolean `ephemeral` distinguishes wholly ephemeral/unverified storage from a confirmed mixed `/data` mount; `mode`, `persistentPaths` and `applicationWritesVerified: false` prevent interpreting a volume flag as proof that every write is durable. Old optional-field responses remain valid.

## Existing links

`list.schema.json` includes the optional account-scoped `app` on each record. `deploy.schema.json` covers both deployment and exact update. An exact accepted update adds `updateOnly` containing the slug. The command checks its equality with `deployment.id` and compares the preflight URL, name and ownership at runtime. JSON schema validates shape and the label alphabet. It cannot verify remote state.

## Local submission stop since client 0.5.1

The optional `error.preflight` in [error.schema.json](schemas/error.schema.json) identifies the selected lane, a reason and `uploaded: false`. It applies to the [checks before the archive](CLI.md#capacity-before-the-archive). Its absence on an error leaves the delivery status unspecified. Do not retry a write on that basis.

## Optional wait in a new guest preflight

Only a dynamic `busy` or `full` preflight with `uploaded: false` can include the closed `wait` object. The lower bound is `minSeconds: 1`. The current maximum for a [new anonymous hosted Node preview](CLI.md#new-anonymous-node-preview-during-temporary-pressure) is `maxSeconds: 2700` from client 0.7.9. Earlier supporting clients and [exact owned updates](CLI.md#waiting-for-an-owned-node-update) report 900. The schema accepts either value for compatibility. Determine the operation from the actual command, never the number alone. An existing wait suppresses this suggestion. It grants no permission or priority.

## Optional first-start observation

The nested `error.startup` object in [error.schema.json](schemas/error.schema.json) follows [the HTTP definition](API.md#first-dynamic-deployment-failures). The outer error remains additive. Clients discard an invalid or extended nested observation in full. An absent observation implies no specific cause. An observed failure can travel without log lines. Never infer that a deployment was unsent from this field.

## Optional private update wait

The bounded wait object on an anonymous refusal remains specific to first deployments. A failed [owned update wait](CLI.md#waiting-for-an-owned-node-update) reports `error.preflight.lane = "dynamic"`, `uploaded = false` and a reason such as `timeout`, `unknown`, `cancelled`, `disabled`, `unavailable`, `check-owner` or `files-changed` when this check stops the operation. It never uses the anonymous wait offer. The [older hosted controller](API.md#older-hosted-controller) uses this same owned-update result. The ordinary usage, authentication, selection and post-upload errors still apply.
