import {
  evaluateAction,
  type ActionClass,
  type EnvironmentName,
  type Manifest,
  type PolicyDecision,
  type ProviderAdapter,
  type ProviderId,
} from "@openpouch/core";
import { computeEnvVarReport } from "../envcheck.js";
import {
  EXIT,
  errorResult,
  isProviderApiError,
  loadManifest,
  loadPolicy,
  makeAdapter,
  resolveProviderApiKey,
  summarized,
  targetIsolationError,
  type CliContext,
  type CommandResult,
} from "../shared.js";
import { planSummary } from "../summary.js";

interface EnvironmentPlan {
  action: ActionClass;
  decision: PolicyDecision;
  mapped: boolean;
  missingRequired: string[];
  ready: boolean;
  blockers: string[];
  nextSteps: string[];
  /** True for the instant lane (openpouch-run): no "go live" gate — deploy = live. */
  instant: boolean;
}

export async function planCommand(ctx: CliContext): Promise<CommandResult> {
  const loaded = await loadManifest(ctx.cwd);
  if (loaded.status === "missing") {
    return errorResult(EXIT.MANIFEST, "env", "no deploy.manifest.json", "Run `openpouch init` first.", "openpouch init");
  }
  if (loaded.status === "invalid") {
    return errorResult(EXIT.MANIFEST, "env", `manifest invalid: ${loaded.errors.join("; ")}`, "Fix deploy.manifest.json.");
  }
  const manifest = loaded.manifest;

  const policyLoad = await loadPolicy(ctx.cwd);
  if (policyLoad.status === "invalid") {
    return errorResult(EXIT.MANIFEST, "env", `policy invalid: ${policyLoad.errors.join("; ")}`, "Fix deploy.policy.json.");
  }
  const policy = policyLoad.policy;

  const adapters = new Map<string, ProviderAdapter | undefined>();
  const adapterFor = async (provider: ProviderId, environment: EnvironmentName): Promise<ProviderAdapter | undefined> => {
    const key = `${provider}:${environment}`;
    if (!adapters.has(key)) {
      const apiKey = await resolveProviderApiKey(ctx.env, provider);
      adapters.set(key, apiKey === undefined ? undefined : makeAdapter(ctx, provider, apiKey, environment));
    }
    return adapters.get(key);
  };

  const plans: Record<string, EnvironmentPlan> = {};
  const hints: string[] = [];
  let sawInstant = false;
  if (policyLoad.usedDefault) hints.push("no deploy.policy.json found — using safe defaults (previews autonomous, production gated)");

  try {
    for (const [name, cfg] of Object.entries(manifest.environments) as Array<
      [EnvironmentName, Manifest["environments"][EnvironmentName]]
    >) {
      if (cfg === undefined) continue;
      const action: ActionClass = name === "preview" ? "deploy-preview" : "deploy-production";

      const decision = evaluateAction(policy, name, action);
      const mapped = !!cfg.serviceId?.trim();
      const instant = cfg.provider === "openpouch-run";
      const blockers: string[] = [];
      let missingRequired: string[] = [];
      if (targetIsolationError(manifest, name)) blockers.push("non-production target resolves to the production service; map a separate service");
      if (!mapped) blockers.push("no serviceId mapped");
      if (decision === "denied") blockers.push(`policy denies ${action}`);

      // Neither deploy verb selects staging. In the hosted lane, a fresh deploy
      // replaces the local mapping and an exact update needs a sole preview.
      if (name === "staging") blockers.push("no staging deployment command is available");
      if (instant) {
        sawInstant = true;
        if (name !== "preview") blockers.push("hosted deployments only target preview");
        if (Object.keys(manifest.environments).length !== 1) blockers.push("preserve the other mappings in this project");
        if (decision === "requires-approval") blockers.push("policy requires approval and the hosted lane cannot request it");
      }
      if (instant || name === "staging") {
        const ready = blockers.length === 0;
        const nextSteps = ready
          ? [
              "publish with `openpouch deploy` only for an authorized new preview. For the same link, verify ownership, revision and target before using --update-only.",
              "check the intended URL with `openpouch verify --env preview`",
            ]
          : [name === "staging"
              ? "stop and confirm a separate staging workflow with the owner. Never substitute production."
              : "stop and confirm the hosted preview, project and policy with the owner. Preserve existing mappings."];
        plans[name] = { action, decision, mapped, missingRequired, ready, blockers, nextSteps, instant };
        continue;
      }

      const adapter = mapped ? await adapterFor(cfg.provider, name) : undefined;
      if (mapped && adapter !== undefined && cfg.serviceId !== undefined) {
        missingRequired = (await computeEnvVarReport(adapter, manifest, name, cfg.serviceId)).missingRequired;
        if (missingRequired.length > 0) blockers.push(`missing required env vars: ${missingRequired.join(", ")}`);
      } else if (mapped && adapter === undefined) {
        blockers.push(`no ${cfg.provider} API key — env vars unchecked`);
      }

      const deployCmd = name === "preview" ? "openpouch preview" : "openpouch prod";
      const nextSteps =
        blockers.length > 0
          ? blockers.map((b) => `resolve: ${b}`)
          : decision === "requires-approval"
            ? [`run \`${deployCmd}\` (creates an approval request)`, "human approves via `openpouch approve <id>`", `re-run \`${deployCmd}\``]
            : [`run \`${deployCmd}\``];

      plans[name] = { action, decision, mapped, missingRequired, ready: blockers.length === 0, blockers, nextSteps, instant: false };
    }
  } catch (e) {
    if (isProviderApiError(e)) {
      return errorResult(e.category === "auth" ? EXIT.AUTH : EXIT.PROVIDER, e.category, e.message, e.fix);
    }
    throw e;
  }

  if (sawInstant) {
    hints.push(
      "this project includes the instant lane (openpouch-run). Check readiness for the exact target. A fresh hosted preview changes the local mapping.",
    );
  }

  const human: string[] = [`openpouch plan — ${manifest.project.name}`];
  for (const [name, p] of Object.entries(plans)) {
    human.push(`  ${name}: ${p.ready ? "READY" : "BLOCKED"} | action ${p.action} → ${p.decision}`);
    for (const b of p.blockers) human.push(`    blocker: ${b}`);
    for (const s of p.nextSteps) human.push(`    next: ${s}`);
  }
  if (Object.keys(plans).length === 0) human.push("  no environments mapped — run `openpouch init --force` or edit the manifest");
  human.push(...hints.map((h) => `  hint: ${h}`));

  return summarized(
    EXIT.OK,
    { ok: true, project: manifest.project.name, environments: plans, hints },
    planSummary(manifest.project.name, plans),
    human,
  );
}
