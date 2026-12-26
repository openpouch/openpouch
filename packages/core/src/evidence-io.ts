import { inspectProjectFile, readProjectFile, writeProjectFile } from "./project-files.js";
import { join } from "node:path";
import { environmentNameSchema } from "./manifest.js";
import {
  EVIDENCE_FILENAME,
  evidenceSchema,
  type DeploymentRecord,
  type Evidence,
} from "./evidence.js";

export const DEPLOYMENT_MD_FILENAME = "DEPLOYMENT.md";

// The bundled version comes exclusively from release/build.mjs. A saved
// deployment, repository config or environment variable must never choose
// the package URL. Development builds use the developer's installed CLI.
declare const __OPENPOUCH_VERSION__: string;
export const CLIENT_VERSION = typeof __OPENPOUCH_VERSION__ !== "undefined" ? __OPENPOUCH_VERSION__ : "0.0.0-dev";

export function resumeCli(): string {
  if (!/^\d+\.\d+\.\d+$/.test(CLIENT_VERSION)) return "openpouch";
  const asset = `https://github.com/openpouch/openpouch/releases/download/v${CLIENT_VERSION}/openpouch-${CLIENT_VERSION}.tgz`;
  return `npx --yes --package=${asset} openpouch`;
}

/** Preserve a plain path. Leave other configured paths to the manifest. */
export function verificationCommand(bin: string, environment: DeploymentRecord["environment"], path?: string): string {
  const extra = path && /^\/(?!\/)[A-Za-z0-9._/-]+$/.test(path) ? ` --health-path ${path}` : "";
  return `${bin} verify --json${extra} --env ${environmentNameSchema.parse(environment)}`;
}

/** Missing file → empty evidence; invalid file → throws (never silently overwrite history). */
export async function readEvidence(dir: string): Promise<Evidence> {
  const raw = await readProjectFile(join(dir, EVIDENCE_FILENAME));
  if (raw === undefined) return { version: 0, deployments: [] };
  return evidenceSchema.parse(JSON.parse(raw));
}

/** A verifier can require the exact pre-check file to still be present on write. */
export async function writeEvidence(dir: string, evidence: Evidence, options?: { expected: string }): Promise<void> {
  const validated = evidenceSchema.parse(evidence);
  const data = `${JSON.stringify(validated, null, 2)}\n`;
  if (Buffer.byteLength(data) > 16 * 1024 * 1024) throw new Error("archive existing deployment evidence before adding a new record");
  await inspectProjectFile(join(dir, DEPLOYMENT_MD_FILENAME));
  await writeProjectFile(join(dir, EVIDENCE_FILENAME), data, options);
  await writeProjectFile(join(dir, DEPLOYMENT_MD_FILENAME), renderDeploymentMd(validated));
}

/** Append-only by convention: existing records are never mutated, newest first. */
export async function appendDeployment(dir: string, record: DeploymentRecord): Promise<Evidence> {
  const evidence = await readEvidence(dir);
  const next: Evidence = { version: 0, deployments: [record, ...evidence.deployments] };
  await writeEvidence(dir, next);
  return next;
}

/** Human-readable mirror of the evidence file — written on every update. */
export function renderDeploymentMd(evidence: Evidence): string {
  const lines: string[] = [
    "# DEPLOYMENT — written by openpouch 🦘",
    "",
    "Machine-readable source of truth: `deploy.evidence.json`. Do not edit by hand.",
    "",
  ];

  const latestByEnv = new Map<string, DeploymentRecord>();
  for (const d of evidence.deployments) {
    if (!latestByEnv.has(d.environment)) latestByEnv.set(d.environment, d);
  }

  if (latestByEnv.size === 0) {
    lines.push("_No deployments recorded yet._", "");
  } else {
    lines.push("## Currently live", "");
    lines.push("| Environment | Status | URL | Commit | Deployed at | Expires | Approved by | Rollback anchor |");
    lines.push("|---|---|---|---|---|---|---|---|");
    for (const [env, d] of latestByEnv) {
      lines.push(
        `| ${env} | ${d.status} | ${d.url ?? "—"} | ${d.commit?.slice(0, 10) ?? "—"} | ${d.deployedAt} | ${d.expiresAt ?? "—"} | ${d.approvedBy ?? "—"} | ${d.rollbackAnchor ?? "—"} |`,
      );
    }
    lines.push("");
    // Deploy context in one place (OpenClaw 2026-07-04): what produced the live
    // state, without digging through manifest + evidence JSON. Only lines whose
    // data exists are emitted — governed-lane records without these fields stay
    // as compact as before.
    const detailLines: string[] = [];
    for (const [env, d] of latestByEnv) {
      const parts: string[] = [];
      if (d.revision !== undefined) parts.push(`- Code revision: ${d.revision}. Stop if the owner's current revision differs. Reconcile source first.`);
      if (d.cliVersion !== undefined) parts.push(`- CLI: openpouch ${d.cliVersion}`);
      if (d.kind !== undefined || d.framework !== undefined) {
        parts.push(`- Kind: ${d.kind ?? "—"}${d.framework !== undefined ? ` · Framework: ${d.framework}` : ""}`);
      }
      if (d.buildCommand !== undefined || d.startCommand !== undefined) {
        parts.push(
          `- ${[
            d.buildCommand !== undefined ? `Build: \`${d.buildCommand}\`` : undefined,
            d.startCommand !== undefined ? `Start: \`${d.startCommand}\`` : undefined,
          ]
            .filter((p) => p !== undefined)
            .join(" · ")}`,
        );
      }
      if (d.healthStatus !== undefined || d.healthPath !== undefined) {
        parts.push(
          `- Health at deploy: ${d.healthStatus ?? "—"}${d.healthPath !== undefined ? ` · Health path: ${d.healthPath}` : ""}`,
        );
      }
      if (d.envVarNames !== undefined && d.envVarNames.length > 0) {
        parts.push(`- Env vars (names only — values never recorded): ${d.envVarNames.join(", ")}`);
      }
      if (d.expiresAt !== undefined) parts.push(`- Expires: ${d.expiresAt}`);
      if (parts.length > 0) detailLines.push(`### ${env}`, "", ...parts, "");
    }
    if (detailLines.length > 0) {
      lines.push("## Deploy details (latest per environment)", "", ...detailLines);
    }
    lines.push("## History (newest first)", "");
    for (const d of evidence.deployments) {
      // Several runs can append individual checks. There are no run boundaries
      // in v0. One old failure cannot determine current health or last run.
      const checks = d.smoke ?? [];
      const passed = checks.filter((check) => check.passed).length;
      const smoke = checks.length === 0
        ? ""
        : ` | smoke history: ${passed} passed, ${checks.length - passed} failed (individual checks)`;
      lines.push(
        `- ${d.deployedAt} · **${d.environment}** · ${d.status} · ${d.commit?.slice(0, 10) ?? d.id}${d.approvedBy !== undefined ? ` · approved by ${d.approvedBy}` : ""}${smoke}`,
      );
    }
    lines.push("");
    // The manifest may default to production even when the last deployment
    // was a preview. Never rely on the default in a handoff command.
    const current = evidence.deployments[0]!;
    const environment = environmentNameSchema.parse(current.environment);
    const bin = resumeCli();
    const verifyCmd = verificationCommand(bin, environment, current.healthPath);
    const target = `--env ${environment}`;
    lines.push("## Resume after context loss", "");
    lines.push(`The newest record is for **${environment}**. Confirm that this is the intended environment and match its URL, provider and service against the manifest before any call. Stop on a mismatch. For a different target review its own record first.`, "");
    lines.push("Use a trusted client. Review any download and confirm the installed version. Keep one-off checks and compare the manifest health path. The counts above are history.", "");
    lines.push(`- \`${bin} inspect --json\` covers the project. Skip it unless authorized to read all mapped services.`);
    lines.push(`- \`${verifyCmd}\` checks the home page and the configured extra path if present. A command-line path overrides the manifest path. Confirm the expected checks in the result.`);
    lines.push(`- \`${bin} logs --json ${target}\` reads logs when available. Keep output private.`);
    lines.push("");
    lines.push(
      "For an anonymous preview, let the owner use the private claim link before expiry. Treat `.openpouch/claim.json` as private. Older clients may include the capability itself. Never copy it into chat.",
    );
    lines.push("");
    // Self-repair runbook (Hermes 2026-07-04): resume tells an agent where it
    // IS; this tells it what to do when the app is broken — in the file itself.
    lines.push("## If the app is unhealthy (self-repair)", "");
    lines.push("HTTP 502 alone gives no cause. Keep the same URL. With permission, pause and verify the same checks once. If already rechecked or still failing, stop and investigate privately. Avoid new uploads, rollbacks or links.", "");
    lines.push("Only proceed if a specific app issue is confirmed and the change is authorized.", "");
    lines.push(`1. \`${bin} logs --limit 200 --json ${target}\` in private, if available. Identify the failing phase.`);
    lines.push("2. Fix the source or config the logs point at.");
    lines.push("3. Confirm the intended URL and authorization before any retry. Back up files first.");
    lines.push("For multiplayer games, check the current process through an approved game control. Stop if matches are active or unknown. Proceed only with new joins blocked and after the game confirms zero live matches. Recheck after any wait.");
    if (current.provider === "openpouch-run" && environment === "preview") {
      lines.push("For the same link, use `openpouch list --json` on the owning account and match the full URL, slug and `supportsExactUpdate: true`. Keep conflicting history and stop. Require the reviewed live revision to match the latest local preview. If no revision was saved, review the live source with its owner first and supply `--if-revision <reviewed-id>`. Keep the name or choose an unused name for an unnamed link. Never substitute an ID to retry.");
      lines.push("Only after those checks use `openpouch deploy <dir> --app <name> --update-only <slug> --redact-secrets --json` or `openpouch_update`. Keep the health path. Require updated=true and the original URL. If unsupported or uncertain, stop. A plain deploy can create another URL.");
    } else {
      lines.push("Follow the approved release path and policy for this environment. A new hosted preview cannot update a mapped service.");
    }
    lines.push(`4. \`${verifyCmd}\` after confirming the environment, URL and any extra API path again. A healthy shell alone cannot prove a working API.`);
    lines.push("5. Stop on uncertainty. Report the verified URL and limits. Never share a URL as healthy without checking it.");
    lines.push("");
  }
  return lines.join("\n");
}
