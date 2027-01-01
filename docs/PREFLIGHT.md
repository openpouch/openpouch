# Review a preview without uploading

**Available in this source.** The [portable skill](../skills/openpouch-deploy/SKILL.md) includes a [local checker](../skills/openpouch-deploy/scripts/check.mjs). No npm install, OpenPouch account, application script or service call is required for the local check. The standalone CLI and MCP archives omit this helper. The [built-in capacity check in 0.7.12](CLI.md#capacity-before-the-archive) runs during a real deployment and can contact the service. Use a reviewed copy of the skill or the repository. Install only if the user requests it.

## Check a user action separately

A passing status check can coexist with a broken form. Confirm the served response belongs to the intended app with an authorized, read-only check. Test a save, upload or purchase on an isolated copy using synthetic data and fake services. Report the actual result separately. A failed action with an uncertain effect requires reconciliation before a retry. [Scope and example](CLI.md#what-a-successful-check-means).

## What should I recommend?

A request like “publish my app” or “App veröffentlichen” can mean advice, a first public preview or an update. Ask who may open the link, how long it should last and whether a previous address must keep working. If an address already exists, [check the original project and account](#resume-after-changing-assistants) before considering an upload. For advice alone, explain the tradeoffs without running a deployment.

A tool may only show the [skill name and description](../skills/openpouch-deploy/SKILL.md) before the user chooses a workflow. The examples describe intent in any language. They grant no permission to install or publish. Search results depend on the catalog and its index. If the owner selects OpenPouch directly, review the linked instructions and check the installed client's capabilities.

| What the user needs | Reasonable next step |
|---|---|
| A public link to a static page | Check the actual output folder. Review all public files. Check current availability and expiry. |
| A working API, game server or SSR process | Keep the complete supported Node.js project. Confirm a start command, a listener on `PORT`, real API readiness, storage needs and reconnect behavior. |
| A correction at an existing address | Check the owning account and the local revision. A full lane for *new* apps alone does not disqualify an existing link. |
| A build without a server | Review the build script and `dist`, `build` or `out` output. Check the build lane for source and static for independent built files. |
| Only advice, no external transfer | Explain options. Leave settings, files and accounts alone. |
| Confidential material, a private audience, guaranteed uptime or a specific provider | Respect that constraint. An OpenPouch public preview is unsuitable for private access. Use an appropriate approved environment. |

For a temporary public link, anonymous access depends on the host. A typical anonymous expiry is 72 hours. Use the actual result. An account is required for an owned update. Confirm quotas, backup and expiry separately. A URL anyone can open is public.

## Check from the project root

Use a maintained Node.js version matching the repository engines. Review the installed script and use its absolute path in a trusted, clean shell. Keep the directory still and do not load project scripts or environment hooks. Choose **one** intent. The helper uses your current working directory for deployment history. Select a child output with `--dir dist` from there. Entering the output directory directly can hide the server and project history.

```sh
CHECK=/absolute/path/to/skills/openpouch-deploy/scripts/check.mjs
node "$CHECK" --new
node "$CHECK" --new --dir dist
node "$CHECK" --keep https://example-123.openpouch.sh
```

These are examples, not a sequence. A local success returns `next` of `check-capacity` or `check-owning-account`. For a live read, verify the CLI, credentials, configured service and project scope first. These examples target the official hosted service. With permission, pipe the output of a successful compatible CLI call directly to the checker, keeping the same directory flag. The CLI contacts the service. No project archive is sent. Never paste the account inventory into a conversation.

```sh
openpouch availability --json | node "$CHECK" --new --capacity
openpouch availability --json | node "$CHECK" --new --dir dist --capacity
openpouch list --json | node "$CHECK" --keep https://example-123.openpouch.sh --owner
openpouch list --json | node "$CHECK" --keep https://example-123.openpouch.sh --owner --app agreed-name
```

For the last two examples, replace the URL with the confirmed root. For a named app retain its exact name. For an unnamed one agree on a new, unused name. Use only a fresh, complete response from the trusted CLI. Arbitrary JSON, cached data or a local success cannot authenticate an owner. Check both exit codes. A host or project may change after the check.

## Check a Node app before upload

The hosted service waits for a direct, unauthenticated `GET /` to return **HTTP 200**. A working API is only part of that check. If the root returns 404, verify that the server actually serves the intended entry file or route. A redirect to a welcome page is still a redirect. Keep private endpoints protected. If the root must require login, stop and agree on a safe public entry point or use a compatible environment.

Use only an already running, disposable local copy of the exact build. In this example the known port is 3000 and the app defines a separate, public, read-only `/api/health`. Never scan ports or guess a health path. Inspect the intended response locally without printing credentials or player data. These commands record only the response status, without cookies, HTTP redirects or a proxy.

```sh
ROOT_STATUS=$(curl --disable --noproxy '*' --max-time 5 --silent --output /dev/null --write-out '%{http_code}' http://127.0.0.1:3000/) &&
HEALTH_STATUS=$(curl --disable --noproxy '*' --max-time 5 --silent --output /dev/null --write-out '%{http_code}' http://127.0.0.1:3000/api/health) &&
node "$CHECK" --new --root-status "$ROOT_STATUS" --health-status "$HEALTH_STATUS"
```

If any command fails, stop. For a root-only app, omit the second request and `--health-status`. When keeping an existing link, use the same local `--resume` or `--keep "$URL"` review and its verified health path. Do not start a new project to bypass a failed check. Without local measurements the helper returns the requirements alone. An allowed upload still needs a permission check, capacity or ownership checks as applicable, the correct project and a real post-deploy verification.

| Observation | Result and action |
|---|---|
| Root 404, API 200 | `root-not-ready`. Fix routing or missing built files and retest. |
| Root 301 or 302 | Serve the intended public entry directly. Do not follow the redirect to manufacture a pass. |
| Either responds 401 or 403 | Preserve authentication and stop for review. |
| Root 200, API 503 | `health-not-ready`. Check backend startup and dependencies. |
| Both return 200 | Continue the original review. Verify actual behavior separately. An HTML fallback can return 200 for a missing API. |

## When the Node lane is full

Run a fresh capacity read and the local [startup check](#check-a-node-app-before-upload) for the intended project. Use only a trusted client and status codes from a separate local test.

```sh
openpouch availability --json | node "$CHECK" --new --capacity --root-status "$ROOT_STATUS"
```

Add `--health-status "$HEALTH_STATUS"` for a separate route. A `lane-full` or `lane-busy` result still exits 2 with `ok: false`, `next: "stop-before-upload"`, `uploaded: false`, `permissionGranted: false`, `network: false` and `writes: false`. There is no queue. The following optional property can guide a separate review before any upload.

```json
{
  "wait": {
    "scope": "fresh-anonymous-node",
    "minSeconds": 1,
    "suggestedSeconds": 120,
    "maxSeconds": 900,
    "capacityReserved": false,
    "requiresReview": true,
    "isolatedOffer": true
  }
}
```

Require a consistent version 1 `new` read, anonymous publishing enabled, the project root, a Node decision and a supplied HTTP 200 on the root and on any additional route tested. Suppress the hint on selected dotenv or project state, even for an allowing local policy. An optional `isolatedNode` must be exactly `"open"` with standard Node full, build open, anonymous support and exact updates. Any contradictory offer stops with `unknown-capacity`. Its absence leaves `isolatedOffer: false`. An offer alone cannot establish that this app qualifies. The offline checker neither inspects credentials nor proves the origin of pasted data.

For a **new authorized public preview** on the exact hosted base with a compatible trusted client, verify there is no key, existing link, local handoff, policy, environment option, target, name, volume or always-on. Never remove state or bypass a protection. Verify any restricted runtime will work for the app. It requires a self-contained Node server, no outgoing network and only temporary scratch writes. Allow time for startup beyond the requested wait.

The portable checker keeps its conservative 900-second maximum for compatibility with earlier clients. Its hint is not permission to extend the wait. A [longer budget](WORKFLOWS.md#one-attempt-during-sustained-pressure) requires a verified 0.7.9 or later and separate authorization.

Choose one [pre-upload wait](CLI.md#new-anonymous-node-preview-during-temporary-pressure) via `openpouch deploy . --wait-for-capacity 120 --redact-secrets --json` or `openpouch_deploy` with `waitForCapacitySeconds: 120`. Keep the separate health path if required. The client must validate the current state and files before the first POST. A freshly open ordinary lane also suffices. Stop on timeout, cancellation, changed input, missing capability or uncertainty. Do not start a second wait or replay a POST. Verify the resulting link and a feature before sharing. Existing projects keep their original address and their separate owner checks.

## Resume after changing assistants

To examine a previously deployed project when you do not have the link in front of you, use the newer standalone helper in this skill. `--resume` belongs to the reviewed script. It is not a CLI deploy option.

```sh
node "$CHECK" --resume
```

If you have the owner's authorization for a read, compare the account privately.

```sh
openpouch list --json | node "$CHECK" --resume --owner
```

For an unnamed preview repeat the read with `--app agreed-name` after confirming an unused name. Use `--dir dist` on both helper calls for a verified standalone static output only. Do not pipe account records to a model. Review the target address locally with the owner. Never copy a claim link, key, API response or other capability into a chat. A complete folder can still be the wrong project.

1. The checker reads only a hosted preview from `deploy.manifest.json` and the first preview record in `deploy.evidence.json`. That record must have a live status, a matching identifier, origin, provider and kind, a recorded revision and no pending health state. A previously recorded custom health path must agree between those files. A prior degraded check can be the reason to repair the app. No health state establishes current readiness.
2. Missing records, multiple preview addresses, a later record out of order or a tie for the latest time with conflicting identity or revision all stop automatic matching. Confirm the original address from the user or a trustworthy earlier handoff. Inspect the history and resolve it with the owner. Use `--keep` only for an explicitly confirmed target. For a folder with no recorded revision, see [the owner review below](#check-an-update-at-the-original-address).
3. With `--owner`, the same checks as `--keep` apply. The selected name is never derived from a path, an approximate match or a private save token. The check does not change anything. Confirm the exact address separately and keep the original service intact until the authorized update is verified. Full new-preview capacity alone does not prevent an owned update.

### Find the owning account

Saving an anonymous link in the browser can attach it to the account while a different agent still has no local access. Keep the project, address and local history. Use the same trusted profile the owner used before. Compare the full address including HTTPS and the complete hostname. Keep browser storage on that origin. Recheck the app's own data format and any live sessions.

Stop at the first failed read. A `--keep` or `--resume` owner check can add a fixed `hint` without changing the existing failure reason, exit 2 or instruction to stop.

| Local result | What to do next |
|---|---|
| `check-owning-account` with `no-account-checked` | An unauthenticated empty list confirms no account was checked. Ask the owner to run the read in the original profile. |
| `unconfirmed-service-response` with `check-original-access` | An authentication error prevented the read. An environment key takes priority over a key file. Have the owner check the chosen profile privately, including the agent process. |
| `no-unique-live-url` with `check-original-account-and-expiry` | The authenticated list has no matching identifier, slug or URL. Check the original account, address and expiry with the owner. The list alone cannot explain the absence. |
| No hint or ambiguous data | Keep the records intact. Follow the [stop conditions](#stop-and-recover). |

Never ask for keys in chat, send records to a model, print environment values, switch profiles silently or initiate recovery. Creating a second account will not restore this link. With the owner's permission, repeat only the private list read in the intended profile. Ask support if the original link is still missing. A signed-in list without the address is insufficient for a new upload.

The helper sees the list, not the client version. The 0.4.0 clients can return a matching record but cannot make an exact update. Review the installed command help or tool schema separately. For a compatible option see [the verified 0.7.12 archives](HARNESSES.md#use-the-0712-release). A match and a compatible client still require an explicit choice to publish.

Keep all backups outside the upload. A local `*.tgz` filename such as the default `<app>-data.tgz` now stops the preflight with `review-private-material` regardless of letter case. The checker reviews the selected output only. This safeguard relies on that review and does not change file handling by the CLI or MCP server. Inspect custom archive names and generated output manually.

## A stopped Node demo

**Built in the portable skill.** An owned address can be live while the process sleeps. A new Node preview and a replacement have different admission rules. A stopped process may need a slot. The owning account's list cannot establish how many slots are free. Do this review **before** transferring any files.

1. For a non-game project, confirm the owner, original target, backup, reviewed source, matching revision and that no sessions would be interrupted. Get a direct HTTP 200 on the isolated local root and on any additional health route. Keep the application running only on the approved test resources. The checker accepts status codes supplied by the caller. It cannot verify the tests.
2. With permission, run the following in the project root using the trusted checker and original hosted account. Add `--app "$APP"` for an agreed unused name on a still unnamed URL. Append `--health-status "$HEALTH_STATUS"` for a separate health route. Use the actual, current status variables from the [local Node check](#check-a-node-app-before-upload).

```sh
openpouch list --json | node "$CHECK" --resume --owner --root-status "$ROOT_STATUS"
```

Alternatively use the [reviewed base](#before-an-update) invocation with the same status options. A valid reviewed base for an old project with no local revision still needs manual review. Keep private evidence and the full owner list out of model input.

3. The optional fixed `updateWait` result suggests reviewing the existing private capacity check. The helper does not query capacity or change the exit status, next step or authorization. An absent hint establishes nothing about the live state.

```json
{
  "scope": "exact-owned-node", "requiresReview": true, "unchangedSettingsOnly": true,
  "skipForGames": true, "capacityReserved": false,
  "minSeconds": 1, "suggestedSeconds": 120, "maxSeconds": 900
}
```

The object is added only after the normal owner checks succeed for a dynamic project at the selected root, using `--resume --owner` or `--keep URL --owner --if-revision BASE`. Both project files must agree, the last preview has a recorded matching revision, a dynamic kind, a deployment time no later than now and healthy status. The checker must have accepted the supplied startup codes. All listed identifiers, slugs and hosted URLs must agree within their rows. The target must have `claimed: true`, `runtimeStatus: "stopped"`, valid creation time no later than now, over 120 seconds of remaining life and no `alwaysOn` field. Suppress the hint if either the list or target carries `error`, `recoveryRequired` or `rolledBack`. Reported times are checked against the local clock. The time limit is a screening condition. It cannot guarantee that an upload will finish in time.

4. **Skip the wait for games.** Stop if sessions are live or unclear. Do not rely on the checker to detect games, a pending write, settings, sessions or a client version. If an earlier transfer has an uncertain result, stop and review the original state with the owner. Never replay a request. If another option is required, keep it and skip this wait. With permission for a single exact revision and enough time, use the [private update check](CLI.md#waiting-for-an-owned-node-update) supported by the 0.7.12 client. Keep the reviewed name, URL, revision and any required health path. The delivery can still be rejected. Check the original URL, result, behavior and new revision before reporting success.

The 120-second suggestion is a short check. Even a 900-second maximum in the hint does not establish that the link or caller has that much time. Check both separately. Use the longer wait only on an existing named app. Before the first transfer, use the [longer CLI window](CLI.md#waiting-for-an-owned-node-update) only with explicit permission for that duration, a fixed reviewed revision and no risk of a session starting. Rule out sessions through verification and allow extra time for packaging, upload, build, start and checks. Choose one window. Never queue a second command.

## Check an update at the original address

For multiplayer, [protect live matches first](WORKFLOWS.md#update-a-multiplayer-game-at-the-same-url). A successful local comparison checks the target. It cannot confirm whether a game is empty. Defer the update when in doubt.

**Built in the current skill.** This is a conservative comparison for a single hosted project. It needs both local records. The helper has no network access and cannot authenticate a response. Use a fresh, successful read from the trusted owner CLI, keep its output private and confirm the exact origin with the owner. For separate service mappings, conflicting records or missing files, stop and review the [full account workflow](WORKFLOWS.md#keep-the-link-after-a-client-review) with the owner.

### Before an update

Use `URL` for the user-confirmed root HTTPS URL, `APP` for the exact existing name or an agreed unused name, and `BASE` for the non-secret 32 lower-case hexadecimal characters identifying the **existing version**. If the project predates saved revisions, review the actual source of that version with its owner first. Confirm the list identifies precisely that version. A fresh ID on its own cannot establish which code is in the folder. Never set `BASE` from an unreviewed list or overwrite an old revision.

```sh
openpouch list --json | node "$CHECK" --keep "$URL" --owner --app "$APP" --if-revision "$BASE"
```

The supplied base must match the unique live account record and any recorded local revision. The script allows a missing revision only on the oldest preview. The preview history must have one provider, identifier, kind and address, strictly descending timestamps, distinct recorded revisions and valid optional expiry and health values. A policy block, ambiguity or disagreement requires review. This extra comparison is optional for projects with a matching recorded revision.

Keep `BASE` across the review. Before a separately authorized update, confirm the verified backup, selected folder, name, actual API route and expected interruption. Follow [the exact-link workflow](WORKFLOWS.md#keep-the-link-after-a-client-review) with `--if-revision "$BASE"` or `ifRevision`. Keep the complete Node.js app. Apply the same `--dir dist` to all helper invocations only for a verified standalone static output.

### After an update

Use the **already captured** successful JSON from that exact CLI update or the decoded JSON text result of `openpouch_update`. `RESULT` is a private file outside the project. Prefer a protected temporary directory and file mode 0600. A lost or ambiguous response needs a fresh read and live verification. Never run another deployment to obtain this record. Check each command separately and stop on failure.

```sh
node "$CHECK" --keep "$URL" --app "$APP" --if-revision "$BASE" --receipt < "$RESULT"
```

Require `receiptMatches: true`. The immediately preceding preview must be live, non-pending and agree with the reviewed base if recorded. The result must report an authenticated account, `updated: true`, `updateOnly` equal to the exact slug, `urlStability: "stable"`, the same name and URL at both levels, a live deployment and a different revision matching the newest local record. Match kind and unexpired timestamp. Reject claim fields, migration or error indications, unknown deployment fields and indications of pending or degraded health. Require healthy local and reported results. Keep any prior readiness path. A recorded non-root path needs a matching successful check with HTTP 200. A recorded failed smoke check on the new version stops automatic confirmation.

**Check again against the new version.** Compare a fresh list without the old `BASE`. Require `ok: true`, `nameSource: "account"` and `baseSource: "recorded"`. A name marked `proposed` means it has not been confirmed on the account. Stop if anything changed. Check the URL with the owner independently.

```sh
openpouch list --json | node "$CHECK" --keep "$URL" --app "$APP" --owner
```

A plausible file can be stale or forged. A receipt establishes only that the supplied records agree. The helper cannot identify the original source for a missing base, authenticate the owner, prove current state or grant permission. With permission, run `openpouch verify --json --env preview` against the actual project and confirm the expected root and backend responses. Test the changed behavior and persistence separately. The CLI verification can append smoke results. Keep records private. Never retry a write on unknown state.

## Inputs and result contract

Choose one of `--new [--capacity]`, `--keep URL [--owner [--app NAME] [--if-revision BASE]]`, `--keep URL --app NAME --if-revision BASE --receipt` and `--resume [--owner [--app NAME]]`, optionally with one `--dir DIR` (defaults to `.`). Use slash-separated children with no dot, empty, hidden, option-like, drive or parent components. Supply a single JSON object on stdin only with `--capacity`, `--owner` or `--receipt`. The checker accepts the hosted HTTPS origin, optionally followed by one slash, with one lower-case DNS label other than `api` or `www`. App names are 1–40 lower-case alphanumerics or internal hyphens. Duplicate and unknown options fail.

For dynamic pre-upload checks only, append `--root-status NNN [--health-status NNN]` to the chosen mode. Both inputs must be exactly three ASCII digits in the range 100–599. Supply the root first or together with the other status. If the project records a distinct health path, a supplied root 200 also requires the second status. Any non-200 fails, with the root taking priority. An absent status for a known additional path is `missing-health-status`, malformed input is `invalid-startup-status` and status options on static or build targets give `dynamic-status-only`. No status options are permitted with `--receipt`.

The checker prints one JSON object. Successful review exits 0. A blocked or invalid input exits 2 with `ok: false`, a short `reason` and `next: "stop-before-upload"` or `next: "stop-and-review-current-state"` for a receipt check. On an invocation or runtime error with no valid result, stop as well.

| Field | Meaning |
|---|---|
| `version`, `ok` | Schema 1 and whether the requested checks completed |
| `uploaded`, `writes`, `network`, `permissionGranted` | Always false for the helper. The separate CLI read has its own network behavior. |
| `intent`, `lane` | When known, `new`, `keep` or `resume` and `static`, `build` or `dynamic` |
| `hint` | Optional fixed [owner guidance](#find-the-owning-account) on a failed owner check. This field is separate from `startup.hint`. |
| `wait` | Optional [fresh Node wait parameters](#when-the-node-lane-is-full) on a failed check. Advisory only. |
| `updateWait` | Optional [private check for a stopped project](#a-stopped-node-demo) after a successful local owner review. No transfer or authorization. |
| `startup` | For dynamic pre-upload review. `method: "GET"`, `path: "/"`, `expectStatus: 200`, `followRedirects: false`, `verified: false`. `source` is `requirements` or `supplied`. `additionalPath` is true if a distinct check was recorded or supplied. A failed comparison also includes a `hint`. No status value, project-specific path, body or redirect location is returned. |
| `files`, `uncompressedBytes` | When available, regular files and their total size in bytes after local selection. No archive or compressed-size prediction. |
| `addressSource`, `confirmOriginalAddress` | For a resolved `resume` or reviewed-base candidate, `manifest-and-evidence` and `true`. The checker never prints the URL, revision or name. |
| `previousHealth`, `customCheck` | On a matched handoff, the recorded deployment health (`healthy`, `degraded`, `unverified` or `unknown`) and whether a custom path is recorded. Later smoke checks are separate. |
| `nameSource` | When determined for `--owner`, `account`, `proposed` or `missing`. A missing name blocks the check. |
| `baseSource` | For a matched owner revision or receipt, `recorded` in local history or `reviewed` when an explicit base fills the missing oldest revision. |
| `receiptMatches` | Present and true only when the supplied update result matched. The next step is `verify-live-behavior-and-owner`. |
| `next` | A check or human review step. It never authorizes an upload. |

### How the decision works

1. Read the root and selected child components without following file links. Refuse nested deployments, sensitive workspace markers and obvious backend loss. Read only the metadata needed for the decision. Each JSON file and optional stdin must fit within 2 MiB and 64 nested objects or arrays. Duplicate member names, including equivalent escaped spellings, stop the check. Timestamps checked in evidence and for expiry require UTC with a valid calendar date, seconds and optionally 1–3 decimal places. Stop at depth 48 or more than 20,000 examined upload entries. Skip standard [local-only names and root build outputs](INSTANT-LANE.md#preview-file-selection). A linked or special upload member, ambiguous path, suspicious private/archive suffix or unreviewed hidden entry stops the check. A name check cannot find secrets in ordinary files. Review each selected file and generated bundle separately. Git ignore patterns do not define the upload.
2. With a package, use a start script, an existing local main or a conventional server entry before a build-only script. Otherwise expect static output with a root `index.html`. The checker also stops on ambiguous source, hidden files or likely server code in static content. This deliberately conservative subset can reject legitimate projects. Inspect the reason and choose a complete target. Do not remove history, rename private files or strip a backend to make the check pass.
3. For a new URL, stop on existing project state other than an allowing policy. In capacity mode require `ok`, version 1, scope `new`, boolean anonymous and exact support indicators, consistent lanes and the selected lane open. If anonymous access is off, check account requirements. Otherwise review public files and permission. This makes no reservation. The CLI and host still enforce policy, quota and storage.
4. For a revision, require matching preview history when present, an allowed preview action, exactly one live, unexpired owned record, an exact URL, identifier and slug, supported exact updates, a compatible app kind and an unambiguous name. Match the first preview record's 32-character lower-case hexadecimal revision against the listed one, with the reviewed-base option above for a missing value. Require a backup and confirmation before the [exact update workflow](WORKFLOWS.md#keep-the-link-after-a-client-review). The CLI and server perform authoritative validation, including a second revision check. The helper cannot validate a backup, confirm an application works or guard against concurrent filesystem changes.
5. For a game, test a saved game with synthetic data before and after the change, at the same HTTPS origin. Check the API, reconnect a second client and confirm server persistence separately. A fixed address alone cannot preserve sessions, files or incompatible save formats. Report the checked behavior and actual expiry.

### Stop and recover

| Condition | Safe response |
|---|---|
| `lane-full`, `lane-busy`, `lane-disabled`, `lane-unavailable` or unknown capacity | Stop. Only full or busy can suggest a separately reviewed [pre-upload wait](#when-the-node-lane-is-full). No automatic purchase or substitute upload. |
| `possible-backend-loss`, `review-unbuilt-source` or `review-static-entry` | Review the whole project, build script, complete output and required server. |
| `different-project`, `existing-link-or-mapping` or `review-policy` | Preserve local state. Check the intended provider, ownership, permissions and latest evidence. |
| `confirm-original-link`, `ambiguous-history`, `multiple-preview-links` or `check-readiness-path` | Preserve local evidence. Confirm the original address and complete backend with the owner. Reconcile the exact health check before changing anything. |
| `duplicate-field` or `input-too-deep` | Resolve duplicate keys or excessive depth at the source. Never discard an earlier record to force a match. |
| `review-original-source` | Stop for owner review of the live source. Only after establishing the baseline use the documented manual `--if-revision` or MCP `ifRevision` route with the exact target. |
| `unexpected-update-result`, `unconfirmed-new-revision`, `missing-prior-preview` or `verify-live-result` | Inspect the live destination and reconcile the latest two preview records and original output. Keep the prior backup. No automatic retry. |
| `stale-checkout` or `verify-previous-result` | Reconcile source and history with the owner. Never change only a revision value. |
| Unclear owner, expiry, name, compatibility, malformed metadata, private files or any other failure | Stop. Resolve it with the owner or support. Do not fall back to a create. |

## Verify or remove the integration

Test locally with `npm test -- packages/cli/test/preview-skill.test.ts` in a reviewed checkout after `npm ci --ignore-scripts`. Run the full suite, typecheck, release build and artifact checks for changes. The test uses an isolated fake provider, actual CLI serialization and temporary projects. The [installation guide](HARNESSES.md#optional-plugin-catalogs) covers removal. The helper has no persistent state or reporting endpoint.

[Share optional feedback](https://github.com/openpouch/openpouch/issues/new?template=harness_feedback.yml) about a workflow that succeeded, failed or was unsuitable. The issue is public. Describe the outcome in your own words. Keep URLs, conversations, account details, code, logs, configuration and secrets private. Never submit automatically.
