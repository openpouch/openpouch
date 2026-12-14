import type { RunAdapter } from "@openpouch/adapter-run";
import {
  ANONYMOUS_KEY,
  EXIT,
  errorResult,
  isProviderApiError,
  makeAdapter,
  resolveProviderApiKey,
  summarized,
  type CliContext,
  type CommandResult,
} from "../shared.js";
import { deleteDeploymentSummary } from "../summary.js";

/** Deployment names (slugs) are DNS-label-safe: lowercase letters, digits, hyphens. */
const SLUG_RE = /^[a-z0-9-]+$/;

/**
 * `openpouch delete <name>` — delete one of your OWN instant-lane deployments,
 * ending the existing address. The owner must authorize the exact target.
 * The server checks account ownership. The CLI has no interactive prompt
 * or governed production approval here. A later upload can create a different
 * address. Never remove a link automatically to recover from a quota error.
 */
export async function deleteCommand(ctx: CliContext, slug: string | undefined): Promise<CommandResult> {
  if (!slug || !SLUG_RE.test(slug)) {
    return errorResult(
      EXIT.USAGE,
      "usage",
      slug ? `invalid deployment name: ${slug}` : "missing deployment name",
      "Name the app to delete, e.g. `openpouch delete my-app-ab12cd`. Run `openpouch list` to see your apps.",
      "openpouch list",
    );
  }

  const key = (await resolveProviderApiKey(ctx.env, "openpouch-run")) ?? ANONYMOUS_KEY;
  if (key === ANONYMOUS_KEY) {
    return errorResult(
      EXIT.AUTH,
      "auth",
      "deleting a deployment needs your account key",
      "Only the owner can delete an app, and that's tied to your account. Sign in first: run `openpouch signup --email <you@example.com>` (or `--github`), then retry.",
      "openpouch signup",
    );
  }

  const adapter = makeAdapter(ctx, "openpouch-run", key) as Partial<RunAdapter>;
  if (typeof adapter.deleteDeployment !== "function") {
    return errorResult(EXIT.UNEXPECTED, "provider", "delete unavailable", "This is an internal wiring error.");
  }
  try {
    const result = await adapter.deleteDeployment(slug);
    return summarized(
      EXIT.OK,
      { ok: true, slug: result.slug, ...(result.kind ? { kind: result.kind } : {}) },
      deleteDeploymentSummary(result.slug),
      [`openpouch delete ✓ ${result.slug} removed${result.kind ? ` (${result.kind})` : ""}`, "  That frees one of your app slots."],
    );
  } catch (e) {
    if (isProviderApiError(e)) {
      // 404 (unknown name) / 403 (not your app) carry the server's pointed fix
      // toward `openpouch list`; auth → exit 4, everything else → exit 5.
      return errorResult(e.category === "auth" ? EXIT.AUTH : EXIT.PROVIDER, e.category, e.message, e.fix, "openpouch list");
    }
    throw e;
  }
}
