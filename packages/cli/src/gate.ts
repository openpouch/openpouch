import {
  evaluateAction,
  findUsableApproval,
  type ActionClass,
  type ApprovalRequest,
  type EnvironmentName,
  type Policy,
} from "@openpouch/core";
import {
  getApproverSecret,
  newApprovalRequest,
  saveApprovals,
  signatureValid,
  withApprovals,
} from "./approvals.js";
import { EXIT, errorResult, type CliContext, type CommandResult } from "./shared.js";
import { approvalRequiredSummary } from "./summary.js";

export type GateOutcome =
  | { ok: true; approvedBy?: string; approvalId?: string }
  | { ok: false; result: CommandResult };

/**
 * The policy gate every state-changing command passes through:
 * denied → blocked; requires-approval → consume a valid signed approval or
 * create/reuse a pending request and block; allowed → proceed.
 */
export async function passPolicyGate(
  ctx: CliContext,
  policy: Policy,
  environment: EnvironmentName,
  action: ActionClass,
  serviceId: string,
  rerunCommand: string,
  scope?: ApprovalRequest["scope"],
  beforeConsume?: () => Promise<CommandResult | undefined>,
): Promise<GateOutcome> {
  const decision = evaluateAction(policy, environment, action);

  if (decision === "denied") {
    return {
      ok: false,
      result: errorResult(
        EXIT.POLICY,
        "policy-denied",
        `policy denies "${action}" on ${environment}`,
        `Grant it in deploy.policy.json (allow or requireApproval for environment "${environment}").`,
      ),
    };
  }

  if (decision === "allowed") return { ok: true };

  try { return await withApprovals(ctx.cwd, async (approvals): Promise<GateOutcome> => {
  const now = new Date();
  const usable = findUsableApproval(approvals, { action, environment, serviceId, ...(scope ? { scope } : {}) }, now);
  const secret = await getApproverSecret(false, ctx.env["OPENPOUCH_HOME"]);

  if (usable !== undefined && secret !== undefined && signatureValid(usable, secret)) {
    const blocked = await beforeConsume?.();
    if (blocked) return { ok: false, result: blocked };
    usable.status = "consumed";
    await saveApprovals(ctx.cwd, approvals);
    return {
      ok: true,
      ...(usable.approvedBy !== undefined ? { approvedBy: usable.approvedBy } : {}),
      approvalId: usable.id,
    };
  }

  const pending = approvals.requests.find(
    (r) =>
      r.status === "pending" &&
      r.action === action &&
      r.environment === environment &&
      r.serviceId === serviceId &&
      JSON.stringify(r.scope) === JSON.stringify(scope) &&
      new Date(r.expiresAt).getTime() > now.getTime(),
  );
  const request = pending ?? newApprovalRequest({ action, environment, serviceId, ...(scope ? { scope } : {}) }, now);
  if (pending === undefined) {
    approvals.requests.push(request);
    await saveApprovals(ctx.cwd, approvals);
  }
  const summary = approvalRequiredSummary(environment, request.id);
  return {
    ok: false,
    result: {
      exitCode: EXIT.POLICY,
      json: {
        ok: false,
        summary,
        error: {
          category: "approval-required",
          message: `"${action}" on ${environment} requires human approval`,
          fix: `A human must run \`openpouch approve ${request.id}\` in an interactive terminal, then re-run \`${rerunCommand}\`.`,
        },
        approvalRequest: { id: request.id, action, environment, serviceId, expiresAt: request.expiresAt },
      },
      human: [
        `approval required: "${action}" on ${environment}`,
        `request id: ${request.id} (expires ${request.expiresAt})`,
        `next: a human runs \`openpouch approve ${request.id}\`, then re-run \`${rerunCommand}\``,
        "",
        summary,
      ],
    },
  };
  }); } catch {
    return { ok: false, result: errorResult(EXIT.MANIFEST, "env", "approval state is unavailable, invalid, or locked", "Check the private .openpouch state; preserve it and retry after the other command stops. Recover a stale approvals.lock only with all related commands stopped.") };
  }
}
