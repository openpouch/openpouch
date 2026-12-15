// Public preview guidance for the standalone read-only MCP server.
// Fixed choices only. No account, application or workspace is an input.
import { z } from "zod";

export const host = "https://openpouch.dev";
export const api = "https://openpouch.sh/api/availability";
export const fitSchema = z.strictObject({
  goal: z
    .enum(["unsure", "keep", "new"])
    .describe("Whether a new address is acceptable. Choose unsure if the original address may matter."),
  project: z
    .enum(["unknown", "files", "build", "node", "realtime", "unsupported"])
    .describe(
      "Complete runtime, including any API or multiplayer backend. A build here produces only static files.",
    ),
  need: z
    .enum(["unsure", "preview", "private", "local", "uptime", "storage", "provider"])
    .describe("Use preview only for public, non-sensitive, temporary work. Respect restrictions first."),
  access: z
    .enum(["unknown", "guest", "account"])
    .describe("Ability to use an OpenPouch account. An account alone does not establish ownership."),
  capacity: z
    .enum(["unchecked", "open_guest", "open_account", "full", "busy", "disabled", "unavailable"])
    .describe(
      "Optional fresh observation for a NEW preview only from GET https://openpouch.sh/api/availability. Use static for files, build for static build source and dynamic for Node.js. For open, select open_guest if anonymous is true or open_account if false. Omit if unknown.",
    )
    .optional(),
});

export const fitOutput = z.strictObject({
  decision: z.enum([
    "clarify",
    "use-another-environment",
    "stay-local",
    "confirm-storage",
    "review-runtime",
    "account-needed",
    "verify-owner",
    "check-availability",
    "wait",
    "review-upload",
  ]),
  title: z.string(),
  reason: z.string(),
  next: z.string(),
  verify: z.string(),
  guide: z.string(),
  capacityUrl: z.string(),
  capacityBasis: z.enum(["not-applicable", "unchecked", "caller-supplied"]),
  lane: z.enum(["none", "owned", "static", "build", "dynamic"]),
  uploadAuthorized: z.literal(false),
});

const guide = "/deploy-tool-for-agents";
const help = "/docs/PREFLIGHT.md";
const lanes = { files: "static", build: "build", node: "dynamic", realtime: "dynamic" } as const;
const verification = {
  files: "Review every published file. Check the real page, assets and navigation after sharing.",
  build:
    "Review the build scripts and output. Confirm the finished site needs no server, then check its pages and assets.",
  node: "Keep the API with the UI. Check the start command, PORT listener and a real, safe API response.",
  realtime:
    "Keep the Node.js server. Check two clients, a WebSocket reconnect and a saved value in the original browser profile.",
};

export function previewAdvice(choices: z.infer<typeof fitSchema>): z.infer<typeof fitOutput> {
  const { goal, project, need, access, capacity = "unchecked" } = fitSchema.parse(choices);
  function result(
    decision: z.infer<typeof fitOutput>["decision"],
    title: string,
    reason: string,
    next: string,
    path = help,
    lane: z.infer<typeof fitOutput>["lane"] = "none",
    verify = "",
  ): z.infer<typeof fitOutput> {
    const fresh = lane !== "none" && lane !== "owned";
    return {
      decision,
      title,
      reason,
      next,
      verify,
      guide: path ? host + path : "",
      lane,
      capacityUrl: fresh ? api : "",
      capacityBasis: fresh ? (capacity === "unchecked" ? "unchecked" : "caller-supplied") : "not-applicable",
      uploadAuthorized: false,
    };
  }
  if (need === "local")
    return result(
      "stay-local",
      "Keep it on this device",
      "The project must stay local.",
      "Run the existing local preview only. Skip hosting, account setup and external checks.",
      "",
    );
  if (need === "provider")
    return result(
      "use-another-environment",
      "Use the chosen provider",
      "The project already has a hosting requirement.",
      "Follow the selected provider’s update and verification process. Keep the agreed address.",
      "",
    );
  if (need === "private")
    return result(
      "use-another-environment",
      "Use a private environment",
      "Anyone with a public preview link can open it.",
      "Use access controls approved for the data. Keep secrets and personal information out of public previews.",
      "",
    );
  if (need === "uptime")
    return result(
      "use-another-environment",
      "Choose production hosting",
      "A preview can expire or sleep. An update can interrupt connections.",
      "Choose a service with the required availability, monitoring, recovery and support.",
      "",
    );
  if (need === "storage")
    return result(
      "confirm-storage",
      "Check how data survives",
      "A stable URL does not preserve a server filesystem, database or a session.",
      "Confirm storage rights, backups and recovery first. Use a suitable durable store or keep the current service. Do not rely on temporary files.",
      help,
    );
  if (need === "unsure")
    return result(
      "clarify",
      "Check who may see the app",
      "A public URL is accessible to anyone who has it.",
      "Confirm that public, temporary sharing is appropriate before choosing a service.",
    );
  if (project === "unsupported")
    return result(
      "use-another-environment",
      "Keep the required runtime",
      "This path supports static files and compatible Node.js projects.",
      "Use an approved host for the required server. A frontend-only link would leave the backend behind.",
      "",
    );
  if (goal === "unsure")
    return result(
      "clarify",
      "Find the address first",
      "A new link can disconnect users from their browser data.",
      "Ask whether an existing link must continue to work. A private save link should stay with the owner.",
      guide + "#resume",
    );
  if (goal === "keep" && access === "guest")
    return result(
      "account-needed",
      "Keep the original link",
      "An account that owns this preview is required to update it.",
      "Leave the app in place. The owner can use the original private save instructions while eligible or ask support. Never share a claim link.",
      guide + "#keep",
      "owned",
    );
  if (project === "unknown")
    return result(
      "review-runtime",
      "Check for a backend",
      "A finished frontend can still depend on an API or game server.",
      goal === "keep"
        ? "Find the original address and runtime with the owner. Review the project before any update."
        : "Review the project locally. Find the start command, API routes and any build output. Keep the server if it is needed.",
      goal === "keep" ? guide + "#resume" : guide + "#offline",
      goal === "keep" ? "owned" : "none",
    );
  const verify = verification[project];
  if (goal === "keep")
    return result(
      "verify-owner",
      "Verify the existing link",
      "Capacity for new apps does not decide an owned update. A plain deploy can create another URL.",
      "Check the original address locally with the owner. Match the account, app name, runtime, revision and supportsExactUpdate. Resolve conflicts first. Back up data and confirm the exact update separately.",
      guide + "#resume",
      "owned",
      verify,
    );
  const lane = lanes[project];
  const check =
    "Check “" + lane + "” and anonymous access. Availability is for new links only and reserves no space.";
  const hold =
    lane === "dynamic"
      ? "Keep the complete server project. A static substitute would leave out the backend."
      : lane === "build"
        ? "Keep the build source. Only consider separately built files if the result is fully standalone."
        : "Keep the reviewed files local.";
  if (capacity === "unchecked")
    return result(
      "check-availability",
      "Check the " + lane + " lane first",
      check,
      "If a public check is allowed, use check_openpouch_availability with no arguments. No project files are needed. " +
        hold,
      guide + "#new",
      lane,
      verify,
    );
  if (capacity !== "open_account" && capacity !== "open_guest") {
    const reason = {
      busy: "A change is in progress.",
      full: "The reported lane is full.",
      disabled: "The reported lane is disabled.",
      unavailable: "Capacity could not be established.",
    }[capacity];
    return result(
      "wait",
      "Hold this upload",
      reason + " " + hold,
      capacity === "disabled"
        ? "Choose an approved alternative or wait for support."
        : "Check again later or choose an approved alternative. Avoid repeated uploads.",
      guide + "#new",
      lane,
      verify,
    );
  }
  if (capacity === "open_account" && access !== "account")
    return result(
      "account-needed",
      "This route needs an account",
      "The reported lane is open to accounts only.",
      access === "guest"
        ? "Choose an approved no-account alternative or keep the app local."
        : "Check whether an account is acceptable before proceeding.",
      guide + "#new",
      lane,
      verify,
    );
  return result(
    "review-upload",
    "Review the project before sharing",
    "The reported " +
      lane +
      " lane may have space. " +
      (capacity === "open_guest" ? "Anonymous links normally last 72 hours." : "An account is required."),
    "Check the actual account mode, quota and expiry. Review public files and remove secrets. Recheck capacity and obtain permission before uploading. Verify the returned URL.",
    guide + "#new",
    lane,
    verify,
  );
}
