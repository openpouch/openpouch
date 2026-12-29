# OpenPouch in OpenClaw

The [OpenClaw skill](openpouch-deploy/SKILL.md) provides guidance for a public preview link, updates and handoff. The skill is optional. It can use the CLI from a shell when supported.

## Keep the app separate

With permission, copy only the reviewed `openpouch-deploy/` skill into the chosen workspace's skills directory if the target is free. Do not overwrite another skill or edit identity, memory or global preferences. Check the client skill list and try an advice-only request. A directory listing or download count is independent of whether the client selected this skill.

Use a separate, reviewed application directory as the upload source. Never upload an agent workspace, even if it also contains application files. A supported MCP client can run an approved stdio server from the [OpenPouch MCP package](https://www.npmjs.com/package/@openpouch/mcp). Installing or launching it may fetch and execute code. Review the package and enumerate its tools before use.

## Check the link before uploading

On `previous-link` in 0.7.11, keep the original project. Restore account access privately and match the exact URL before an approved update. A plain upload can create a different URL.

- **Advice only**. Explain the fit and limits without installing, changing settings or uploading. Respect the user's existing provider. Use only a reviewed public folder for an authorized deployment.
- **New link**. Check `openpouch_availability` or `openpouch availability --json` on a compatible version. A public preview may be available without signup. A check does not reserve a place. Inspect the result, verify health and test the actual feature before sharing. An anonymous link normally expires in 72 hours. Keep private save links, credentials and application logs out of chat.
- **Existing link**. Use the owning account and match the exact URL in `openpouch_list`. Check for `supportsExactUpdate`, confirm the name, make a backup and use `openpouch_update` or `--update-only` only with permission. Stop on any mismatch or uncertain result. A new deploy can produce another address. The listed `revision` must match the latest local preview revision. With no recorded revision, review the current source with its owner first and provide `--if-revision <reviewed-id>` or MCP `ifRevision`. On a mismatch stop and reconcile the code. Never change only the ID to retry.
- **Stopped upload**. Starting with client 0.5.1, `error.preflight.uploaded` set to `false` means the project files stayed local. Review `reason`. A full host can still allow an exact update. Preserve the requested URL.
- **Optional wait**. Check installed help or the tool schema first. In 0.7.11 a new anonymous hosted Node preview can use `--wait-for-capacity 120` or `waitForCapacitySeconds: 120`. This allows up to two minutes of checks before the first upload. For this fresh preview alone, use 2700 instead of 120 only with permission to wait 45 minutes and enough time left to finish. Existing updates still stop at 900 seconds. Use it only with permission to publish. Never repeat an uncertain upload.
- **Existing link.** If `openpouch_update` offers `waitForCapacitySeconds`, client 0.7.11 can wait for an ordinary Node update. Match `app`, `slug` and `ifRevision` to the reviewed record. Wait for live sessions to finish before replacing the process. Keep the existing link if a check fails.
- **Compatibility**. Client 0.4.0 predates the availability and exact-update tools. Check installed help and server support. For an existing link on an older service, contact support. Never delete or buy anything to bypass a limit. Production approval and payment stay with the human.
