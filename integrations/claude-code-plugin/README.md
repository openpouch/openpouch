# OpenPouch for Claude Code

This directory contains a plugin manifest, a [deployment skill](skills/deploy/SKILL.md) and a stdio MCP definition. The source checkout and the package fetched by the plugin can have different capabilities.

See the [opt-in marketplace instructions](../../docs/HARNESSES.md#optional-plugin-catalogs) and [local checker contract](../../docs/PREFLIGHT.md). You can inspect a public preview candidate offline without starting the MCP server.

## Review a local copy

Inspect `.claude-plugin/plugin.json`, `.mcp.json` and the skill. The MCP definition uses `npx --yes --package=https://github.com/openpouch/openpouch/releases/download/v0.7.11/openpouch-mcp-0.7.11.tgz openpouch-mcp`. Loading the plugin can download and run npm code. Obtain approval for this separately from any upload. If the owner wants a reviewed local plugin and permits its MCP configuration, point Claude Code at this plugin directory inside a trusted checkout.

```sh
claude --plugin-dir /path/to/reviewed/openpouch/integrations/claude-code-plugin
```

Check the plugin and skill list for `openpouch` and `/openpouch:deploy`. Check the actual tools via `tools/list`. This route needs no marketplace listing. A marketplace requires a separate submission and a verified entry. For a skill without an MCP server see the [project setup](../claude-code/README.md).

[Plugin documentation](https://code.claude.com/docs/en/plugins) · [OpenPouch](https://openpouch.dev) · [Public source](https://github.com/openpouch/openpouch)

## Check the link before uploading

On `previous-link` in 0.7.11, keep the original project. Restore account access privately and match the exact URL before an approved update. A plain upload can create a different URL.

- **Advice only**. Explain the fit and limits without installing, changing settings or uploading. Respect the user's existing provider. Use only a reviewed public folder for an authorized deployment.
- **New link**. Check `openpouch_availability` or `openpouch availability --json` on a compatible version. A public preview may be available without signup. A check does not reserve a place. Inspect the result, verify health and test the actual feature before sharing. An anonymous link normally expires in 72 hours. Keep private save links, credentials and application logs out of chat.
- **Existing link**. Use the owning account and match the exact URL in `openpouch_list`. Check for `supportsExactUpdate`, confirm the name, make a backup and use `openpouch_update` or `--update-only` only with permission. Stop on any mismatch or uncertain result. A new deploy can produce another address. The listed `revision` must match the latest local preview revision. With no recorded revision, review the current source with its owner first and provide `--if-revision <reviewed-id>` or MCP `ifRevision`. On a mismatch stop and reconcile the code. Never change only the ID to retry.
- **Stopped upload**. Starting with client 0.5.1, `error.preflight.uploaded` set to `false` means the project files stayed local. Review `reason`. A full host can still allow an exact update. Preserve the requested URL.
- **Optional wait**. Check installed help or the tool schema first. In 0.7.11 a new anonymous hosted Node preview can use `--wait-for-capacity 120` or `waitForCapacitySeconds: 120`. This allows up to two minutes of checks before the first upload. For this fresh preview alone, use 2700 instead of 120 only with permission to wait 45 minutes and enough time left to finish. Existing updates still stop at 900 seconds. Use it only with permission to publish. Never repeat an uncertain upload.
- **Existing link.** If `openpouch_update` offers `waitForCapacitySeconds`, client 0.7.11 can wait for an ordinary Node update. Match `app`, `slug` and `ifRevision` to the reviewed record. Wait for live sessions to finish before replacing the process. Keep the existing link if a check fails.
- **Compatibility**. Client 0.4.0 predates the availability and exact-update tools. Check installed help and server support. For an existing link on an older service, contact support. Never delete or buy anything to bypass a limit. Production approval and payment stay with the human.
