import { join } from "node:path";
import { readProjectFile, writeProjectFile } from "@openpouch/core";

/** Optional guidance for this project only. Never edit a global agent profile. */
export const AGENTS_MD_FILENAME = "AGENTS.md";
const START = "<!-- openpouch:start -->";
const END = "<!-- openpouch:end -->";

export function renderAgentsSection(projectName: string): string {
  const label = /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]{0,89}$/i.test(projectName) &&
    projectName.length <= 120 ? projectName : "This project";
  return [
    START,
    "",
    "## Deployment with OpenPouch",
    "",
    `${label} deploys via openpouch when requested. This section does not authorize a deployment, purchase or configuration change.`,
    "",
    "### Workflows",
    "",
    "- **Check first.** Read `DEPLOYMENT.md` and `deploy.evidence.json` for prior results. Use `openpouch inspect --json` and `openpouch plan --json` only with read access to all mapped services. Respect the project's deployment policy, provider and intended URL. The latest preview can differ from production.",
    "- **New public preview.** Check `openpouch availability --json` or `openpouch_availability` without uploading. Only an open lane has potential room. For a new URL use `openpouch deploy dist --redact-secrets --json` for a static build or `openpouch deploy . --health-path /api/health --redact-secrets --json` for a complete Node.js app. Replace the example path with a real route. Check the directory for private material first. An existing account key changes ownership. Keep secrets in a protected file outside the upload.",
    "- **Self-repair loop.** Match the environment and URL first. With production configured, it is the default even after a preview. Wait for readiness and run `openpouch verify --json --env <name>` or set the appropriate MCP `environment`. Check the actual API or interactive feature too. A successful home page alone is insufficient. For HTTP 502 keep the same URL. With permission, pause and verify the same checks once. Stop on repeated failure. Investigate privately with `openpouch logs --env <name>`. Confirm cause, authority and target before making changes. Never loop on a failed upload or create another URL without permission. Report the verified URL, scope, expiry and any limitations.",
    "- **Keep a preview.** On this version the private claimUrl is omitted. Older versions can store it directly in `.openpouch/claim.json`. Never read the capability into chat. Before expiry the owner can use the private link and complete account confirmation. A seven-day extension alone does not attach an account or enable an update.",
    "- **Revise the same URL.** Use `openpouch list --json` or `openpouch_list` to match the complete public URL and live slug on the owning account. Require `supportsExactUpdate: true` on that record. Keep the existing app name or choose an unused name for an unnamed link. Confirm the project and latest preview history match. Keep conflicting records and stop. The listed `revision` must match the latest local preview revision. With no recorded revision, review the current source with its owner first and provide `--if-revision <reviewed-id>` or MCP `ifRevision`. On a mismatch stop and reconcile the code. Never change only the ID to retry. Back up files first. Sessions can disconnect. For multiplayer games, check the live rooms. Stop if matches are active or unknown. Proceed only with new joins blocked and after the game confirms zero live matches on the current server. Capacity cannot tell you this. Recheck after any wait. From the same project run `openpouch deploy <dir> --app <name> --update-only <slug> --redact-secrets --json` or `openpouch_update`. Keep the real API health check. Compare the returned URL, app name and updated status, then verify. On any mismatch or unsupported version, stop. A plain deploy or --app alone can create a different URL.",
    "- **Data and migration.** A stable address does not protect server files. Confirm what is backed up and where writes go. A provider mapping is not a migration. A data push replaces files. Require permission and a verified recovery path. Keep the previous host available until cutover is approved.",
    "- **Governed providers.** `openpouch preview` uses the mapped provider. There is no staging deploy command. `openpouch prod` targets production. For rollback, preserve the confirmed --env on every attempt. These actions may require approval. You cannot approve it. A human must review it and run `openpouch approve <id>` in their terminal.",
    "",
    END,
  ].join("\n");
}

export type AgentsMdResult = "created" | "updated" | "unchanged";

export async function upsertAgentsSection(cwd: string, projectName: string): Promise<AgentsMdResult> {
  const path = join(cwd, AGENTS_MD_FILENAME);
  const existing = await readProjectFile(path, 1024 * 1024);
  const eol = existing?.includes("\r\n") ? "\r\n" : "\n";
  const section = renderAgentsSection(projectName).replaceAll("\n", eol);
  let next: string;
  if (existing === undefined) {
    next = `# AGENTS.md\n\n${section}\n`;
  } else {
    const start = existing.indexOf(START);
    const end = existing.indexOf(END);
    if (start === -1 && end === -1) {
      next = existing + (existing.endsWith("\n") ? "" : eol) + eol + section + eol;
    } else {
      const isLine = (index: number, tag: string) => (index === 0 || existing[index - 1] === "\n") &&
        /^(?:\r?\n|$)/.test(existing.slice(index + tag.length));
      if (start < 0 || end < start || start !== existing.lastIndexOf(START) || end !== existing.lastIndexOf(END) ||
          !isLine(start, START) || !isLine(end, END)) throw new Error("ambiguous OpenPouch section in AGENTS.md");
      next = existing.slice(0, start) + section + existing.slice(end + END.length);
    }
    if (next === existing) return "unchanged";
  }
  if (Buffer.byteLength(next) > 1024 * 1024) throw new Error("AGENTS.md exceeds one MiB");
  await writeProjectFile(path, next, { expected: existing });
  return existing === undefined ? "created" : "updated";
}
