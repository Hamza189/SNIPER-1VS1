// Snow Climb server on Cloudflare Workers (free plan): the room server of
// server/snowclimb_server.py ported to a Durable Object, plus cloud saves.
//
//  - WebSocket (any path, Upgrade: websocket) → LobbyDO "main": rooms, quick
//    match and the race relay. Same JSON protocol as the Python server
//    (server/README.md), so the game talks to either one.
//  - POST /api/save {id, secret, data} and POST /api/load {id, secret} →
//    SavesDO "main". An account is the player id (GATO-XXXX-XXXX) plus a
//    secret recovery code made on the device; only its SHA-256 is stored.
//  - GET / → "Snow Climb server OK" (health check).

const MAX_PLAYERS = 4;
const WORLDS = 16;
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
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

async function joinedAsset(env, url, ctx) {
  const name = url.pathname.slice(1);
  const man = await env.ASSETS.fetch(new Request(url.origin + "/parts.json"));
  const info = man.ok ? (await man.json())[name] : null;
  if (!info) return new Response("Not found", { status: 404 });
  const { readable, writable } = new FixedLengthStream(info.size);
  ctx.waitUntil((async () => {
    try {
      for (let i = 0; i < info.parts; i++) {
        const r = await env.ASSETS.fetch(new Request(`${url.origin}/${name}.gz.${i}`));
        if (!r.ok) throw new Error("missing part " + i);
        await r.body.pipeTo(writable, { preventClose: i < info.parts - 1 });
      }
    } catch (e) {
      await writable.abort(e);
    }
  })());
  return new Response(readable, {
    encodeBody: "manual",
    headers: { "Content-Type": BIG[url.pathname], "Content-Encoding": "gzip", "Cache-Control": "public, max-age=600" },
  });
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
      if (BIG[url.pathname]) return joinedAsset(env, url, ctx);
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
      state: room.state, max: room.max,
      players: room.players.map((p) => ({ id: p.id, name: p.name, color: p.color, outfit: p.outfit, ready: p.ready })),
    };
  }

  roomChanged(room) { this.broadcast(room, { t: "room", room: this.info(room) }); }

  newRoom(host, isPublic, world, max) {
    let code;
    do {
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
    room.players.push(client);
    this.roomChanged(room);
  }

  leave(client) {
    const room = client.room;
    if (!room) return;
    client.room = null;
    room.players = room.players.filter((p) => p !== client);
    if (room.players.length === 0) { this.rooms.delete(room.code); return; }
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
    return [...this.rooms.values()].filter((r) => r.public && r.state === "lobby" && r.players.length < r.max);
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
      if (room.state !== "race") return;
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

export class SavesDO {
  constructor(state, env) {
    this.storage = state.storage;
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (request.method !== "POST") return json({ error: "method" }, 405);
    const raw = await request.text();
    if (raw.length > MAX_SAVE + 1024) return json({ error: "too_big" }, 413);
    let body;
    try { body = JSON.parse(raw); } catch (e) { return json({ error: "json" }, 400); }
    const id = String(body.id || "");
    const secret = String(body.secret || "");
    if (!PID_RE.test(id) || !SECRET_RE.test(secret)) return json({ error: "bad_id" }, 400);
    const key = "acc:" + id;
    const hash = await sha256hex(id + ":" + secret);
    const acc = await this.storage.get(key);
    if (acc && acc.h !== hash) return json({ error: "wrong_code" }, 403);
    if (path === "/api/save") {
      const data = typeof body.data === "string" ? body.data : JSON.stringify(body.data ?? null);
      if (data.length > MAX_SAVE) return json({ error: "too_big" }, 413);
      const t = Date.now();
      await this.storage.put(key, { h: hash, data, t, created: acc ? acc.created : t });
      return json({ ok: true, t });
    }
    if (path === "/api/load") {
      if (!acc) return json({ error: "not_found" }, 404);
      return json({ ok: true, data: acc.data, t: acc.t });
    }
    return json({ error: "not_found" }, 404);
  }
}
