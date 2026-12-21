import { checkedAvailability, type RunAdapter } from "@openpouch/adapter-run";
import { ANONYMOUS_KEY, EXIT, errorResult, makeAdapter, summarized, type CliContext, type CommandResult } from "../shared.js";

/** A separate read so agents can decide before touching a project or uploading. */
export async function availabilityCommand(ctx: CliContext): Promise<CommandResult> {
  try {
    const adapter = makeAdapter(ctx, "openpouch-run", ANONYMOUS_KEY) as RunAdapter;
    const data = checkedAvailability(await adapter.availability());
    const lines = [
      `New previews — static: ${data.static}, static build: ${data.build}, Node.js: ${data.dynamic}.`,
      ...(data.isolatedNode === "open" ? [
        "New anonymous self-contained Node servers may still fit. Use the normal deploy once, with permission. The isolated runtime is read-only except temporary /tmp, without dependencies, secrets or outbound network. Claim before compatible updates."
      ] : []),
      data.anonymous ? "No account required for a new preview." : "This host requires an account key.",
      data.supportsExactUpdate
        ? "For the same URL, check the exact owned record with openpouch list --json."
        : "Exact updates are unavailable. Keep existing links unchanged.",
    ];
    const summary = lines.join(" ") + " This snapshot makes no reservation. Account limits and upload checks still apply.";
    return summarized(EXIT.OK, { ...data }, summary, ["openpouch availability"]);
  } catch {
    return errorResult(EXIT.PROVIDER, "provider", "Preview capacity is unknown.",
      "Check the host and server version before uploading. Keep any existing URL unchanged.");
  }
}
