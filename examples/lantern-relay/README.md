# Update a Node.js game at the same URL

**Lantern Relay** is a small, public WebSocket game. Two players light five lanterns together. Each player keeps a personal count in one browser profile. Try an update locally and check which state survives it. No hosting account, build step or API key is needed for the local exercise.

## Play two versions locally

Use a maintained Node.js release such as 22.12+ within 22, or 24, and npm. In a clean checkout, open **only** the `examples/lantern-relay` folder for this exercise. If you have the standalone archive, open its `lantern-relay` folder. Check the contents first. The installation downloads the locked `ws` dependency. The game has no third-party browser requests.

```sh
npm ci --ignore-scripts
npm test
npm start
```

1. With `HOST` and `PORT` unset the server listens on [127.0.0.1:3000](http://127.0.0.1:3000). Keep the same address throughout. The hosted runtime sets `PORT` and the game listens on all interfaces in that container. For a different **local** port also set `HOST=127.0.0.1`.
2. Open the link in two separate browser profiles with storage enabled. Use one tab per profile. Take turns A, B, A. Both screens should show three lanterns. A has two lights, B has one. Refresh A to confirm.
3. Stop the server, change `edition.json` to `{"edition":2}` and run `npm start` again at the same address. Rejoin if prompted. The amber scene changes to jade. Both profiles should retain their counts. The shared trail starts empty. Light another lantern in each profile, then reload both pages to verify the new build and its controls.
4. To see the effect of an address change, run another instance on a different local port. An unused origin starts at zero. Returning to the original address restores its count. A port, protocol or host change creates a different origin. `localhost` and `127.0.0.1` differ too.

If your project is a **different app**, keep its original files. Never overwrite an existing game with this example. For a fresh rehearsal, put edition 1 in an independent folder before starting.

## What survives

| State | Where it lives | Expected on an update |
|---|---|---|
| Your lights | `localStorage` under `lantern-relay.lights.v1` in this profile at this exact origin | Remain while storage is accessible, the data hasn't been cleared, and both editions understand the same key and format |
| Round and presence | One room in this Node process | Reset on restart, including a cold start |
| Live connection | One WebSocket per page at `/trail` | Can disconnect. The page makes up to three reconnect attempts per outage. Use **Rejoin the trail** if needed. No moves are queued or replayed. |
| Server files, accounts, databases | No persistent backend in this example | Plan backups and compatible migrations separately for real applications |

Anyone with the URL can play. Use synthetic data. Browser counts can be changed locally and have no identity, synchronization, anti-cheat or payment guarantees. Storage failure shows an in-memory warning. A save in an unknown format is left in place. A missing acknowledgement can cost a point. Use a durable server-side design if every move matters.

## Optional public rehearsal

This example cannot block new joins across an update. Use a disposable demo with no real players and accept a round reset before rehearsing. For a live game, [protect active matches](../../docs/WORKFLOWS.md#update-a-multiplayer-game-at-the-same-url) and defer if safe handoff is unavailable.

**Use the CLI from [release 0.7.10](https://github.com/openpouch/openpouch/releases/tag/v0.7.10) or a compatible version.** Check [setup and capabilities](https://github.com/openpouch/openpouch/blob/main/docs/HARNESSES.md). An agent should first review the actual files and permission to publish them. Keep owner information and logs on the owner's device. If a link already exists, skip creation entirely.

For a **new link only**, check `openpouch availability --json` and privately check `openpouch whoami --json`. This project needs `dynamic: "open"`. It cannot work as static HTML. If anonymous service is unavailable or the lane is full, stay local or choose a compatible provider. Capacity can change after the check. Once the owner has agreed to a public upload, run this from the example folder only.

```sh
openpouch deploy . --health-path /api/health --redact-secrets --json
```

Require a confirmed, healthy result. On an anonymous preview let the human use the private save link on their own device before expiry and choose the **account** option. The one-time extension consumes the link without binding the preview to an account. Confirm ownership in the account inventory even if signup succeeded. See the [claim workflow](https://github.com/openpouch/openpouch/blob/main/docs/WORKFLOWS.md#4-keep-a-preview-claim-to-keep). Never paste a private link, account key, list output or secret into a conversation.

For an **existing link**, keep the original project and deployment history. Review the current live source, local changes, backups and possible interruption with the owner. Confirm the full HTTPS URL and slug in exactly one live record from `openpouch list --json` on the owning account. Require `supportsExactUpdate: true` on that record. Reuse its name. If the record is unnamed, choose an unused name on the same account. Compare the latest local preview revision with the listed revision. A difference requires reconciliation. If a local revision is absent, review the live version first and supply the reviewed revision with `--if-revision`. Do not copy an ID over a conflict.

**Let both test players leave first.** On this disposable demo, record both personal counts. After finishing play, have both players navigate away from the game in their own test tabs. Keep both browser profiles and their site data. A quiet tab can hold a WebSocket open, and the server can reject an update with HTTP 409. If this happens, stop and check the reason, connections, owner, URL and revision. Never disconnect someone else or retry automatically. Defer if any real player could be affected.

Change to edition 2 for the example, repeat local tests, and obtain permission for the update. The placeholders below deliberately require the verified name and slug. The slug is the part before `.openpouch.sh`. A name alone can create another URL.

```sh
openpouch deploy . --app "${APP:?check the name}" --update-only "${SLUG:?check the exact slug}" --health-path /api/health --redact-secrets --json
```

Require `ok: true`, `updated: true`, the exact previous URL and agreed name, `pending: false` and `healthStatus: "healthy"`. Run `openpouch verify --json --env preview`, check `GET /api/health` for `{"ok":true,"edition":2,"total":5}`, return to the same URL in both original profiles and repeat the two-player test. A healthy homepage alone proves little. If a check fails or the result is uncertain, stop, inspect the existing link privately and reconcile. Never fall back to a plain deploy. A failed check after an upload can still leave changes online.

## Rebuild and verify

- `index.html`, `trail.css`, `lantern.svg` and `trail.js` are the entire browser client. `server.js` serves just those assets and the health endpoint, reads the edition at startup and hosts a single in-memory room. No bundler, cookie or background pings.
- The room accepts up to 16 simultaneous clients. A move is `round:lit` for the state just seen. A stale move or one within 160 ms of the same client's last evaluated attempt earns nothing. A frame includes `edition`, `total`, `round`, `lit`, `online`, `ack` and `award`. Only the acknowledged winner increments the local count, an integer capped at 999999999. After five lanterns, starting the next round clears the trail without awarding a point. Idle clients leave after about five minutes and can rejoin manually.
- Run `npm test` for HTTP, room, contention and protocol checks on loopback. For strict JavaScript typechecking, run `npm --prefix test ci --ignore-scripts` and then `npm run typecheck`. Keeping the compiler in the separate test folder makes the deployed dependency set small.
- Optional [agent preflight](https://github.com/openpouch/openpouch/blob/main/docs/PREFLIGHT.md) from a checkout, before creating anything, is `node ../../skills/openpouch-deploy/scripts/check.mjs --new`. Expect the dynamic lane. Once there is a deployment, use the existing-link procedure.
