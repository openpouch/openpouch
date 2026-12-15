import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { WebSocket } from "ws";
import { relay } from "../server.js";

/** @param {import("node:test").TestContext} t */
async function setup(t, edition = 1) {
  const { server, room } = relay(edition);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const location = server.address();
  assert(location && typeof location === "object");
  const base = "http://127.0.0.1:" + location.port;
  const url = "ws://127.0.0.1:" + location.port + "/trail";
  /** @type {Set<WebSocket>} */
  const clients = new Set();
  t.after(async () => {
    for (const client of clients) client.terminate();
    for (const peer of room.clients) peer.terminate();
    room.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  function join(origin = base, route = url) {
    const client = new WebSocket(route, { origin, handshakeTimeout: 2000 });
    clients.add(client);
    client.on("error", () => {});
    return client;
  }
  return { base, url, join };
}

/** @param {WebSocket} client */
async function frame(client) {
  const [message] = await once(client, "message", { signal: AbortSignal.timeout(2500) });
  return JSON.parse(message.toString());
}

test("only the homepage, its assets and readiness check are served", async t => {
  const { base } = await setup(t, 2);
  const html = await fetch(base);
  assert.equal(html.status, 200);
  assert.match(await html.text(), /Lantern Relay/);
  assert.equal(html.headers.get("cache-control"), "no-store");
  for (const path of ["/trail.css", "/trail.js", "/lantern.svg"]) {
    assert.equal((await fetch(base + path)).status, 200);
  }
  assert.deepEqual(await (await fetch(base + "/api/health")).json(), { ok: true, edition: 2, total: 5 });
  for (const path of ["/edition.json", "/server.js", "/package.json", "/api/", "/trail"]) {
    assert.equal((await fetch(base + path)).status, 404);
  }
  assert.equal((await fetch(base, { method: "POST" })).status, 405);
});

test("players share a trail but receive independent acknowledgements and awards", async t => {
  const { join } = await setup(t);
  const a = join();
  assert.equal((await frame(a)).online, 1);
  const arrival = frame(a);
  const b = join();
  const [notice, hello] = await Promise.all([arrival, frame(b)]);
  assert.equal(notice.online, 2);
  assert.deepEqual(notice, hello);
  const update = Promise.all([frame(a), frame(b)]);
  a.send("1:0");
  const [credited, observer] = await update;
  assert.equal(credited.lit, 1);
  assert.equal(credited.award, true);
  assert.equal(credited.ack, true);
  assert.equal(observer.lit, 1);
  assert.equal(observer.award, false);
  assert.equal(observer.ack, false);
  const reply = frame(b);
  b.send("1:0");
  const stale = await reply;
  assert.equal(stale.ack, true);
  assert.equal(stale.award, false);
  assert.equal(stale.lit, 1);
  const left = frame(a);
  b.close();
  assert.equal((await left).online, 1);
  const c = join();
  const after = await frame(c);
  assert.equal(after.lit, 1);
  assert.equal(after.award, false);
});

test("a completed round resets without scoring or accepting old moves", async t => {
  const { join } = await setup(t);
  const a = join();
  await frame(a);
  for (let lit = 0; lit <= 5; lit++) {
    await wait(190);
    const reply = frame(a);
    a.send("1:" + lit);
    const data = await reply;
    assert.equal(data.ack, true);
    assert.equal(data.award, lit < 5);
    assert.equal(data.lit, (lit + 1) % 6);
    assert.equal(data.round, lit < 5 ? 1 : 2);
  }
  await wait(190);
  const reply = frame(a);
  a.send("1:0");
  const after = await reply;
  assert.equal(after.lit, 0);
  assert.equal(after.award, false);
});

test("reject unrelated origins and routes and close on invalid room data", async t => {
  const { join, url, base } = await setup(t);
  for (const [origin, route] of [["http://example.invalid", url], [base, url + "-other"]]) {
    const bad = join(origin, route);
    const [error] = await once(bad, "error", { signal: AbortSignal.timeout(2500) });
    assert.match(error.message, /Unexpected server response: 403/);
    assert.notEqual(bad.readyState, WebSocket.OPEN);
  }
  const client = join();
  await frame(client);
  const closed = once(client, "close", { signal: AbortSignal.timeout(3000) });
  client.send("hello");
  assert.equal((await closed)[0], 1008);
});

test("editions preserve a compatible format and independent empty rooms", async t => {
  assert.throws(() => relay(0), RangeError);
  const a = await setup(t, 1);
  const b = await setup(t, 2);
  const left = a.join();
  const first = await frame(left);
  assert.equal(first.edition, 1);
  const pending = frame(left);
  left.send("1:0");
  assert.equal((await pending).lit, 1);
  assert.deepEqual(await frame(b.join()), { ...first, edition: 2, lit: 0 });
});

test("the public room caps connections and recovers after a player leaves", async t => {
  const { join } = await setup(t);
  const clients = [];
  for (let i = 1; i <= 16; i++) {
    const next = join();
    assert.equal((await frame(next)).online, i);
    clients.push(next);
  }
  const denied = join();
  const [error] = await once(denied, "error", { signal: AbortSignal.timeout(2500) });
  assert.match(error.message, /Unexpected server response: 503/);
  const leave = clients[0];
  const last = clients.at(-1);
  assert(leave && last);
  const notification = frame(last);
  leave.close();
  assert.equal((await notification).online, 15);
  assert.equal((await frame(join())).online, 16);
});

test("a stale competing move cannot overwrite the winning turn", async t => {
  const { join } = await setup(t);
  const a = join();
  await frame(a);
  const arrival = frame(a);
  const b = join();
  await Promise.all([arrival, frame(b)]);
  /** @param {WebSocket} client */
  function response(client) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Missing acknowledgement")), 2500);
      client.on("message", data => {
        const row = JSON.parse(data.toString());
        if (!row.ack) return;
        clearTimeout(timer);
        resolve(row);
      });
    });
  }
  const replies = Promise.all([response(a), response(b)]);
  a.send("1:0");
  b.send("1:0");
  const rows = await replies;
  assert.equal(rows.filter(row => row.award).length, 1);
  assert.deepEqual(rows.map(row => row.lit), [1, 1]);
});
