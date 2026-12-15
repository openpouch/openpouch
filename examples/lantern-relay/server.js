// Public, shared practice room. No account data, secret links or persistent server state.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";

const root = new URL("./", import.meta.url);
const assets = new Map([
  ["/", ["text/html", "index.html"]],
  ["/lantern.svg", ["image/svg+xml", "lantern.svg"]],
  ["/trail.css", ["text/css", "trail.css"]],
  ["/trail.js", ["text/javascript", "trail.js"]]
].map(([path, [type, source]]) =>
  /** @type {const} */ ([path, { type, body: readFileSync(new URL(source, root)) }])));
const configured = JSON.parse(readFileSync(new URL("edition.json", root), "utf8")).edition;
const total = 5;

/** @param {number} [edition] */
export function relay(edition = configured) {
  if (edition !== 1 && edition !== 2) throw new RangeError("Choose edition 1 or 2");
  const server = createServer((req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; img-src 'self'; style-src 'self'; connect-src 'self' ws: wss:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    const route = (req.url || "").split("?")[0];
    if (route === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, edition, total }));
      return;
    }
    const file = assets.get(route);
    if (!file) return void res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": file.type + "; charset=utf-8" });
    res.end(file.body);
  });

  // One bounded, ephemeral room. Clients only request the next step they see.
  const room = new WebSocketServer({ noServer: true, maxPayload: 64, perMessageDeflate: false });
  let lit = 0;
  let round = 1;
  /** @param {WebSocket} client @param {boolean} award */
  function report(client, award, ack = false) {
    if (client.readyState !== WebSocket.OPEN) return;
    if (client.bufferedAmount > 8192) return client.terminate();
    client.send(JSON.stringify({ edition, total, round, lit, online: room.clients.size, award, ack }));
  }
  /** @param {WebSocket} [winner] */
  function announce(winner, prize = true) {
    for (const peer of room.clients) report(peer, prize && peer === winner, peer === winner);
  }

  server.on("upgrade", (req, stream, head) => {
    stream.once("error", () => stream.destroy());
    const origin = req.headers.origin;
    const host = req.headers.host;
    if (req.url !== "/trail" || !host || !origin ||
        (origin !== "https://" + host && origin !== "http://" + host)) {
      stream.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (room.clients.size >= 16) {
      stream.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    room.handleUpgrade(req, stream, head, client => {
      client.on("error", () => client.terminate());
      let active = Date.now();
      let recent = 0;
      // Silent rooms should be allowed to sleep. Do not send periodic traffic.
      const idle = setInterval(() => {
        if (Date.now() - active >= 5 * 60_000) client.close(4000, "Room idle");
      }, 30_000);
      idle.unref();
      client.once("close", () => {
        clearInterval(idle);
        announce();
      });
      client.on("message", (data, binary) => {
        if (binary || !/^[1-9]\d{0,8}:[0-5]$/.test(data.toString())) {
          client.close(1008, "Unexpected move");
          return;
        }
        active = Date.now();
        if (active - recent < 160) return report(client, false, true);
        recent = active;
        if (data.toString() !== round + ":" + lit) return report(client, false, true);
        if (lit === total) {
          lit = 0;
          round = round % 999999999 + 1;
          announce(client, false);
          return;
        }
        lit++;
        announce(client);
      });
      announce();
    });
  });
  return { server, room };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? "3000");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError("Invalid PORT");
  const { server, room } = relay();
  const host = process.env.HOST || (process.env.PORT ? "0.0.0.0" : "127.0.0.1");
  server.listen(port, host, () => process.stdout.write("Lantern Relay listening on port " + port + "\n"));
  const stop = () => {
    for (const client of room.clients) client.terminate();
    room.close();
    server.close();
    server.closeAllConnections();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
