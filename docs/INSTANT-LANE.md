# Instant lane (openpouch-run) — spec & operations

> **Built in 0.5.0.** Static build output is
> checked after the build exits and before promotion. Symbolic/hard links, special
> files and invalid output ancestors are rejected. Registry saves are serialized,
> atomic replacements with mode 0600. Missing state permits first boot; malformed,
> unreadable, linked or invalid state stops startup and must be restored from a
> valid backup. The dated deployment records below describe older releases.


**As of:** 2026-07-02 · **Status: M1 (static previews) BUILT + LIVE** on openpouch's own infra; **M2 (dynamic Node apps in containers) BUILT + LIVE** — public on the production box since the B2 go-live (2026-06-14; build-on-deploy and instant-lane env vars rolled out through 2026-06-30), cross-harness-proven (OpenClaw full-stack PASS 2026-06-29). The **code default stays off** (`OPENPOUCH_RUN_DYNAMIC_ENABLED` unset → run-d accepts completed static files and refuses source requiring execution; a *self-hosted* run-d needs explicit operator opt-in); the openpouch.sh box runs with it on. Real-container validation via the opt-in Docker E2E; box operations/drill records live in the business SSOT. **B3 account/API-key/quota subsystem BUILT** (key-optional, default-safe — see §Accounts + [ACCOUNTS.md](ACCOUNTS.md)). Derived from `packages/run` (`server.ts`, `store.ts`, `detect.ts`, `engine.ts`, `ports.ts`, `router.ts`, `proxy.ts`, `orchestrator.ts`, `accounts.ts`, `auth.ts`, `quota.ts`, `mailer.ts`, `github.ts`), `packages/adapter-run`, and `packages/cli/src/commands/instant.ts`.

The instant lane accepts public previews from the CLI or MCP using the openpouch-run adapter. Anonymous publication needs no account or manifest. The server returns a private claim capability to the local client, which stores it outside the project. Only a local pointer remains in `.openpouch/claim.json`. Account-owned updates require the correct key and target. See [exact-link updates](API.md#exact-link-updates).

## Components

| Piece | Package | Role |
|---|---|---|
| run-d daemon | `@openpouch/run` | HTTP API: accept tarball, extract, register, serve lifecycle; JSON registry; 5-min expiry reaper. Zero third-party runtime deps (Node builtins only). |
| adapter | `@openpouch/adapter-run` | `ProviderAdapter` (read path over run-d's API) **plus** `instantDeploy(tarball)`. |
| CLI | `openpouch deploy` | packages cwd → `instantDeploy` → writes manifest/policy/evidence back into the repo. |
| edge | Caddy + Cloudflare DNS-01 | wildcard TLS for `*.openpouch.sh`, static vhosting by subdomain label, reverse-proxy of the API. |

## run-d HTTP API (M1)

Base: the run-d origin (production: `https://openpouch.sh`, reverse-proxied to `127.0.0.1:8787`). All bodies/replies JSON except the deploy upload (gzipped tarball).

| Method · path | Purpose | Notes |
|---|---|---|
| `GET /api/availability` | coarse capacity for new previews | public no-store JSON. Check lane, anonymous access and version before upload. No reservation. |
| `GET /healthz` | liveness | `{ok:true,service:"openpouch-run"}` |
| `GET /` | branded landing on the **apex host**; a `<slug>` subdomain with no live record gets a neutral white-label `404` (D24) | apex = new-link and existing-link guidance with `noindex`. Subdomain = brand-free |
| `POST /api/deployments` | create preview | body = gzipped tarball; header `X-Openpouch-Project` = name hint; **optional `Authorization: Bearer <key>`** (B3 — runs under that account's quota tier; no header = anonymous tier, PRD R5); size cap 25 MB; rate-limited per IP (anonymous). → 201 `{id,slug,url,ownership,expiryPolicy,claimUrl?,claimToken?,expiresAt,status,kind}` (0.3.1+: `claimUrl`/`claimToken` on ANONYMOUS deploys only — an account-owned deploy is already saved and starts on the rolling inactivity window). `kind` is `"static"` or `"dynamic"` (M2). A dynamic deploy builds+starts a container **synchronously** (request held up to ~build+health timeout); a failed build/start → **422** `{ok:false,error,logs}` and nothing is registered. The dynamic lane has its own lower cap → **503** when full. A presented-but-invalid/revoked/suspended key → **401**; a per-account quota breach → **413/429** with `{error,fix,reason}`. |
| `POST /api/deployments/:slug/update` | exact existing link, built in 0.5.0 source | Required owner key, app name, reviewed `X-Openpouch-Base-Revision` and deployment archive. A stale base returns 409. 201 keeps the slug. No creation fallback. [Contract](API.md#exact-link-updates) |
| `GET /api/deployments` | **list your own** (B3 self-service — `openpouch list`) | `Authorization: Bearer <key>` **required** (401 anonymous) → `{ok,deployments:[{id,slug,status,url,kind,createdAt,expiresAt,claimed,supportsExactUpdate,revision,app?,runtimeStatus?}]}`; only the caller's account's **live** records, secret-free (no capability token / accountId / container internals) |
| `GET /api/deployments/:id` | status (public view) | never returns capability tokens |
| `GET /api/deployments/:id/logs` | deploy events | `{ok,logs:[{timestamp,message}]}`. **Timestamps are real per-phase moments** (OpenClaw 2026-07-04): each deploy-phase event stamps when it actually happened and milestones carry durations (`dependencies installed (took 8231 ms)`, `live (…, ready in 950 ms)`); a phase's captured output lines share the phase-END capture time, kept strictly increasing by the store. **Owner-gated (multi-tenancy):** a record owned by an account (`accountId` set) returns its captured install/build/app output **only** to that account's key — a non-owning key or no key gets **404** (never leaks another account's logs, nor reveals the slug is keyed). An **anonymous** deployment (no `accountId`) stays readable by slug (its slug is already public; M1 design). |
| `POST /api/deployments/:id/claim` | claim | body `{token}` (the claimToken) → extends to 7 days, returns `{expiresAt,mgmtToken}`; single-use |
| `DELETE /api/deployments/:id` | delete | **owner path (B3 — `openpouch delete`):** `Authorization: Bearer <key>` deletes your OWN deployment (server-verified owner; another account → **403** `not-owner`) and frees the slot. **Anonymous capability path:** body `{claimToken}` for an unclaimed preview or `{mgmtToken}` after claim. Missing/wrong proof is denied; account-owned apps always require the owner key. When a key resolves, only the owner-checked path runs — never a tokenless fallthrough. → `{ok,slug,kind}` |
| `POST /api/report` | report abuse | body `{slug, reason?, email?}` → appended to `reports.jsonl`; rate-limited |
| `POST /api/admin/takedown` | operator force-takedown | header `x-admin-token`; body `{slug}`; removes any preview incl. claimed. **Blocked at the public edge (Caddy → 404); reachable only on localhost** |
| `GET /claim/:id` | claim page with a working "Claim preview" button | reads `?token=`, POSTs to the claim API; `noindex` |

### Slug (the `<slug>` in `https://<slug>.openpouch.sh`)

Format `<base>-<suffix>` — DNS-label-safe, lowercase. Assembled server-side in `packages/run/src/store.ts` (`freshSlug`). For an anonymous preview the URL is the **only** access control, so the random part must stay unguessable.

- **`base` — a human-readable project hint** (variable length). The CLI derives a hint in `packages/cli/src/commands/instant.ts` (`projectHint`), in order: (1) `package.json` `name` with any npm scope `@scope/` stripped; (2) else the **directory basename**; (3) else `"joey"`. It travels to run-d as the `X-Openpouch-Project` header and is **sanitised** there (`sanitizeHint`): `toLowerCase()` → replace every run of `[^a-z0-9-]` with `-` → collapse repeated `-` → trim leading/trailing `-` → **truncate to 24 chars**; an empty result falls back to `"joey"`.
  - ⚠️ The hint is read from the **current working directory** (`projectHint(ctx.cwd)`), **not** from an explicit `deploy <dir>` target. So `cd dist && openpouch deploy` yields base `dist` (dir name, no `package.json` there), whereas `openpouch deploy dist` from a project root yields the **root**'s name. Known minor inconsistency — the slug reflects the cwd, not the shipped folder; not yet reconciled.
- **`suffix` — 6 random characters** (constant length). `randomSlugSuffix(len = 6)`: `crypto.randomBytes(len)`, each byte mapped `% 36` onto `SLUG_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"`. Always exactly **6** chars from `[a-z0-9]` → 36⁶ ≈ 2.2 × 10⁹ possibilities. (A sequential counter would be guessable/enumerable and is deliberately avoided.)
- **Uniqueness** (`freshSlug`): assemble `base + "-" + suffix(6)`, retry up to **50×** if the slug is already registered; only if all 50 collide (astronomically unlikely) widen to a **12**-char suffix.
- **Bounds**: common-path length ≤ 24 (base) + 1 + 6 = **31** chars. The dynamic-lane wrapper independently re-validates the slug as `^[a-z0-9][a-z0-9-]{0,39}$` before any container is touched (`op-docker.sh`, §B1).

**Worked examples**: `dist-6iyssb` = base `dist` (directory name) + random `6iyssb`; `openpouch-test-60fqrj` = base `openpouch-test` (project name) + random `60fqrj`. Both random suffixes are 6 chars — only the project-name prefix differs in length.

**Lifecycle / TTL**: unclaimed previews expire after **72 h**; a claim extends to **7 days** (M1). The reaper sweeps every 5 minutes, deleting expired site dirs + records. Cost control per D11.

**Account-owned lifecycle (D25; source hardened 2026-09-06, 0.5.0):** the normal inactivity window is 90 days (`OPENPOUCH_RUN_INACTIVITY_DAYS`) with a 7-day notice (`OPENPOUCH_RUN_INACTIVITY_WARN_DAYS`). Dynamic requests/upgrades and complete Caddy access-log observations supply activity. A static measurement gap (missing/unreadable log, first observation, rotation/truncation, incomplete/capped/malformed records) grants a persisted **new full inactivity window** and clears earlier notice. Invalid timestamps protect the app. A warning candidate is not a delivered warning: only successful mail transport followed by `markInactivityWarned` sets `inactivityWarnedAt`; failed/no-email/outbox delivery is retried and cannot authorize deletion. Expiry is no earlier than activity + window, `activityGraceUntil`, and acknowledged warning + notice. An overdue first warning still gets the full notice period. Any observed visit clears grace/warning and restarts the clock. This intentionally favors retention under uncertain measurement. Anonymous fixed expiry and token claims retain their own lifecycle.

**Restart and log timing in current source.** A new account deployment can have no request yet. For a registry with readiness or revision markers, a restart alone leaves its activity and deadline untouched. An older unversioned activity record gets the one-time rollout protection described in the rebuild guide. The static activity reader uses the actual [Caddy JSON timestamp](https://caddyserver.com/docs/caddyfile/directives/log#format) in Unix seconds. Reading an old line again cannot create a new visit. Only the latest usable entry for a static host is considered. Older entries cannot undo a later notice or shorten an existing grace period. A missing or unusable timestamp on a preview host makes measurement incomplete. A measurement gap can extend protection independently of visits. Dynamic activity comes from the proxy, including failed attempts. Neither activity field proves a unique person or customer.

**The whole persistence story in one table** (requested by an OpenClaw field test, 2026-07-12 — agents relay this to non-technical humans):

| Mode | Account needed | Lifetime | Agent action |
|---|---|---|---|
| Anonymous preview | no | ~72 h, fixed | share the public `url` only |
| Token-claimed preview | human chooses the seven-day extension by POST | 7 days, fixed | one-time choice without account attachment. Use the account option instead when planning revisions. A GET never confirms it. |
| Account-owned app | free API key | stays live while used; expires only after ~90 days without a request (warning mail first) | deploy under the account key |
| **Named app (`--app <name>`, L12 — new in 0.4.0, published 2026-07-18)** | free API key | like account-owned, **plus ONE stable URL across redeploys** (updates swap content behind the same slug) | `deploy --app <name>` on every update — same URL, health-checked swap |
| Paid tiers | paid account | adds capacity, persistent `/data` volumes, always-on | `openpouch upgrade` mints a checkout URL — the HUMAN pays |

**L12 — named apps / stable URLs (0.4.0 released; transaction hardening is 0.5.0 source).** `deploy --app <name>` is account-only and updates the same (account, app) behind its stable slug. The new upload is installed/built on an internal record **without starting it against the live volume**. Once built, all writers sharing the volume enter maintenance, a private volume snapshot is completed, and the old site directory is moved into a private transaction backup. The replacement starts with the new/retained environment and must pass root plus custom health checks. On an ordinary failure, the previous code, data and environment are restored and restarted. Failure to prove container cleanup or restoration leaves backups intact and requires operator recovery. A crash with an uncommitted journal blocks run-d startup. Build failure leaves the running version serving; cutover/snapshot/restart incurs downtime, and a static directory swap can briefly be unavailable. This is not a zero-downtime or infallible-rollback guarantee. Updates consume a deploy rate event but no additional owned slot; `app`/`updated` are returned on 201.

**L13 — data channel (0.4.0 released; transaction hardening is 0.5.0 source).** Owner-key-gated `PUT|GET /api/apps/<app>/data` operates on a named app's `/data`. Push validates a private archive before stopping writers, snapshots the old volume, replaces entries while preserving the mount-root inode, and accepts only after required running apps restart healthy. Ordinary failure restores prior data and returns 422; an uncertain stop/rollback returns 503 with `recoveryRequired: true`, preserves backups and blocks further mutations. Pull and `GET ?list=1` stop **all** containers sharing the volume, produce a cold snapshot/inventory and resume prior running apps. Pull sends a completed 0600 archive only after tar exits successfully (120-second archive-build timeout); streaming the immutable download releases the mutation lease. A complete filesystem snapshot is not a provider-native or application-specific database export. External services and side effects cannot be rolled back.

**Since 0.3.1 (live 2026-07-12):** the deploy **201 response** makes ownership explicit and consistent from second zero (Codex field test F-01, 2026-07-12): `ownership: "anonymous"|"account"` + `expiryPolicy: "fixed"|"rolling-while-used"` ride on every 201; an ACCOUNT-OWNED deploy carries **no `claimUrl`/`claimToken`** (nothing to claim — it's already saved) and its `expiresAt` starts on the rolling inactivity window at CREATE. On 0.3.0 (until 2026-07-12) a keyed deploy still returned the claim fields + a 72 h initial `expiresAt` — the record itself was always owned and healed on first touch; only the response surface was misleading.

**Safety**: `extractTarball` (`packages/run/src/tar.ts`) unpacks into an isolated per-slug dir in **five passes (0–4)**: (0) **reject a decompression bomb** — stream-decompress the gzip (`createGunzip`) counting output bytes and abort *before any tar work or disk write* if the uncompressed size would exceed `maxUnpackedBytes` (`OPENPOUCH_RUN_MAX_UNPACKED_BYTES`, default **512 MB**; the server configuration must be positive). `readBody` only caps the *compressed* upload (25 MB), but gzip's ratio is unbounded — a ~25 MB upload can expand to many GB and fill the shared volume during `tar -xzf` (the watchdog only warns at 85 %); this O(1)-memory guard stops the fill before it starts. (1) list the archive (`tar -tzf`) and reject any member with an absolute path or a `..` segment; (2) extract; (3) **reject symlinks** — walk the extracted tree (`readdir` + `isSymbolicLink()`) and refuse the whole deploy on the first symlink found; (4) `chmod -R a+rX` so the static file server (a different OS user than run-d) can read/traverse the tree. **Pass 3 is security-critical and a rebuild MUST reproduce it:** `tar -tzf` lists member names but never their symlink *targets*, so a benignly-named symlink (e.g. `data` → `../../registry.json`, relative — it survives the atomic rename into `sites/<slug>/`) passes the name check; the static file server (Caddy `file_server`) follows symlinks out of the site root by default, and the registry (`registry.json`, holding claim/mgmt tokens in cleartext) sits above that root — so without pass 3 a single anonymous request reads the platform-wide token registry = full takeover. A static preview never needs a symlink, so the whole deploy is refused rather than trying to classify "safe" targets. **No user code runs** (M1 is static-only — minimal foreign-execution surface). Every preview is served with `X-Robots-Tag: noindex, nofollow`. **Per-IP attribution** (rate limiter + `reports.jsonl`) uses `clientIp` (`server.ts`), which reads the **right-most** `X-Forwarded-For` hop — the one openpouch's own Caddy appends — never the client-spoofable left-most (a rebuild reading the left-most, or the raw header, reopens per-IP-limiter rotation via a forged `X-Forwarded-For`); it assumes run-d always sits behind the trusted Caddy proxy, falling back to the socket peer. Per-IP rate limit (default 10/h, 30/day). **Global deployment cap** (`OPENPOUCH_RUN_MAX_DEPLOYMENTS`, default 500 → `503` when full) guards the disk even within rate limits. Claim/mgmt/admin capability tokens are compared in **constant time** (`constantTimeEqual`). **Resource-exhaustion hardening:** captured build/app output is bounded per stream (~1 MB **tail**, `spawnCollect`/`appendBounded`) so a runaway child can't balloon run-d's heap before the build timeout; the per-IP limiter map and the OAuth-state map are pruned in the 5-min `sweep` (lifetime-bounded), and the unauthenticated `GET /api/auth/github/start` is itself per-IP rate-limited. No custom domains. Public `POST /api/report` collects abuse reports; operators force-take-down via the localhost-only admin route (see runbook).

## Accounts / API keys / quotas (B3)

run-d also hosts the account/API-key/quota subsystem (SSOT D16) — **fully specified in [ACCOUNTS.md](ACCOUNTS.md)** (data model, auth flows, quota engine, every endpoint, config, security). In brief, relative to this lane:

- **Key is optional (PRD R5/R8):** no `Authorization` header → the anonymous tier (per-IP limiter + the global caps above, exactly as today). A valid `op_live_…` key → that account's tier (configurable per-account quotas: rate, concurrency, size, dynamic count) and the deployment is **owned** by the account (`accountId` on the record; counts derived for quotas + `GET /api/account`).
- **Key-gating switch (`OPENPOUCH_RUN_REQUIRE_KEY`, default off):** the "anonymous lane → key-gated" capability D16 asks for. On → keyless deploys get a 401 with a create-a-key fix (never a CAPTCHA, R8). Default off keeps R5 intact.
- **New routes** (agent-usable, no human check): `POST /api/accounts` + `POST /api/accounts/verify` (email signup/confirmation), `POST /api/accounts/recovery` and inert email GET landing pages, `GET /api/auth/github/{start,callback}` (GitHub, dormant unless configured), `GET /api/account`, `POST|GET /api/keys`, `DELETE /api/keys/:keyId`, and operator `POST /api/admin/accounts/:id/{tier,status}`.
- **State:** `accounts.json` (keys stored only as `sha256(secret)`); email delivery uses the dependency-free `SmtpMailer` when `OPENPOUCH_RUN_SMTP_HOST` is set, otherwise spools to `mail.outbox.jsonl` (default-safe).
- **Dormant until owner action (DINO):** GitHub OAuth app, an SMTP credential to activate the (built) mailer, the tier numbers (provisional until dogfood), and the box rollout of this build — see ACCOUNTS.md §10.

## Core configuration (env, M1 — all defaulted)

`configFromEnv` (`packages/run/src/server.ts`) reads, with defaults: `OPENPOUCH_RUN_DATA_DIR` (`/var/openpouch`) · `OPENPOUCH_RUN_PORT` (`8787`, bound to 127.0.0.1) · `OPENPOUCH_RUN_BASE_DOMAIN` (`openpouch.sh`) · `OPENPOUCH_RUN_PUBLIC_BASE` (`https://<baseDomain>`) · `OPENPOUCH_RUN_MAX_BYTES` (`26214400` = 25 MB, the compressed upload cap) · `OPENPOUCH_RUN_MAX_UNPACKED_BYTES` (`536870912` = 512 MB, the decompressed-size / gzip-bomb ceiling; the server configuration must be positive) · `OPENPOUCH_RUN_RATE_HOUR` (`10`) · `OPENPOUCH_RUN_RATE_DAY` (`30`) · `OPENPOUCH_RUN_MAX_DEPLOYMENTS` (`500`) · `OPENPOUCH_RUN_ADMIN_TOKEN` (empty → `/api/admin/*` disabled) · `OPENPOUCH_RUN_ABUSE_CONTACT` (`abuse@openpouch.sh`). The M2 dynamic-lane vars are listed in §M2 → configuration. (Client side: the CLI's target API override is `OPENPOUCH_RUN_API`, default `https://openpouch.sh` — see CLI.md.)

## Abuse runbook (operator)

1. **Find the slug** — from the report (`reports.jsonl`), the URL `<slug>.openpouch.sh`, or `deploy.evidence.json`.
2. **Take it down** (on the box; the admin route is not publicly reachable):
   ```bash
   set -a; . /etc/openpouch-run/admin.env; set +a
   curl -X POST http://127.0.0.1:8787/api/admin/takedown \
     -H "x-admin-token: $OPENPOUCH_RUN_ADMIN_TOKEN" \
     -H 'content-type: application/json' -d '{"slug":"<slug>"}'
   ```
   The preview returns `410` immediately (files + registry entry removed). Works on claimed previews too (force).
3. Reports live in `<dataDir>/reports.jsonl`; the admin token in `/etc/openpouch-run/admin.env` (root, 600).

**Registry**: a JSON file (`<dataDir>/registry.json`) written atomically (temp + rename); one single-threaded process, so writes are serialized without a lock. SQLite is a planned hardening step — JSON keeps M1 free of native deps (repo rule: zod is the only third-party dep, and run-d uses none).

## CLI: `openpouch deploy`

Zero-config instant deploy. Optional `dir` positional picks the folder to ship (default cwd; e.g. `openpouch deploy dist`). **Redeploys** when an existing `deploy.manifest.json` is an instant-lane one (every env provider `openpouch-run`); only **refuses** (exit 2) for a *governed* manifest (a render/vercel env → use `preview`/`prod`). Without an explicit `dir`, an **unbuilt-frontend** root (a dev `index.html` referencing source modules, or no `index.html` + a build script + a `src/` dir) is refused with the build dir to deploy named in the `fix` (`openpouch deploy .` bypasses). Steps: detect a name hint (package.json `name`, scope stripped, else dir basename) → **detect the framework + build/start commands** from the project root (same detector as `init`, so `inspect` / the manifest aren't `framework: null` for Vite/Next/Express — P1) → `tar -czf` the target dir (excludes `node_modules`, `.git`, `dist`, `build`, `.next`, `coverage`, `.vercel`, `.turbo`, `.openpouch`) → `instantDeploy` → write `deploy.manifest.json` (`project.framework` + `build.{buildCommand,startCommand}` when detected, env `preview` → provider `openpouch-run`, serviceId = slug, url), `deploy.policy.json` (default), and append `deploy.evidence.json` (with the source `commit` from `git rev-parse HEAD` when the folder is a repo — P2) + `DEPLOYMENT.md`. Exit codes per CLI.md. Override the target API with `OPENPOUCH_RUN_API` (self-hosting / tests).

**Deploy-health gate (client-side, `instant.ts`, 0.5.0 hardening).** Live status is followed by an exact root HTTP probe and optional extra health path. Only an observed 200 counts as healthy; redirects are not followed. Pending server status stays pending in evidence. Budget 0 skips network and reports `unverified`, never healthy. Dynamic server cutover itself also requires healthy root and configured extra path.

## M2 — dynamic apps (container runtime)

**Status: BUILT + LIVE on the production box** (public since the B2 go-live 2026-06-14); the **code default stays off** for safety. M2 lets `openpouch deploy` run an actual Node app (Express/Fastify/HTTP server) instead of only serving files. It is gated by `OPENPOUCH_RUN_DYNAMIC_ENABLED=1` — with the flag off, no container engine is constructed and uploads requiring build/runtime execution are refused with HTTP 503, so a self-hosted run-d stays static-only until its operator opts in; openpouch.sh runs with the flag on. The foreign-code-execution policy — locked-down containers (capability drop, no-new-privileges, resource limits), an egress filter (DNS + HTTP/HTTPS only), short TTLs, a global capacity cap, and report + operator takedown — is summarized in [SECURITY.md](../SECURITY.md).

### Static vs dynamic detection (`detect.ts`)

After extraction, `classifyUpload(dir)` uses the explicit execution instructions below. Invalid metadata is rejected before publication:

1. No `package.json` → **static**. Invalid, unreadable or non-object package metadata → **HTTP 400**, staging removed.
2. `scripts.start` (non-empty) → **dynamic**, start command `npm start`.
3. else `main` pointing at a file that exists inside the upload → **dynamic**, `node <main>`.
4. else a conventional entry at the root (`server.js`, `app.js`, `index.js`, `main.js`, `server.mjs`, `index.mjs`, `app.mjs`, first match) → **dynamic**, `node <entry>`.
5. else any nonempty `build` script → **`static-build`** (PRD L9): build the SPA, then serve its output as files. `outputDirs` = `["dist", "build", "out"]`.
6. `package.json` but no resolvable start and nothing to build (e.g. an already-built static site) → **static**.

A `build` script on a **dynamic** plan (rules 2–4) also sets `DynamicPlan.buildCmd` — the server has a *running* app, so it's built and run in a container. A `build` script with **no** server (rule 5) is `static-build` — there's nothing to run, so the output is served as files. `hasLockfile` = `package-lock.json` or `npm-shrinkwrap.json` present → install uses `npm ci --ignore-scripts`; otherwise `npm install --ignore-scripts --no-audit --no-fund`. **npm-only** in this increment (proposal §5).

**`static-build` lifecycle (`orchestrator.buildStatic`).** Install → `npm run build` (both in the same hardened throwaway build container as the dynamic lane, via the `buildapp` verb) → find the first `outputDirs` entry holding an `index.html` → **promote it to the served root** (move the output dir over the source, drop source + `node_modules`) → `chmod -R a+rX` so the file server can read it (the build container's output bypasses the tar extraction's chmod). No port, no container, no Caddy route — the record's `kind` is **`static`**, served by the existing wildcard `file_server`. A build that yields no `index.html` → 422 (the source is left for the caller to clean up). `[install]`/`[build]` output is captured into the event log like the dynamic lane.

### Lifecycle (`orchestrator.ts` + `engine.ts`)

Each dynamic deploy gets two hardened containers sharing the slug's site dir (bind-mounted `:/app` read-write, so `node_modules` persists for fast restarts):

1. **Install** — throwaway container runs the install command (`npm ci/install --ignore-scripts`; egress on for the npm registry; build timeout ~120 s). On failure → 422 with the captured logs, record + dir removed.
2. **Build (build-on-deploy, PRD L9)** — **if the project has a `build` script**, a second throwaway container (same hardened profile) runs `npm run build`; its output (`dist/`, `.next/`, …) lands in the shared site dir, so a server-side framework app (e.g. Express serving a Vite/React build) has its assets *before* it starts — closing the root cause of "deploy ok but `/` 404". On failure → 422 with the captured build logs, record + dir removed. No `build` script → step skipped.
3. **Create + start** — `docker create` then `start` the run container (one process, `PORT` injected, host port published on `127.0.0.1`).
4. **Health-wait** — poll `http://127.0.0.1:<hostPort>/` until HTTP 200 on the root and any extra health path (default budget 45 s). On failure → container logs captured, container removed, 422.
5. **Route** — the slug's host is added to the Caddy dynamic route (below).

The build command is decided by `classifyUpload` (`detect.ts`): a non-empty `scripts.build` → `DynamicPlan.buildCmd = "npm run build"`. Run via the `buildApp` engine method — `DockerEngine.buildApp` directly, or `WrapperEngine.buildApp` → the `buildapp` verb in `op-docker` (same fixed hardening as `build`; the build command reaches `sh -c` as one argv, so it can't escape the sandbox). **Still npm-only and `--ignore-scripts` for install** (no arbitrary postinstall hooks); `npm run build` runs the project's *explicit* build script, the same trust boundary as running the app itself.

**Log depth (`orchestrator.recordOutput`).** Beyond the lifecycle one-liners (`building …`, `dependencies installed`, `app build ok`, `live …`), the install stdout+stderr (`engine.build().logs`), the build-script stdout+stderr (`engine.buildApp().logs`), and the running container's startup stdout+stderr (`engine.logs()`) are all captured into the deployment's event log — install/build **on success too**, not just discarded on the failure path. Each captured line is tagged `[install]`/`[build]`/`[app]`, the last 80 lines per phase are kept (the tail holds the error; each line clipped at 2000 chars), and all of a phase's lines are persisted in one write (`store.appendEvents`). So `GET /api/deployments/:id/logs` → `openpouch logs` shows *why* a deploy is broken (an install error, a failing build, or a server that crashed), making the self-repair loop effective.

**Container profile** (hardened, verified 2026-06-13): `--user <run-d's own uid:gid>` (non-root; matches the bind-mount owner so the build can write `node_modules`) · `--network op-egress` (DNS + outbound 80/443 only) · `--memory 256m --cpus 0.5 --pids-limit 128` (build gets 512m/1cpu) · `--cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp` · `-p 127.0.0.1:<hostPort>:8080` · `--restart no`. `HOME=/app`, npm cache → `/tmp`. **The app must listen on `0.0.0.0:$PORT`.**

**Scale-to-zero:** a background loop (every 60 s) stops containers idle > 15 min (`docker stop`, not remove). The next request to that host wakes it inline (`docker start` + health-wait, then proxy). A **running cap** (default 12) bounds RAM; starts and wakes are serialized, with actual running reservations including transient containers. Capacity eviction selects only ordinary, non-maintained apps. Always-on apps and in-progress protected work are never victims; if no safe slot can be freed, the new start fails. Concurrent requests share one wake. Failed stop/state operations propagate; Docker unavailability is never interpreted as a missing container. **Expiry/teardown:** the 72 h reaper (and delete/takedown) removes the container, frees the port, and drops the route. **Reconcile on boot:** run-d rebuilds port reservations, recreates containers that vanished (e.g. box reboot — `node_modules` is still on disk), and re-adds all dynamic routes (admin-API routes don't survive a Caddy restart).

**Env vars / secrets (source hardened 2026-09-06, 0.5.0).** The CLI sends dynamic-app environment through `x-openpouch-env` (base64 JSON), outside the uploaded source, URL and repo evidence. Current input limit: 50 names / 4096 UTF-8 bytes (sum of key bytes + value bytes + two per entry); names follow `[A-Za-z_][A-Za-z0-9_]*`. The client/server reject `PORT`, `HOME`, `__proto__`, NUL values, non-string values and malformed/truncated headers; invalid input is never partially applied. Before starting a new container, run-d stores `{version: 0, env: Record<string,string>}` at `<dataDir>/runtime-env/<slug>.json` using serialized, synced, atomic 0600 writes in a 0700 directory. This is **private plaintext operator state** outside sites/volumes, protected by OS permissions, not encrypted storage. It belongs in a protected backup alongside the registries and app data; never copy it into source control, chat or ordinary logs. Reconciliation restores both `volumeDir` and `volumeKey` and the saved environment. On the first upgrade, existing containers can supply their configuration through the fixed private Docker inspection verb `env <slug>`; a missing legacy container without a snapshot fails explicitly and requires a complete-environment redeploy. A malformed snapshot also fails; there is no silent empty-environment fallback. Update requests without env retain the old map; a supplied map (including explicit `{}`) replaces it, and rollback uses the captured old map. Known supplied environment values are redacted from captured build/runtime logs and returned deployment failures. CLI and MCP also sanitize terminal escapes and scrub literal supplied values and the active account key from upload failure messages, fixes and log excerpts. Keep this output private. Applications can still emit unrelated or transformed sensitive data; this is not a general-purpose secret detector. Deploy this source only together with its matching root-owned wrapper; the new `env` verb must be available.

### Startup on a populated host

**BUILT in source.** Before listening, `reconcile` removes eligible abandoned shadows. It considers the remaining dynamic records in registry order. The short path requires distinct nonempty container identities and stored states of `running` or `stopped` for every row. It inspects up to four states at a time and waits for every read in each group. A rejected read interrupts startup before the next group, any recovery in this phase or route synchronization. The wrapper, its timeouts and the operating system permissions stay the same.

If all readings agree, reserve the original ports, recover each private environment when the engine supports it and rebuild the running set and idle timers. For one or more dynamic rows, persist one full registry snapshot through the existing first-record update. This still tests durable writes before listening. The stable empty set needs no such update. Keep the existing stopped always-on wake pass and route synchronization at the end. Separate migrations, cleanup and wake actions may have their own writes.

A disagreement, a missing container, duplicate identities or incomplete saved state selects the serial recovery path. Read each present identity again in registry order. Only an explicit fresh `missing` result can authorize the existing recreation procedure. Keep its private environment, volume, port and readiness rules. Reading state is the only parallel operation. A reboot neither counts as traffic nor grants a new lifetime. A process can exit after inspection, so normal connection failure handling still applies.

### Routing (`router.ts`, ADR §8A)

run-d sits in the request path **only for dynamic hosts** (to track idle + wake). The static `*.openpouch.sh` `file_server` is **untouched**. For dynamic apps run-d maintains, via the **Caddy admin API** (`127.0.0.1:2019`, no sudo, no reload), one route — host matcher = every live dynamic slug → `reverse_proxy 127.0.0.1:8787` (run-d itself), `terminal`, prepended before the wildcard. run-d then reverse-proxies (zero-dep, `proxy.ts`) to the right container, waking it if stopped. **WebSocket / `Upgrade` connections are proxied too** (`proxyUpgrade` on the server's `upgrade` event: it forwards the handshake — `Connection`/`Upgrade`/`Sec-WebSocket-*` headers — to the container, relays the `101`, and pipes the two sockets bidirectionally; idle-wake applies). Upgrades to the apex/api or a static host are closed. The route is `PATCH`ed in place when it exists, `PUT` (prepended) when it doesn't, and `DELETE`d when no dynamic hosts remain. Every admin-API call sends `Origin: <admin base>` — Caddy's admin endpoint enforces an anti-DNS-rebinding origin check and rejects an empty origin with `403 "origin ''"` (confirmed in the live drill; the loopback Host alone is not enough for `fetch`).

### Dynamic record fields (`store.ts`)

In addition to the M1 fields, a dynamic `DeploymentRecord` carries: `kind: "static" | "dynamic"` (absent in pre-M2 records → defaults static on load), `runtimeStatus: "building" | "running" | "stopped" | "failed"`, `containerId`, `hostPort`, `startCmd` and optional `healthPath` (so reconcile can recreate and verify the container). idle tracking uses an in-memory `lastSeen` map in the orchestrator (reset on boot), **not** a persisted record field.

### Dynamic-lane configuration (env, all defaulted)

`OPENPOUCH_RUN_DYNAMIC_ENABLED` (`1` to enable; default off) · `OPENPOUCH_RUN_MAX_DYNAMIC` (deployment cap, 50) · `OPENPOUCH_RUN_IMAGE` (`node:22-alpine`) · `OPENPOUCH_RUN_CONTAINER_USER` (default = run-d's own `uid:gid`) · `OPENPOUCH_RUN_NETWORK` (`op-egress`) · `OPENPOUCH_RUN_PORT_MIN`/`_MAX` (20000–20999) · `OPENPOUCH_RUN_IDLE_MS` (900000) · `OPENPOUCH_RUN_HEALTH_TIMEOUT_MS` (45000) · `OPENPOUCH_RUN_BUILD_TIMEOUT_MS` (120000) · `OPENPOUCH_RUN_MAX_RUNNING` (12) · `OPENPOUCH_RUN_CADDY_ADMIN` (`http://127.0.0.1:2019`) · `OPENPOUCH_RUN_ROUTE_ID` (`openpouch_dynamic`) · `OPENPOUCH_RUN_CONTAINER_PORT` (8080) · `OPENPOUCH_RUN_MEM`/`_CPUS`/`_BUILD_MEM`/`_BUILD_CPUS`/`_PIDS` · **`OPENPOUCH_RUN_DOCKER_CMD`** (B1 privilege model: empty = drive `docker` directly (dev/tests); on the box set to `sudo /usr/local/sbin/op-docker` so run-d never touches the Docker socket — see §B1).

### Residual risk (honest)

Container escape is rare but non-zero (kernel bugs) — mitigated by cap-drop/seccomp/no-new-privileges/read-only and short TTL; gVisor/Firecracker VM isolation and userns-remap are future hardening, deliberately not in this increment. Outbound abuse within limits (mining/spam) is mitigated (CPU cap + egress filter + short TTL + report/takedown), not eliminated. **run-d (as `oprun`) needs a way to orchestrate containers without being root-equivalent** — the `docker` group (Docker socket = root) was acceptable only for the time-boxed drill. The permanent answer is the **B1 privilege model (§B1)**: a root-owned `op-docker` wrapper behind a one-line sudoers rule, so a run-d compromise can only trigger the fixed, hardened verbs — never arbitrary `docker` flags or host root.

### B1 — privilege model for the dynamic lane (`op-docker` wrapper)

**Goal:** run-d orchestrates containers **without root-equivalence**, while keeping the **egress filter** (the most important control over untrusted outbound traffic). Rootless Docker was evaluated and rejected for now — on Docker 29.5 its userspace networking cannot host our `op-egress` iptables chain, i.e. it trades root-equivalence for *no egress filter* (proposal §2). Chosen instead: a locked-down privileged wrapper (proposal Option B).

- **`oprun` is NOT in the `docker` group** and has no Docker-socket access. It invokes a root-owned wrapper through one sudoers line: `oprun ALL=(root) NOPASSWD: /usr/local/sbin/op-docker`.
- **The wrapper (`packages/run/ops/op-docker.sh`) exposes only fixed VERBS and builds the hardened `docker` command itself** — run-d can never inject `-v /:/host`, `--privileged`, `--user 0`, `--network host`, the docker socket, etc. Verbs: `build <slug> <installCmd>` · `create <slug> <hostPort> <startCmd>` · `start|stop|rm|state|logs <slug> [tail]`.
- **Hardening lives in the wrapper, not run-d** (sudo strips run-d's env, so run-d cannot influence the profile). Values default to the §"Container profile" above and may be overridden via `/etc/openpouch-run/op-docker.conf`.
- **Slug-derived mount (security improvement over the proposal's literal signature):** the wrapper does **not** accept a path. It derives `siteDir` from the validated `slug` (`$SITES_DIR/<slug>`) and canonicalizes both sides to reject any symlink escape — run-d cannot influence the bind-mount source at all. Validation: slug `^[a-z0-9][a-z0-9-]{0,39}$`, hostPort in 20000–20999, tail 1–10000; anything else → exit 2 before docker is touched. The per-app install/start command reaches `sh -c` as a single argv element, so it only ever runs *inside* the sandbox.
- **run-d side (`engine-wrapper.ts`, `WrapperEngine`):** when `OPENPOUCH_RUN_DOCKER_CMD` is set, run-d builds a `WrapperEngine` that drives those verbs (argv array, never a shell); empty → the direct `DockerEngine` (dev/tests). The container id in wrapper mode is the slug (lifecycle verbs are slug-addressed). Tested in `packages/run/test/wrapper.test.ts` (fixed hardening present, escapes impossible, malformed input rejected, command passed intact).

**Box deployment (DINO-guided, steps 3–4 of proposal §5):** install `op-docker.sh` → `/usr/local/sbin/op-docker` (root:root, `0755`); add the sudoers drop-in; set `OPENPOUCH_RUN_DOCKER_CMD="sudo /usr/local/sbin/op-docker"` in the run-d EnvironmentFile; keep `oprun` **out** of the `docker` group. Re-drill acceptance: a dynamic app still deploys, but `sudo -u oprun docker ps` fails (no socket) — proving root-equivalence is gone while the egress filter (port-25 test) still blocks.

## Server operations (source target; coordinated rollout pending)

- **Host profile**: two x86 vCPUs, 4 GB memory, Ubuntu 24.04. Hosting costs depend on the machine, location, backups, networking and current tariff.
- **Services**: `openpouch-run.service` (systemd, runs `node /opt/openpouch-run/start.mjs` as the unprivileged `oprun` user, `ProtectSystem=strict`, `ReadWritePaths=/var/openpouch`); `caddy.service` (TLS + routing).
- **TLS**: Caddy with the `caddy-dns/cloudflare` plugin solves ACME DNS-01 for `openpouch.sh` + `*.openpouch.sh`. The Cloudflare API token (Zone:DNS:Edit, scoped to openpouch.sh) lives in `/etc/caddy/cloudflare.env` (chmod 600, root), loaded via a systemd `EnvironmentFile` drop-in. `caddy validate` does **not** see that env file — an empty-token error from `validate` is a false alarm; the running service has the token.
- **DNS**: openpouch.sh delegated to Cloudflare nameservers; apex + wildcard A records → the box (DNS-only / unproxied in M1 so Caddy terminates TLS directly). Firewall (ufw): 22/80/443.
- **Data (hardened source, 0.5.0):** `<dataDir>/sites/<slug>` is private build/runtime material, with `sites/` mode 0700. `<dataDir>/staging/` is private upload/publication staging (0700). Caddy serves only `<dataDir>/public/<slug>` (parent 0755), an independent validated copy of accepted static output. Runtime containers never mount this public tree. Existing container paths and volume keys stay stable. The data root must permit the Caddy user to traverse to `public/`, while private subdirectories remain 0700.
- **Backups**: Hetzner automatic daily backups enabled (window 14–18 UTC).
- **Monitoring**: on-box watchdog (`openpouch-watch.timer`, every 5 min, runs `watch.sh`): checks `/healthz` and restarts run-d if unhealthy (self-healing, verified live), warns on disk ≥85 %, logs TLS cert days-remaining. systemd `Restart=on-failure` covers crashes; the watchdog covers hung-but-running. **Off-box uptime/alerting is not yet set up** — recommended: a free external monitor (e.g. UptimeRobot) on `https://openpouch.sh/healthz` so a full box outage is noticed (an on-box watchdog can't alert when the box itself is down).

### Caddyfile (essential shape)

```
openpouch.sh, api.openpouch.sh { tls { dns cloudflare {env.CF_API_TOKEN} } reverse_proxy 127.0.0.1:8787 }
*.openpouch.sh {
    tls { dns cloudflare {env.CF_API_TOKEN} }
    header X-Robots-Tag "noindex, nofollow"
    root * /var/openpouch/public/{labels.2}
    file_server
    handle_errors { respond "…gone or never existed…" 410 }
}
```

**M2 routing:** the wildcard block must use the public root shown above after the coordinated rollout. With the dynamic lane on, run-d adds one extra route for dynamic slugs via the Caddy **admin API** (enabled by default at `127.0.0.1:2019`) — no Caddyfile edit, no `systemctl reload`. The admin endpoint must stay localhost-only (Caddy's default). See §M2 → Routing.

## Live verification (2026-06-13)

`openpouch deploy` from an empty folder against the live box → `joey-demo-ambj6v.openpouch.sh` returned **HTTP 200** over a real Let's Encrypt wildcard cert, `X-Robots-Tag: noindex` present, manifest/policy/evidence written. `openpouch inspect` read it back through the adapter (provider `openpouch-run`, status ok). Claim extended the TTL to 7 days and issued a mgmt token; an unknown subdomain returned **410**; `DELETE` with the mgmt token removed it (then **410**). Test deployment cleaned up afterwards.

## Surfaces

On the apex, run-d renders a branded, script-free guide to new and existing links. The first section reflects `accounts.requireKey` and `dynamicEnabled`. It links to `/api/availability`, shows the CLI check and calls for permission and a public-safe project. The second section explains account listing, exact URL matching, backup, compatible updates and the support fallback. No file is uploaded by visiting the page. It has a link to the public repository. The separate `GET /claim/:id?token=…` page uses client-side POST for claiming and can reveal a private management capability. Keep it out of shared messages. Both use inline HTML and `noindex`.

**White-label end-customer surfaces (D24 / PRD R11).** Surfaces an END CUSTOMER reaches at `<slug>.openpouch.sh` are neutral — no openpouch/agent branding, no internal detail. The branded apex landing is gated behind `isApexHost` (bare `openpouch.sh` / `www.`): a `<slug>` subdomain whose record is gone returns a neutral `404` "This site is no longer available" instead of falling through to the landing (the fixed leak). A dynamic app whose container is down/failing returns a neutral `502` ("Site temporarily unavailable") — both the `proxyRequest` unreachable path (via an injected `onUnavailable`) and the idle-wake error funnel to one white-label page; the cause is logged server-side only (D7). Caddy's `X-Robots-Tag: noindex` on a served preview and the static `410 "…gone or never existed…"` are brand-free already; the full white-label lever for the noindex hint is **custom domains** (§Beyond M2).

## Beyond M2 (planned)

**Production hosting — live vs planned (an honest split).** Governed **bring-your-own production** is live today: `openpouch preview`/`prod` deploy to your own Render/Vercel behind the human-approval gate (the governed lane). openpouch's **own persistent hosting is LIVE since 0.3.0 (2026-07-12, B4/D25):** account-owned apps stay live while they're used (usage-based persistence), and paid tiers add capacity, persistent `/data` volumes and always-on apps (`openpouch upgrade` — payment is human-only). Custom domains and managed databases are still on the roadmap.

Also planned: claim email/lead capture, SQLite registry, Cloudflare proxy (orange-cloud) hardening, multi-box scale, native-build support (drop `--ignore-scripts`), and stronger isolation (gVisor/Firecracker, userns-remap). The Node/container runtime for dynamic apps is **M2 (BUILT + LIVE)**; the items in this paragraph are still planned. See the architecture proposal in the business SSOT.

### Start admission and health (source, 0.5.0)

Every new dynamic deployment, revision and subsequent wake requires HTTP **200** at `/`. The `x-openpouch-health-path` header adds a second required path and is persisted as `DeploymentRecord.healthPath?: string`. CLI `--health-path` sends this header, so a failing backend prevents update acceptance before the CLI's additional public-URL smoke. Paths must be local absolute paths (at most 2048 UTF-8 bytes), without whitespace, backslashes, fragments or `//` prefix. Probe timeout defaults to 2 seconds per request; the orchestrator polls with 500 ms spacing within its configured health budget. A redirect, 204 or error response cannot approve a revision. A custom endpoint supplements `/`, consistent with the CLI's current full-stack check.

Compatibility for old code is intentionally narrower. The registry adds `readinessVersion: 1` and a dynamic-only `readiness` marker on the first online migration. Old records with an explicit health path already use `http-200`. The server rejects mixed or malformed markers. A deployment imported in `legacy-http` mode can wake or roll back using the former listener check on `/`. Any HTTP response header counts as a listening server, including an application error. Clients receive the actual application response. Refused connections still fail. The first accepted replacement moves the record to `http-200`. Changing a name, claiming a preview, restarting the daemon or reading a backup cannot relax an existing strict check. A successful response header alone cannot prove application semantics, multiplayer state or save compatibility.

New named apps use the **entire validated 1–40 character app name** as their volume project identity. Existing records retain their stored key so an upgrade does not silently move data. Historical unnamed project hints retain their prior sanitized/truncated identity; use named apps for unambiguous new persistent projects.

### Operation isolation and recovery (source, 0.5.0)

One server-wide mutation lease serializes deployment creation/update, delete/claim, data operations, account bind/verify and expiry sweeps. It rejects competing HTTP operations with **409** and `Retry-After: 2`; sweeps skip a busy tick. Normal app traffic/read APIs remain available during build. Per-app maintenance blocks proxy wakes, idle eviction and capacity eviction during file changes. A data operation also stops other legacy deployments sharing the same account/volume key. After a detected unrecoverable operation, mutation requests return **503** until an operator restores the transaction. At process startup, unfinished transactions prevent listening/reconciliation altogether. This conservative single-instance implementation trades write concurrency for recoverable state.

`<dataDir>/transactions/tx-*/journal.json` is private 0600 state in a 0700 directory. It contains operation, slug, previous record, phase, and (for updates) previous runtime environment; **it can contain secrets and must never be printed or committed**. `previous-site` and a completed `previous-volume` are rollback material. The persisted `volumeBackedUp: true` marker distinguishes a complete snapshot from a partial copy. A successful operation records `committed` before cleanup; startup may finish that cleanup. Remaining orphan shadow containers/builds are removed before normal reconciliation. A `cancelbuild <slug>` wrapper verb controls only the fixed `op-build-<slug>` container, with failures propagated. Docker reconciliation finishes before the HTTP listener starts.

Snapshots validate a regular, unlinked data tree and check free bytes/inodes before copying (64 MiB / 128 inode reserve). Archive uploads for data normalize owner access while removing group/world permissions. The data inventory refuses more than 100,000 files rather than silently returning a partial result. Tests cover process interruption; power-loss durability, external database transactions and real Docker restore remain separate acceptance gates.

### Public-root rollout and build isolation (built source; production not changed)

Caddy follows filesystem symlinks: its file-server root is not a sandbox ([official documentation](https://caddyserver.com/docs/caddyfile/directives/file_server), checked 2026-09-06). Checking a final build tree cannot protect a raw source tree while a build is running. All uploads/builds/runtime sources therefore stay under private `staging/` and `sites/`. Publication copies only a closed, regular, unlinked static tree into private staging, checks it again, makes the copy readable and renames it into `public/`. A subsequent write to private source cannot change that copy. Initial runtime/build uploads are rejected with 503 when the dynamic/build lane is disabled; they are never published as raw static source.

Static updates preserve `previous-public` in the private transaction as well as previous site/data. Only accepted static output is installed at the stable public path; static-to-dynamic removes the old publication after runtime health, dynamic-to-static publishes the verified copy. Rollback restores the previous publication. A rename swap may briefly return unavailable. Deletion/expiry removes both private and public trees after writers stop. Build status remains `building`/`failed` until success so cleanup can cancel a lingering build.

**Operator procedure (explicit approval required for production):** stop run-d and build writers; preserve a protected backup; build the matching source; run `node packages/run/ops/prepare-public-root.mjs <dataDir> --offline` as the data owner. Use an existing data directory with a registry and sites. Before copying anything it checks the entire public inventory, dated acceptance events and existing public bytes and modes. It refuses unfinished transactions, pending builds and unbuilt/server source in static records. Success returns numeric published and unchanged counts. Check the sum, repeat and require zero new copies. On failure keep traffic closed and reconcile the full generation offline. It copies eligible legacy static output without changing its source paths, volume keys or registry; already-published valid copies remain untouched. It is not safe to run concurrently with writers. Configure/validate Caddy to serve `<dataDir>/public/<slug>` and verify representative static URLs as the Caddy user before restarting run-d. Keep `sites/` and `staging/` private. A rollback to old software must be separately assessed: restoring the old public source root reintroduces the reproduced exposure. Do not deploy only the new binary against the old Caddy root: private permissions intentionally make that old route unavailable.

Local acceptance used actual Caddy 2.11.4 with only a fictional external marker: the old source-root configuration returned 200 and exposed it during an ultimately successful build; the new public-root configuration returned 404 during the build and 200 for accepted output afterwards. Unit/HTTP tests also cover immutable copies, linked tree/root refusal, migration idempotency, static/dynamic transitions and rollback after publication. This verifies the local boundary, not a production rollout or a real Docker isolation drill.

### Confirmed storage result (built source, 0.5.0)

Both first deployment and named-app update return `storage: {volumeMounted, persistentPath?, otherWrites: "ephemeral"}`. `volumeMounted` is true only for an accepted dynamic record with a volume identity; only then is `persistentPath: "/data"` present. Static transitions return false even if a retained old volume remains available to the data channel. This is a runtime mount capability, not a check of the application's file/database paths, backup strategy or retention. Older API versions omit it; clients must preserve that uncertainty.

### Input and operator failure boundaries (current source)

Malformed environment headers return 400 before any deployment record/publication. UTF-8/base64/JSON shape and the complete name/value/count/byte contract are validated as a whole. An omitted header retains the previous environment; explicit `{}` clears it. CLI sends that empty replacement when an explicitly provided env file/map is empty. It does not send an empty map merely because no env option was given.

`configFromEnv` validates the resolved configuration; `createRunServer` validates injected configurations again **before state reads/migrations**. NaN/infinity/negative or fractional counts, invalid ports/ranges, zero operational timeouts, invalid origins/domain, missing positive upload/decompression limits, malformed tier/billing tables and invalid billing tolerance/cutoff abort startup. Quota caps may be zero (deny capacity); decompression protection can no longer be disabled with zero. Inactivity warning lead must be positive and shorter than the expiry window. These are operator errors, not conditions to silently replace with defaults. Error messages name the field and never echo its configured value.

Runtime Host matching requires exactly one live non-shadow slug under the configured domain; a matching first label under a foreign domain never selects an app. Caddy admin requests have a ten-second deadline. Only 404 means an absent route; failed lookup/deletion propagates into update/recovery handling. Unexpected API failures return a generic response, and responses already started are terminated. Caddy/billing error bodies are not reflected into responses/log messages. Signed billing input still validates payload shape/timestamp and malformed objects return null rather than throwing.

### Deployment environment acknowledgement (Step 69, 0.5.0)

Successful create/update replies include `envVarNames: string[]`, the effective dynamic runtime variable names (sorted); static replies return `[]`. Nonempty env on static/static-build uploads is rejected with 400 before record creation/update. Omitted dynamic-update env retains the previous map; explicit empty env clears it. No values are returned. The API still sends anonymous claim capabilities to the client, whose new CLI/MCP implementations persist them outside the project and omit them from every user/model-facing result.

## 0.5.0 publication classification

An explicit build script requires sandboxed build and accepted output even without `src/` or a development `index.html`. Custom static generators therefore cannot accidentally publish their source tree. To publish an already built site without rebuilding, upload its output directory. Invalid/unreadable/non-object package.json yields HTTP 400 before publication; missing package.json still permits ordinary static files. The coordinated offline migration also refuses invalid metadata or unbuilt source.

## Rejected first publications

`deploys` is an attempt count. `publishedFirst.static` and `publishedFirst.dynamic` increment only after the live event has persisted. `rejectedFirst` reports handled first-publication failures by stage (`dynamic`, `build`, `static`, `recovery`). A revision increments the separate `updates` counter. Missing or older counters cannot establish a historical success rate.

A failed initial Node start returns HTTP 422 after the container, files, registry entry, private environment and temporary maintenance state have been cleared. A failed static build also clears its temporary maintenance state. If teardown or private cleanup cannot be confirmed, the daemon returns HTTP 503 with `recoveryRequired: true`, refuses new mutations for the lifetime of that process and preserves remaining material for an operator. Contact support. Do not retry under a new name. These rules apply to a first publication. A failed exact update has its own recovery protocol and preserves the previous app when rollback succeeds.

## Existing links and live connections in 0.5.0

Before replacing a multiplayer backend [check live matches](WORKFLOWS.md#update-a-multiplayer-game-at-the-same-url). OpenPouch cannot migrate memory between processes.

An owned link can be updated by its exact slug with a name and a reviewed code revision. Read the [client workflow](WORKFLOWS.md#keep-the-link-after-a-client-review) and [route reference](API.md#exact-link-updates) first. Check the URL, storage and application state before publishing any change. An update does not provide continuity for in-memory sessions.

For a successful protocol upgrade, inbound bytes from the client refresh idle and least-recently-used tracking for that running container. Client pings also count. Silence and traffic sent solely by the server do not refresh it. The inactivity window for an owned app is refreshed at most once per minute from this traffic and registry persistence remains damped. Fixed anonymous expiry and capacity eviction can still end a session.

## Preview file selection

Built in this source for CLI and MCP. Stop before upload if file selection encounters any name ending in `-data.tgz` or beginning with `.openpouch-backup-` regardless of case, even in a nested included directory. A selected root through those names or through `.openpouch/backups` also stops. Keep every backup outside source and build folders. A renamed or manually copied file may look like an ordinary asset. Neither this check nor a private mode on a file is a substitute for reviewing every upload. The direct API does not perform this local check.

The instant CLI walks the chosen directory once, checks regular files, then sends their literal `./` paths as a NUL-delimited list to `tar -czf - --no-recursion --null -T -` from that directory. The supplied env file is excluded by file identity. The selection applies to CLI and MCP previews, independently of `.gitignore`. Direct API archives and generated output also encounter the separate server checks below. Keep the tree stable while packaging. Never put secrets into the build output.

- At the selected root, omit `build`, `dist`, `.next` and `coverage`. To deploy a prepared output directory, pass it as the argument. Its contents then become the root.
- At any depth, case-insensitive, omit `.env`, `.env.*`, and temporary writes named `.write-` followed by 32 hexadecimal characters.
- At any depth, case-insensitive, omit the following exact basenames.

```text
.agent
.agents
.aws
.claude
.clawhub
.codex
.cursor
.cursorrules
.docker
.ds_store
.gemini
.git
.git-credentials
.gitconfig
.github
.gitignore
.gnupg
.hermes
.hg
.idea
.kube
.mcp.json
.netrc
.npmrc
.openclaw
.opencode
.openpouch
.pi
.pypirc
.skill-lock.json
.ssh
.svn
.turbo
.vercel
.vscode
.windsurf
.yarnrc
.yarnrc.yml
_netrc
agents.md
claude.md
deploy.evidence.json
deploy.manifest.json
deploy.policy.json
deployment.md
gemini.md
mcp.json
node_modules
skills-lock.json
soul.md
```

Before processing each directory, check its immediate entry names without reading any file contents. Match workspace markers case-insensitively. A directory with `SOUL.md` or `MEMORY.md` causes a local refusal. The same applies to `USER.md` or `IDENTITY.md` alongside `memory`, `AGENTS.md`, `.openclaw` or the other marker. Do not select an agent workspace. Choose the app or its reviewed build output.

A directory containing `SKILL.md` in any casing is a potential agent bundle. For `skills/<folder>` at any depth, the CLI omits the entire installed folder, including its scripts and references. In another location, the CLI refuses the upload. A public skill is allowed only at the case-sensitive root-relative path `.well-known/skills/<name>` where `<name>` matches `[a-z0-9][a-z0-9-]*`. Review its contents first. Other screens still apply. A plain game asset directory named `skills` or `memory` alone has no special treatment. A linked install in a selected path must still pass the ordinary link rules. Exclusions depend on the directory actually submitted. Selecting a nested subfolder directly may omit the markers that identify private content.

Links, special files, unreadable directories and ambiguous file names in the selection stop the upload. The check is not an exhaustive secret detector. Review private files, public output and build scripts manually. The CLI writes state in its project root even when uploading a subdirectory. A regular, valid existing policy is retained and applied to preview and explicit environment writes. A non-allowed decision fails before upload.

### Server checks on project files

The daemon checks every extracted project, including direct submissions and updates from older clients, before changing modes, creating records or running a build. A match fails the whole upload with HTTP 400. The daemon checks generated static output before promotion, and the static source and the staged publication before exposing a copy. Invalid generated output stops a build with HTTP 422. A failed replacement retains the previous site unless recovery is required. A private volume transfer uses the structural check alone, preserving hidden data. No existing deployment is rewritten.

Names are matched case-insensitively at every depth for files and directories. Use the exact list above except `.ds_store`, `.github`, `.gitignore`, `.turbo` and `node_modules`. The same dotenv, temporary-write, workspace and skill checks apply. The server refuses an installed skill directory in a submitted tree even when the CLI would omit it. Build cache exclusions at the selected root are client-only. Server checks reject unsafe project metadata rather than omitting it silently. Send a reviewed artifact from a clean directory. Private material in other paths or generated application responses may still be exposed. A rejection cannot undo the initial transfer.

Offline migration checks every live static source and existing public copy before publishing anything. On a conflict, keep the full backup and stop for review. Never silently skip a file or change the customer's project to satisfy a migration.

## Disk admission

Set `OPENPOUCH_RUN_MIN_FREE_BYTES` to an integer byte count on the instance filesystem. Default `0` keeps the check off for backward compatibility. A positive setting reserves that floor plus working space for two copies of the unpacked upload limit. New and replacement uploads check before reading the body and again before extracting it. Insufficient space or a failed measurement gives HTTP 503. Leave the existing app alone. A space refusal at the first check consumes no anonymous upload allowance. The later check runs after the IP limiter.

The same admission check applies to data pushes with working space of at least twice the plan volume allowance. Owner reads, data exports, serving existing apps and accepting signed payment events remain independent. Actual reads and writes still require OS resources. The check is a snapshot. Running apps, package installation and other filesystem writers can consume additional space. Operators need storage monitoring and backups.

## Availability and connection handling

**Browser status check on the hosted service.** The exact `GET https://openpouch.sh/api/availability` (no query) includes `Vary: Origin`. Only an uncredentialed request from `https://openpouch.dev` receives the fixed `Access-Control-Allow-Origin: https://openpouch.dev` response header. The request must have the exact apex `Host` and no `Authorization`, `Proxy-Authorization` or `Cookie` header. The instance must use `baseDomain=openpouch.sh` and `publicBase=https://openpouch.sh`. This exception is absent on the API subdomain, previews, unrelated hosts, other routes and methods. It does not expose a credentialed request, additional methods or request headers. CORS is a browser read policy, never a proof of identity. This public route remains available to ordinary non-browser clients regardless of Origin.

For a new preview, an explicit status request can use an ordinary GET with `credentials: "omit"`, `referrerPolicy: "no-referrer"`, `redirect: "error"` and a short timeout. Send no project details, path parameters or credentials. Require the exact status contract below. Treat failed, redirected, unreadable or malformed results as unknown. Do not retain capacity between projects, page visits or runtime changes. A full lane for a new app leaves the separate exact update check intact.

`GET /api/availability` is available on API hosts, returns a no-store JSON snapshot and accepts no project or credential input. See [the CLI contract](CLI.md#openpouch-availability---json) for possible responses. The service reports anonymous configuration, new static, build-to-static and Node.js capacity separately. Dynamic occupancy includes stopped servers. When the disk check is configured, low space reports `full` and an unreadable measurement reports `unavailable` for otherwise enabled lanes. A build producing files needs the build runtime and a static slot. Existing links require a separate check on the owner's list and the dedicated update route. An update response can carry its effective health path.

When a downstream client leaves during a wake, skip forwarding. A disconnect during an HTTP request or response stops upstream work. On failure before headers, return the neutral unavailable response to a connected client. After headers, interrupt the incomplete response. Never replay a body or finish a broken stream as successful. WebSocket forwarding remains a separate path.

### When a preview stops answering

A failed request or WebSocket handshake can leave the outcome of an action unknown. Check the original link and the application state before deciding what to do. Never automatically repeat a form submission, payment or game action. A fresh, harmless read can trigger a runtime check after a refused or reset connection. OpenPouch can restart the same confirmed stopped container and check readiness. A running container that returns an application error is left alone. There is no promise that an in-memory game session, TCP connection or uncommitted write survives a process exit.

For a new server the deployment check also enforces port space and places reserved by always-on apps. A full server lane does not require replacing a working address. Check the exact update contract if you own the link. Include the backend when it is required. An update of an existing dynamic app can reuse its own slot and port. Space for staging and a valid plan are still required.
