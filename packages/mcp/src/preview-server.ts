// An independent, read-only MCP program. Keep the deployment client and all
// filesystem, credential, service override and provider adapters out of its graph.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api, fitSchema, fitOutput, previewAdvice } from "./preview-advice.js";

const lane = z.enum(["open_guest", "open_account", "busy", "full", "disabled", "unavailable"]);
const capacityOutput = z.strictObject({
  lookup: z.enum(["checked", "unverified"]),
  scope: z.literal("new"),
  static: lane,
  build: lane,
  dynamic: lane,
  reserved: z.literal(false),
  uploadAuthorized: z.literal(false),
});
type Snapshot = z.infer<typeof capacityOutput>;

const unavailable: Snapshot = {
  lookup: "unverified",
  scope: "new",
  static: "unavailable",
  build: "unavailable",
  dynamic: "unavailable",
  reserved: false,
  uploadAuthorized: false,
};

// Only the compact finite v1 response from our single public endpoint is accepted.
// A round trip catches duplicate keys. Allow neither escapes nor arbitrary strings.
function classify(raw: string): Snapshot {
  if (!/^[a-zA-Z0-9":,{}]+$/.test(raw)) return unavailable;
  const shape = z.strictObject({
    ok: z.literal(true),
    version: z.literal(1),
    scope: z.literal("new"),
    anonymous: z.boolean(),
    supportsExactUpdate: z.boolean(),
    static: z.enum(["open", "busy", "full", "unavailable"]),
    build: z.enum(["open", "busy", "full", "disabled", "unavailable"]),
    dynamic: z.enum(["open", "busy", "full", "disabled", "unavailable"]),
  });
  const parsed: unknown = JSON.parse(raw);
  if (JSON.stringify(parsed) !== raw) return unavailable;
  const v = shape.parse(parsed);
  if (v.build !== v.static && v.build !== "disabled") return unavailable;
  if (v.dynamic !== v.build && !(v.build === "open" && v.dynamic === "full")) return unavailable;
  const capacity = (t: typeof v.build) => (t === "open" ? (v.anonymous ? "open_guest" : "open_account") : t);
  return {
    ...unavailable,
    lookup: "checked",
    static: capacity(v.static),
    build: capacity(v.build),
    dynamic: capacity(v.dynamic),
  };
}

async function lookup(request: typeof fetch, signal: AbortSignal): Promise<Snapshot> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal.aborted) return unavailable;
  signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, 5000);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await request(api, {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: controller.signal,
    });
    reader = response.body?.getReader();
    if (
      !reader ||
      response.status !== 200 ||
      response.url !== api ||
      response.redirected ||
      response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json" ||
      !response.headers
        .get("cache-control")
        ?.split(",")
        .some((t) => t.trim().toLowerCase() === "no-store")
    )
      return unavailable;
    const bytes = new Uint8Array(1024);
    let used = 0;
    while (!controller.signal.aborted) {
      const chunk = await reader.read();
      if (chunk.done)
        return controller.signal.aborted
          ? unavailable
          : classify(
              new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, used)),
            );
      if (!chunk.value.length || chunk.value.length > bytes.length - used) return unavailable;
      bytes.set(chunk.value, used);
      used += chunk.value.length;
    }
  } catch {
    // Network errors and untrusted response text never reach the model.
    return unavailable;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    cancel();
    void reader?.cancel().catch(() => undefined);
  }
  return unavailable;
}

function result(value: z.infer<typeof fitOutput> | Snapshot) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], structuredContent: value };
}

export function previewServer(version: string, request: typeof fetch = fetch) {
  const server = new McpServer({ name: "openpouch-preview-check", version });
  // This is a separate inventory. No deployment, client state, prompts or resources.
  server.registerTool(
    "check_openpouch_preview_fit",
    {
      title: "Check public preview fit",
      description:
        "Review a static site, Node.js server or an existing public OpenPouch link using fixed choices. This step works offline. No files, credentials, uploads or ownership checks. Report privacy and hosting limits.",
      inputSchema: fitSchema,
      outputSchema: fitOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input) => result(previewAdvice(input)),
  );
  server.registerTool(
    "check_openpouch_availability",
    {
      title: "Check new preview capacity",
      description:
        "If requested, read public OpenPouch capacity once from https://openpouch.sh/api/availability. No inputs or files. For new links only. Check static for files, build for static build source or dynamic for Node.js. This cannot reserve space or determine ownership.",
      inputSchema: z.strictObject({}),
      outputSchema: capacityOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (_args, { signal }) => result(await lookup(request, signal)),
  );
  return server;
}
