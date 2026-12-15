import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { api, fitOutput, fitSchema, previewAdvice } from "../src/preview-advice.js";
import { previewServer } from "../src/preview-server.js";

const local = "check_openpouch_preview_fit";
const online = "check_openpouch_availability";
const record = {
  ok: true,
  version: 1,
  scope: "new",
  anonymous: true,
  static: "open",
  build: "open",
  dynamic: "full",
  supportsExactUpdate: true,
};
const game = {
  goal: "keep",
  project: "realtime",
  need: "preview",
  access: "account",
  capacity: "full",
} as const;
const unavailable = {
  lookup: "unverified",
  scope: "new",
  static: "unavailable",
  build: "unavailable",
  dynamic: "unavailable",
  uploadAuthorized: false,
  reserved: false,
};

async function harness(request: typeof fetch, check: (client: Client) => Promise<void>) {
  const server = previewServer("0.1.0", request);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  try {
    await server.connect(b);
    await client.connect(a);
    await check(client);
  } finally {
    await client.close();
    await server.close();
  }
}

function response(
  raw: BodyInit | null = JSON.stringify(record),
  options: {
    status?: number;
    url?: string;
    type?: string;
    cache?: string;
    redirected?: boolean;
  } = {},
) {
  const value = new Response(raw, {
    status: options.status ?? 200,
    headers: {
      "content-type": options.type ?? "application/json; charset=utf-8",
      "cache-control": options.cache ?? "private, no-store",
    },
  });
  return Object.defineProperties(value, {
    url: { value: options.url ?? api },
    redirected: { value: options.redirected ?? false },
  });
}

describe("standalone public preview check", () => {
  it("only offers fixed choices plus a separate unauthenticated GET", async () => {
    const request = vi.fn<typeof fetch>();
    await harness(request, async (client) => {
      const tools = (await client.listTools()).tools;
      expect(tools.map((t) => t.name)).toEqual([local, online]);
      for (const t of tools) {
        expect(t.annotations).toMatchObject({
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: t.name === online,
        });
        expect(t.inputSchema.additionalProperties).toBe(false);
        expect(t.outputSchema?.additionalProperties).toBe(false);
      }
      expect(tools[1]!.inputSchema.properties).toEqual({});
      expect(client.getServerCapabilities()?.resources).toBeUndefined();
      expect(client.getServerCapabilities()?.prompts).toBeUndefined();
      const reply = await client.callTool({ name: local, arguments: game });
      expect(reply.isError).toBeFalsy();
      expect(reply.structuredContent).toEqual(previewAdvice(game));
      expect(reply.structuredContent).toMatchObject({
        lane: "owned",
        decision: "verify-owner",
        capacityUrl: "",
        uploadAuthorized: false,
      });
    });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    "openpouch_update",
    "openpouch_delete",
    "openpouch_deploy",
    "openpouch_list",
    "openpouch_approve",
    "openpouch_upgrade",
    "openpouch_data_pull",
  ])("rejects %s", async (name) => {
    const request = vi.fn<typeof fetch>();
    await harness(request, async (client) => {
      const reply = await client.callTool({ name, arguments: {} });
      expect(reply.isError).toBe(true);
    });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    { name: local, args: { ...game, project: "unsupported-other" } },
    { name: local, args: { ...game, url: "https://example.invalid" } },
    { name: local, args: { ...game, cwd: "." } },
    { name: local, args: { ...game, access: false } },
    { name: local, args: { goal: "keep" } },
    { name: online, args: { target: "https://example.invalid" } },
    { name: online, args: { cwd: "." } },
    { name: online, args: { host: "openpouch.sh" } },
  ])("rejects unsupported arguments for $name without making a request", async ({ name, args }) => {
    const request = vi.fn<typeof fetch>();
    await harness(request, async (client) => {
      expect((await client.callTool({ name, arguments: args })).isError).toBe(true);
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("checks all advice outcomes and never recommends publishing an existing link as new", () => {
    const schema = fitSchema.shape;
    let tested = 0;
    const codes = new Set<string>();
    for (const goal of schema.goal.options)
      for (const project of schema.project.options)
        for (const need of schema.need.options)
          for (const access of schema.access.options)
            for (const capacity of [undefined, ...schema.capacity.unwrap().options]) {
              const advice = fitOutput.parse(previewAdvice({ goal, project, need, access, capacity }));
              codes.add(advice.decision);
              tested++;
              expect(advice.uploadAuthorized).toBe(false);
              if (need === "local" || need === "provider" || need === "private") {
                expect(advice.guide).toBe("");
                expect(advice.capacityUrl).toBe("");
              }
              if (goal !== "new") expect(advice.lane === "owned" || advice.lane === "none").toBe(true);
              if (advice.decision === "review-upload") {
                expect(goal).toBe("new");
                expect(need).toBe("preview");
                expect(["files", "build", "node", "realtime"]).toContain(project);
                expect(
                  capacity === "open_guest" || (capacity === "open_account" && access === "account"),
                ).toBe(true);
              }
            }
    expect(tested).toBe(3024);
    expect([...codes].sort()).toEqual([...fitOutput.shape.decision.options].sort());
  });

  it.each([
    ["realtime", "dynamic"],
    ["node", "dynamic"],
    ["files", "static"],
    ["build", "build"],
  ] as const)("keeps %s on its own lane", (project, lane) => {
    const choice = { ...game, goal: "new", project } as const;
    expect(previewAdvice(choice)).toMatchObject({ lane, decision: "wait", capacityBasis: "caller-supplied" });
    expect(previewAdvice({ ...choice, capacity: "unchecked" })).toMatchObject({
      lane,
      decision: "check-availability",
    });
  });

  it("uses a single fixed uncredentialed request, even with no caller arguments", async () => {
    const request = vi.fn<typeof fetch>(async () => response());
    await harness(request, async (client) => {
      const r = await client.callTool({ name: online, arguments: {} });
      expect(r.structuredContent).toEqual({
        lookup: "checked",
        scope: "new",
        static: "open_guest",
        build: "open_guest",
        dynamic: "full",
        reserved: false,
        uploadAuthorized: false,
      });
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]).toEqual([
      "https://openpouch.sh/api/availability",
      {
        method: "GET",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: expect.any(AbortSignal),
      },
    ]);
  });

  it("only reports guest capacity when explicitly permitted across multiple chunks", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ ...record, anonymous: false }));
    const request = vi.fn<typeof fetch>(async () =>
      response(
        new ReadableStream({
          start(c) {
            for (const b of bytes) c.enqueue(Uint8Array.of(b));
            c.close();
          },
        }),
      ),
    );
    await harness(request, async (client) => {
      const r = await client.callTool({ name: online, arguments: {} });
      expect(r.structuredContent).toMatchObject({
        lookup: "checked",
        static: "open_account",
        build: "open_account",
        dynamic: "full",
      });
    });
  });
  const raw = JSON.stringify(record);
  const invalidCases: Record<string, () => Response> = {
    "error status": () => response(raw, { status: 503 }),
    "followed redirect": () => response(raw, { redirected: true }),
    "wrong URL": () => response(raw, { url: api + "/" }),
    "wrong type": () => response(raw, { type: "text/html" }),
    cached: () => response(raw, { cache: "public" }),
    "network error": () => {
      throw new Error("untrusted detail");
    },
    truncated: () => response(raw.slice(0, -1)),
    "unknown data": () => response(JSON.stringify({ ...record, ignored: "untrusted" })),
    "wrong byte order mark": () =>
      response(new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(raw)])),
    "bad utf8": () => response(new Uint8Array([0xfe])),
    duplicate: () => response('{"ok":false,' + raw.slice(1)),
    escape: () => response(raw.replace("ok", "o\\u006b")),
    "unexpected version": () => response(JSON.stringify({ ...record, version: 2 })),
    "wrong scope": () => response(JSON.stringify({ ...record, scope: "owned" })),
    "inconsistent lanes": () => response(JSON.stringify({ ...record, static: "busy" })),
    "inconsistent dynamic": () => response(JSON.stringify({ ...record, build: "disabled", dynamic: "open" })),
    "unrecognised state": () => response(JSON.stringify({ ...record, dynamic: "available" })),
    "absent stream": () => response(null),
    "too large": () => response("x".repeat(1025)),
  };
  it.each(Object.keys(invalidCases))(
    "treats %s as unverified, without passing through errors",
    async (key) => {
      const request = vi.fn<typeof fetch>(async () => invalidCases[key]!());
      await harness(request, async (client) => {
        const result = await client.callTool({ name: online, arguments: {} });
        expect(result.structuredContent).toEqual(unavailable);
        expect(JSON.stringify(result.content)).not.toContain("untrusted");
      });
      expect(request).toHaveBeenCalledTimes(1);
    },
  );
  it("cancels a stalled request after five seconds", async () => {
    let started: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const request = vi.fn<typeof fetch>(
      (_, opts) =>
        new Promise((_, reject) => {
          opts!.signal!.addEventListener("abort", () => reject(new Error("network timeout")));
          started();
        }),
    );
    await harness(request, async (client) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const pending = client.callTool({ name: online, arguments: {} });
        await ready;
        await vi.advanceTimersByTimeAsync(5001);
        expect((await pending).structuredContent).toEqual(unavailable);
        expect(request).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
