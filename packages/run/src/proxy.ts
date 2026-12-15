import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

/**
 * Minimal zero-dependency reverse proxy: forwards an inbound request to a
 * dynamic app's container on 127.0.0.1:<port> and streams the response back.
 * run-d sits in the path only for dynamic hosts (ADR §8(A)) so it can track
 * idle and wake stopped containers. HTTP requests go through `proxyRequest`;
 * WebSocket (and other) `Upgrade` handshakes go through `proxyUpgrade`.
 */

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

function withoutHopByHop(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined && !HOP_BY_HOP.has(k.toLowerCase())) out[k] = v;
  }
  return out;
}

export function proxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  targetPort: number,
  opts?: { timeoutMs?: number; onUnavailable?: (res: ServerResponse, err?: Error) => void },
): void {
  // A client may have left while the container was waking. Never start a
  // second request, retry a body or manufacture a 502 for a closed connection.
  if (res.destroyed || res.writableEnded || req.socket.destroyed) return;
  let downstreamGone = false;
  let response: IncomingMessage | undefined;
  const upstream = httpRequest(
    {
      host: "127.0.0.1",
      port: targetPort,
      method: req.method,
      path: req.url,
      headers: withoutHopByHop(req.headers),
    },
    (ures) => {
      response = ures;
      if (downstreamGone || res.destroyed || res.writableEnded) { ures.destroy(); return; }
      // Never finish a partial stream as a successful response. Headers may
      // already be on the wire, so replacing the body with an error is unsafe.
      const interrupt = () => { if (!res.writableEnded && !res.destroyed) res.destroy(); };
      ures.once("error", interrupt);
      ures.once("close", () => { if (!ures.complete) interrupt(); });
      res.writeHead(ures.statusCode ?? 502, withoutHopByHop(ures.headers));
      ures.pipe(res);
    },
  );

  const disconnect = () => {
    if (downstreamGone || res.writableFinished) return;
    downstreamGone = true;
    req.unpipe(upstream);
    response?.destroy();
    upstream.destroy();
    if (!res.destroyed) res.destroy();
  };
  res.once("close", disconnect);
  res.once("error", disconnect);
  req.once("error", disconnect);
  // IncomingMessage also closes on a complete upload. Leave the response
  // running then, including server-sent events and slow dynamic pages.
  req.once("close", () => { if (!req.complete) disconnect(); });
  upstream.setTimeout(opts?.timeoutMs ?? 30_000, () => upstream.destroy(new Error("upstream timeout")));
  upstream.on("error", (err) => {
    if (downstreamGone || res.destroyed || res.writableEnded || req.socket.destroyed) return;
    req.unpipe(upstream);
    if (res.headersSent) res.destroy();
    else if (opts?.onUnavailable) opts.onUnavailable(res, err);
    else {
      res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      res.end("502 — the app is not responding");
    }
  });
  req.pipe(upstream);
}

/**
 * Forward a WebSocket (or other `Upgrade`) handshake to the dynamic app's
 * container and pipe the two sockets bidirectionally. Unlike `proxyRequest`,
 * the hop-by-hop headers ARE forwarded — the upstream needs `Upgrade`,
 * `Connection`, and the `Sec-WebSocket-*` headers to complete the handshake.
 * Zero-dep: built on `node:http`'s client `upgrade` event.
 */
export function proxyUpgrade(
  req: IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  targetPort: number,
  opts?: { timeoutMs?: number; onClientActivity?: () => void; onUnavailable?: (error: Error) => void },
): void {
  if (clientSocket.destroyed) return;
  let waiting = true;
  const upstream = httpRequest({
    host: "127.0.0.1",
    port: targetPort,
    method: req.method,
    path: req.url,
    headers: req.headers, // forward as-is: the upgrade handshake needs Connection/Upgrade/Sec-WebSocket-*
  });

  // Idle-wake/connect timeout only until the handshake completes; once upgraded,
  // the long-lived socket manages its own lifetime.
  upstream.setTimeout(opts?.timeoutMs ?? 30_000, () => upstream.destroy(new Error("upstream upgrade timeout")));

  // Do not keep a rejected handshake (or a disconnected client) open.
  const abort = () => upstream.destroy();
  clientSocket.once("close", abort);
  clientSocket.once("error", abort);
  upstream.on("response", (response) => {
    waiting = false;
    response.destroy();
    clientSocket.destroy();
  });
  upstream.on("upgrade", (ures, upstreamSocket, upstreamHead) => {
    waiting = false;
    clientSocket.off("close", abort);
    clientSocket.off("error", abort);
    if (clientSocket.destroyed) { upstreamSocket.destroy(); return; }
    upstream.setTimeout(0); // handshake done — drop the timeout for the live connection
    // Relay the upstream's 101 status line + headers back to the client verbatim.
    const lines = [`HTTP/1.1 ${ures.statusCode} ${ures.statusMessage}`];
    for (const [k, v] of Object.entries(ures.headers)) {
      if (Array.isArray(v)) for (const vv of v) lines.push(`${k}: ${vv}`);
      else if (v !== undefined) lines.push(`${k}: ${v}`);
    }
    clientSocket.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (upstreamHead.length > 0) clientSocket.write(upstreamHead);
    if (head.length > 0) upstreamSocket.write(head);

    const shutdown = () => {
      upstreamSocket.destroy();
      clientSocket.destroy();
    };
    upstreamSocket.on("error", shutdown);
    clientSocket.on("error", shutdown);
    upstreamSocket.on("close", () => clientSocket.destroy());
    // Observe only the presence of inbound bytes after acceptance. No parsing,
    // logging, payload retention, extra writes or changes to pipe backpressure.
    const active = (bytes: Buffer) => { if (bytes.length > 0) opts?.onClientActivity?.(); };
    clientSocket.once("close", () => {
      clientSocket.off("data", active);
      upstreamSocket.destroy();
    });
    upstreamSocket.pipe(clientSocket);
    clientSocket.pipe(upstreamSocket);
    if (opts?.onClientActivity) {
      clientSocket.on("data", active);
      if (head.length > 0) active(head);
    }
  });

  upstream.on("error", (error) => {
    if (waiting && !clientSocket.destroyed) opts?.onUnavailable?.(error);
    clientSocket.destroy();
  });
  upstream.end();
}

/**
 * Single-shot health probe: resolves true if 127.0.0.1:<port> returns HTTP 200
 * at the selected application path. The orchestrator polls
 * this after start/wake.
 */
export function probeHttp(port: number, pathOrTimeout: string | number = "/", timeoutMs = 2_000): Promise<boolean> {
  const path = typeof pathOrTimeout === "string" ? pathOrTimeout : "/";
  if (typeof pathOrTimeout === "number") timeoutMs = pathOrTimeout;
  return checkHttp(port, path, timeoutMs, false);
}

/** Old, unchanged code could answer 3xx, 4xx or even 5xx at /. This only detects
 * a listener. The proxy must forward the app's status, never approve new code. */
export function probeLegacyListener(port: number): Promise<boolean> {
  return checkHttp(port, "/", 2_000, true);
}

function checkHttp(port: number, path: string, timeoutMs: number, listenerOnly: boolean): Promise<boolean> {
  return new Promise((resolve) => {
    const reqObj = httpRequest({ host: "127.0.0.1", port, method: "GET", path }, (res) => {
      res.resume(); // drain
      resolve(listenerOnly ? typeof res.statusCode === "number" : res.statusCode === 200);
    });
    reqObj.setTimeout(timeoutMs, () => {
      reqObj.destroy();
      resolve(false);
    });
    reqObj.on("error", () => resolve(false));
    reqObj.end();
  });
}
