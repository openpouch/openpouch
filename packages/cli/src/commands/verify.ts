import { join } from "node:path";
import {
  EVIDENCE_FILENAME, evidenceSchema, healthcheckSchema, readProjectFile, writeEvidence,
  type EnvironmentName, type Healthcheck,
} from "@openpouch/core";
import { runSmokeChecks } from "../deploy-engine.js";
import { EXIT, errorResult, loadManifest, summarized, type CliContext, type CommandResult } from "../shared.js";
import { hasFailed502, hasMissingStatus, HTTP_502_NEXT_STEP, NO_STATUS_NEXT_STEP, verifySummary } from "../summary.js";

/**
 * Standalone live verification. Appends smoke results to the latest evidence
 * record of the environment (the one documented exception to append-only:
 * smoke results aggregate on the latest record, history is never rewritten).
 *
 * `healthPathOverride` (--health-path) is a one-off extra check; a non-"/" path
 * — from the flag or the manifest healthcheck — is checked IN ADDITION to
 * `GET /`: a full-stack app can serve the shell fine while its API is dead
 * (OpenClaw 2026-07-04), so proving one never silently skips the other.
 */
export async function verifyCommand(ctx: CliContext, environment: EnvironmentName, healthPathOverride?: string): Promise<CommandResult> {
  if (healthPathOverride !== undefined && !healthcheckSchema.safeParse({ path: healthPathOverride }).success) return errorResult(EXIT.USAGE, "usage", "invalid health path", "Use an origin-relative path beginning with one slash, without spaces, fragments, or backslashes.");
  const loaded = await loadManifest(ctx.cwd);
  if (loaded.status === "missing") {
    return errorResult(EXIT.MANIFEST, "env", "no deploy.manifest.json", "Run `openpouch init` first.", "openpouch init");
  }
  if (loaded.status === "invalid") {
    return errorResult(EXIT.MANIFEST, "env", `manifest invalid: ${loaded.errors.join("; ")}`, "Fix deploy.manifest.json.");
  }
  const manifest = loaded.manifest;

  const cfg = manifest.environments[environment];
  if (cfg === undefined || cfg.url === undefined) {
    return errorResult(
      EXIT.MANIFEST,
      "env",
      `environment "${environment}" has no url in the manifest`,
      `Set environments.${environment}.url in deploy.manifest.json to the live web address to check. Run \`openpouch inspect\` to see the provider's current URL for a mapped service, or deploy first (\`openpouch preview\`/\`prod\`) — a successful deploy records the url.`,
    );
  }

  // Which paths to prove: always `/`; plus the flag's path (wins) or the
  // manifest healthcheck's path when it isn't `/` itself.
  const extra: Healthcheck | undefined =
    healthPathOverride !== undefined
      ? { path: healthPathOverride, expectStatus: 200, timeoutMs: 10_000 }
      : manifest.healthcheck !== undefined && manifest.healthcheck.path !== "/"
        ? manifest.healthcheck
        : undefined;
  const rootCheck: Healthcheck | undefined = extra !== undefined ? undefined : manifest.healthcheck;
  // Bind observations to a local deployment before sending a GET. A manifest
  // can point to a different project, or a revision can land during a check.
  const path = join(ctx.cwd, EVIDENCE_FILENAME);
  const original = await readProjectFile(path);
  const evidence = original === undefined ? undefined : evidenceSchema.parse(JSON.parse(original));
  const latest = evidence?.deployments.find((d) => d.environment === environment);
  const matches = latest && latest.provider === cfg.provider && latest.url === cfg.url &&
    (cfg.provider !== "openpouch-run" || latest.id === cfg.serviceId);
  // Only an implicit root check on the canonical, matching live Node
  // preview gets the 20 s ordinary-slot window plus a bounded 5 s margin.
  // Never infer eligibility from a hostname alone or issue another GET.
  const wake = matches && latest?.status === "live" && latest.kind === "dynamic" &&
    environment === "preview" && cfg.provider === "openpouch-run" &&
    manifest.healthcheck?.path !== "/" && latest.id !== "www" && latest.id !== "api" &&
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(latest.id) &&
    cfg.url === `https://${latest.id}.openpouch.sh`;
  const root = wake ? { path: "/", expectStatus: 200, timeoutMs: 25_000 } : rootCheck;
  const smoke = [
    ...(await runSmokeChecks(cfg.url, root)),
    ...(extra !== undefined && extra.path !== "/" ? await runSmokeChecks(cfg.url, extra) : []),
  ];
  const passed = smoke.every((s) => s.passed);

  let evidenceUpdated = false;
  if (matches && latest && evidence && original !== undefined && await readProjectFile(path) === original) {
    latest.smoke = [...(latest.smoke ?? []), ...smoke];
    await writeEvidence(ctx.cwd, evidence, { expected: original });
    evidenceUpdated = true;
  }
  const nextStep = hasFailed502(smoke) ? HTTP_502_NEXT_STEP : hasMissingStatus(smoke) ? NO_STATUS_NEXT_STEP : undefined;

  return summarized(
    passed ? EXIT.OK : EXIT.VERIFY_FAILED,
    { ok: passed, environment, url: cfg.url, checks: smoke, evidenceUpdated, ...(nextStep ? { nextStep } : {}) },
    verifySummary({ environment, url: cfg.url, passed, checks: smoke }),
    [
      `openpouch verify ${passed ? "✓" : "✗"} ${environment} (${cfg.url})`,
      ...smoke.map((s) => `  ${s.passed ? "✓" : "✗"} ${s.name} — ${s.detail ?? ""}`),
      ...(nextStep ? [`  next: ${nextStep}`] : []),
      evidenceUpdated ? "  evidence: smoke results appended to latest record" : "  evidence: no unchanged matching deployment record for this environment",
    ],
  );
}
