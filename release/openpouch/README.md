# openpouch 🦘

**Check an update before upload.** For an exact hosted Node update with unchanged settings, this client checks the original target once by default. If `error.preflight.uploaded` is false, no archive went to the server. Keep the link and revision. Only wait with permission and safe session conditions. Never resend an uncertain upload.

**Keep a previous URL.** Older MCP clients such as 0.4.0 can ignore a supplied name. When a project has a prior preview, 0.7.8 can stop a name-only upload with `previous-link`. Preserve the project history. Check the original account and URL privately. Follow the [exact update procedure](https://github.com/openpouch/openpouch/blob/main/docs/WORKFLOWS.md#continue-from-an-older-client) with approval. In 0.7.12 a plain hosted upload can also stop before a new address is created. If your list is empty while signed out, restore access locally. An approved repeat of a still-temporary preview makes a separate link.

When checking a known live Node preview in its original folder, allow up to 25 seconds for the default home page check. An explicit home page health check keeps its existing timing. If there is no HTTP status, keep the same address. After checking the target and permission, retry the same read-only verification at most once. Never repeat an app action or republish on that evidence.

**When a demo can wait.** Since 0.7.9, a new anonymous hosted Node preview can use up to 2700 seconds with permission. Above 900, the client checks ordinary room twice, 20 to 21 seconds apart. Check the client version, source, permission and tool timeout first. A slot can disappear after the last read. A timeout ends the attempt without an upload. Never retry a submission whose outcome is unclear. For existing addresses the optional update wait remains at most 900 seconds.

**A small Node preview when the main pool is full.** A self-contained HTTP server with no dependencies can still qualify with npm’s default test script and an empty version 3 lockfile. The client checks the files locally and confirms the live offer before a single upload. Keep your package files. If an active request blocks an exact update, the client can explain whether that build counted. Wait for live sessions to finish and ask before any later attempt.

**A slot that opens while you wait.** If you give the client ten seconds, it can now check again when the host was full at the start. Short waits can also space out checks for a restricted preview. The time limit stays in force. Only one upload can follow a successful check. If a response goes missing, check what happened before trying again.

**Client 0.7.12.** Review the [two release downloads](https://github.com/openpouch/openpouch/releases/tag/v0.7.12) and checksums before installation. If either is missing or the version differs, stop. A package name alone can select an older local copy. Confirm the install with the owner. Installing a tool gives no permission to share a project.

**If the replacement needs a different runtime**, keep the URL and review the isolated Node requirements with the owner. Never change just the revision, switch to a new link or discard required features. [Review the build locally](https://github.com/openpouch/openpouch/blob/main/docs/WORKFLOWS.md#when-an-update-needs-a-different-runtime).

Publish a public preview of a static site or supported Node.js app from a reviewed folder. Start with synthetic data in a clean folder. For a new URL check `openpouch availability --json` first. Availability requires a compatible server. An unknown response is not a reservation. Only open indicates possible capacity.

Since 0.5.1 the CLI checks capacity before it uploads a new preview. A compatible service is required. If `error.preflight.uploaded` is `false`, no project files were uploaded. A full server can still accept an update to an existing app. Keep the backend with the app and use `--update-only` for an exact URL.

With 0.6.0, use `openpouch deploy . --wait-for-capacity 120 --json` only for an authorized, new anonymous Node preview on OpenPouch. The optional wait (1 to 900 seconds) checks public availability before upload. It reserves no slot. A full or busy response with `error.preflight.wait` offers this choice. Keep the same reviewed folder and settings. Never replay a write automatically.

Coming back with a different agent? Check the original account in the same profile first. A missing login or an empty list cannot establish loss of ownership. Never ask for a credential in chat. Match the exact link and revision before making a change. Check the returned idle setting. Stop if a required setting is missing or different. Keep private backups outside app folders. Test restores separately before relying on them.

Before replacing a multiplayer server, stop if any match is active or unknown. The game must block new joins and confirm zero live matches on the current server. Capacity and HTTP health do not establish this. Skip the optional capacity wait and recheck after any pause. A stable URL cannot transfer a live match.

A successful HTTP check covers only the tested response. Verify the intended behavior separately. If a public check ends in HTTP 502, keep the same link. With permission, pause and recheck the same known read-only GET once. Never replay an app action. If already rechecked or still failing, stop and investigate privately. Do not repeat the upload.

For an approved update in 0.7.0, use `openpouch deploy . --app NAME --update-only SLUG --if-revision REVIEWED_REVISION --wait-for-capacity 120 --json` from the reviewed Node project. Take the exact name, slug and revision from the owning account after reviewing the current code. Keep settings, local files and credentials fixed. The same link can outlive a restarted process. Let live sessions finish first. A capacity check cannot reserve space. No other link is created.

In 0.7.2, a signed-in deployment that reaches a hosted app limit or is denied a requested plan option explains how the owner can get help. Check the plan and app list privately. Sleeping apps still count. Keep the original link and required options. The client sends no message and starts no purchase in response to a refusal.

Since 0.7.1, `openpouch upgrade` handles checkout privately. Check availability first. Only request a link for the exact plan the owner expressly chose. Keep all output private. If checkout is paused, fails or has an uncertain outcome, stop. Do not request another link. Only the owner may review the price and pay. Compare the payment receipt with `openpouch whoami` to check activation.

For a failed first start, use `error.startup` when present and the local checks in `error.fix`. Keep logs private. Check the original URL before any new attempt.

```bash
openpouch deploy --redact-secrets --json
```

**Technical preview.** Exact updates require a compatible CLI and server. Version 0.4.0 predates availability and the targeted update command. Check `openpouch deploy --help` before using it.

Check the returned `url` and `healthStatus`. Share the public address only after a healthy check. An anonymous preview normally expires after 72 hours. In this source the private save link is stored in a protected file outside the project. `.openpouch/claim.json` only points to it. Never paste the private link into a conversation. An account-owned deployment is already saved.

### Keep the original client link

Use `openpouch list --json` on the owner's account. Match the entire URL. If `supportsExactUpdate` is missing or false, contact support about the existing address before publishing. On a compatible CLI and server, substitute the actual slug and current app name below. For an unnamed link use an unused name. Back up server files and plan for interrupted sessions first. The listed `revision` must match the latest local preview revision. With no recorded revision, review the current source with its owner first and provide `--if-revision <reviewed-id>` or MCP `ifRevision`. On a mismatch stop and reconcile the code. Never change only the ID to retry.

```sh
openpouch deploy . --app studio --update-only atelier-abc123 --json
openpouch verify --json --env preview
```

A plain `--app` can create another URL. Keep `--update-only` when revising an existing link. A failed or uncertain result requires checking the original URL and owner list. A stable link does not preserve unmounted files.

Only use the next command for an approved new preview in a clean project. Review the build script and the entire output folder first.

> **Framework frontends (React/Vite/Next/Svelte…): deploy the _built output_, not the source folder.** Build first, then point `deploy` at the build directory:
> ```bash
> npm run build
> npx --yes --package=https://github.com/openpouch/openpouch/releases/download/v0.7.12/openpouch-0.7.12.tgz openpouch deploy dist     # Vite → dist/ · CRA → build/ · Next static export → out/
> ```
> If you run `openpouch deploy` in an unbuilt frontend root, it **stops and tells you which folder to deploy** instead of silently shipping source that won't run (use `openpouch deploy .` to force the current folder). Server-side build-on-deploy is live — pass the source folder explicitly (`openpouch deploy .`) and the server runs `npm run build` for you, for both full-stack apps (an Express/Node server with a build step) and unbuilt static SPAs (a Vite/CRA frontend with no server → built, then served as files).

## Accounts (optional)

Use `openpouch signup --help` to choose an account flow. Follow the private verification instructions locally and check `openpouch whoami --json` to confirm your tier. Never put credentials or verification links in chat or project files.
## Bring your own provider

Already on Render or Vercel? `openpouch init` detects your project and maps the service; then `openpouch preview` / `openpouch prod` run a governed pipeline — previews autonomous, production gated behind a human approval. Agents can never self-approve production.

## Commands

Run `openpouch --help` for the installed inventory. Use `--json` and the exit code to distinguish deployment, verification, ownership, billing and policy results. The MCP companion provides typed tools. Activation, production approval and payment involve a human.

- Source & docs: https://github.com/openpouch/openpouch
- License: Apache-2.0

## Agent integration

The [project installation guide](https://github.com/openpouch/openpouch/blob/main/docs/HARNESSES.md) covers the optional skill, MCP and CLI. In this build only `openpouch init --agents` requests an OpenPouch section in the project's `AGENTS.md`. A public preview requires no setup.
