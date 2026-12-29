# OpenPouch in a Claude Code project

Start with the [reviewed skill](skills/openpouch-deploy/SKILL.md). You can use the skill with an approved CLI installation. MCP is optional.

## Project scope

After permission, place only the reviewed `openpouch-deploy/` folder under `.claude/skills/` in the intended project. Stop if that folder already exists or is a link. Preserve existing files and review the diff. Confirm that the client's skill list shows the expected name and description. Ask for a plan without an upload as the first check.

To add MCP independently, review the client and package first. With permission to register the local server and run npm code, the usual stdio form is

```sh
claude mcp add openpouch -- npx --yes --package=https://github.com/openpouch/openpouch/releases/download/v0.7.11/openpouch-mcp-0.7.11.tgz openpouch-mcp
```

Inspect the installed tool list. For a bundled plugin see the [plugin directory](../claude-code-plugin/README.md). Check [Claude Code's skill documentation](https://code.claude.com/docs/en/skills) and the [OpenPouch harness guide](../../docs/HARNESSES.md) for client-specific setup.

## Check the link before uploading

On `previous-link` in 0.7.11, keep the original project. Restore account access privately and match the exact URL before an approved update. A plain upload can create a different URL.

- **Advice only**. Explain the fit and limits without installing, changing settings or uploading. Respect the user's existing provider. Use only a reviewed public folder for an authorized deployment.
- **New link**. Check `openpouch_availability` or `openpouch availability --json` on a compatible version. A public preview may be available without signup. A check does not reserve a place. Inspect the result, verify health and test the actual feature before sharing. An anonymous link normally expires in 72 hours. Keep private save links, credentials and application logs out of chat.
- **Existing link**. Use the owning account and match the exact URL in `openpouch_list`. Check for `supportsExactUpdate`, confirm the name, make a backup and use `openpouch_update` or `--update-only` only with permission. Stop on any mismatch or uncertain result. A new deploy can produce another address. The listed `revision` must match the latest local preview revision. With no recorded revision, review the current source with its owner first and provide `--if-revision <reviewed-id>` or MCP `ifRevision`. On a mismatch stop and reconcile the code. Never change only the ID to retry.
- **Stopped upload**. Starting with client 0.5.1, `error.preflight.uploaded` set to `false` means the project files stayed local. Review `reason`. A full host can still allow an exact update. Preserve the requested URL.
- **Optional wait**. Check installed help or the tool schema first. In 0.7.11 a new anonymous hosted Node preview can use `--wait-for-capacity 120` or `waitForCapacitySeconds: 120`. This allows up to two minutes of checks before the first upload. For this fresh preview alone, use 2700 instead of 120 only with permission to wait 45 minutes and enough time left to finish. Existing updates still stop at 900 seconds. Use it only with permission to publish. Never repeat an uncertain upload.
- **Existing link.** If `openpouch_update` offers `waitForCapacitySeconds`, client 0.7.11 can wait for an ordinary Node update. Match `app`, `slug` and `ifRevision` to the reviewed record. Wait for live sessions to finish before replacing the process. Keep the existing link if a check fails.
- **Compatibility**. Client 0.4.0 predates the availability and exact-update tools. Check installed help and server support. For an existing link on an older service, contact support. Never delete or buy anything to bypass a limit. Production approval and payment stay with the human.
