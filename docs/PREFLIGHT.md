# Review a preview without uploading

**Available in this source.** The [portable skill](../skills/openpouch-deploy/SKILL.md) includes a [local checker](../skills/openpouch-deploy/scripts/check.mjs). No npm install, OpenPouch account, application script or service call is required for the local check. The standalone CLI and MCP archives omit this helper. The [built-in capacity check in 0.5.1](CLI.md#capacity-before-the-archive) runs during a real deployment and can contact the service. Use a reviewed copy of the skill or the repository. Install only if the user requests it.

## What should I recommend?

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
2. Missing records, multiple preview addresses, a later record out of order or a tie for the latest time with conflicting identity or revision all stop automatic matching. Confirm the original address from the user or a trustworthy earlier handoff. Inspect the history and resolve it with the owner. Use `--keep` only for an explicitly confirmed target. For a folder with no reviewed revision, see the manual route below.
3. With `--owner`, the same checks as `--keep` apply. The selected name is never derived from a path, an approximate match or a private save token. The check does not change anything. Confirm the exact address separately and keep the original service intact until the authorized update is verified. Full new-preview capacity alone does not prevent an owned update.

## Inputs and result contract

Choose one of `--new [--capacity]`, `--keep URL [--owner [--app NAME]]` and `--resume [--owner [--app NAME]]`, optionally with one `--dir DIR` (defaults to `.`). Use slash-separated children with no dot, empty, hidden, option-like, drive or parent components. Supply stdin only for the two pipe modes. The checker accepts the hosted HTTPS origin, optionally followed by one slash, with one lower-case DNS label other than `api` or `www`. App names are 1–40 lower-case alphanumerics or internal hyphens. Duplicate and unknown options fail.

The checker prints one JSON object. Successful review exits 0. A blocked or invalid input exits 2 with `ok: false`, a short `reason` and `next: "stop-before-upload"`. On an invocation or runtime error with no valid result, stop as well.

| Field | Meaning |
|---|---|
| `version`, `ok` | Schema 1 and whether the requested checks completed |
| `uploaded`, `writes`, `network`, `permissionGranted` | Always false for the helper. The separate CLI read has its own network behavior. |
| `intent`, `lane` | When known, `new`, `keep` or `resume` and `static`, `build` or `dynamic` |
| `files`, `uncompressedBytes` | When available, regular files and their total size in bytes after local selection. No archive or compressed-size prediction. |
| `addressSource`, `confirmOriginalAddress` | For a resolved `resume` candidate, `manifest-and-evidence` and `true`. The checker never prints the URL, revision or name. |
| `previousHealth`, `customCheck` | On a matched handoff, the recorded deployment health (`healthy`, `degraded`, `unverified` or `unknown`) and whether a custom path is recorded. Later smoke checks are separate. |
| `nameSource` | When determined for `resume --owner`, `account`, `proposed` or `missing`. A missing name blocks the check. |
| `next` | A check or human review step. It never authorizes an upload. |

### How the decision works

1. Read the root and selected child components without following file links. Refuse nested deployments, sensitive workspace markers and obvious backend loss. Read only the metadata needed for the decision. Each JSON file and optional stdin must fit within 2 MiB and 64 nested objects or arrays. Duplicate member names, including equivalent escaped spellings, stop the check. Timestamps checked in evidence and for expiry require UTC with a valid calendar date, seconds and optionally 1–3 decimal places. Stop at depth 48 or more than 20,000 examined upload entries. Skip standard [local-only names and root build outputs](INSTANT-LANE.md#preview-file-selection). A linked or special upload member, ambiguous path, suspicious private/archive suffix or unreviewed hidden entry stops the check. A name check cannot find secrets in ordinary files. Review each selected file and generated bundle separately. Git ignore patterns do not define the upload.
2. With a package, use a start script, an existing local main or a conventional server entry before a build-only script. Otherwise expect static output with a root `index.html`. The checker also stops on ambiguous source, hidden files or likely server code in static content. This deliberately conservative subset can reject legitimate projects. Inspect the reason and choose a complete target. Do not remove history, rename private files or strip a backend to make the check pass.
3. For a new URL, stop on existing project state other than an allowing policy. In capacity mode require `ok`, version 1, scope `new`, boolean anonymous and exact support indicators, consistent lanes and the selected lane open. If anonymous access is off, check account requirements. Otherwise review public files and permission. This makes no reservation. The CLI and host still enforce policy, quota and storage.
4. For a revision, require matching preview history when present, an allowed preview action, exactly one live, unexpired owned record, an exact URL, identifier and slug, supported exact updates, a compatible app kind and an unambiguous name. Match the first preview record's 32-character lower-case hexadecimal revision against the listed one. Require a backup and confirmation before the [exact update workflow](WORKFLOWS.md#keep-the-link-after-a-client-review). The CLI and server perform authoritative validation, including a second revision check. The helper cannot validate a backup, confirm an application works or guard against concurrent filesystem changes.
5. For a game, test a saved game with synthetic data before and after the change, at the same HTTPS origin. Check the API, reconnect a second client and confirm server persistence separately. A fixed address alone cannot preserve sessions, files or incompatible save formats. Report the checked behavior and actual expiry.

### Stop and recover

| Condition | Safe response |
|---|---|
| `lane-full`, `lane-busy`, `lane-disabled`, `lane-unavailable` or unknown capacity | Wait or discuss an alternative. No automatic purchase or substitute upload. |
| `possible-backend-loss`, `review-unbuilt-source` or `review-static-entry` | Review the whole project, build script, complete output and required server. |
| `different-project`, `existing-link-or-mapping` or `review-policy` | Preserve local state. Check the intended provider, ownership, permissions and latest evidence. |
| `confirm-original-link`, `ambiguous-history`, `multiple-preview-links` or `check-readiness-path` | Preserve local evidence. Confirm the original address and complete backend with the owner. Reconcile the exact health check before changing anything. |
| `duplicate-field` or `input-too-deep` | Resolve duplicate keys or excessive depth at the source. Never discard an earlier record to force a match. |
| `review-original-source` | Stop for owner review of the live source. Only after establishing the baseline use the documented manual `--if-revision` or MCP `ifRevision` route with the exact target. |
| `stale-checkout` or `verify-previous-result` | Reconcile source and history with the owner. Never change only a revision value. |
| Unclear owner, expiry, name, compatibility, malformed metadata, private files or any other failure | Stop. Resolve it with the owner or support. Do not fall back to a create. |

## Verify or remove the integration

Test locally with `npm test -- packages/cli/test/preview-skill.test.ts` in a reviewed checkout after `npm ci --ignore-scripts`. Run the full suite, typecheck, release build and artifact checks for changes. The test uses an isolated fake provider, actual CLI serialization and temporary projects. The [installation guide](HARNESSES.md#optional-plugin-catalogs) covers removal. The helper has no persistent state or reporting endpoint.

[Share optional feedback](https://github.com/openpouch/openpouch/issues/new?template=harness_feedback.yml) about a workflow that succeeded, failed or was unsuitable. The issue is public. Describe the outcome in your own words. Keep URLs, conversations, account details, code, logs, configuration and secrets private. Never submit automatically.
