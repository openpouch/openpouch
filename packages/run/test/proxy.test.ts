import { createServer, type Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { probeHttp, proxyRequest } from "../src/proxy.js";

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

function listen(server: Server): Promise<number> {
  servers.push(server);
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r((server.address() as AddressInfo).port)));
}

describe("reverse proxy", () => {
  it("forwards method, body, and streams the response back with headers", async () => {
    const upstreamPort = await listen(
      createServer((req, res) => {
        let body = "";
        req.on("data", (c) => (body += String(c)));
        req.on("end", () => {
          res.writeHead(201, { "content-type": "application/json", "x-app": "joey" });
          res.end(JSON.stringify({ method: req.method, path: req.url, body }));
        });
      }),
    );
    const frontPort = await listen(createServer((req, res) => proxyRequest(req, res, upstreamPort)));

    const res = await fetch(`http://127.0.0.1:${frontPort}/echo?q=1`, { method: "POST", body: "hello" });
    expect(res.status).toBe(201);
    expect(res.headers.get("x-app")).toBe("joey");
    expect(await res.json()).toEqual({ method: "POST", path: "/echo?q=1", body: "hello" });
  });

  it("cancels the upstream when the downstream goes away before headers", async () => {
    let entered!: () => void, closed!: () => void;
    const incoming = new Promise<void>((resolve) => { entered = resolve; });
    const stopped = new Promise<void>((resolve) => { closed = resolve; });
    let reports = 0;
    const origin = createServer((_req, reply) => {
      reply.once("close", closed);
      entered();
    });
    const target = await listen(origin);
    const port = await listen(createServer((req, res) => proxyRequest(req, res, target, {
      timeoutMs: 4000, onUnavailable() { reports++; }
    })));
    const abort = new AbortController();
    const response = fetch("http://127.0.0.1:" + port, { signal: abort.signal }).catch(() => undefined);
    try {
      await incoming;
      abort.abort();
      await response;
      await expect(Promise.race([stopped.then(() => "closed"), delay(1000, "still pending")])).resolves.toBe("closed");
      expect(reports).toBe(0);
    } finally { abort.abort(); origin.closeAllConnections(); }
  });

  it("closes an interrupted response instead of reporting a successful truncated stream", async () => {
    const target = await listen(createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("half", () => { setImmediate(() => res.destroy()); });
    }));
    let reports = 0;
    const port = await listen(createServer((req, res) => proxyRequest(req, res, target, {
      timeoutMs: 600, onUnavailable() { reports++; }
    })));
    const stop = new AbortController();
    try {
      const result = fetch("http://127.0.0.1:" + port, { signal: stop.signal })
        .then((r) => r.text()).then(() => "complete", () => "closed");
      expect(await Promise.race([result, delay(1500, "stalled")])).toBe("closed");
      expect(reports).toBe(0);
    } finally { stop.abort(); }
  });

  it("closes a live response when the origin stalls after headers", async () => {
    const target = await listen(createServer((_req, reply) => {
      reply.writeHead(200, { "content-type": "text/plain" });
      reply.write("partial");
    }));
    const port = await listen(createServer((req, res) => proxyRequest(req, res, target, {timeoutMs: 150})));
    const stop = new AbortController();
    try {
      const result = fetch("http://127.0.0.1:" + port, {signal:stop.signal}).then(r=>r.text()).then(()=>"complete", ()=>"closed");
      expect(await Promise.race([result, delay(1500, "stalled")])).toBe("closed");
    } finally { stop.abort(); }
  });

  it("sends one neutral error for a live request that fails before headers", async () => {
    const target = await listen(createServer((_req, reply) => reply.destroy()));
    let reports = 0;
    const port = await listen(createServer((req, res) => proxyRequest(req, res, target, {
      onUnavailable(r) { reports++; r.writeHead(502); r.end("temporarily unavailable"); },
    })));
    const result = await fetch("http://127.0.0.1:" + port);
    expect(result.status).toBe(502);
    expect(await result.text()).toBe("temporarily unavailable");
    expect(reports).toBe(1);
  });

  it("keeps a slow response alive after a complete upload, then reuses the proxy", async () => {
    const target = await listen(createServer(async (req, res) => {
      req.resume();
      await delay(20);
      res.write("first ");
      await delay(25);
      res.end("last");
    }));
    const port = await listen(createServer((req, res) => proxyRequest(req, res, target)));
    for (const body of ["one", "two"]) {
      const result = await fetch("http://127.0.0.1:" + port, {method:"POST", body});
      expect(result.status).toBe(200);
      expect(await result.text()).toBe("first last");
    }
  });

  it("does not start an application request after losing the client during wake-up", async () => {
    let calls = 0;
    const target = await listen(createServer((_req, reply) => { calls++; reply.end("late"); }));
    let done!: () => void;
    const checked = new Promise<void>(resolve => { done = resolve; });
    const port = await listen(createServer((req, res) => {
      res.once("close", () => { proxyRequest(req, res, target); done(); });
      res.destroy();
    }));
    await fetch("http://127.0.0.1:" + port).catch(() => undefined);
    await checked;
    await delay(40);
    expect(calls).toBe(0);
  });

  it("returns 502 when the upstream is not listening", async () => {
    const frontPort = await listen(createServer((req, res) => proxyRequest(req, res, 1)));
    const res = await fetch(`http://127.0.0.1:${frontPort}/`);
    expect(res.status).toBe(502);
  });
});

describe("probeHttp", () => {
  it("rejects error pages and checks the selected path", async () => {
    const port = await listen(createServer((req, res) => {
      res.statusCode = req.url === "/health" ? 200 : req.url === "/broken" ? 500 : 404;
      res.end("fixture");
    }));
    expect(await probeHttp(port)).toBe(false);
    expect(await probeHttp(port, "/broken")).toBe(false);
    expect(await probeHttp(port, "/health")).toBe(true);
  });
  it("is true when a server answers and false when nothing is there", async () => {
    const port = await listen(createServer((_req, res) => res.end("ok")));
    expect(await probeHttp(port)).toBe(true);
    expect(await probeHttp(1, 300)).toBe(false);
  });
});
