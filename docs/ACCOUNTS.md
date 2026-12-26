# ACCOUNTS — account / API-key / quota subsystem (B3)

**Client 0.7.5.** When a claimed preview lacks a name or local revision, [check the original account and address](WORKFLOWS.md#continue-from-an-older-client) before any replacement. A matching account alone cannot identify the intended source.

**0.5.0, 2026-12-14.** The hosted service supports checked updates to owned addresses. New paid checkouts are paused. Existing subscription notifications are handled separately. GitHub OAuth depends on operator configuration. The source of truth for the implementation is `packages/run/src/`, `packages/adapter-run/` and `packages/cli/` with their tests.

Business rationale + decision live in openpouch's internal decision log: the auth model, launch gating, and the product requirements for agent-first access, abuse control, and no anti-agent barriers.

---

## 1. Why this exists

The instant lane runs anonymous third-party code on openpouch's own (paid) infra. To make that abuse-controllable — and to support paid tiers + billing later — deployments need to be attributable to an **account** with **quotas**. SSOT D16 fixes the model:

- **Agent / daily-operation auth = an openpouch API key.** Headless, durable, no OAuth dance, no CAPTCHA — 1:1 with PRD R8.
- **Account anchor = email OR GitHub** (the human picks; billing/recovery hang off the account).
- **Tiers** with a configurable quota **mechanism**; exact numbers + prices stay open until dogfood (D16).

### Design: tiered, key-optional access (the R5/R8 ↔ D16 reconciliation)

PRD R5/R8 are non-negotiable: "say deploy → the agent deploys, no setup, no account friction," and never a human check. D16 asks for the account/key/quota mechanism and "anonymous instant lane → key-gated." These are reconciled as **tiered, key-optional** access:

1. **No `Authorization` header → the anonymous tier.** Exactly today's behaviour: per-IP rate limiter + the global caps. Deploying needs no account (R5 intact).
2. **A valid API key → that key's account tier.** Higher/configurable quotas, the deployment is owned by the account, usage is metered per account (billing later).
3. **`requireKey` (config, default OFF)** can gate the whole lane behind a key — an abuse lever. Even then it is a **401 with a create-a-key fix**, never a CAPTCHA (R8). This is the "key-gated" capability D16 asks for, built as a mechanism without breaking R5 by default.

A presented-but-unresolvable credential (invalid / revoked / suspended) is a **401**, never a silent downgrade to anonymous (HTTP norm; prevents a suspended account from quietly continuing as anonymous on its own quota).

---

## 2. Data model

Server-side state owned by the single run-d process, persisted as one JSON file written atomically (temp + rename), the same local-first pattern as the deployment registry. Zero native deps (`node:crypto` only). File: `<dataDir>/accounts.json` (`{ version, accounts[], keys[] }`). SQLite is a planned hardening step if volume needs it.

> Accounts are **not** repo files (unlike `deploy.manifest.json` etc. in [DATA-MODEL.md](DATA-MODEL.md)) — they are box-server truth. This is the deliberate SSOT partition.

### `AccountRecord` (`packages/run/src/accounts.ts`)

| Field | Type | Notes |
|---|---|---|
| `id` | string | `acct_<16 hex>`. Stable account id. |
| `status` | `"pending" \| "active" \| "suspended"` | `pending` = email signup awaiting verification; `active` = usable; `suspended` = abuse hold (key auth denied). |
| `tier` | string | Tier name resolved against the server's tier table (default `free` on creation). |
| `identities` | `Identity[]` | One per anchor. Email or GitHub. |
| `createdAt` | string (ISO 8601) | |
| `pendingEmail` | string? | Email path only: the address awaiting verification (canonical lowercase). Cleared on verify. |
| `hashedVerifyToken` | string? | `sha256(token)` of the email-verification token. Cleared on verify. Raw token is never stored. |
| `verifyExpiresAt` | string? (ISO) | Verification deadline (default 24h). |
| `pendingClaim` | `{deploymentId, claimToken}`? | **0.3.0+ (D25):** claim-page signup — bind this deployment when the email verifies (handed back exactly once). |
| `pendingBind` | `{claim, hashedToken, expiresAt}`? | **0.3.0+ (D25):** mail-confirmed bind for an EXISTING account (one-time token, 24h, `sha256` stored). |
| `deployTimestamps` | number[] (ms epoch) | Recent deploy starts, pruned to the rolling 24h window — the only usage state kept here (live/dynamic counts are derived, see §5). |

### `Identity`

| Field | Type | Notes |
|---|---|---|
| `kind` | `"email" \| "github"` | |
| `value` | string | Canonical match key: a lowercased email, or `github:<numericId>`. |
| `label` | string? | Human label (e.g. the GitHub login), never used for matching. |

### `ApiKeyRecord`

| Field | Type | Notes |
|---|---|---|
| `keyId` | string | Public id (hex). Used for O(1) lookup + the `op_live_<keyId>` prefix shown to users. **Not secret.** |
| `accountId` | string | Owning account. |
| `hashedSecret` | string | `sha256(secret)` hex. **The only persisted form of the secret.** |
| `createdAt` | string (ISO) | |
| `lastUsedAt` | string? (ISO) | Updated in memory on each successful resolve; persisted lazily by the next write (best-effort telemetry — no read-path write amplification). |
| `revoked` | boolean | A revoked key never authenticates. |
| `label` | string? | Optional user label (`default`, `github`, `ci`, …). |

### Deployment ownership (`packages/run/src/store.ts`)

`DeploymentRecord` gains an optional `accountId`. A keyed deploy sets it; an anonymous deploy leaves it absent. `Store.countOwned(accountId)` derives `{ live, dynamic }` from the live records — the single source of truth for the concurrency quotas (no duplicated counter to drift).

**Self-service list/delete (Befund #8).** `Store.listOwned(accountId)` returns those live records behind **`openpouch list`**, and `Store.remove(id, { accountId })` is the owner-checked delete behind **`openpouch delete`**: only the owning account may remove a deployment (`not-owner` otherwise), it never falls through to the token path, and an account-owned record can't be tokenlessly deleted via the anonymous claim path (unclaimed anonymous previews require their claim token; claimed anonymous previews require their management token). These surface as the key-gated `GET /api/deployments` + the owner branch of `DELETE /api/deployments/:slug` (see [INSTANT-LANE.md](INSTANT-LANE.md)) and as the agent-usable `list`/`delete` CLI + MCP tools — secret-free (D7), and since deleting an ephemeral preview is not a governed-production action it needs no approval (still no approve tool, D13). This is the self-service answer to a quota `429`: the quota `fix` now points at `openpouch list` → `openpouch delete <slug>`.

---

## 3. API keys (`packages/run/src/auth.ts`)

**Format:** `op_live_<keyId>_<secret>`
- `op_live_` — stable prefix (greppable for secret scanners; fast pre-check before parsing).
- `keyId` — 16 hex chars (8 bytes). Contains no `_`, so the secret splits off unambiguously.
- `secret` — 32 random bytes, base64url (43 chars).

**Hashing:** only `sha256(secret)` is persisted. The full key is returned to the caller **exactly once**, at creation. `keyPrefix(keyId)` = `op_live_<keyId>` is the safe display/log form.

**Verification:** `parseKey` (strict; never throws → null on any malformation) → lookup by `keyId` → `verifySecret` compares `sha256(presentedSecret)` against the stored hash with `crypto.timingSafeEqual` (constant-time). `parseBearer` extracts the credential from an `Authorization: Bearer …` header (case-insensitive).

**Saving a preview in 0.5.0.** A POST to `/api/accounts` optionally includes `claim: {id, token}`. Require a live, unexpired, unclaimed anonymous record, no shadow and a nonempty matching original proof. Use a constant-time comparison. Reject a mismatch with 400 `invalid-claim`. A new signup stores the pending claim. Reissuing signup without a preview clears the previous request. The verification email identifies any requested public host. An existing active account receives a separate, one-time, 24-hour bind email. Both accepted requests return the same 201 body. Neither the request nor email delivery means the preview has been saved.

**Confirming.** The GET form is inert. POST consumes the inbox proof. During verification or bind, check the current preview and proof again under the deployment mutation lease using the current time. Require an active account with a known tier, a free live slot, and a free dynamic slot for a server. Binding an existing preview has no new upload or deployment rate charge. Other billing and running limits still apply to future changes. A successful save starts the rolling inactivity clock, increments the account-claim counter and keeps the original address. The owner chooses an application name during the first exact update. Contact support on an unconfirmed outcome.

**Partial success.** Activation can succeed even when attachment fails. Only return `boundDeployment` after saving the link. Otherwise return `previewNotSaved` with `capacity` (missing tier or insufficient slots) or `unavailable` (including spent, stale, changed or elapsed preview proof). Leave the preview unchanged on these refusals. An existing account's confirmation page issues no key. If a valid link was refused for lack of room, the original private save link can request another email while the preview is still eligible. An old inbox link cannot be reused. Account and deployment files are separate writes. Confirm both outcomes independently after a storage or transport failure.

**Tokens:** `randomToken()` (32 bytes base64url) for email verification; stored as `sha256(token)`, compared with `verifyToken` (constant-time). Single-use: a successful verify clears the stored hash. The instant-lane **claim/mgmt tokens** and the operator **`x-admin-token`** are likewise compared in constant time (`constantTimeEqual`, `packages/run/src/auth.ts`) — an empty `OPENPOUCH_RUN_ADMIN_TOKEN` makes the comparator always false, disabling `/api/admin/*`.

**Secret discipline (global rule 7):** secrets never appear in logs or the public key views; only hashes are persisted; the raw key/token crosses the boundary once (HTTP response / web page / written to a 0600 file by the CLI).

---

## 4. Quota engine (`packages/run/src/quota.ts`)

Pure functions (no I/O, caller passes `now`) so the window math is exhaustively unit-testable.

### `Tier`

| Field | Unit | Meaning |
|---|---|---|
| `name` | — | Tier id. |
| `deploysPerHour` | count | Max deploy starts in any rolling 1h window. |
| `deploysPerDay` | count | Max deploy starts in any rolling 24h window. |
| `maxLiveDeployments` | count | Max concurrently live deployments the account may own. |
| `maxBytes` | bytes | Max upload size per deploy (effective limit = `min(tier.maxBytes, OPENPOUCH_RUN_MAX_BYTES)`; see §7). |
| `maxDynamic` | count | Max concurrently live *dynamic* (container) deployments owned. |

### Default tiers — **PROVISIONAL** (D16: numbers open until dogfood)

| Tier | /hour | /day | maxLive | maxBytes | maxDynamic |
|---|---|---|---|---|---|
| `anonymous` | 10 | 30 | 20 | 25 MB | 3 |
| `free` | 30 | 100 | 50 | 50 MB | 10 |
| `pro` | 120 | 1000 | 500 | 250 MB | 100 |

`anonymous` mirrors today's per-IP instant-lane limits so flipping a key on/off changes only the ceiling, never the agent flow. Numbers are **configurable without a code change** via `OPENPOUCH_TIERS_JSON` (a JSON object `{ [name]: Tier }` that fully replaces the table; an invalid value falls back to the defaults **with a warning**, and the `anonymous` tier must be present).

### `checkQuota(tier, usage, { now, bytes, dynamic })`

Returns `{ ok: true }` or `{ ok: false, reason, status, message, fix, retryAfterMs? }`. Checks in order, every denial agent-readable:

| Order | Reason | HTTP | When |
|---|---|---|---|
| 1 | `too-large` | 413 | `bytes > tier.maxBytes` |
| 2 | `max-dynamic` | 429 | dynamic deploy && `dynamicCount >= tier.maxDynamic` |
| 3 | `max-live` | 429 | `liveCount >= tier.maxLiveDeployments` |
| 4 | `rate-day` | 429 | deploys in last 24h `>= tier.deploysPerDay` (+ `retryAfterMs`) |
| 5 | `rate-hour` | 429 | deploys in last 1h `>= tier.deploysPerHour` (+ `retryAfterMs`) |

`usage` = `{ recentDeploys: number[], liveCount, dynamicCount }`; the server builds it from `AccountStore.usageWindows(accountId, now)` + `Store.countOwned(accountId)`.

---

## 5. HTTP API (run-d)

Base URL = run-d origin (e.g. `https://openpouch.sh`). Every account route is agent-usable — no human check, no CAPTCHA (R8). `Authorization: Bearer <key>` authenticates; `x-admin-token: <token>` gates operator routes (also blocked from the public edge by Caddy).

### Signup + verification (email path)

| Method | Path | Auth | Body | Success | Errors |
|---|---|---|---|---|---|
| POST | `/api/accounts` | none (per-IP rate-limited) | `{email, claim?: {id, token}}` | 201 `{ok, message}` for preview requests. Ordinary new signup also provides `accountId` and optional development-only proof fields | 400 invalid email or preview proof, 409 ordinary existing signup, 429 rate |
| GET | `/api/accounts/verify`, `/api/accounts/recovery`, `/api/accounts/bind` | none | `?account=&token=` | 200 inert HTML confirmation form; no key issuance or state mutation | Invalid proof is checked only on POST |
| POST | `/api/accounts/verify` | email proof | `{account, token, responseFormat?: "html"}` as JSON or URL-encoded form, 64 KiB limit | `200 {ok, key, account, recovered?: true, boundDeployment?, previewNotSaved?}`; HTML when requested | `404 not-found`, `403 bad-token/expired`, `409 already-active` |
| POST | `/api/accounts/recovery` | none, rate-limited | JSON `{email}` | 202 `{ok, message}` for known/unknown addresses and cooldown; no key rotation yet | 400 invalid email, 429 IP limit, mail/storage failure 500 |
| POST | `/api/accounts/bind` | email proof | `{account, token}` as JSON or form | HTML 200 after attachment | 404 absent account or pending proof, 403 invalid or expired proof, 410 unavailable preview, 429 insufficient slots or unknown tier |

`devVerifyToken`/`devVerifyUrl` appear **only** when `OPENPOUCH_RUN_DEV_TOKENS=1` (local/dogfood, since the placeholder mailer doesn't send real email — never enable in production). The first API key is minted on verify and returned **once**.

**`409 exists` fires only for a VERIFIED (or GitHub-linked) email** — one already in the identity index. A repeat `POST /api/accounts` for an email that is still **pending** (signed up but never verified) does **not** create a second account: `createPendingEmail` finds the existing pending record via `findPendingByEmail`, refreshes its verification token + expiry in place, and returns it (`201`, same `accountId`). This both prevents duplicate pending accounts from piling up and doubles as "resend the verification link" (the previously-sent link is superseded). The email send is still per-IP rate-limited.

### Signup (GitHub path) — dormant unless configured

| Method | Path | Behaviour |
|---|---|---|
| GET | `/api/auth/github/start` | `302` redirect to GitHub authorize (with a CSRF `state`); `503` if `OPENPOUCH_RUN_GITHUB_CLIENT_ID`/`SECRET` unset. |
| GET | `/api/auth/github/callback?code=&state=` | Validates `state`, exchanges the code, links-or-creates the GitHub-anchored account, renders an HTML page showing the freshly minted key. `403` on bad/expired state, `502` if the GitHub exchange fails, `503` if unconfigured. |

### Account + keys (authenticated)

| Method | Path | Body | Success | Errors |
|---|---|---|---|---|
| GET | `/api/account` | — | `200 { ok, account, tier, usage }` (usage = liveDeployments, dynamicDeployments, deploysLastHour, deploysLastDay) | `401` |
| POST | `/api/keys` | `{ label? }` | `201 { ok, key, keyId }` (key shown once) | `401`, `400` |
| GET | `/api/keys` | — | `200 { ok, keys: ApiKeyView[] }` (prefix only, never the secret) | `401` |
| DELETE | `/api/keys/:keyId` | — | `200 { ok }` | `401`, `404` |

### Operator (admin-token)

| Method | Path | Body | Effect |
|---|---|---|---|
| POST | `/api/admin/accounts/:id/tier` | `{ tier }` | Set the account's tier (must exist in the table). `400 unknown tier`, `404`. |
| POST | `/api/admin/accounts/:id/status` | `{ status: "active" \| "suspended" }` | Suspend (key auth denied) or reinstate. `400`, `404`. |

### Deploy key-gating

`POST /api/deployments` now reads the bearer:
- No header → anonymous tier (per-IP limiter + global caps, unchanged).
- Header present but unresolved → `401`.
- Valid key → resolve account; if `requireKey` on and no key → `401`. `checkQuota` runs against the account's usage (rate, concurrency, size) **after extraction + classification** (the flow is: read body → global cap → `extractTarball` → `classifyUpload` → `checkQuota`; the classification feeds the `dynamic` flag into the check, and the extracted temp dir is `rm`-ed on a quota denial). On success the record is stamped with `accountId` and the deploy start is metered (`recordDeploy`).
- The global `maxDeployments` / `maxDynamicDeployments` caps still apply to everyone (box disk/RAM protection).

---

## 6. Configuration (env, `configFromEnv`)

| Env var | Default | Meaning |
|---|---|---|
| `OPENPOUCH_RUN_REQUIRE_KEY` | `0` (off) | `1` → require a key on every deploy (lane key-gated). |
| `OPENPOUCH_TIERS_JSON` | — | Full tier-table override (JSON). Invalid → startup error; no silent fallback in run-d. |
| `OPENPOUCH_RUN_VERIFY_TTL_MS` | `86400000` (24h) | Email-verification token lifetime. |
| `OPENPOUCH_RUN_ACCOUNT_PUBLIC_BASE` | `publicBase` | Origin for verification/claim links. |
| `OPENPOUCH_RUN_GITHUB_CLIENT_ID` | `""` | GitHub OAuth app id (empty → GitHub path dormant). |
| `OPENPOUCH_RUN_GITHUB_CLIENT_SECRET` | `""` | GitHub OAuth app secret. **Secret** — provide via env/EnvironmentFile, never in the repo. |
| `OPENPOUCH_RUN_GITHUB_CALLBACK_URL` | `<publicBase>/api/auth/github/callback` | Registered redirect URI. |
| `OPENPOUCH_RUN_DEV_TOKENS` | `0` (off) | DEV ONLY: return raw verify tokens in the signup response. |
| `OPENPOUCH_RUN_SMTP_HOST` | `""` | SMTP server host. **Empty → mailer dormant** (verification emails spool to `mail.outbox.jsonl`). Set it to deliver real email. |
| `OPENPOUCH_RUN_SMTP_PORT` | `587` | `465` = implicit TLS (set `SECURE=1`); `587`/`25` = plain + STARTTLS upgrade. |
| `OPENPOUCH_RUN_SMTP_USER` | `""` | SMTP auth user (AUTH LOGIN). Empty → no AUTH. |
| `OPENPOUCH_RUN_SMTP_PASS` | `""` | SMTP auth password / API token. **Secret** — via env/EnvironmentFile, never the repo. |
| `OPENPOUCH_RUN_SMTP_FROM` | `openpouch <noreply@<baseDomain>>` | From header + envelope sender. |
| `OPENPOUCH_RUN_SMTP_SECURE` | `0` | `1` → connect over implicit TLS (port 465). Otherwise plain + STARTTLS when the server offers it. |

**Mailer.** `createMailer` picks the real `SmtpMailer` when `OPENPOUCH_RUN_SMTP_HOST` is set, else the `OutboxMailer` spool (default-safe — no provider needed). The `SmtpMailer` is **dependency-free** (`node:net`/`node:tls`, so `@openpouch/run` stays zero-dependency) and works with any SMTP provider (Resend, Postmark, SES, Mailgun, Gmail, …) — no lock-in. It refuses to send credentials over a connection that never reached TLS (use port 465 or a STARTTLS server). Activating it is a config-only owner step (provide a provider + credential); no code change.

---

## 7. CLI surface (`packages/cli`)

The agent's credential is resolved from `OPENPOUCH_API_KEY`, then the key file (default `~/.openpouch/openpouch-run.key`, chmod 600; override the path with `OPENPOUCH_KEY_FILE`, honoured by both reading and writing). No key → anonymous (PRD R5). The value is sent as `Authorization: Bearer …` by the adapter and never logged.

| Command | What it does |
|---|---|
| `openpouch signup --email <addr>` | Starts an email signup → a verification link is emailed; prints the account id + the `activate` command. |
| `openpouch signup --github` | Prints the GitHub authorize URL to open in a browser. |
| `openpouch activate --account <id> --token <token>` | Preflights secure storage before consuming signup/recovery proof; saves to 0600 target or protected staging, never emits the raw key. Custom paths require configuring the reader. See [CLI.md](CLI.md) for exact success/failure fields. |
| `openpouch whoami` | Shows the account behind the key (tier + usage), or that the caller is anonymous. Read-only. |
| `openpouch list` | Lists the live instant-lane apps owned by the configured account key (name/kind/status/URL/expiry). Read-only; anonymous → empty with [owner verification guidance](CLI.md#resume-with-the-owning-account). Secret-free (no capability token, D7). |
| `openpouch delete <name>` | Deletes one of your OWN instant-lane apps by name → frees a quota slot (Befund #8). Owner-only (account key, server-verified); an ephemeral preview is not a governed-production action → no approval, agent-usable (D13). |
| `openpouch deploy` | The instant lane — now sends the key if one is configured (deploy runs under the account), else anonymous. |

All outputs carry the universal jargon-free `summary` (PRD R3, [CLI.md](CLI.md) §summary). `--json` and MCP carry the identical structure (D13).

## 8. MCP surface (`packages/mcp`)

- **`openpouch_whoami`** — read-only account status (tier + usage), wrapping the same `whoamiCommand`. Carries the relay `summary` block.
- **`openpouch_list`** — read-only: your own live instant-lane apps (name/kind/status/URL/expiry), wrapping `listCommand`; needs an account key (anonymous → empty with [owner verification guidance](CLI.md#resume-with-the-owning-account)), never a capability token (D7).
- **`openpouch_delete`** (`slug`) — delete one of your OWN apps → frees a quota slot, wrapping `deleteCommand`; owner-only (account key, server-verified). Deleting an ephemeral preview is not a governed-production action → no approval (D13). These three (`whoami`/`list`/`delete`) take no `cwd` (account-scoped or slug-only).
- Signup/activation are **CLI + web only** — they involve a human email or browser step, so they are deliberately not MCP tools. There is still **no approve tool** (D13).

---

## 9. Persistence + files on disk

| File (in `dataDir`) | Content |
|---|---|
| `accounts.json` | `{ version, accounts[], keys[] }` (keys hold only hashed secrets). |
| `mail.outbox.jsonl` | Mailer spool (one JSON line per verification email) — written by the default `OutboxMailer` when no SMTP host is configured. Once `OPENPOUCH_RUN_SMTP_HOST` is set, the `SmtpMailer` delivers real email and this file is no longer used. Lives in the protected data dir. |

## 10. Security model + what's dormant

- **Built + tested, default-safe:** the whole subsystem ships behind defaults that preserve today's behaviour — `requireKey=off` (anonymous lane open, R5), GitHub path dormant (no client id/secret), dev tokens off. M1/M2 behaviour is unchanged when no key is presented.
- **Rolled out (LIVE):** the subsystem is **live on the production box** (server-side rollout 2026-06-30; email signup live 2026-07-01) — `requireKey` stays default-OFF (anonymous lane open, R5); flip it only if abuse demands.
- **Still owner-config (DINO):** (a) **GitHub OAuth app** — register it, set `OPENPOUCH_RUN_GITHUB_CLIENT_ID/SECRET/CALLBACK_URL` (verify on box); (b) **real mailer** — the `SmtpMailer` is **built + live** where `OPENPOUCH_RUN_SMTP_HOST` is set (+ `USER`/`PASS`/`FROM` = an SMTP provider + credential); with no host set the verification link spools to `mail.outbox.jsonl`; (c) **tier numbers/prices** — set after dogfood via `OPENPOUCH_TIERS_JSON`.
- **Suspension nuance:** suspending an account revokes its key auth (its keyed requests → 401). It does not block the same human from deploying *anonymously* (per-IP + global caps still apply, and specific content is handled by report/takedown). Hard per-identity blocking is out of B3 scope.

## 11. How to verify (acceptance)

Run gate 2 (`npm run test`). The subsystem is covered by:
- `packages/run/test/auth.test.ts` — key format, hashing, parsing, constant-time verify (adversarial).
- `packages/run/test/quota.test.ts` — tier defaults, `OPENPOUCH_TIERS_JSON` override/fallback, every quota limit + window.
- `packages/run/test/mailer.test.ts` — `SmtpMailer` against a fake SMTP server: full dialog + verification body, AUTH LOGIN (base64 user/pass), recipient rejection, refusal to AUTH over an unencrypted connection, timeout; `createMailer` picks SmtpMailer vs OutboxMailer by config.
- `packages/run/test/accounts.test.ts` — store: email signup→verify→key, GitHub link-or-create, mint/list/revoke, resolve (malformed/suspended/revoked), usage pruning, persistence round-trip (file never holds a raw secret/token).
- `packages/run/test/accounts-server.test.ts` — HTTP: signup→key→owned deploy, whoami, `requireKey`, per-account quota (max-live 429), key lifecycle endpoints, admin tier/suspend, GitHub OAuth (start 302 → callback key, dormant 503, CSRF), deploy-auth 401 (invalid/suspended key).
- `packages/adapter-run/test/run.test.ts` — client: Bearer threading, whoami/signup/verify, 401→auth, GitHub start URL.
- `packages/cli/test/accounts.test.ts` — whoami (anon/keyed, key threaded), signup (email/github/usage error), activate (writes 0600 key file, secret kept out of JSON).
- `packages/cli/test/summary.test.ts` — the account summaries are jargon-free (R3).
- `packages/mcp/test/mcp.test.ts` — `openpouch_whoami` registered + anonymous path through MCP.

## Account recovery and protected delivery (source, 0.5.0)

`AccountRecord.pendingRecovery?` is `{hashedToken: string, expiresAt: ISO timestamp, requestedAt: ISO timestamp}`. The hash is SHA-256 of a random 32-byte base64url proof; raw proof is used only for delivery. Only an active account with the matching email can obtain one. Lifetime: one hour; per-account request cooldown: 60 seconds. Confirmation via the verification POST consumes it, revokes every previous key, and persists one replacement key in the same serialized save. Invalid/non-finite deadlines are expired; replay cannot mint another key. Apps, identities and tier are retained. Mail transport failures can return 500, so the uniform success response is not a guarantee of resistance to timing or delivery-failure account enumeration.

Verification/recovery/bind GETs are inert escaped forms. JSON/HTML responses set `Cache-Control: no-store`, `Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff`; HTML additionally denies framing. POST credentials come from the body, never query fallback. Browser POST success is the one-time secret display; agents should use `activate` for a private file.

The development outbox is a **sensitive local delivery spool**, not proof of email delivery: it contains verification links. It is opened without following symlinks, rejects hard-linked/non-regular files, and enforces 0600 permissions. Errors propagate. Spooling an inactivity warning deliberately rejects so the expiry sweep cannot mistake it for delivery. Never copy this file into a repo or diagnostics.

### Current configuration/billing parser hardening (2026-09-06 source)

The run-d config loader now rejects malformed tier/billing configuration instead of silently falling back. Tier values must be nonnegative integral counts/bytes; absent optional volume/always-on values still default to zero, but supplied invalid values fail. Billing provider names and price tables are checked without echoing raw input; signature tolerance must be a positive safe integer in milliseconds. The signed-body parser rejects null/array/malformed event or item shapes and invalid event timestamps; invalid time tolerances cannot disable replay checks. Checkout calls have a 30-second timeout and never copy the provider's error body into a user error. No payment or production configuration was changed by this source update.

## Billing trust and replay boundaries (2026-09-06, BUILT, 0.5.0)

The provider signature authenticates delivery from Paddle. It does **not** make browser-editable `custom_data` an authorization source. Tier and founder-price status are derived exclusively from one actual subscription item whose price ID has an unambiguous mapping in configured regular/founder tables. `op_tier` and `op_founder` are informational only. Unknown/multiple items do not grant a tier. Configured price names must exist in the quota table; one price cannot map to two tier names. Enabling billing requires an API key, webhook signing secret, and a nonempty regular price table. Founder-price entitlement additionally requires the account's creation time to precede configured GA cutoff. Object-prototype properties never resolve as configured tiers/prices.

Checkout custom data includes `op_account_proof = HMAC-SHA256(webhookSecret, JSON.stringify(["openpouch-billing-account-v1", accountId]))`. This domain-separated proof authenticates our account reference independently of the Paddle delivery signature; it is kept between the server, checkout provider and local browser, never returned as a CLI/MCP result. New subscription/account associations require the proof. For an already linked subscription, the saved subscription ID → account relationship wins over all custom metadata, so existing subscriptions without the new proof remain serviceable. Duplicate subscription bindings in persisted account state abort boot. A different active subscription cannot replace the current one. Checkout returns 409 when a non-cancelled subscription already exists: use billing support/provider subscription management instead of buying it again. A self-service subscription-change portal remains PLANNED.

Only `active` grants the mapped paid tier. `past_due` retains the existing tier for a previously active subscription; `canceled` changes that linked account to free without deleting apps/data. Other statuses, missing verified bindings, unknown prices and ineligible founder prices are acknowledged as ignored, without changing entitlements. These ignored events need operator reconciliation when they correspond to real payments; acknowledgement is not proof of fulfillment. One in-process billing mutation lease excludes concurrent writes (503 with Retry-After 2 on contention). A failed state write restores the prior in-memory tier/billing state and remains retryable. Applied event IDs are recorded only after successful persistence, with the latest 256 IDs retained in `billing.appliedEventIds`; `lastEventAt` also rejects older events. The process-local replay cache is supplementary, not the only replay protection.

Rollout prerequisites: reconcile existing subscription/account/price mappings through read-only provider records; retain a protected account-registry backup; deal explicitly with pending **old** checkouts that lack the proof before switching; verify configured tariff completeness and founder eligibility. Signing-secret rotation does not break already linked subscriptions, but pending unlinked checkouts created with the previous key require reconciliation or a new checkout. Do not auto-edit production billing state or initiate refunds/charges. Multiple simultaneous unpaid checkout transactions are not yet durably deduplicated; this release blocks an additional checkout once a subscription is linked, and rejects a second active subscription from replacing it. A complete payment, renewal, cancellation and secret-rotation drill on an approved isolated provider account remains a release gate.

Primary provider references (checked 2026-09-06): [Paddle custom data](https://developer.paddle.com/build/transactions/custom-data/) and [updating checkout custom data](https://developer.paddle.com/changelog/2025/update-checkout-custom-data/). The local exploit fixture used only fictional values and synthetic signatures: a Starter price plus Pro metadata formerly normalized to Pro and accepted an unproved account; the corrected artifact normalizes Starter and rejects the account binding. No provider calls were made.

## Existing link ownership and purchase availability

Built in 0.5.0 source. A preview attached to your verified account can receive its first name while updating it with the original slug. The owner key is mandatory. A temporary claim alone is insufficient. Verify the URL with `openpouch list --json` and follow [the existing link workflow](WORKFLOWS.md#keep-the-link-after-a-client-review).

The checkout route can return 503 when purchases are paused or available resources cannot support the plan. This does not cancel an existing subscription. Do not buy a second plan, delete a working app or repeat a payment as a workaround. Check the status of an existing purchase with support.
