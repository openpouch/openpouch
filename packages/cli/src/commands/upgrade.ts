import type { RunAdapter } from "@openpouch/adapter-run";
import {
  ANONYMOUS_KEY,
  EXIT,
  errorResult,
  isProviderApiError,
  makeAdapter,
  resolveProviderApiKey,
  runApiBase,
  summarized,
  type CliContext,
  type CommandResult,
} from "../shared.js";

// A link is private. A missing reply does not rule out a transaction.
function checkoutFailure(error: unknown, hosted: boolean): CommandResult {
  const support = hosted ? "kontakt@openpouch.dev" : "your hosting operator";
  const help = `For help, contact ${support}. Keep links, credentials and payment details private.`;
  const verify = "Check your plan privately with openpouch whoami. Compare it with any payment receipt.";
  const status = isProviderApiError(error) ? error.status : undefined;
  const category = isProviderApiError(error) ? error.category : "provider";
  const fail = (message: string, next: string) =>
    errorResult(category === "auth" ? EXIT.AUTH : EXIT.PROVIDER, category, message, next + " " + help);

  switch (status) {
    case 400:
      return fail("Checkout request declined", "Confirm the exact plan with the owner before any new request.");
    case 401:
      return fail("Checkout authentication failed", "Check the owning account locally. Never paste a key into chat.");
    case 409:
      return fail("Checkout conflict", "An existing subscription may be linked. Do not start a second purchase. " + verify);
    case 413:
    case 429:
      return fail("Checkout limit reached", "Stop at this limit. Do not retry automatically or switch plans.");
    case 503:
      return fail("Checkout unavailable", "New checkout links are unavailable. Do not retry or switch plans. " + verify);
    default:
      return fail("Checkout outcome unconfirmed", "The checkout outcome is unconfirmed. Do not request another link. " + verify);
  }
}

// On OpenPouch the merchant returns the operator's configured page with one
// transaction ID. An operator change requires a reviewed update to this check.
function validDestination(value: unknown, hosted: boolean): value is string {
  if (typeof value !== "string" || !/^https:\/\/[^/?#]/.test(value) || /[\s\\\p{Cc}\p{Cf}]/u.test(value)) return false;
  if (hosted) return /^https:\/\/openpouch\.dev\/pricing\?_ptxn=txn_[a-z0-9]{26}$/.test(value);
  try {
    const url = new URL(value);
    return url.username === "" && url.password === "" && url.protocol === "https:";
  } catch {
    return false;
  }
}

/** Request a link only when the owner has explicitly chosen this exact plan.
 * The human reviews and pays privately in the browser. No automatic retries. */
export async function upgradeCommand(ctx: CliContext, plan: string | undefined): Promise<CommandResult> {
  let hosted: boolean;
  try {
    hosted = new URL(runApiBase(ctx.env)).hostname.replace(/\.$/, "") === "openpouch.sh";
  } catch {
    return errorResult(EXIT.USAGE, "usage", "Invalid API address", "Check the configured deployment service with the owner.");
  }
  const availability = hosted
    ? "Check current purchase availability at https://openpouch.dev/#pricing."
    : "Check current purchase availability with your hosting operator.";
  if (!plan || /[\s\p{Cc}\p{Cf}]/u.test(plan)) {
    return errorResult(EXIT.USAGE, "usage", "missing or invalid --plan", availability + " Use --plan only for the owner's explicit choice.");
  }
  const key = (await resolveProviderApiKey(ctx.env, "openpouch-run")) ?? ANONYMOUS_KEY;
  if (key === ANONYMOUS_KEY) {
    return errorResult(
      EXIT.AUTH,
      "auth",
      "Checkout requires a signed-in account",
      availability + " If purchases are paused, stop here. Otherwise confirm the owning account locally. Never paste a key into chat.",
    );
  }
  try {
    const adapter = makeAdapter(ctx, "openpouch-run", key) as Partial<RunAdapter>;
    if (typeof adapter.createCheckout !== "function") {
      return errorResult(EXIT.UNEXPECTED, "provider", "billing unavailable", "This client has no checkout adapter.");
    }
    const checkout = await adapter.createCheckout(plan);
    if (checkout?.ok !== true || checkout.plan !== plan || typeof checkout.founderPricing !== "boolean" ||
        !validDestination(checkout.checkoutUrl, hosted)) {
      return checkoutFailure(undefined, hosted);
    }
    const summary = "A private checkout link is ready. Only the owner should review the plan and price in a browser. The link does not confirm payment or activation.";
    return summarized(
      EXIT.OK,
      {
        ok: true,
        plan: checkout.plan,
        founderPricing: checkout.founderPricing,
        checkoutUrl: checkout.checkoutUrl,
        humanAction: "Give the link privately to the owner. Agents never pay. Check the resulting plan with openpouch whoami.",
      },
      summary,
      [
        `openpouch upgrade → ${checkout.plan}${checkout.founderPricing ? " (founder pricing)" : ""}`,
        `  private checkout: ${checkout.checkoutUrl}`,
        "  Check your plan afterwards with openpouch whoami.",
      ],
    );
  } catch (error) {
    // Never relay a raw checkout response, redirect, provider fix or exception.
    return checkoutFailure(error, hosted);
  }
}
