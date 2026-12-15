// The format and key are intentionally stable across server editions.
const key = "lantern-relay.lights.v1";
const action = /** @type {HTMLButtonElement} */ (document.querySelector("#action"));
const progress = /** @type {HTMLElement} */ (document.querySelector("#progress"));
const score = /** @type {HTMLElement} */ (document.querySelector("#score"));
const unit = /** @type {HTMLElement} */ (document.querySelector("#unit"));
const note = /** @type {HTMLElement} */ (document.querySelector("#storage"));
const connection = /** @type {HTMLElement} */ (document.querySelector("#connection"));
const edition = /** @type {HTMLElement} */ (document.querySelector("#edition"));
const chapter = /** @type {HTMLElement} */ (document.querySelector("#chapter"));
const lanterns = [...document.querySelectorAll("ol li")];
let count = 0;
let store = true;
try {
  const prior = localStorage.getItem(key);
  if (prior !== null) {
    if (!/^(?:0|[1-9]\d{0,8})$/.test(prior)) throw new Error();
    count = Number(prior);
  }
} catch {
  store = false;
  note.textContent = "Could not read this save. Playing in memory only. Existing data was left alone.";
}
function showCount() {
  score.textContent = String(count);
  unit.textContent = count === 1 ? "light" : "lights";
}
showCount();

/** @type {WebSocket | undefined} */
let socket;
let next = "";
let waiting = false;
let reconnects = 0;
let reconnectTimer = 0;
let timeout = 0;
let blockedUntil = 0;
let away = false;

function ready() {
  if (waiting || !next || !socket || socket.readyState !== WebSocket.OPEN) return;
  if (Date.now() < blockedUntil) {
    window.setTimeout(ready, blockedUntil - Date.now() + 10);
    return;
  }
  action.disabled = false;
}

/** @param {boolean} idle */
function disconnected(idle) {
  window.clearTimeout(timeout);
  waiting = false;
  document.body.dataset.online = "false";
  next = "";
  connection.textContent = idle ? "Taking a break" : "Disconnected";
  action.disabled = true;
  progress.textContent = "Room offline";
  if (away) return;
  if (idle || reconnects >= 3) {
    action.textContent = "Rejoin the trail";
    action.disabled = false;
  } else {
    action.textContent = "Reconnecting…";
    reconnectTimer = window.setTimeout(connect, 600 * 2 ** reconnects++);
  }
}
function connect() {
  if (away || socket) return;
  window.clearTimeout(reconnectTimer);
  connection.textContent = "Joining the room…";
  action.disabled = true;
  action.textContent = "Connecting…";
  const address = new URL("/trail", location.href);
  address.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const live = new WebSocket(address);
  socket = live;
  timeout = window.setTimeout(() => live.close(), 12_000);
  live.onclose = e => {
    if (socket !== live) return;
    socket = undefined;
    disconnected(e.code === 4000);
  };
  live.onmessage = event => {
    if (socket !== live) return;
    try {
      const row = JSON.parse(event.data);
      const { edition: id, total, round, lit, online, award, ack } = row;
      if ((id !== 1 && id !== 2) || total !== lanterns.length ||
        !Number.isInteger(online) || online < 1 || online > 16 ||
        !Number.isInteger(round) || round < 1 || round > 999999999 ||
        !Number.isInteger(lit) || lit < 0 || lit > total || typeof award !== "boolean" ||
        typeof ack !== "boolean" || (award && !ack) || (ack && !waiting)) throw new Error();
      const hadMove = waiting && ack;
      // Only a private award (never another player's broadcast) counts.
      if (award) {
        count = Math.min(count + 1, 999999999);
        if (store) {
          try { localStorage.setItem(key, String(count)); }
          catch {
            store = false;
            note.textContent = "Storage is unavailable. New lights will only last for this page.";
          }
        }
        showCount();
      }
      if (!waiting || ack) {
        window.clearTimeout(timeout);
        waiting = false;
      }
      reconnects = 0;
      document.body.dataset.online = "true";
      document.body.dataset.edition = String(id);
      connection.textContent = online === 1 ? "1 player here" : online + " players here";
      edition.textContent = "Edition " + id;
      chapter.textContent = id === 1 ? "Amber pass" : "Jade harbor";
      lanterns.forEach((v, i) => v.classList.toggle("on", i < lit));
      progress.textContent = lit === total ? "All five are glowing" : lit + " of " + total + " lanterns";
      next = round + ":" + lit;
      action.textContent = lit === total ? "Start a new round" : "Light lantern " + (lit + 1);
      if (hadMove) blockedUntil = Date.now() + 210;
      ready();
    } catch { live.close(4001, "Incompatible room"); }
  };
}
action.addEventListener("click", () => {
  if (!socket) { reconnects = 0; connect(); return; }
  if (socket.readyState !== WebSocket.OPEN || waiting || !next || Date.now() < blockedUntil) return;
  action.disabled = true;
  waiting = true;
  const live = socket;
  timeout = window.setTimeout(() => live.close(), 6500);
  live.send(next); // Never queue or replay a move when reconnecting.
});
window.addEventListener("pagehide", () => {
  away = true;
  window.clearTimeout(reconnectTimer);
  window.clearTimeout(timeout);
  socket?.close();
  socket = undefined;
  disconnected(true);
});
window.addEventListener("pageshow", () => {
  if (away) { away = false; reconnects = 0; connect(); }
});
connect();
