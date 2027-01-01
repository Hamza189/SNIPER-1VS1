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
//  - Google sign-in, on only when the variable GOOGLE_CLIENT_ID is set. The
//    game keeps a random ticket and opens GET /api/google/go?k=SHA-256(ticket)
//    in the browser; Google sends its signed answer to /api/google/callback
//    and the game collects it with POST /api/google/poll {id, secret, ticket}.
//    Only the scope "openid" is asked for: no name and no address. The Google
//    account number is stored as a SHA-256. There is no client secret.
//  - GET /privacidad → privacy page that Google asks for.
//  - GET / → "Snow Climb server OK" (health check).

const MAX_PLAYERS = 4;
const WORLDS = 16;
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_RE = /^[A-HJ-NP-Z2-9]{5}$/;
// Plan of a house (scripts/home/home_layout.gd): level, ground and 4 characters per piece.
const HOME_RE = /^[1-8][0-4]([A-Za-z0-9_-]{4}){0,360}$/;
// Messages on its giant hearts: "heart x z turn" -> text (HomeWorld.names()).
const NOTE_RE = /^heart -?\d{1,2} -?\d{1,2} [0-3]( \d{1,2})?( b)?$/; // b = on its back
const MAX_NOTES = 16;
// Neighbourhoods: islands of friends round ours, kept here even with nobody
// connected. What I call a neighbour says what they may do on my island.
const MAX_ISLES = 10;
const TIES = ["vecino", "amistad", "mejor", "familia", "pareja"];
const MAY_BUILD = "pareja"; // one at most for each island
const KEY_RE = /^[0-9a-f]{32}$/;
const HOOD_RE = /^[0-9a-f]{20}$/;
const MAX_MSG = 4096;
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
    if (url.pathname === "/privacidad") return page("Privacidad", PRIVACY);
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
function cleanNotes(o) {
  const out = {};
  if (!o || typeof o !== "object") return out;
  for (const k of Object.keys(o).slice(0, MAX_NOTES)) {
    const text = typeof o[k] === "string" ? [...o[k].replace(/[\u0000-\u001f\u007f]/g, "").trim()].slice(0, 40).join("") : "";
    if (NOTE_RE.test(k) && text) out[k] = text;
  }
  return out;
}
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
    this.store = state.storage;
    this.hoods = new Map(); // the ones with somebody in them: id -> Promise of the hood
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
      this.leaveHood(client);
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
    r.notes = cleanNotes(msg.notes);
    r.owner = client.pid;
    r.ask = !!msg.ask;          // friends knock first
    r.guests = new Set();       // let in once: no need to knock again
    r.waiting = new Map();      // at the door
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
    if (client.hood) this.hoodWho(client.hood.h); // not among the islands for now
    if (room.home) this.send(client, { t: "home", home: room.home, notes: room.notes });
    room.players.push(client);
    this.roomChanged(room);
  }

  // The owner of a private house decides who comes in.
  knock(client, room) {
    this.stopWaiting(client);
    if (room.waiting.size >= 8) return this.send(client, { t: "error", msg: "Hay demasiada gente en la puerta" });
    if (client.turnedAway && client.turnedAway.code === room.code && Date.now() - client.turnedAway.at < 20000)
      return this.send(client, { t: "error", msg: "Ahora no puede abrirte. Prueba dentro de un rato" });
    room.waiting.set(client.id, client);
    client.door = room;
    this.send(client, { t: "waiting", name: room.name });
    this.send(room.host, { t: "knock", id: client.id, name: client.name });
  }

  stopWaiting(client) {
    const room = client.door;
    if (!room) return;
    client.door = null;
    if (room.waiting.delete(client.id)) this.send(room.host, { t: "knock_off", id: client.id });
  }

  answer(room, id, ok) {
    const guest = room.waiting.get(id);
    if (!guest) return;
    room.waiting.delete(id);
    guest.door = null;
    this.send(room.host, { t: "knock_off", id });
    if (!ok) {
      guest.turnedAway = { code: room.code, at: Date.now() };
      this.send(guest, { t: "error", msg: room.host.name + " no puede abrirte ahora" });
    } else if (room.players.length >= room.max) {
      this.send(guest, { t: "error", msg: "La casa está llena" });
    } else {
      if (guest.pid) room.guests.add(guest.pid);
      this.join(guest, room);
    }
  }

  leave(client) {
    this.stopWaiting(client);
    const room = client.room;
    if (!room) return;
    client.room = null;
    room.players = room.players.filter((p) => p !== client);
    if (client.hood) this.hoodWho(client.hood.h);
    if (room.home && room.host === client) {
      // Nobody stays in a house without its owner.
      this.rooms.delete(room.code);
      for (const p of [...room.waiting.values()]) {
        p.door = null;
        this.send(p, { t: "error", msg: client.name + " ha cerrado su casa" });
      }
      room.waiting.clear();
      for (const p of room.players) {
        p.room = null;
        this.send(p, { t: "error", msg: client.name + " ha cerrado su casa" });
        this.send(p, { t: "room", room: null });
      }
      return;
    }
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
    return [...this.rooms.values()].filter((r) => !r.home && r.public && r.state === "lobby" && r.players.length < r.max);
  }

  // What the others are told about where somebody is, or null if it is too soon.
  // Token bucket: STATE_RATE per second on average, but a burst of updates that
  // waited in a phone's network queue is not dropped.
  stateOf(client, msg) {
    const now = Date.now();
    client.tokens = Math.min(STATE_BURST, (client.tokens ?? STATE_BURST) + (now - (client.lastState || now)) * STATE_RATE / 1000);
    client.lastState = now;
    if (client.tokens < 1) return null;
    client.tokens -= 1;
    const out = { t: "state", id: client.id };
    for (const k of ["p", "y", "h", "v", "f", "s", "d", "c", "b", "i"]) if (k in msg) out[k] = msg[k];
    return out;
  }

  // -------------------------------------------------------------- neighbourhoods
  //
  // A hood: {id, code, boss, next, isles: [{n, hash, name, home, notes, rev, ties}]}
  // and, while somebody is there, live: n -> client and by: n -> client building
  // on that island. A member is whoever has the key of an island; only its
  // SHA-256 is kept. `n` is how the neighbours know each other.

  hood(id) {
    if (!this.hoods.has(id)) {
      this.hoods.set(id, this.store.get("hood:" + id).then((h) => {
        if (!h) { this.hoods.delete(id); return null; }
        return { ...h, live: new Map(), by: new Map() };
      }));
    }
    return this.hoods.get(id);
  }

  async keepHood(h) {
    clearTimeout(h.timer);
    h.timer = null;
    const { id, code, boss, next, isles } = h;
    if (isles.length) await this.store.put("hood:" + id, { id, code, boss, next, isles });
    else await this.store.delete(["hood:" + id, "hoodcode:" + code]);
  }

  // Every piece that is placed arrives on its own: written together.
  keepSoon(h) { if (!h.timer) h.timer = setTimeout(() => this.keepHood(h), 1500); }

  async newHoodCode(h) {
    const old = h.code;
    let code;
    do {
      const r = crypto.getRandomValues(new Uint8Array(5));
      code = [...r].map((b) => CODE_CHARS[b % CODE_CHARS.length]).join("");
    } while (await this.store.get("hoodcode:" + code));
    await this.store.put("hoodcode:" + code, h.id);
    if (old) await this.store.delete("hoodcode:" + old);
    h.code = code;
  }

  // Who is who, as isle `me` may know it: what it calls each one, and whether
  // that one lets it build.
  whoFor(h, me) {
    return h.isles.map((s) => {
      const c = h.live.get(s.n);
      const there = c && !c.room;
      return { n: s.n, name: s.name, on: !!c, id: there ? c.id : 0, color: COLORS[(s.n - 1) % COLORS.length], outfit: there ? c.outfit : {},
        tie: me.ties[s.n] || TIES[0], may: s.ties[me.n] === MAY_BUILD, by: h.by.has(s.n) ? h.by.get(s.n).hood.isle.n : 0 };
    });
  }

  hoodWho(h) {
    for (const [n, c] of h.live) {
      const me = h.isles.find((s) => s.n === n);
      if (me) this.send(c, { t: "hood_who", code: h.code, boss: h.boss, isles: this.whoFor(h, me) });
    }
  }

  // `no`: the island whose change we have just turned down, so that the game
  // does not wait for it any longer.
  tellHood(client, no = 0) {
    const { h, isle } = client.hood;
    const who = this.whoFor(h, isle);
    this.send(client, { t: "hood", id: h.id, code: h.code, boss: h.boss, me: isle.n, no,
      isles: h.isles.map((s, i) => ({ ...who[i], home: s.home, notes: s.notes, rev: s.rev })) });
  }

  // `gone`: that island is no longer there, so the game can forget it.
  hoodNo(client, why, gone = false) { this.send(client, { t: "hood_no", msg: why, gone }); }

  settle(client, h, isle) {
    if (!this.clients.has(client)) return; // gone while we were looking it up
    if (client.hood && client.hood.isle !== isle) this.leaveHood(client);
    const before = h.live.get(isle.n);
    client.hood = { h, isle };
    h.live.set(isle.n, client); // before the other one leaves: an empty hood is put away
    this.hoods.set(h.id, Promise.resolve(h));
    if (before && before !== client) { // the same island on another screen
      this.leaveHood(before);
      this.hoodNo(before, "Has entrado en el barrio desde otro aparato");
    }
    if (client.name) isle.name = client.name;
    this.tellHood(client);
    this.hoodWho(h);
  }

  leaveHood(client) {
    if (!client.hood) return;
    const { h, isle } = client.hood;
    for (const [n, c] of [...h.by]) if (c === client) h.by.delete(n);
    client.hood = null;
    if (h.live.get(isle.n) === client) h.live.delete(isle.n);
    if (h.live.size) return this.hoodWho(h);
    this.hoods.delete(h.id);
    if (h.timer) this.keepHood(h);
  }

  renamed(client) {
    const { h, isle } = client.hood;
    if (isle.name !== client.name) { isle.name = client.name; this.keepSoon(h); }
    this.hoodWho(h);
  }

  moveOut(h, isle) {
    h.isles = h.isles.filter((s) => s !== isle);
    for (const s of h.isles) delete s.ties[isle.n];
    h.by.delete(isle.n);
    if (h.boss === isle.n && h.isles.length) h.boss = h.isles[0].n; // the one who has been there longest
  }

  async hoodSays(client, msg) {
    const what = msg.do;
    if (what === "make" || what === "join" || what === "enter") {
      if (!KEY_RE.test(String(msg.key || ""))) return;
      const hash = await sha256hex(msg.key);
      const newIsle = (n) => ({ n, hash, name: client.name, home: msg.home, notes: cleanNotes(msg.notes), rev: 1, ties: {} });
      if (what === "make") {
        client.made = (client.made || 0) + 1;
        if (!HOME_RE.test(String(msg.home)) || client.made > 3) return this.hoodNo(client, "Ahora no se puede crear otro barrio. Prueba más tarde");
        const id = [...crypto.getRandomValues(new Uint8Array(10))].map((b) => b.toString(16).padStart(2, "0")).join("");
        const h = { id, code: "", boss: 1, next: 2, isles: [newIsle(1)], live: new Map(), by: new Map() };
        await this.newHoodCode(h);
        await this.keepHood(h);
        this.hoods.set(id, Promise.resolve(h));
        return this.settle(client, h, h.isles[0]);
      }
      if (what === "join") {
        const code = String(msg.code || "").trim().toUpperCase();
        if ((client.tries || 0) >= 20) return this.hoodNo(client, "Demasiados intentos. Prueba más tarde");
        const id = CODE_RE.test(code) ? await this.store.get("hoodcode:" + code) : null;
        const h = id ? await this.hood(id) : null;
        if (!h) { client.tries = (client.tries || 0) + 1; return this.hoodNo(client, "No existe ningún barrio con el código " + code.slice(0, 8)); }
        let isle = h.isles.find((s) => s.hash === hash);
        if (!isle) {
          if (!HOME_RE.test(String(msg.home))) return;
          if (h.isles.length >= MAX_ISLES) return this.hoodNo(client, `Ese barrio está lleno: caben ${MAX_ISLES} islas`);
          isle = newIsle(h.next++);
          h.isles.push(isle);
          await this.keepHood(h);
          for (const c of h.live.values()) this.tellHood(c);
        }
        return this.settle(client, h, isle);
      }
      const h = HOOD_RE.test(String(msg.id || "")) ? await this.hood(msg.id) : null;
      const isle = h && h.isles.find((s) => s.hash === hash);
      if (!isle) return this.hoodNo(client, "Tu isla ya no está en ese barrio", true);
      // What was built without a connection, unless somebody else has built since.
      if (msg.home !== undefined && HOME_RE.test(String(msg.home)) && parseInt(msg.rev, 10) === isle.rev && !h.by.has(isle.n)) this.rebuilt(h, isle, msg, client, isle.n);
      return this.settle(client, h, isle);
    }
    if (!client.hood) return;
    const { h, isle } = client.hood;
    const other = h.isles.find((s) => s.n === parseInt(msg.n, 10));
    if (what === "off") {
      this.leaveHood(client);
    } else if (what === "quit") {
      this.moveOut(h, isle);
      await this.keepHood(h);
      this.leaveHood(client);
      for (const c of h.live.values()) this.tellHood(c);
    } else if (what === "kick" && h.boss === isle.n && other && other !== isle) {
      const c = h.live.get(other.n);
      this.moveOut(h, other);
      await this.newHoodCode(h); // the old one would let them in again
      await this.keepHood(h);
      if (c) { this.leaveHood(c); this.hoodNo(c, client.name + " ha quitado tu isla del barrio", true); }
      for (const k of h.live.values()) this.tellHood(k);
    } else if (what === "code" && h.boss === isle.n) {
      await this.newHoodCode(h);
      await this.keepHood(h);
      this.hoodWho(h);
    } else if (what === "tie" && other && other !== isle && TIES.includes(msg.tie)) {
      if (msg.tie === MAY_BUILD) for (const k of Object.keys(isle.ties)) if (isle.ties[k] === MAY_BUILD) isle.ties[k] = "amistad";
      isle.ties[other.n] = msg.tie;
      const c = h.by.get(isle.n);
      if (c && c !== client && isle.ties[c.hood.isle.n] !== MAY_BUILD) h.by.delete(isle.n);
      this.keepSoon(h);
      this.hoodWho(h);
    } else if (what === "build" && other) {
      const c = h.by.get(other.n);
      if (!msg.on) { if (c === client) { h.by.delete(other.n); this.hoodWho(h); } return; }
      if (!this.mayBuild(other, isle)) return this.tellHood(client);
      if (c && c !== client) {
        this.hoodNo(client, c.name + " está construyendo ahí ahora mismo");
        return this.tellHood(client);
      }
      h.by.set(other.n, client);
      this.hoodWho(h);
    } else if (what === "home" && other && HOME_RE.test(String(msg.home))) {
      // On somebody else's island only while building there, and it does not grow.
      const c = h.by.get(other.n);
      if (!this.mayBuild(other, isle) || (c ? c !== client : other !== isle) || (other !== isle && msg.home[0] !== other.home[0])) return this.tellHood(client, other.n);
      this.rebuilt(h, other, msg, client, isle.n);
    }
  }

  mayBuild(isle, who) { return isle === who || isle.ties[who.n] === MAY_BUILD; }

  // `client`, who is isle `by`, has changed this one; the rest get to see it.
  rebuilt(h, isle, msg, client, by) {
    isle.home = msg.home;
    isle.notes = cleanNotes(msg.notes);
    isle.rev += 1;
    this.keepSoon(h);
    const { n, rev, home, notes } = isle;
    for (const c of h.live.values()) this.send(c, c === client ? { t: "hood_isle", n, rev } : { t: "hood_isle", n, rev, home, notes, by });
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
      if (client.hood) this.renamed(client);
    } else if (t === "hood") {
      // One after another: they wait for the storage.
      client.line = (client.line || Promise.resolve()).then(() => this.hoodSays(client, msg)).catch((e) => console.log("bad hood message", client.id, msg.do, String(e)));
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
      else if (r.home && r.ask && !r.players.includes(client) && !(client.pid && r.guests.has(client.pid))) this.knock(client, r);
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
    } else if (!room && client.hood && t === "state") {
      const out = this.stateOf(client, msg);
      if (out) for (const c of client.hood.h.live.values()) if (c !== client && !c.room) this.send(c, out);
    } else if (!room) {
      this.send(client, { t: "error", msg: "No estás en ninguna sala" });
    } else if (t === "home") {
      if (room.home && room.host === client && HOME_RE.test(String(msg.home))) {
        room.home = msg.home;
        room.notes = cleanNotes(msg.notes);
        this.broadcast(room, { t: "home", home: room.home, notes: room.notes }, client);
      }
    } else if (room.home && room.host === client && t === "let") {
      this.answer(room, parseInt(msg.id, 10), !!msg.ok);
    } else if (room.home && room.host === client && t === "home_ask") {
      room.ask = !!msg.ask;
      if (!room.ask) for (const id of [...room.waiting.keys()]) this.answer(room, id, true);
    } else if (room.home && room.host === client && t === "kick") {
      const p = room.players.find((q) => q.id === parseInt(msg.id, 10) && q !== client);
      if (p) {
        room.guests.delete(p.pid);
        p.turnedAway = { code: room.code, at: Date.now() };
        this.leave(p);
        this.send(p, { t: "error", msg: client.name + " te ha pedido que salgas" });
        this.send(p, { t: "room", room: null });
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
      const out = this.stateOf(client, msg);
      if (out) this.broadcast(room, out, client);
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

// ---- Google sign-in

const GOOGLE_CERTS = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_WAIT = 5 * MINUTE;
const HEX64 = /^[0-9a-f]{64}$/;

/** Number shown both in the game and on the page, so nobody signs in for a stranger's game. */
const matchNumber = (k) => 1000 + parseInt(k.slice(0, 8), 16) % 9000;

function page(title, body, headers = {}, status = 200) {
  return new Response(`<!DOCTYPE html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Snow Climb</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:linear-gradient(#8fc8ff,#eaf5ff);font-family:system-ui,sans-serif;color:#17336b;text-align:center}
main{background:#fff;border-radius:28px;padding:32px 28px;margin:16px;max-width:400px;box-shadow:0 8px 0 #b9d6f5}h1{margin:0 0 12px;color:#2f7fe0}p{line-height:1.5}
b.n{display:block;font-size:46px;letter-spacing:8px;margin:12px}a{display:inline-block;background:#2f7fe0;color:#fff;font-weight:700;text-decoration:none;padding:16px 28px;border-radius:16px}</style>
<main><h1>${title}</h1>${body}</main></html>`, {
    status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'", ...headers } });
}

/** The way back to the game from the pages of the Google sign-in. Added to the
 *  home screen of an iPhone, the game does not open them apart: they take its
 *  place, and there is nothing to close. There, `alone` goes back by itself. */
function wayBack(alone = false) {
  const nonce = crypto.randomUUID();
  return [`<p><a id="back" href="/">Volver al juego</a></p><script nonce="${nonce}">
(function(){function back(){window.close();setTimeout(function(){location.replace("/")},300)}
document.getElementById("back").onclick=function(e){e.preventDefault();back()};
if(${alone}&&(navigator.standalone||matchMedia("(display-mode: standalone),(display-mode: fullscreen)").matches))setTimeout(back,1200)})()</script>`,
    { "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-ancestors 'none'` }];
}

/** What this server keeps. Update it whenever that changes. */
const PRIVACY = `<div style="text-align:left"><p>Snow Climb es un juego. Se puede jugar sin cuenta y no lleva anuncios ni programas de seguimiento.</p>
<p><strong>Qué guardamos.</strong> Tu número de jugador, tu código de recuperación cifrado y tu partida: nombre que elijas en el juego, monedas, récords, ropa y casa.</p>
<p><strong>Si entras con Google.</strong> Solo recibimos el número de tu cuenta, y lo guardamos cifrado para reconocerte en otro dispositivo. No pedimos ni recibimos tu nombre, tu correo, tu foto ni tu contraseña.</p>
<p><strong>Si entras con correo.</strong> Usamos tu dirección para enviarte el código mediante Brevo. En nuestro servidor queda solo cifrada.</p>
<p><strong>Al jugar online.</strong> Los demás jugadores ven tu nombre y tu gatito, y tu casa quien tenga tu código.</p>
<p><strong>Con quién se comparte.</strong> No vendemos ni cedemos datos. El servidor está en Cloudflare, que recibe tu dirección IP como cualquier web.</p>
<p><strong>Borrar tus datos.</strong> Escribe al correo de contacto que sale en la pantalla de Google al entrar, con tu número de jugador. También puedes quitar el acceso desde tu cuenta de Google.</p>
<p>Actualizado el 29 de diciembre de 2026.</p></div><p><a href="/">Jugar</a></p>`;

const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** Google account number of a signed answer meant for us, or "" if anything is off. */
async function googleUser(token, clientId, nonce) {
  try {
    const [h, p, s] = token.split(".");
    const head = JSON.parse(new TextDecoder().decode(unb64(h)));
    const body = JSON.parse(new TextDecoder().decode(unb64(p)));
    if (head.alg !== "RS256") return "";
    const certs = await (await fetch(GOOGLE_CERTS)).json();
    const jwk = certs.keys.find((k) => k.kid === head.kid);
    if (!jwk) return "";
    const key = await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256" }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, unb64(s), new TextEncoder().encode(h + "." + p)))) return "";
    const good = (body.iss === "https://accounts.google.com" || body.iss === "accounts.google.com")
      && body.aud === clientId && body.nonce === nonce && body.exp * 1000 > Date.now() && /^\d{5,40}$/.test(body.sub);
    return good ? body.sub : "";
  } catch (e) {
    console.log("google answer not valid", String(e));
    return "";
  }
}

/** Coins or diamonds for one account, handed over with its next save. The game
 *  takes each gift once. `to` is the SHA-256 of the player id. Coins and diamonds
 *  go apart: versions before 1.20.1 would keep the coins and lose the diamonds.
 *  No id may be part of another one. */
const GIFTS = [
  { to: "d27eddb33ee523142054b75c65c51c6e1c05dba5101c90f2498744d686207f8c", id: "pruebas-1", coins: 50000 },
  { to: "3fc3200e127150307d8511b48114f8b64c1c8c121443ff66d769e3b4adb6d49a", id: "regalo-2-monedas", coins: 100000 },
  { to: "3fc3200e127150307d8511b48114f8b64c1c8c121443ff66d769e3b4adb6d49a", id: "regalo-2-diamantes", gems: 5000 },
  { to: "d27eddb33ee523142054b75c65c51c6e1c05dba5101c90f2498744d686207f8c", id: "regalo-3-diamantes", gems: 5000 },
];

export class SavesDO {
  constructor(state, env) {
    this.storage = state.storage;
    this.env = env;
    this.ips = new Map(); // address → times of the last hour; never written to disk
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    const mailOn = !!(this.env.BREVO_API_KEY && this.env.MAIL_FROM);
    if (path === "/api/mail" && request.method === "GET") return json({ on: mailOn, google: !!this.env.GOOGLE_CLIENT_ID });
    if (path === "/api/google/go" && request.method === "GET") return this.googleGo(request);
    if (path === "/api/google/callback" && request.method === "POST") return this.googleBack(request);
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
      const to = await sha256hex(id);
      const gift = GIFTS.find((g) => g.to === to && !data.includes(g.id));
      return json({ ok: true, t, ...(gift ? { gift: { id: gift.id, coins: gift.coins || 0, gems: gift.gems || 0 } } : {}) });
    }
    if (path === "/api/load") {
      if (!acc || !acc.data) return json({ error: "not_found" }, 404);
      return json({ ok: true, data: acc.data, t: acc.t });
    }
    if (path === "/api/google/poll") {
      if (!this.env.GOOGLE_CLIENT_ID) return json({ error: "google_off" }, 503);
      const gk = "goo:" + await sha256hex(String(body.ticket || ""));
      const hit = await this.storage.get(gk);
      if (!hit || hit.until < Date.now()) return json({ wait: true });
      await this.storage.delete(gk);
      return this.tie("google", hit.g, id, secret, hash);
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
    await this.storage.delete(ck);
    return this.tie("mail", mh, id, secret, hash);
  }

  /** The page before Google: whoever signs in must be looking at their own game. */
  googleGo(request) {
    const url = new URL(request.url);
    const k = url.searchParams.get("k") || "";
    const web = url.searchParams.get("w") === "1";  // the game is a page too, not an app
    const [way, csp] = web ? wayBack() : ["", {}];
    if (!this.env.GOOGLE_CLIENT_ID || !HEX64.test(k)) return page("Ups", "<p>Este enlace no vale. Vuelve al juego y prueba otra vez.</p>", {}, 400);
    const to = "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
      client_id: this.env.GOOGLE_CLIENT_ID, redirect_uri: url.origin + "/api/google/callback", response_type: "id_token",
      response_mode: "form_post", scope: "openid", state: k, nonce: k, prompt: "select_account" });
    return page("SNOW CLIMB", `<p>Sigue solo si en <strong>tu</strong> juego ves ahora este número:</p><b class="n">${matchNumber(k)}</b><p><a href="${to.replace(/&/g, "&amp;")}">Entrar con Google</a></p><p>Si no lo ves, cierra esta página: alguien podría querer usar tu cuenta.</p><p>Guardamos solo el número de tu cuenta, cifrado. <a style="all:revert" href="/privacidad">Privacidad</a></p>${way}`,
      { ...csp, "Set-Cookie": `g=${k}${web ? ".w" : ""}; Path=/api/google; Max-Age=${GOOGLE_WAIT / 1000}; HttpOnly; Secure; SameSite=None` });
  }

  async googleBack(request) {
    const form = new URLSearchParams((await request.text()).slice(0, 8192));
    const k = form.get("state") || "";
    const cookies = (request.headers.get("Cookie") || "").split(/;\s*/);
    const web = cookies.includes(`g=${k}.w`);
    const same = web || cookies.includes("g=" + k);
    const [way, csp] = web ? wayBack(true) : ["", {}];
    const sub = HEX64.test(k) && same && this.env.GOOGLE_CLIENT_ID ? await googleUser(form.get("id_token") || "", this.env.GOOGLE_CLIENT_ID, k) : "";
    if (!sub) return page("No se ha podido entrar", "<p>Vuelve al juego y prueba otra vez.</p>" + way, csp, 400);
    const now = Date.now();
    for (const [old, v] of await this.storage.list({ prefix: "goo:" })) if (v.until < now) await this.storage.delete(old);
    await this.storage.put("goo:" + k, { g: await sha256hex("google:" + sub), until: now + GOOGLE_WAIT });
    return page("¡Listo!", "<p>Ya puedes cerrar esta página y volver al juego.</p>" + way, { ...csp, "Set-Cookie": "g=; Path=/api/google; Max-Age=0; Secure; SameSite=None" });
  }

  /** Ties an address or Google account (`kind`, hash `mh`) to account `id`,
   *  or gives this device the account it already had. */
  async tie(kind, mh, id, secret, hash) {
    const link = (await this.storage.get(kind + ":" + mh)) || { id: "", paid: "" };
    if (link.id && link.id !== id) {
      const okey = "acc:" + link.id;
      const alt = await sha256hex(link.id + ":" + secret);
      const other = await this.storage.get(okey);
      if (other && other.data) {
        if (other.h !== alt) other.alt = [...(other.alt || []).filter((h) => h !== alt), alt].slice(-MAX_DEVICES);
        await this.storage.put(okey, other);
        return json({ ok: true, other: true, id: link.id, data: other.data, t: other.t });
      }
    }
    // The coins are for one account per address and one address per account;
    // asking again gives the same answer, and the game pays only once.
    const now = Date.now();
    const acc = (await this.storage.get("acc:" + id)) || { h: hash, data: "", t: now, created: now };
    const writes = {};
    if (acc[kind] && acc[kind] !== mh) {
      const old = await this.storage.get(kind + ":" + acc[kind]);
      if (old) writes[kind + ":" + acc[kind]] = { ...old, id: "" };
    }
    if (!link.paid && !acc.paid) { link.paid = id; acc.paid = true; }
    link.id = id;
    acc[kind] = mh;
    writes[kind + ":" + mh] = link;
    writes["acc:" + id] = acc;
    await this.storage.put(writes);
    return json({ ok: true, reward: link.paid === id });
  }
}
