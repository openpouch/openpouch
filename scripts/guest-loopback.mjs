// Fixture-only HTTP transport. Refuse all non-loopback connections even on mismatch.
// Used from a subprocess with an empty HOME. No request or receipt logging.
import { request } from "node:http";
const port = Number(process.env.OP_FIXTURE_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("fixture port");
globalThis.fetch = async (target, init = {}) => {
  const url = new URL(String(target)), method = init.method ?? "GET";
  const exact = process.env.OP_FIXTURE_EXACT === "1";
  const api = url.origin === "https://openpouch.sh" && (exact ?
    (method === "GET" && (url.pathname === "/api/deployments" || url.pathname === "/api/availability" || /^\/api\/deployments\/[a-z0-9-]+\/update-availability$/.test(url.pathname))) ||
    (method === "POST" && /^\/api\/deployments\/[a-z0-9-]+\/update$/.test(url.pathname)) :
    (method === "GET" && url.pathname === "/api/availability") ||
    (method === "POST" && url.pathname === "/api/deployments"));
  const app = /^https:\/\/[a-z0-9-]+\.openpouch\.sh\/$/.test(url.href) && method === "GET";
  if ((!api && !app) || url.search || url.hash || url.username || url.password) throw new Error("fixture path");
  const headers = new Headers(init.headers);
  if (url.pathname === "/api/availability" && (headers.keys().next().done !== true || init.credentials !== "omit")) throw new Error("public capacity headers");
  for (const k of headers.keys()) {
    const allowed = exact && api ? ["authorization","x-openpouch-app","x-openpouch-base-revision","content-type","x-openpouch-project"] :
      ["content-type", "x-openpouch-project"];
    if (!allowed.includes(k)) throw new Error("unexpected header");
  }
  if (method === "GET" && init.body || init.redirect !== (api ? "error" : "manual")) throw new Error("unexpected request");
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path: url.pathname, signal: init.signal,
      headers: { ...Object.fromEntries(headers), host: url.hostname } }, res => {
        const chunks = [];
        res.on("data", chunk => chunks.push(chunk));
        res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode,
          headers: { "content-type": String(res.headers["content-type"] ?? "application/octet-stream") } })));
        res.on("error", reject);
      });
    req.on("error", reject);
    req.end(init.body);
  });
};
