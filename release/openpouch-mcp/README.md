# @openpouch/mcp 🦘

The **openpouch MCP server** — the same governed deploy capabilities as the `openpouch` CLI, exposed as standard [Model Context Protocol](https://modelcontextprotocol.io) tools over stdio. Works with **any** MCP-capable harness (Claude Code, Codex, Cursor, Windsurf, …) — harness neutrality is a design rule.

As of 0.5.1, `openpouch_deploy` checks new preview capacity before sending an archive. A stop with `error.preflight.uploaded: false` means no project files went to the service. A full server can still allow an update to an owned app. Keep the server with the app and use `openpouch_update` for an exact URL.

In 0.6.0, request `waitForCapacitySeconds: 120` on `openpouch_deploy` only for an authorized, new anonymous Node preview on OpenPouch. The optional wait (1 to 900 seconds) checks public availability before upload. It reserves no slot. A full or busy response with `error.preflight.wait` offers this choice. Keep the same reviewed folder and settings. Never replay a write automatically.

Before replacing a multiplayer server, stop if any match is active or unknown. The game must block new joins and confirm zero live matches on the current server. Capacity and HTTP health do not establish this. Skip the optional capacity wait and recheck after any pause. A stable URL cannot transfer a live match.

If a public check ends in HTTP 502, keep the same link. With permission, pause and verify the same routes once. If already rechecked or still failing, stop and investigate privately. Do not repeat the upload.

In 0.7.0, `openpouch_update` also accepts `waitForCapacitySeconds` for a reviewed Node update. Get the exact link and revision from the owning account. Keep the same `slug`, `app`, reviewed `ifRevision`, folder and settings. The client checks ownership again before one upload. Replacing the process can interrupt live sessions. Never replay a write after an uncertain result or replace an update with a new link.

In 0.7.2, a signed-in deployment that reaches a hosted app limit or is denied a requested plan option explains how the owner can get help. Check the plan and app list privately. Sleeping apps still count. Keep the original link and required options. The client sends no message and starts no purchase in response to a refusal.

Since 0.7.1, `openpouch_upgrade` handles checkout privately. Check availability first. Only request a link for the exact plan the owner expressly chose. Keep all output private. If checkout is paused, fails or has an uncertain outcome, stop. Do not request another link. Only the owner may review the price and pay. Compare the payment receipt with `openpouch_whoami` to check activation.

For a failed first start, use `error.startup` when present and the local checks in `error.fix`. Keep logs private. Check the original URL before any new attempt.

> Most agents don't need this — the `openpouch` CLI (`openpouch deploy`) works in any shell. Use the MCP server when you want the typed tool surface in an MCP client.

## What it gives an agent

This source has 19 tools. Check `tools/list` on the installed version. The 0.4.0 package predates exact-link updates and availability.

- Before a new preview, call `openpouch_availability` with no arguments. Only open suggests capacity. It makes no reservation. Existing links use their own check.
- `openpouch_init` leaves project instructions alone unless `agents: true` was requested with permission.

- Review a client demo with `openpouch_list` and match the full URL. On a record with `supportsExactUpdate: true`, use `openpouch_update` with the exact `slug`, `app` and reviewed local project. An unnamed link needs an unused name. Back up app files first. Sessions can disconnect. The listed `revision` must match the latest local preview revision. With no recorded revision, review the current source with its owner first and provide `ifRevision` on `openpouch_update`. On a mismatch stop and reconcile the code. Never change only the ID to retry.
- Use `openpouch_deploy` for a new preview or a name-based deployment that can create a fresh address. Never fall back to this tool when an exact update fails. Match the URL and provider, then run `openpouch_verify` with `environment: "preview"` and test the actual content before sharing. A mapped production target takes precedence if you omit the environment.
- The other tools cover setup, inspection, planning, provider deployments, logs, rollback, approval status, account status, checkout links, deletion and data transfer. The CLI handles account creation and verification. Payment stays with the human.

The private save link for an anonymous deployment stays in protected storage outside the project. Keep credentials, client data and private links out of tool arguments.

**There is deliberately no `approve` tool.** Approving a production deploy is human-only (interactive terminal) — an agent can never approve its own deploys, in any harness. If a tool returns `approval-required` with a request id, ask your human to run `openpouch approve <id>` in their own terminal.

## Run it

No install needed:

```
npx -y @openpouch/mcp
```

It speaks stdio MCP — point your client's MCP config at that command.

### Claude Code

```
claude mcp add openpouch -- npx -y @openpouch/mcp
```

### Codex / Cursor / Windsurf (and most clients) — config block

```json
{
  "mcpServers": {
    "openpouch": {
      "command": "npx",
      "args": ["-y", "@openpouch/mcp"]
    }
  }
}
```

(Codex uses `~/.codex/config.toml`; the equivalent is `command = "npx"`, `args = ["-y", "@openpouch/mcp"]` under an `[mcp_servers.openpouch]` table.)

## Links

- Product + docs: https://openpouch.dev
- MCP tools, tool by tool: https://openpouch.dev/docs/MCP.md
- Harness integration matrix: https://openpouch.dev/docs/HARNESSES.md
- CLI (the universal path): https://www.npmjs.com/package/openpouch
- Source (Apache-2.0): https://github.com/openpouch/openpouch

Apache-2.0.
