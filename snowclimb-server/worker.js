// Snow Climb server on Cloudflare Workers (free plan): the room server of
// server/snowclimb_server.py ported to a Durable Object, plus cloud saves.
//
//  - WebSocket (any path, Upgrade: websocket) → LobbyDO "main": rooms, quick
//    match and the race relay. Same JSON protocol as the Python server
//    (server/README.md), so the game talks to either one.
//  - POST /api/save {id, secret, data} and POST /api/load {id, secret} →
//    SavesDO "main". An account is the player id (GATO-XXXX-XXXX) plus a
//    secret recovery code made on the device; only its SHA-256 is stored.
//  - POST /api/mail/start {id, secret, email} sends a 6-digit code to that
//    address and POST /api/mail/verify {id, secret, email, code} ties it to
//    the account, or gives this device the account the address already has.
//    GET /api/mail tells whether it is set up: it needs the Worker secrets
//    BREVO_API_KEY and MAIL_FROM. Addresses are stored only as a SHA-256.
//  - GET / → "Snow Climb server OK" (health check).

const MAX_PLAYERS = 4;
const WORLDS = 16;
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_RE = /^[A-HJ-NP-Z2-9]{5}$/;
// Plan of a house (scripts/home/home_layout.gd): level, ground and 4 characters per piece.
const HOME_RE = /^[1-5][0-4]([A-Za-z0-9_-]{4}){0,240}$/;
const MAX_MSG = 2048;
const STATE_RATE = 30;
const STATE_BURST = 8;
const COLORS = ["#ff6b8b", "#5aa0ff", "#ffd23f", "#5ad17a", "#b07cff", "#ff9a3d", "#45d4d4", "#ff5ad1"];
const OUTFIT_SLOTS = ["skin", "head", "face", "neck", "back"];
const PID_RE = /^GATO-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
const SECRET_RE = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
const MAX_SAVE = 64 * 1024;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...CORS } });
}

// The web build (tools/pack_web.sh) is served from the same address when the
// Worker has static assets: the game page at /, the server on WebSocket / and
// /api/*. index.wasm and index.pck are stored gzipped in parts (25 MiB limit
// per asset) and joined here.
const BIG = { "/index.wasm": "application/wasm", "/index.pck": "application/octet-stream" };

async function health(env, url) {
  const r = await env.LOBBY.get(env.LOBBY.idFromName("main")).fetch(new Request(url.origin + "/stats"));
  return new Response("Snow Climb server OK: " + (await r.text()) + "\n", { headers: { "Content-Type": "text/plain; charset=utf-8", ...CORS } });
}

let manifest = null;  // parts.json never changes within a deployment

async function joinedAsset(request, env, url, ctx) {
  const name = url.pathname.slice(1);
  if (!manifest) {
    const man = await env.ASSETS.fetch(new Request(url.origin + "/parts.json"));
    if (man.ok) manifest = await man.json();
  }
  const info = manifest && manifest[name];
  if (!info) return new Response("Not found", { status: 404 });
  // After 10 minutes the browser asks again, but with the tag it has: if the
  // game is still the same, nothing is downloaded.
  const headers = { "Content-Type": BIG[url.pathname], "Cache-Control": "public, max-age=600" };
  if (info.tag) {
    headers.ETag = `W/"${info.tag}"`;
    const known = (request.headers.get("If-None-Match") || "").split(",").map((t) => t.trim().replace(/^W\//, ""));
    if (known.includes(`"${info.tag}"`)) return new Response(null, { status: 304, headers });
  }
  headers["Content-Encoding"] = "gzip";
  if (request.method === "HEAD") return new Response(null, { headers });
  const { readable, writable } = new FixedLengthStream(info.size);
  // All the parts are asked for at once, so the next one is there in time.
  const parts = Array.from({ length: info.parts }, (_, i) => env.ASSETS.fetch(new Request(`${url.origin}/${name}.gz.${i}`)));
  for (const p of parts) p.catch(() => {});
  ctx.waitUntil((async () => {
    try {
      for (let i = 0; i < parts.length; i++) {
        const r = await parts[i];
        if (!r.ok) throw new Error("missing part " + i);
        await r.body.pipeTo(writable, { preventClose: i < parts.length - 1 });
      }
    } catch (e) {
      await writable.abort(e).catch(() => {});
    }
  })());
  return new Response(readable, { encodeBody: "manual", headers });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if ((request.headers.get("Upgrade") || "").toLowerCase() === "websocket") {
      return env.LOBBY.get(env.LOBBY.idFromName("main")).fetch(request);
    }
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (url.pathname.startsWith("/api/")) {
      return env.SAVES.get(env.SAVES.idFromName("main")).fetch(request);
    }
    if (url.pathname === "/health") return health(env, url);
    if (env.ASSETS) {
      if (BIG[url.pathname]) return joinedAsset(request, env, url, ctx);
      if (url.pathname === "/parts.json" || /\.gz\.\d+$/.test(url.pathname)) return new Response("Not found", { status: 404 });
      return env.ASSETS.fetch(request);
    }
    if (url.pathname === "/") return health(env, url);
    return new Response("Not found", { status: 404 });
  },
};

// ---------------------------------------------------------------- rooms

const clampWorld = (w) => { const n = parseInt(w, 10); return Number.isFinite(n) ? Math.max(1, Math.min(WORLDS, n)) : 1; };
const cleanName = (n) => typeof n === "string" ? n.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 24) : "";
function cleanOutfit(o) {
  const out = {};
  if (!o || typeof o !== "object") return out;
  for (const k of OUTFIT_SLOTS) {
    const v = o[k];
    if (typeof v === "string" && v.length <= 24 && /^[A-Za-z0-9_]*$/.test(v)) out[k] = v;
  }
  return out;
}

export class LobbyDO {
  constructor(state, env) {
    this.clients = new Set();
    this.rooms = new Map();
    this.nextId = 1;
    this.timer = null;
  }

  async fetch(request) {
    if (new URL(request.url).pathname === "/stats") {
      return new Response(`${this.clients.size} jugadores, ${this.rooms.size} salas`);
    }
    const pair = new WebSocketPair();
    const [cli, srv] = Object.values(pair);
    srv.accept();
    const client = { ws: srv, id: this.nextId++, name: "", room: null, color: COLORS[0], outfit: {}, ready: false, pid: "", lastState: 0 };
    client.name = "Gatito" + client.id;
    this.clients.add(client);
    if (!this.timer) this.timer = setInterval(() => this.raceTimeout(), 10000);
    srv.addEventListener("message", (ev) => {
      if (typeof ev.data !== "string" || ev.data.length > MAX_MSG) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg && typeof msg === "object" && !Array.isArray(msg)) {
        try { this.handle(client, msg); } catch (e) { console.log("bad message", client.id, msg.t, String(e)); }
      }
    });
    const gone = () => {
      if (!this.clients.has(client)) return;
      this.leave(client);
      this.clients.delete(client);
      if (this.clients.size === 0 && this.timer) { clearInterval(this.timer); this.timer = null; }
    };
    srv.addEventListener("close", gone);
    srv.addEventListener("error", gone);
    return new Response(null, { status: 101, webSocket: cli });
  }

  send(client, msg) {
    try { client.ws.send(JSON.stringify(msg)); } catch (e) { /* closed */ }
  }

  broadcast(room, msg, skip = null) {
    const data = JSON.stringify(msg);
    for (const p of [...room.players]) {
      if (p !== skip) { try { p.ws.send(data); } catch (e) { /* closed */ } }
    }
  }

  info(room) {
    return {
      code: room.code, name: room.name, public: room.public, world: room.world, host: room.host.id,
      state: room.state, max: room.max, home: !!room.home,
      players: room.players.map((p) => ({ id: p.id, name: p.name, color: p.color, outfit: p.outfit, ready: p.ready })),
    };
  }

  roomChanged(room) { this.broadcast(room, { t: "room", room: this.info(room) }); }

  // A house: the plan is a short text that only the owner changes. Its code is
  // always the same one, so that friends can keep it.
  openHome(client, msg) {
    if (!HOME_RE.test(String(msg.home))) return;
    const want = String(msg.code || "");
    const old = CODE_RE.test(want) ? this.rooms.get(want) : null;
    // The owner is back after losing the connection: the old room goes.
    if (old && old.home && client.pid && old.owner === client.pid) this.leave(old.host);
    const r = this.newRoom(client, false, 1, 8, want);
    r.home = msg.home;
    r.owner = client.pid;
    r.name = "Casa de " + client.name;
    this.join(client, r);
  }

  newRoom(host, isPublic, world, max, want = "") {
    let code = CODE_RE.test(want) && !this.rooms.has(want) ? want : "";
    if (!code) do {
      code = "";
      for (let i = 0; i < 5; i++) code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    } while (this.rooms.has(code));
    const room = { code, host, public: isPublic, world, max, players: [], state: "lobby", raceStarted: 0, finished: new Map(), name: "Sala de " + host.name };
    this.rooms.set(code, room);
    return room;
  }

  freeColor(room) {
    const used = new Set(room.players.map((p) => p.color));
    return COLORS.find((c) => !used.has(c)) || COLORS[0];
  }

  join(client, room) {
    if (client.room === room) return;
    this.leave(client);
    client.room = room;
    client.ready = false;
    client.color = this.freeColor(room);
    if (room.home) this.send(client, { t: "home", home: room.home });
    room.players.push(client);
    this.roomChanged(room);
  }

  leave(client) {
    const room = client.room;
    if (!room) return;
    client.room = null;
    room.players = room.players.filter((p) => p !== client);
    if (room.players.length === 0) { this.rooms.delete(room.code); return; }
    if (room.home && room.host === client) {
      // Nobody stays in a house without its owner.
      this.rooms.delete(room.code);
      for (const p of room.players) {
        p.room = null;
        this.send(p, { t: "error", msg: client.name + " ha cerrado su casa" });
        this.send(p, { t: "room", room: null });
      }
      return;
    }
    if (room.host === client) {
      const oldDefault = room.name === "Sala de " + client.name;
      room.host = room.players[0];
      if (oldDefault) room.name = "Sala de " + room.host.name;
    }
    this.broadcast(room, { t: "left", id: client.id });
    this.checkRaceOver(room);
    this.roomChanged(room);
  }

  checkRaceOver(room) {
    if (room.state === "race" && room.players.every((p) => room.finished.has(p.id))) {
      room.state = "lobby";
      this.broadcast(room, { t: "race_over" });
    }
  }

  raceTimeout() {
    const now = Date.now();
    for (const room of this.rooms.values()) {
      if (room.state === "race" && now - room.raceStarted > 15 * 60 * 1000) {
        room.state = "lobby";
        this.broadcast(room, { t: "race_over" });
        this.roomChanged(room);
      }
    }
  }

  openRooms() {
    return [...this.rooms.values()].filter((r) => !r.home && r.public && r.state === "lobby" && r.players.length < r.max);
  }

  handle(client, msg) {
    const t = msg.t;
    const room = client.room;
    if (t === "hello") {
      const name = String(msg.name || "").trim().slice(0, 16);
      if (name) client.name = name;
      client.outfit = cleanOutfit(msg.outfit);
      if (PID_RE.test(String(msg.pid || ""))) client.pid = msg.pid;
      this.send(client, { t: "welcome", id: client.id, name: client.name });
      if (room) this.roomChanged(room);
    } else if (t === "list") {
      this.send(client, { t: "rooms", rooms: this.openRooms().slice(0, 30).map((r) => this.info(r)) });
    } else if (t === "create" && msg.home !== undefined) {
      this.openHome(client, msg);
    } else if (t === "create") {
      const maxP = Math.max(2, Math.min(8, parseInt(msg.max, 10) || MAX_PLAYERS));
      const r = this.newRoom(client, !!msg.public, clampWorld(msg.world ?? 1), maxP);
      const rn = cleanName(msg.name);
      if (rn) r.name = rn;
      this.join(client, r);
    } else if (t === "join") {
      const code = String(msg.code || "").trim().toUpperCase();
      const r = this.rooms.get(code);
      if (!r) this.send(client, { t: "error", msg: "No existe ninguna sala con el código " + code });
      else if (r.state !== "lobby") this.send(client, { t: "error", msg: "Esa sala ya está en carrera, espera a que termine" });
      else if (r.players.length >= r.max && !r.players.includes(client)) this.send(client, { t: "error", msg: "La sala está llena" });
      else this.join(client, r);
    } else if (t === "quick") {
      const world = msg.world;
      const open = this.openRooms().filter((r) => world == null || r.world === clampWorld(world));
      if (open.length) {
        open.sort((a, b) => b.players.length - a.players.length);
        this.join(client, open[0]);
      } else {
        const w = world == null ? 1 + Math.floor(Math.random() * WORLDS) : clampWorld(world);
        this.join(client, this.newRoom(client, true, w, MAX_PLAYERS));
      }
    } else if (t === "leave") {
      this.leave(client);
      this.send(client, { t: "room", room: null });
    } else if (!room) {
      this.send(client, { t: "error", msg: "No estás en ninguna sala" });
    } else if (t === "home") {
      if (room.home && room.host === client && HOME_RE.test(String(msg.home))) {
        room.home = msg.home;
        this.broadcast(room, { t: "home", home: room.home }, client);
      }
    } else if (room.home && t !== "state" && t !== "ping") {
      // The rest is for races.
    } else if (t === "set_world") {
      if (room.host === client && room.state === "lobby") { room.world = clampWorld(msg.world ?? 1); this.roomChanged(room); }
    } else if (t === "set_max") {
      if (room.host === client && room.state === "lobby") {
        const m = parseInt(msg.max, 10);
        room.max = Math.max(2, room.players.length, Math.min(8, Number.isFinite(m) ? m : room.max));
        this.roomChanged(room);
      }
    } else if (t === "set_public") {
      if (room.host === client && room.state === "lobby") { room.public = !!msg.public; this.roomChanged(room); }
    } else if (t === "ready") {
      if (room.state === "lobby") { client.ready = msg.ready === undefined ? true : !!msg.ready; this.roomChanged(room); }
    } else if (t === "start") {
      if (room.host !== client) this.send(client, { t: "error", msg: "Solo el anfitrión puede empezar" });
      else if (room.state === "lobby") {
        room.state = "race";
        room.finished = new Map();
        for (const p of room.players) p.ready = false;
        room.raceStarted = Date.now();
        this.roomChanged(room);
        this.broadcast(room, { t: "start", world: room.world, countdown: 3 });
      }
    } else if (t === "state") {
      if (room.state !== "race" && !room.home) return;
      // Token bucket: STATE_RATE per second on average, but a burst of
      // updates that waited in a phone's network queue is not dropped.
      const now = Date.now();
      client.tokens = Math.min(STATE_BURST, (client.tokens ?? STATE_BURST) + (now - (client.lastState || now)) * STATE_RATE / 1000);
      client.lastState = now;
      if (client.tokens < 1) return;
      client.tokens -= 1;
      const out = { t: "state", id: client.id };
      for (const k of ["p", "y", "h", "v", "f", "s", "d", "c"]) if (k in msg) out[k] = msg[k];
      this.broadcast(room, out, client);
    } else if (t === "finish") {
      if (room.state === "race" && !room.finished.has(client.id)) {
        let tm = parseFloat(msg.time);
        if (!Number.isFinite(tm)) tm = 0;
        room.finished.set(client.id, tm);
        const place = tm >= 0 ? [...room.finished.values()].filter((v) => v >= 0).length : 0;
        this.broadcast(room, { t: "finish", id: client.id, name: client.name, time: tm, place });
        this.checkRaceOver(room);
        if (room.state === "lobby") this.roomChanged(room);
      }
    } else if (t === "ping") {
      this.send(client, { t: "pong", c: msg.c });
    }
  }
}

// ---------------------------------------------------------------- saves

async function sha256hex(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const CODE_LIFE = 10 * MINUTE;
const CODE_TRIES = 5;
const MAILS_PER_HOUR = 5; // to one address
const MAILS_PER_IP = 12; // per hour
const MAILS_PER_DAY = 280; // the free mail plan allows 300
const MAX_DEVICES = 10;
const EMAIL_RE = /^[^\s@<>"',;:\\()[\]]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,24}$/;

function sixDigits() {
  const n = new Uint32Array(1);
  do crypto.getRandomValues(n); while (n[0] >= 4294000000);
  return String(n[0] % 1000000).padStart(6, "0");
}

async function sendCode(env, email, code) {
  const html = `<div style="font-family:Arial,sans-serif;max-width:420px;margin:auto;padding:24px;text-align:center;color:#17336b">
<h1 style="color:#2f7fe0;margin:0 0 12px">SNOW CLIMB</h1><p>Tu c&oacute;digo para guardar la partida es:</p>
<p style="font-size:38px;font-weight:bold;letter-spacing:8px;background:#e6f1ff;border-radius:16px;padding:16px;margin:16px 0">${code}</p>
<p>Caduca en 10 minutos. Si no lo has pedido t&uacute;, ignora este correo.</p></div>`;
  try {
    const r = await fetch(env.MAIL_API || "https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": env.BREVO_API_KEY, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        sender: { name: "Snow Climb", email: env.MAIL_FROM }, to: [{ email }],
        subject: `${code} es tu código de Snow Climb`, htmlContent: html,
      }),
    });
    if (!r.ok) console.log("mail service said", r.status);
    return r.ok;
  } catch (e) {
    console.log("mail service unreachable", String(e));
    return false;
  }
}

export class SavesDO {
  constructor(state, env) {
    this.storage = state.storage;
    this.env = env;
    this.ips = new Map(); // address → times of the last hour; never written to disk
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    const mailOn = !!(this.env.BREVO_API_KEY && this.env.MAIL_FROM);
    if (path === "/api/mail" && request.method === "GET") return json({ on: mailOn });
    if (request.method !== "POST") return json({ error: "method" }, 405);
    const raw = await request.text();
    if (raw.length > MAX_SAVE + 1024) return json({ error: "too_big" }, 413);
    let body;
    try { body = JSON.parse(raw); } catch (e) { return json({ error: "json" }, 400); }
    if (!body || typeof body !== "object") return json({ error: "json" }, 400);
    const id = String(body.id || "");
    const secret = String(body.secret || "");
    if (!PID_RE.test(id) || !SECRET_RE.test(secret)) return json({ error: "bad_id" }, 400);
    const key = "acc:" + id;
    const hash = await sha256hex(id + ":" + secret);
    const acc = await this.storage.get(key);
    // `alt`: devices that entered with the account's e-mail.
    if (acc && acc.h !== hash && !(acc.alt || []).includes(hash)) return json({ error: "wrong_code" }, 403);
    if (path === "/api/save") {
      const data = typeof body.data === "string" ? body.data : JSON.stringify(body.data ?? null);
      if (data.length > MAX_SAVE) return json({ error: "too_big" }, 413);
      const t = Date.now();
      await this.storage.put(key, { ...(acc || { h: hash, created: t }), data, t });
      return json({ ok: true, t });
    }
    if (path === "/api/load") {
      if (!acc || !acc.data) return json({ error: "not_found" }, 404);
      return json({ ok: true, data: acc.data, t: acc.t });
    }
    if (path === "/api/mail/start" || path === "/api/mail/verify") {
      if (!mailOn) return json({ error: "mail_off" }, 503);
      const email = String(body.email || "").trim().toLowerCase();
      if (email.length > 100 || !EMAIL_RE.test(email)) return json({ error: "bad_email" }, 400);
      const mh = await sha256hex("mail:" + email);
      if (path === "/api/mail/start") return this.mailStart(request, email, mh, id);
      return this.mailVerify(mh, id, secret, hash, String(body.code || "").replace(/\D/g, ""));
    }
    return json({ error: "not_found" }, 404);
  }

  async mailStart(request, email, mh, id) {
    const now = Date.now();
    const ip = request.headers.get("CF-Connecting-IP") || "";
    for (const [k, v] of this.ips) if (now - v[v.length - 1] > HOUR) this.ips.delete(k);
    const byIp = (this.ips.get(ip) || []).filter((t) => now - t < HOUR);
    if (byIp.length >= MAILS_PER_IP) return json({ error: "too_many" }, 429);

    const code = sixDigits();
    const codeHash = await sha256hex(`${mh}:${id}:${code}`);
    const sent = ((await this.storage.get("sent:" + mh)) || []).filter((t) => now - t < HOUR);
    const last = sent[sent.length - 1] || 0;
    const gap = (Number(this.env.MAIL_WAIT) || 60) * 1000; // shorter only in tests
    if (now - last < gap) return json({ error: "wait", wait: Math.ceil((gap - now + last) / 1000) }, 429);
    if (sent.length >= MAILS_PER_HOUR) return json({ error: "too_many" }, 429);
    const day = Math.floor(now / (24 * HOUR));
    let total = await this.storage.get("mail-day");
    if (!total || total.day !== day) {
      total = { day, n: 0 };
      // Once a day: forget old codes and counters.
      for (const [k, v] of await this.storage.list({ prefix: "code:" })) if (v.until < now) await this.storage.delete(k);
      for (const [k, v] of await this.storage.list({ prefix: "sent:" })) if (now - v[v.length - 1] > HOUR) await this.storage.delete(k);
    }
    if (total.n >= MAILS_PER_DAY) return json({ error: "full" }, 429);
    // Counted before sending, so requests at the same time cannot slip through.
    byIp.push(now);
    this.ips.set(ip, byIp);
    total.n++;
    await this.storage.put({ "mail-day": total, ["sent:" + mh]: [...sent, now], [`code:${mh}:${id}`]: { h: codeHash, until: now + CODE_LIFE, tries: 0 } });
    if (!(await sendCode(this.env, email, code))) return json({ error: "not_sent" }, 502);
    return json({ ok: true });
  }

  async mailVerify(mh, id, secret, hash, code) {
    const codeHash = await sha256hex(`${mh}:${id}:${code}`);
    const ck = `code:${mh}:${id}`;
    const pend = await this.storage.get(ck);
    if (!pend || pend.until < Date.now()) return json({ error: "expired" }, 410);
    if (pend.h !== codeHash) {
      pend.tries++;
      if (pend.tries >= CODE_TRIES) await this.storage.delete(ck);
      else await this.storage.put(ck, pend);
      return json({ error: "wrong_mail_code", left: CODE_TRIES - pend.tries }, 401);
    }
    const link = (await this.storage.get("mail:" + mh)) || { id: "", paid: "" };
    if (link.id && link.id !== id) {
      const okey = "acc:" + link.id;
      const alt = await sha256hex(link.id + ":" + secret);
      const other = await this.storage.get(okey);
      if (other && other.data) {
        if (other.h !== alt) other.alt = [...(other.alt || []).filter((h) => h !== alt), alt].slice(-MAX_DEVICES);
        await this.storage.put(okey, other);
        await this.storage.delete(ck);
        return json({ ok: true, other: true, id: link.id, data: other.data, t: other.t });
      }
    }
    // The coins are for one account per address and one address per account;
    // asking again gives the same answer, and the game pays only once.
    const now = Date.now();
    const acc = (await this.storage.get("acc:" + id)) || { h: hash, data: "", t: now, created: now };
    const writes = {};
    if (acc.mail && acc.mail !== mh) {
      const old = await this.storage.get("mail:" + acc.mail);
      if (old) writes["mail:" + acc.mail] = { ...old, id: "" };
    }
    if (!link.paid && !acc.paid) { link.paid = id; acc.paid = true; }
    link.id = id;
    acc.mail = mh;
    writes["mail:" + mh] = link;
    writes["acc:" + id] = acc;
    await this.storage.put(writes);
    await this.storage.delete(ck);
    return json({ ok: true, reward: link.paid === id });
  }
}
