# API reference — `@openpouch/core`

## Is the last public preview still temporary?

The optional `RunAdapter.stillTemporary({ slug, url, expiresAt }, signal?)` returns a promise of a boolean. For the exact hosted base only, validate the slug, canonical matching HTTPS address and ISO expiration locally. Read public `GET https://openpouch.sh/api/deployments/{slug}` without a key, cookies, redirect, body, account lookup or request to the app. Use no-store and a six-second deadline per read with cancellation.

Require a non-redirected 200 with a bounded 4096-byte UTF-8 JSON object, exactly `ok: true` and `deployment`. Require exactly seven fields on the latter. Both `id` and `slug` must match, `url` and `expiresAt` must agree with the receipt, `createdAt` must be a canonical UTC string earlier than expiry, `status` must be `live` and `claimed` must be false. Treat any other result, missing method, transport error or ambiguity as insufficient. The flag alone does not establish an account relationship. There is no new endpoint, reservation or write.

## Guest capacity read

Client 0.7.12 can use a remaining ordinary read near the end of a requested wait of up to 900 seconds. A short wait on a new guest preview can stagger the second check of an eligible restricted offer. See [the intervals and caps](CLI.md#new-anonymous-node-preview-during-temporary-pressure). The clock, cancellation, read limits and single-upload guard also apply to these checks.

Client 0.7.9 keeps `validWait(seconds: number, guest = false): boolean` strict. Accept integers in 1 through 900 or through 2700 only with `guest` true. `nodeAdmission(read, opts, timer?)` performs [bounded reads](CLI.md#new-anonymous-node-preview-during-temporary-pressure) with the existing public availability shape and anonymous adapter. Return validated availability or a local timeout or cancellation. Throw on invalid budgets or unusable replies. No change to HTTP paths, payloads, result codes or the one authorized upload. The guest-specific bound in [error output](SCHEMAS.md#optional-wait-in-a-new-guest-preflight) is a client capability. It never grants access.

## Client checks before an exact update

**BUILT in client 0.7.8.** A qualifying [hosted update](CLI.md#check-a-hosted-update-before-packaging) now uses the [existing advisory endpoint](#owned-update-capacity) by default. It uses the owner's existing credentials on that origin. The [compatibility read](#older-hosted-controller) is anonymous and is permitted only on the documented missing-route response. An early stop is a local client result. There is no new HTTP status, server lease, queue or service entitlement. A later write can still lose a race.

## A request was still using this exact link

**Built in this revision.** The client may explain one previously ambiguous hosted 409. This is diagnostic only. The adapter binds a Boolean to its own thrown error in a process-local WeakMap, with no identity, persistence, tracking, additional requests or changes to successful responses. `activeUpdateHint(error)` returns locally generated advice only for that very error. Cloning the object, replaying the message or attaching a field to another error cannot supply this signal.

After the usual validated, keyed POST to the exact update route require the canonical hosted base, redirect mode error, an unredirected response at the identical URL, JSON content type and status 409. Use the capacity reader's 4096-byte, strict UTF-8 and duplicate-property limits. Accept just six keys. Require `ok` false, `app` equal to the sent name, `url` equal to the canonical HTTPS origin for the sent slug, `error` equal to “active runtime request — drain connections before updating”, `updateStarted` Boolean and `fix` exactly equal to the corresponding deployed message checked in `reportedStart`. No logs, contradictory hints or extra fields. A malformed response cannot establish a quota result. Only the exact hosted CLI write consumes the observation. See the [safe next step](CLI.md#when-an-update-meets-a-live-request).

Build and verify in isolation using the repository lockfile, `npm run build`, `npm run typecheck` and `npm test -- --maxWorkers=1`. The adapter tests cover origin, response identity, schema, malformed and contradictory responses. CLI and in-memory MCP tests check a single write, both quota outcomes and unchanged local evidence. No live update is required.

## Exact update compatibility

**BUILT in client 0.7.6.** A POST for an authenticated exact update may return HTTP 409 with `error` equal to `this revision needs a different runtime`. The current hosted service could not validate the candidate against the isolated Node profile. This includes an inconclusive compatibility check. It refuses that replacement before publishing it. Do not infer the base changed, infer the precise file responsible, or treat a failed check as guaranteed support on another target.

The run adapter presents `openpouch-run 409: this revision needs a different runtime`. Only while posting to the exact default hosted base (with or without the trailing slash), with authentication, an explicit update target and no attached server logs, the client chooses local compatibility guidance before the general revision conflict check. It keeps the sanitized message, provider error and exit 5. There is no suggested command, retry, new API field, data migration, extra lookup or server requirement. A preflight conflict still stops before an upload. See [the decision procedure](WORKFLOWS.md#when-an-update-needs-a-different-runtime).

## Client handling of owner-only idle metadata

**BUILT in client 0.7.5.** The run adapter types `alwaysOn?: boolean` on the owner list and deployment response, plus `alwaysOnEnded?: true` on the response. A missing property is unknown. The adapter sends only the existing positive request. There is no new HTTP operation. See [the CLI fields](CLI.md#idle-setting-after-an-upload).

In the command, require authentication and an owned live Node result matching the request, valid revision, matching slug and ID, exact HTTPS origin with the slug as its first label, and no claim data. Exact updates already require a new revision and the reviewed URL. A standalone true end marker applies only to exact updates with no explicit request for protection, no previous confirmed false, and no confirmation of continued protection. Do not synthesize a boolean from the marker. Prior protection without an explicit end, conflicting values and malformed metadata must never be treated as permission to try again. A request to stay awake takes precedence over an unexpected end marker. The returned flag is behavioral metadata only.

During a name-only deployment, check the owning app list after the public capacity response. If the selected server is protected or does not report its idle setting, omission stops the upload before packaging with `error.preflight.reason` equal to `exact-required`. A private list failure, ambiguous target or conflicting folder must also stop the update. If the project has a previous preview, [check its saved identity and revision](CLI.md#a-name-after-a-previous-preview). A missing or mismatched handoff or a new name for that preview can stop the upload with `previous-link` and `uploaded: false`. An unused name may proceed on an open host for a new project. An unchanged name is never a substitute for the reviewed exact address and revision.

**Derived from:** `packages/core/src/index.ts` exports · **Core reference dated** 2026-07-02 · Package is `private: true` (bundled into `openpouch`, not published standalone), ESM. Source entry `src/index.ts`; the package `exports["."]` resolves to the compiled `./dist/index.js` (types `./dist/index.d.ts`) — so a consumer imports the built output, not `src`.

## Manifest (`manifest.ts`)

| Export | Kind | Signature / shape | Behavior |
|---|---|---|---|
| `PROVIDER_IDS` | const | `readonly ["render", "vercel", "openpouch-run"]` | source of truth for providers (`openpouch-run` = instant lane) |
| `providerIdSchema` | zod | `z.enum(PROVIDER_IDS)` | |
| `ENVIRONMENT_NAMES` | const | `readonly ["preview", "staging", "production"]` | |
| `environmentNameSchema` | zod | `z.enum(ENVIRONMENT_NAMES)` | |
| `envVarRequirementSchema` | zod | strict object | see DATA-MODEL §1 |
| `healthcheckSchema` | zod | strict object | defaults: `expectStatus 200`, `timeoutMs 10000` |
| `environmentConfigSchema` | zod | strict object | |
| `manifestSchema` | zod | strict object | the full `deploy.manifest.json` schema |
| `parseManifest` | function | `(input: unknown) => ParseResult<Manifest>` | never throws; returns `{ok:true, value}` (with defaults applied) or `{ok:false, errors: string[]}` with `"deploy.manifest.json:<path>: <message>"` strings |
| `MANIFEST_FILENAME` | const | `"deploy.manifest.json"` | |
| Types | — | `Manifest`, `EnvironmentConfig`, `EnvVarRequirement`, `Healthcheck`, `EnvironmentName`, `ProviderId`, `ParseResult<T>` | inferred from schemas |

`ParseResult<T> = { ok: true; value: T } | { ok: false; errors: string[] }`

## Policy (`policy.ts`)

| Export | Kind | Signature / shape | Behavior |
|---|---|---|---|
| `ACTION_CLASSES` | const | `readonly ["read","deploy-preview","deploy-production","env-write","rollback"]` | no destructive class by design |
| `actionClassSchema` | zod | `z.enum(ACTION_CLASSES)` | |
| `environmentPolicySchema` | zod | strict; `allow` & `requireApproval` default `[]` | |
| `policySchema` | zod | strict; `environments` defaults `{}` | the full `deploy.policy.json` schema |
| `evaluateAction` | function | `(policy: Policy, environment: EnvironmentName, action: ActionClass) => PolicyDecision` | pure; precedence: `requireApproval` > `allow` > (read → allowed) > deny (default) |
| `defaultPolicy` | function | `() => Policy` | preview allows `read` + `deploy-preview` + `env-write`; production allows `read` and requires approval for `deploy-production` + `rollback` + `env-write` |
| `POLICY_FILENAME` | const | `"deploy.policy.json"` | |
| Types | — | `Policy`, `EnvironmentPolicy`, `ActionClass`, `PolicyDecision` | `PolicyDecision = "allowed" \| "requires-approval" \| "denied"` |

## Evidence (`evidence.ts`)

| Export | Kind | Shape |
|---|---|---|
| `smokeCheckSchema`, `deploymentRecordSchema`, `evidenceSchema` | zod | strict objects, see DATA-MODEL §3 |
| `EVIDENCE_FILENAME` | const | `"deploy.evidence.json"` |
| Types | — | `Evidence`, `DeploymentRecord`, `SmokeCheck` |

## Adapter contract (`adapter.ts`)

```ts
interface ProviderAdapter {
  readonly id: ProviderId;
  listServices(): Promise<ServiceSummary[]>;
  getService(serviceId: string): Promise<ServiceSummary>;
  getRecentDeploys(serviceId: string, limit?: number): Promise<DeploySummary[]>;
  getEnvVarNames(serviceId: string): Promise<EnvVarStatus[]>; // names/presence ONLY — never values
  getLogs(serviceId: string, opts?: { limit?: number }): Promise<LogLine[]>;
  // write path — callers MUST consult evaluateAction first; adapters execute, they do not decide:
  triggerDeploy(serviceId: string, opts?: { clearCache?: boolean; commitId?: string; environment?: EnvironmentName }): Promise<DeploySummary>; // commitId = provider-portable rollback primitive (redeploy that commit)
  getDeploy(serviceId: string, deployId: string): Promise<DeploySummary>;
}
type AdapterFactory = (config: { apiKey: string; environment?: EnvironmentName }) => ProviderAdapter;
```

## Approvals (`approvals.ts`)

| Export | Kind | Behavior |
|---|---|---|
| `approvalRequestSchema`, `approvalsFileSchema`, `approvalStatusSchema` | zod | see DATA-MODEL §4 |
| `canonicalApprovalPayload(req)` | function | versioned signing payload: scoped requests use canonical JSON including project/configuration and approver identity; legacy records retain the original pipe string (DATA-MODEL §4) |
| `findUsableApproval(file, {action, environment, serviceId, scope?}, now)` | function | approved + exact match + unexpired, else `undefined` |
| `isExpired(req, now)` | function | inclusive at the boundary (`expiresAt <= now` → expired) |
| `APPROVALS_DIR`, `APPROVALS_FILENAME` | const | `".openpouch"`, `".openpouch/approvals.json"` |
| Types | — | `ApprovalRequest`, `ApprovalsFile`, `ApprovalStatus` |

## Evidence IO (`evidence-io.ts`)

| Export | Kind | Behavior |
|---|---|---|
| `readEvidence(dir)` | function | missing file → empty evidence; invalid file → **throws** (never silently overwrite history) |
| `writeEvidence(dir, evidence)` | function | validates, writes `deploy.evidence.json` + regenerates `DEPLOYMENT.md` |
| `appendDeployment(dir, record)` | function | prepends (newest first), then `writeEvidence` |
| `renderDeploymentMd(evidence)` | function | "Currently live" table (latest per environment) + full history list |
| `DEPLOYMENT_MD_FILENAME` | const | `"DEPLOYMENT.md"` |

Supporting types: `ServiceSummary {id, name, url?, branch?, runtime?, suspended?}` · `DeploySummary {id, url?, status: "live"|"building"|"failed"|"canceled"|"queued", commit?, commitMessage?, createdAt, finishedAt?}` · `EnvVarStatus {name, present}` · `LogLine {timestamp?, message}`.

Contract rules: (1) implementations must never return secret values across this boundary; (2) every write operation added in week 2 must consult `evaluateAction` before executing.

## Dependencies

The core package uses `zod ^4.6.7` at runtime. MCP also depends on `@modelcontextprotocol/sdk ^1.32.2`. Development uses TypeScript 5 with strict NodeNext ESM, Vitest 4 and Vite 7. Use Node 20.19+ or 22.12+ from the tested major lines. The committed lockfile pins exact dependency versions.

## Billing routes (0.3.0+; dormant without a configured provider)

- `POST /api/billing/checkout` (Bearer key): `{plan}` → `201 {checkoutUrl, plan, founderPricing, summary}`; unknown plan → `400` with `availablePlans`; billing disabled → `503`. Founder cohort: accounts created before `OPENPOUCH_RUN_BILLING_GA_DATE` check out at launch prices.
- `POST /api/billing/webhook` (public): Paddle-signed (`Paddle-Signature`, HMAC-SHA256 over `ts:rawBody`, small replay window). Idempotent by event id; out-of-order events are ignored via `lastEventAt`; `subscription.canceled` downgrades to `free` NON-destructively; `past_due` leaves the tier to the MoR's dunning. Invalid signature → `403` without detail.

## Commit-based recovery

OpenPouch's governed recovery starts a deployment from the commit on the saved anchor. In the adapter interface this is `triggerDeploy(serviceId, { environment, commitId })`. The provider's native rollback is a separate operation. Check the current release, configuration and data compatibility before either operation.

- **Render.** The adapter issues [Trigger deploy](https://api-docs.render.com/reference/create-deploy) at `POST /v1/services/{serviceId}/deploys` with `commitId` for recovery. A normal deployment omits that field. Render's [Roll back deploy API](https://api-docs.render.com/reference/rollback-deploy) uses a separate path. OpenPouch does not invoke it. A deploy by commit leaves automatic deploys enabled if they were enabled. Check for pending changes.
- **Vercel.** Recovery asks for up to 20 recent deployments scoped to the target, selects the first matching commit and passes that deployment ID to [Create a new deployment](https://vercel.com/docs/rest-api/reference/endpoints/deployments/create-a-new-deployment). Without a matching source it stops. An ordinary production deployment uses the latest eligible production source. It does not promote the preview. [Promotion](https://vercel.com/docs/deployments/promoting-a-deployment) and [Instant Rollback](https://vercel.com/docs/instant-rollback) are separate Vercel operations.
- **Hosted preview.** The hosted service has no Git anchor for this command. Preserve the existing URL and a known good build. See [the recovery decision](WORKFLOWS.md#choose-a-release-you-can-recover).

## Provider target isolation (current hardened source)

The governed pipeline always passes its policy-checked `environment` to `triggerDeploy`, including rollbacks. `createVercelAdapter` and the CLI factory also accept an environment scope for read APIs. Inspect/plan cache adapters per provider **and environment**; logs, deploy and rollback pass the selected scope.

Vercel uses `GET /v7/deployments` filtered by project and target, then checks each result target again (`null` means preview). Redeploy/rollback sources must belong to the same target; unknown/mismatched targets are excluded. A first preview therefore needs an existing preview deployment; production source/env is never silently copied into it. POST `/v13/deployments?forceNew=1` includes project ID and source deployment ID; preview omits `target`, production explicitly sets it, staging explicitly sets staging. An unscoped direct adapter deploy defaults to preview; an explicit option conflicting with adapter scope fails. `clearCache: true` is unsupported and fails instead of being ignored. Polled/rollback records reject a reported foreign project or unverified/mismatched target. Environment presence reporting includes only global variables scoped to the selected target, excluding branch-specific values whose branch was not verified.

`DeploySummary.url?` is the provider's specific deployment URL. For Vercel preview/staging, the governed pipeline uses it for smoke tests, returned evidence and subsequent manifest URL; it never falls back to the production alias. With no reported deployment URL, smoke remains explicitly unverified. Production and service-scoped providers keep their configured URL precedence. A non-production Render/service-scoped mapping that shares the manifest's production service is rejected before policy approval consumption or provider writes; labels alone do not isolate a service.

Contracts checked 2026-09-06 against Vercel's [create deployment](https://vercel.com/docs/rest-api/deployments/create-a-new-deployment) and [list deployments](https://vercel.com/docs/rest-api/deployments/list-deployments) references. Local request-body/target/URL and approval tests use isolated mocks; no new Vercel/Render deployment was executed. The mapping does not prove that an arbitrarily named service is non-production when the owner has not declared that relationship.

### Billing hardening (Step 70, 0.5.0)

`POST /api/billing/checkout` additionally returns 409 for an existing non-cancelled subscription. New checkouts carry a server-authenticated account proof in provider metadata. Webhooks derive the tier from actual price IDs, associate existing subscription IDs before considering metadata, and grant no tier for unproved new account associations or unknown/non-active states. Concurrent billing writes return 503/Retry-After 2; replay history persists with account billing state. Full metadata, state, migration and ignored-event semantics are in ACCOUNTS.md, Billing trust and replay boundaries.

## Exact link updates

Built in 0.5.0 source. The adapter exposes `instantDeploy(bytes, { app, updateOnly, baseRevision, ...options })` and `listDeployments()`. On the owner list, `app` is an optional label distinct from `id` and `slug`. This server advertises `supportsExactUpdate: true` on every owner record. This describes API support only. Before reading a local environment file or uploading, CLI and MCP require this value on the selected record, reject a redirected listing and stop on absent or false support. Revalidate ownership and constraints on POST. A separate POST to `/api/deployments/<slug>/update` uses the ordinary gzipped project tarball and headers. Require a valid Bearer credential and `X-Openpouch-App` (1–40 lowercase letters or digits with internal hyphens). The slug is a single 1–63 character DNS label with the same alphabet, equal to the existing ID. No new name is minted from the folder. The client does not follow redirects.

The owner list and successful deploy responses include `revision`, an opaque code ID of 32 lowercase hex characters. The exact route requires `X-Openpouch-Base-Revision` with that reviewed value. The adapter requires `baseRevision` and `updateOnly` together. No revision header is accepted on ordinary creation or upsert. A name-only replacement still rotates the code revision. This prevents a later stale exact update, but does not make the upsert conditional.

1. Acquire the same deployment mutation lease as create. Validate authentication, request size, environment, paths, flags and app name. Match only a live, unexpired, non-shadow deployment of this account. Require the same name if already named. Otherwise require a name unused on this account. The same label on a different account is independent. Compare the required base to the record inside the lease before build or replacement. Never refresh the base on conflict.
2. Keep the existing app kind. A static build counts as static. A targeted update cannot add a volume. An existing mount, always-on flag, health path and omitted runtime environment survive. Explicit environment replacement follows the usual deploy rules. Any requested paid feature remains subject to tier checks.
3. Existing slots are excluded from per-account and global admission counts only for their own replacement. Size and rate limits still apply. The private shadow, backup and maintenance cutover require temporary disk and can interrupt sessions. Persist the name with publication. Restore the complete prior snapshot on failed acceptance or block further mutations for operator recovery.
4. A confirmed 201 has `ok`, `id`, a new `revision`, `slug`, `url`, `app`, `updated: true`, `ownership: "account"`, `expiryPolicy: "rolling-while-used"`, `expiresAt`, `status: "live"`, `kind`, `storage` and `envVarNames`. There is no claim credential. Verify health separately after acceptance.

| Status | Meaning |
|---|---|
| 400 / 413 | Missing, malformed or misplaced revision, invalid input, archive, option or size |
| 401 / 403 | Missing or invalid owner credential, or a requested paid capability unavailable |
| 404 | Unknown route on an older server, invalid slug, expired, missing, foreign, unbound or internal target |
| 409 | `revision_conflict` for a stale base, busy operation, name conflict, storage attachment or kind mismatch. Only a busy operation is a retry hint. |
| 422 | Rejected update. Check `rolledBack` and `recoveryRequired` when present. Inspect the prior URL and logs. |
| 429 | Account rate or slot limit |
| 500 / 503 | Internal failure, unavailable runtime, capacity or required recovery. Confirm actual state before any retry. |

A timeout, redirect or invalid reply does not establish whether the server committed. Check the original link and account list. Do not retry as a create. `POST /api/deployments` remains the separate create-or-update route.

### Capacity and connection failures

A 503 on upload can mean a full record, port or protected runtime limit, low workspace, an unavailable space check or operator recovery. Preserve the current URL and the backend. A capacity read covers new deployments only. For a replacement, verify the owner, live revision and target. A server may reuse its own deployment and port at capacity. Data writes need separate staging space.

An app-host 502 or interrupted stream is different from a deployment response. The outcome of a forwarded action may be unknown. Never replay it automatically. After a refused or reset connection, a fresh read may wake the same confirmed stopped container. See [connection handling](INSTANT-LANE.md#when-a-preview-stops-answering).

### Checkout availability

A configured provider can keep processing authenticated webhooks while new link creation is paused. New checkout can also return 503 when operation is unsafe or the requested plan plus existing commitments exceeds known hosting limits. No URL is returned on refusal. A link is neither a charge nor a reservation. The paying human completes checkout separately.

## Public preview capacity

**Built and tested with the 0.7.4 clients.** A first look at a new public preview requires no installation, login, project folder or upload. A browser navigation may include normal browser cookies. Use a clean unauthenticated request for automation.

```sh
curl -q --fail --silent --show-error --max-time 6 https://openpouch.sh/api/availability
```

`GET /api/availability` returns a JSON snapshot. The [OpenAPI 3.1 file](../openapi.json) describes just this read. The [catalog](api-catalog.json) points to the exact endpoint, its description and the human guide. Use a trusted client and verify the HTTPS host, method and path. Send no cookies, credentials, query, project path, referrer or request body. Do not follow redirects, forward a session or infer other API operations. For cross-origin browser reads see [the first-party rule](INSTANT-LANE.md). The published schema describes a network read. Reading the schema or catalog makes no call to the API.

1. Require HTTP 200, JSON, `ok: true`, `version: 1`, `scope: "new"`, the two booleans and all three consistent lanes. A successful read carries `Cache-Control: no-store`. Fetch a fresh answer when needed. A timeout, malformed reply, unexpected version, redirect, repeated key, missing field or invalid combination means capacity is unknown. A client following the CLI uses a six-second timeout and a maximum of 4,096 UTF-8 bytes. The local browser checker uses a tighter limit. Do not retry with a project upload.
2. Select the field that matches the actual project. Use `static` for files ready to serve, `build` for a hosted build that outputs static files or `dynamic` for a Node.js server, including APIs and WebSockets. A built frontend connected to a local backend still needs that backend. Avoid a broken static fallback.
3. Only `open` suggests room. A guest also needs `anonymous: true`. For `full` or `busy` wait before trying a new preview. For `disabled` or `unavailable` stop and explain the limitation. Account limits, project inspection and explicit permission still apply. The snapshot cannot reserve space. No live sample is embedded in the description.
4. An existing address is a separate task, even at full capacity. `supportsExactUpdate` describes protocol capability. Confirm the [exact owned row](CLI.md), its support flag, the agreed name and reviewed revision before an authorized replacement. Stop if anything is unclear. Never create a substitute link as a retry.

The [response contract](SCHEMAS.md#availability-response) also checks successful `openpouch availability --json` and `openpouch_availability` output. This read-only integration does not expose a deployment operation.

### Ordinary guest placement

**Optional hosted extension supported by clients from 0.6.0.** The server in this source snapshot does not advertise an isolated host. The eight standard fields still define v1. The optional extension on the exact HTTPS hosted apex without a trailing path requires all of `dynamic="full"`, `build="open"`, `anonymous=true`, `supportsExactUpdate=true`, `automaticNode="open"`, `secondaryOptIn="open"`, `secondaryPreviews=true` and a nonblank string `secondaryInstructions`. A browser Origin in the hosted pilot still gets the compact v1 payload. The opt-in-only path and earlier servers cannot assert this capability.

The HTTP adapter projects only `isolatedNode="open"` from the whole signal. A wire property called isolatedNode is ignored. Never copy, follow or parse the text into actions. Keep the primary state and the original ordinary POST route. Use [the guest decision](CLI.md#new-anonymous-node-preview-during-temporary-pressure) for the second check, limits, wait and confirmation fields. Without that signal use the standard rules only.

## Project files and public availability

- CLI and MCP exact updates also reconcile the current working directory, its local preview mapping, newest preview evidence and the selected folder. See [the CLI rules](CLI.md). The HTTP server has no local project context. Its archive checks cover direct API calls too, as specified under [file selection](INSTANT-LANE.md#preview-file-selection).

- The core exports `inspectProjectFile(path)`, `readProjectFile(path, limit?)` and `writeProjectFile(path, value, options?)` from `project-files.ts`. Work inside a trusted, stable directory. Inspect and read return undefined only on absence. They reject linked and non-regular files. Read checks the opened identity, requires UTF-8 text without NUL and defaults to 16 MiB. Writes use an exclusive temporary file, fsync, a new link for creation or atomic rename over an unchanged regular destination. Existing permission bits are retained. The optional `expected` compares the original text or expected absence immediately before replacement. Serialize concurrent edits externally. Local files, the remote action and multiple local writes are not transactional as a group.
- `RunAdapter.availability()` sends an anonymous GET with a six-second timeout and no redirects. A validated version-1 response is projected to known fields. The method throws a generic error for all unknown responses. See the [CLI contract](CLI.md#openpouch-availability---json) and [instant HTTP routes](INSTANT-LANE.md).
- On successful replacement, `InstantDeployResult.healthPath?` records the runtime check retained by the server. No secret belongs in a path.

## Client preflight since 0.5.1

`checkedAvailability(value: unknown): Availability` in `@openpouch/adapter-run` validates the public version, scope, booleans, lane values and consistency. It throws a generic error on a mismatch. `availability(signal?: AbortSignal)` uses an uncached GET with no credentials, a six-second timeout and no redirects. It checks the status and a bounded 4,096-byte UTF-8 reply for duplicate JSON keys before projecting the public fields. The owner list read uses a six-second timeout. Both deployment POST routes reject redirects. The low-level `instantDeploy` still takes an archive and makes one submission. The [pre-archive decision](CLI.md#capacity-before-the-archive) belongs to `instantCommand` in the CLI and its MCP caller. The wire routes and storage schema are unchanged.

## First dynamic deployment failures

Clients from 0.6.0 also recognize these optional fields from the hosted service. A server built from this snapshot can omit them. `POST /api/deployments` may include `startup` on HTTP 422 after verified cleanup of a new dynamic deployment. The existing `ok: false`, `error` and optional `logs` remain compatible. The isolated Node path reaches the same first-deploy handler. This information is absent from preflight, capacity, recovery and update acknowledgements. A successful response and all routes remain unchanged.

| Observation | JSON fields |
| --- | --- |
| Dependency or build failure | `phase` equals `install` or `build` |
| Last failing readiness check returned another status | `phase` equals `readiness`, `target` equals `root` or `health`, `reason` equals `status`, `status` is an integer 201 through 599 |
| Other failing readiness check | Same phase and target with only `reason` equal to `timeout`, `unreachable`, `stopped`, `missing` or `unverified` |

`root` means GET /, `health` the configured separate path. `timeout` is the response header deadline. `unreachable` covers unusable HTTP responses and transport failures. `stopped` and `missing` require an engine observation. `unverified` means no finer result was established. This describes one observation, with no inference about the root cause or the experience of individual users. The nested record has no additional fields. For example, a missing entry route can produce `{"phase":"readiness","target":"root","reason":"status","status":404}`. Paths, log lines, identifiers and times never become members of this object. Treat the independent log field as potentially sensitive output.

## Owned update capacity

**Optional hosted extension supported by clients from 0.7.0.** The server in this source snapshot does not implement this route. This is an advisory read for a specific owned dynamic link. Make a GET to `/api/deployments/:slug/update-availability` with the owning Bearer key and the same `X-Openpouch-App` and `X-Openpouch-Base-Revision` headers as for [exact updates](#exact-link-updates). Use a bare path with no query. The slug is a lowercase DNS label of 1–63 characters, the app name uses 1–40 and the reviewed revision is exactly 32 lowercase hexadecimal characters. The URL, slug and revision come from the owned list. Keep the requested name for an unnamed link. Never pass credentials to another origin or follow redirects.

A successful 200 response is JSON with exactly nine fields. This example uses a fictional origin.

```json
{"ok":true,"version":1,"scope":"update","kind":"dynamic","slug":"island","app":"game","revision":"1234567890abcdef1234567890abcdef","url":"https://island.example.invalid","capacity":"open"}
```

| Result | Meaning and action |
| --- | --- |
| 401 | No authorized account or the original credential changed. Stop. |
| 400 | Malformed request on this route. Review headers and path. |
| 404 | No matching owned live record, expired link or unsupported route. Stop. |
| 409 | Wrong kind, stale revision, name mismatch or conflict. Compare the source and ownership before a new decision. |
| 200 open | The target can currently fit on its assigned host. Recheck files and ownership, then issue at most one exact POST with the original identity. |
| 200 busy or full | Work is in progress or there is insufficient room. The optional [bounded wait](CLI.md#waiting-for-an-owned-node-update) may repeat only the check. |
| 200 disabled or unavailable | Updates disabled or readiness uncertain. Stop without uploading. |

The adapter rejects responses over 4096 bytes, redirects, malformed bodies, duplicate or extra properties and any difference in the identity. Unknown outcomes stop the wait. This check issues no lease and consumes no deployment or upload. A concurrent deployment can win the place before the POST. Approval, the normal quotas, install validation, backup, live session risks and the final revision check still apply. An unknown POST result must be investigated without replay.

### Older hosted controller

**Built in the client.** For the [reviewed update flow](CLI.md#waiting-for-an-owned-node-update) only, the first response from the canonical hosted origin may be an unredirected HTTP 404 with JSON content type and exactly `{"ok":false,"error":"no such route"}`. Keep the size and duplicate-key checks. This signals the absence of the route, never an authorization. Other 404 bodies, later route loss, custom origins, invalid identities and failures do not enable compatibility. For this one case, use a separate anonymous GET of `/api/availability`, require the exact update capability, and consider only ordinary dynamic availability. The same wait clock, limit and abort signal apply. Re-authenticate the same target before the single revision-guarded POST. No POST is allowed by a public capacity response alone.
