'use strict';
/*
  WARFARE Multiplayer Server  v5.0.0
  Same event names as v4.0.0 (createRoom, joinRoom, joinByHost, getRooms, activeRooms, roomCreated,
  roomJoined, roomUpdate, joinError, hostMatches, startMatch, matchStarted, leaveRoom, playerUpdate,
  shoot, damage, playerDied, respawn, botsUpdate, playerLeft).
  NEW: hello, pingT, leaveBrowser, resetRoom, botKill, killFeed, loot, matchEnded, correct.
  Works the same online (Render) and on a LAN: run "node server.js" on any PC and type  ip:3000  in the game.
*/
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json({ limit: '64kb' }));

const PORT = process.env.PORT || 3000;
const VERSION = '5.0.0';
const RESPAWN_MS = 7000;              // redeploy countdown after a death
const startedAt = Date.now();
const rooms = new Map();

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  pingInterval: 10000,
  pingTimeout: 25000,
  perMessageDeflate: false            // lower latency for small, frequent packets
});

app.get('/', (_req, res) => res.json({
  name: 'WARFARE Multiplayer Server',
  status: 'online',
  version: VERSION,
  uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
  playersOnline: io.engine.clientsCount,
  activeRooms: rooms.size
}));
app.get('/health', (_req, res) => res.json({ status: 'ok', now: Date.now() }));

const VALID_MODES = new Set(['DEATHMATCH', 'SURVIVAL COOP']);
const VALID_MAPS = new Set(['original', 'arena', 'city', 'jungle', 'desert', 'warehouse']);

const num = (v, lo, hi, fb) => Number.isFinite(Number(v)) ? Math.max(lo, Math.min(hi, Number(v))) : fb;
const str = (v, n, fb) => (String(v == null ? fb : v).trim().slice(0, n)) || fb;
const cleanName = v => String(v || 'Player').replace(/[^\p{L}\p{N} _\-.]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 18) || 'Player';
const codeOf = v => String(v || '').trim().toUpperCase().slice(0, 8);
const roomByCode = c => rooms.get(codeOf(c));
const channel = r => `room:${r.code}`;
const playerOf = (r, id) => r && r.players.find(p => p.id === id);

const publicRoom = r => ({
  code: r.code, hostName: r.hostName, mode: r.mode, map: r.map, minutes: r.minutes,
  maxPlayers: r.maxPlayers, players: r.players.length, status: r.status
});

const pubPlayer = p => ({
  id: p.id, name: p.name, x: p.x, y: p.y, rotation: p.rotation, hp: p.hp, max: p.max,
  kills: p.kills, deaths: p.deaths, dead: p.dead, respawnAt: p.respawnAt || 0,
  op: p.op, wi: p.wi, ws: p.ws, cs: p.cs, fc: p.fc, vx: p.vx, vy: p.vy, sa: p.sa, jet: p.jet, gr: p.gr
});

const snapshot = r => ({
  code: r.code, hostId: r.hostId, hostName: r.hostName, mode: r.mode, map: r.map, minutes: r.minutes,
  privacy: r.privacy, maxPlayers: r.maxPlayers, status: r.status,
  startedAt: r.startedAt || null, endsAt: r.endsAt || null, serverNow: Date.now(),
  botsKilled: r.botsKilled || 0,
  players: r.players.map(pubPlayer),
  result: r.result || null
});

const newPlayer = (id, name, d) => ({
  id, name: cleanName(name), x: 300, y: 700, rotation: 0, hp: 100, max: 100, kills: 0, deaths: 0,
  dead: false, respawnAt: 0, op: str(d && d.op, 20, 'EMO_G'), wi: num(d && d.wi, 0, 20, 0),
  ws: str(d && d.ws, 40, ''), cs: str(d && d.cs, 40, ''), fc: 1, vx: 0, vy: 0, sa: 0, jet: 0, gr: 1,
  lastStateAt: 0, lastAt: Date.now(), streak: 0, lastDmgAt: 0, dmgBudget: 0
});

function emitRoom(r) { io.to(channel(r)).emit('roomUpdate', { room: snapshot(r) }); }

function emitActiveRooms() {            // only sockets that opened the rooms browser get this
  const list = [...rooms.values()].filter(r => r.privacy === 'PUBLIC' && r.status !== 'FINISHED').map(publicRoom);
  io.to('browser').emit('activeRooms', { rooms: list });
}

function makeCode() {
  let c;
  do { c = Math.random().toString(36).slice(2, 7).toUpperCase(); } while (rooms.has(c));
  return c;
}

const fail = (s, message) => s.emit('joinError', { message });

function clearRoom(r) {
  if (r.timer) clearTimeout(r.timer);
  rooms.delete(r.code);
  emitActiveRooms();
}

function finish(r) {
  if (!r || r.status !== 'IN_MATCH') return;
  r.status = 'FINISHED';
  r.finishedAt = Date.now();
  if (r.timer) clearTimeout(r.timer);
  const scores = r.players.map(p => ({ id: p.id, name: p.name, kills: p.kills || 0, deaths: p.deaths || 0, hp: p.hp || 0 }))
    .sort((a, b) => b.kills - a.kills || a.deaths - b.deaths || b.hp - a.hp);
  const coop = r.mode === 'SURVIVAL COOP';
  r.result = {
    coop,
    winnerId: coop ? null : (scores[0] && scores[0].id) || null,
    winnerName: coop ? 'TEAM' : (scores[0] && scores[0].name) || 'No winner',
    botsKilled: r.botsKilled || 0,
    totalKills: scores.reduce((a, b) => a + b.kills, 0),
    scores
  };
  emitRoom(r);
  io.to(channel(r)).emit('matchEnded', { room: snapshot(r) });
  emitActiveRooms();
}

function scheduleFinish(r) {
  if (r.timer) clearTimeout(r.timer);
  r.timer = setTimeout(() => finish(r), Math.max(0, r.endsAt - Date.now()));
}

function detach(s) {
  const code = s.data.roomCode;
  if (!code) return;
  s.data.roomCode = null;
  const r = roomByCode(code);
  if (!r) return;
  const gone = playerOf(r, s.id);
  r.players = r.players.filter(p => p.id !== s.id);
  s.leave(channel(r));
  if (!r.players.length) { clearRoom(r); return; }
  if (r.hostId === s.id) { r.hostId = r.players[0].id; r.hostName = r.players[0].name; }
  emitRoom(r);
  io.to(channel(r)).emit('playerLeft', { id: s.id, name: gone ? gone.name : '', hostId: r.hostId, hostName: r.hostName });
  emitActiveRooms();
}

function addPlayer(s, r, name, d) {
  if (r.status === 'FINISHED') return fail(s, 'That match has finished.');
  if (r.players.length >= r.maxPlayers) return fail(s, 'That room is full.');
  if (playerOf(r, s.id)) return fail(s, 'You are already in this room.');
  const p = newPlayer(s.id, name, d);
  r.players.push(p);
  s.join(channel(r));
  s.data.roomCode = r.code;
  s.emit('roomJoined', { room: snapshot(r), isHost: r.hostId === s.id, you: s.id });
  emitRoom(r);
  emitActiveRooms();
  if (r.status === 'IN_MATCH') {                         // late join
    s.emit('matchStarted', { room: snapshot(r), lateJoin: true, serverNow: Date.now() });
    for (const o of r.players) if (o.id !== s.id) s.emit('playerUpdate', pubPlayer(o));
    if (r.mode === 'SURVIVAL COOP') s.emit('botsUpdate', { bots: r.bots || [], bullets: r.botBullets || [] });
  }
}

io.on('connection', s => {
  s.data.roomCode = null;
  s.emit('hello', { now: Date.now(), version: VERSION });

  s.on('pingT', (_t, cb) => { if (typeof cb === 'function') cb(Date.now()); });

  s.on('createRoom', d => {
    if (s.data.roomCode) detach(s);
    const mode = String((d && d.mode) || '');
    const map = String((d && d.map) || '');
    const minutes = Number(d && d.minutes);
    const privacy = String((d && d.privacy) || 'PUBLIC').toUpperCase();
    if (!VALID_MODES.has(mode)) return fail(s, 'Choose a valid game mode.');
    if (!VALID_MAPS.has(map)) return fail(s, 'Choose a valid map.');
    if (!Number.isInteger(minutes) || minutes < 3 || minutes > 20) return fail(s, 'Match time must be 3-20 minutes.');
    if (!['PUBLIC', 'PRIVATE'].includes(privacy)) return fail(s, 'Choose PUBLIC or PRIVATE.');
    const req = Number(d && d.maxPlayers);
    const maxPlayers = mode === 'DEATHMATCH'
      ? (Number.isInteger(req) && req >= 2 && req <= 5 ? req : 5)
      : (Number.isInteger(req) && req >= 2 && req <= 10 ? req : 10);
    const name = cleanName(d && (d.hostName || d.playerName));
    const r = {
      code: makeCode(), hostId: s.id, hostName: name, mode, map, minutes, privacy, maxPlayers,
      status: 'WAITING', players: [newPlayer(s.id, name, d)], startedAt: 0, endsAt: 0, timer: null,
      result: null, bots: [], botBullets: [], botsKilled: 0, createdAt: Date.now()
    };
    rooms.set(r.code, r);
    s.join(channel(r));
    s.data.roomCode = r.code;
    s.emit('roomCreated', { room: snapshot(r), isHost: true, you: s.id });
    emitRoom(r);
    emitActiveRooms();
  });

  s.on('joinRoom', d => {
    if (s.data.roomCode) detach(s);
    const r = roomByCode(d && (d.code || d.roomId));
    if (!r) return fail(s, 'Room not found.');
    addPlayer(s, r, d && d.playerName, d);
  });

  s.on('joinByHost', d => {
    if (s.data.roomCode) detach(s);
    const n = String((d && d.hostName) || '').trim().toLocaleLowerCase();
    if (!n) return fail(s, 'Type the host name.');
    const matches = [...rooms.values()].filter(r =>
      r.hostName.toLocaleLowerCase() === n && r.status !== 'FINISHED' && r.players.length < r.maxPlayers);
    if (!matches.length) return fail(s, 'No available room found for that host name.');
    if (matches.length > 1) return s.emit('hostMatches', { matches: matches.map(publicRoom) });   // player picks one
    addPlayer(s, matches[0], d && d.playerName, d);
  });

  s.on('getRooms', () => {
    s.join('browser');
    s.emit('activeRooms', {
      rooms: [...rooms.values()].filter(r => r.privacy === 'PUBLIC' && r.status !== 'FINISHED').map(publicRoom)
    });
  });
  s.on('leaveBrowser', () => s.leave('browser'));

  s.on('startMatch', d => {
    const r = roomByCode((d && d.code) || s.data.roomCode);
    if (!r) return fail(s, 'Room no longer exists.');
    if (r.hostId !== s.id) return fail(s, 'Only the host can start or finish the match.');
    if (d && d.finish) { finish(r); return; }
    if (r.status !== 'WAITING') return fail(s, 'Match already started.');
    const need = r.mode === 'DEATHMATCH' ? 2 : 1;
    if (r.players.length < need) return fail(s, 'At least 2 players are required.');
    r.status = 'IN_MATCH';
    r.startedAt = Date.now();
    r.endsAt = r.startedAt + r.minutes * 60000;
    r.botsKilled = 0; r.bots = []; r.botBullets = []; r.result = null;
    r.players.forEach((p, i) => {
      p.hp = p.max = 100; p.dead = false; p.respawnAt = 0; p.kills = 0; p.deaths = 0; p.streak = 0;
      p.x = 300 + i * 120; p.y = 700;
    });
    scheduleFinish(r);
    emitRoom(r);
    io.to(channel(r)).emit('matchStarted', { room: snapshot(r), serverNow: Date.now() });
    emitActiveRooms();
  });

  s.on('resetRoom', () => {                                   // host: back to the waiting lobby
    const r = roomByCode(s.data.roomCode);
    if (!r || r.hostId !== s.id || r.status === 'IN_MATCH') return;
    if (r.timer) clearTimeout(r.timer);
    r.status = 'WAITING'; r.result = null; r.bots = []; r.botBullets = []; r.botsKilled = 0; r.startedAt = r.endsAt = 0;
    r.players.forEach(p => { p.hp = p.max = 100; p.dead = false; p.respawnAt = 0; p.kills = 0; p.deaths = 0; p.streak = 0; });
    emitRoom(r);
    emitActiveRooms();
  });

  s.on('leaveRoom', () => detach(s));

  s.on('playerUpdate', d => {
    const r = roomByCode(s.data.roomCode);
    const p = playerOf(r, s.id);
    if (!r || r.status !== 'IN_MATCH' || !p || !d || p.dead) return;
    const now = Date.now();
    if (now - p.lastStateAt < 30) return;                      // max ~33 packets per second per player
    p.lastStateAt = now;
    const nx = num(d.x, 0, 10000, p.x), ny = num(d.y, -400, 3000, p.y);
    const dt = Math.max(.02, Math.min(1, (now - p.lastAt) / 1000));
    p.lastAt = now;
    if (Math.hypot(nx - p.x, ny - p.y) > 3200 * dt + 160) {    // anti-teleport: send the player back
      s.emit('correct', { x: p.x, y: p.y });
      return;
    }
    p.x = nx; p.y = ny;
    p.rotation = num(d.rotation, -20, 20, p.rotation);
    p.op = str(d.op, 20, p.op); p.wi = num(d.wi, 0, 20, p.wi);
    p.ws = str(d.ws, 40, ''); p.cs = str(d.cs, 40, '');
    p.fc = d.fc < 0 ? -1 : 1; p.vx = num(d.vx, -1200, 1200, 0); p.vy = num(d.vy, -1500, 1500, 0);
    p.sa = num(d.sa, 0, 30, 0); p.jet = d.jet ? 1 : 0; p.gr = d.gr ? 1 : 0;
    s.to(channel(r)).emit('playerUpdate', pubPlayer(p));
  });

  s.on('shoot', d => {
    const r = roomByCode(s.data.roomCode);
    if (!r || r.status !== 'IN_MATCH' || !d) return;
    const p = playerOf(r, s.id);
    if (!p || p.dead) return;
    const isBot = !!d.bot;
    if (isBot && (r.mode !== 'SURVIVAL COOP' || r.hostId !== s.id)) return;
    const now = Date.now();
    if (now - (s.data.lastShotAt || 0) < 40) return;
    s.data.lastShotAt = now;
    s.to(channel(r)).emit('shoot', {
      id: s.id, x: num(d.x, 0, 10000, 0), y: num(d.y, -400, 3000, 0), vx: num(d.vx, -3000, 3000, 0), vy: num(d.vy, -3000, 3000, 0),
      weapon: num(d.weapon, 0, 20, 0), d: num(d.d, 0, 150, 18), bot: isBot, rk: d.rk ? 1 : 0, c: str(d.c, 9, '')
    });
  });

  s.on('damage', d => {
    const r = roomByCode(s.data.roomCode);
    if (!r || r.status !== 'IN_MATCH' || !d) return;
    const amount = num(d.amount, 0, 150, 0);
    if (!amount) return;
    const me = playerOf(r, s.id);
    if (!me) return;
    const now = Date.now();
    if (now - me.lastDmgAt > 1000) { me.lastDmgAt = now; me.dmgBudget = 0; }     // simple anti-cheat: damage per second
    me.dmgBudget += amount;
    if (me.dmgBudget > 900) return;
    const weapon = num(d.weapon, 0, 20, me.wi), ws = str(d.ws, 40, me.ws);
    const targetKey = String(d.targetId || '');

    if (targetKey.startsWith('BOT:')) {                        // a player shot a bot -> the host owns the bots
      if (r.mode !== 'SURVIVAL COOP' || s.id === r.hostId) return;
      const botId = num(targetKey.slice(4), 0, 29, -1);
      if (botId < 0) return;
      io.to(r.hostId).emit('damage', { botId: Math.floor(botId), amount, sourceId: s.id, weapon, ws });
      return;
    }
    const target = playerOf(r, targetKey);
    if (!target || target.dead) return;
    let source = null;
    const sourceKey = String(d.sourceId || s.id);
    if (sourceKey === 'BOT') {
      if (r.mode !== 'SURVIVAL COOP' || target.id !== s.id) return;
    } else {
      if (r.mode !== 'DEATHMATCH') return;                      // no friendly fire in co-op
      source = playerOf(r, sourceKey);
      if (!source || source.dead || target.id === source.id || s.id !== source.id) return;   // the shooter reports hits
    }
    target.hp = Math.max(0, target.hp - amount);
    io.to(channel(r)).emit('damage', {
      id: s.id, targetId: target.id, sourceId: source ? source.id : 'BOT', hp: target.hp, amount, killerName: source ? source.name : 'BOT'
    });
    if (target.hp <= 0) {
      target.dead = true;
      target.deaths++;
      target.streak = 0;
      target.respawnAt = Date.now() + RESPAWN_MS;
      const lootWi = target.wi, lootWs = target.ws, lootCs = target.cs;
      if (source) { source.kills++; source.streak++; }
      io.to(channel(r)).emit('playerDied', {
        id: target.id, name: target.name, killerId: source ? source.id : 'BOT', killerName: source ? source.name : 'BOT',
        kills: source ? source.kills : 0, respawnAt: target.respawnAt, respawnMs: RESPAWN_MS, weapon, ws, serverNow: Date.now()
      });
      io.to(channel(r)).emit('killFeed', {
        killerId: source ? source.id : 'BOT', killerName: source ? source.name : 'BOT',
        victimId: target.id, victimName: target.name, weapon, ws, op: target.op, streak: source ? source.streak : 0, t: Date.now()
      });
      if (source) {                                             // the killer loots the victim's gun AND skin for this life
        source.wi = lootWi; source.ws = lootWs;
        io.to(source.id).emit('loot', { fromId: target.id, fromName: target.name, wi: lootWi, ws: lootWs, cs: lootCs });
      }
    }
    emitRoom(r);
  });

  s.on('botKill', d => {                                        // host reports a bot kill (co-op): scores + kill feed
    const r = roomByCode(s.data.roomCode);
    if (!r || r.status !== 'IN_MATCH' || r.mode !== 'SURVIVAL COOP' || r.hostId !== s.id) return;
    const killer = playerOf(r, String((d && d.killerId) || ''));
    r.botsKilled++;
    if (killer) killer.kills++;
    io.to(channel(r)).emit('killFeed', {
      killerId: killer ? killer.id : 'BOT', killerName: killer ? killer.name : 'BOT', victimId: 'BOT', victimName: 'BOT',
      weapon: num(d && d.weapon, 0, 20, 0), ws: str(d && d.ws, 40, ''), bot: true, kind: str(d && d.kind, 12, ''), t: Date.now()
    });
    emitRoom(r);
  });

  s.on('playerDied', () => { /* deaths are server-authoritative; clients cannot declare their own death */ });

  s.on('respawn', d => {
    const r = roomByCode(s.data.roomCode);
    const p = playerOf(r, s.id);
    if (!r || r.status !== 'IN_MATCH' || !p || !p.dead) return;
    if (Date.now() < p.respawnAt - 250) return;                 // must wait the full countdown (small clock tolerance)
    p.dead = false;
    p.hp = p.max;                                               // full health on redeploy
    p.x = num(d && d.x, 0, 10000, 300);
    p.y = num(d && d.y, -400, 3000, 700);
    p.respawnAt = 0; p.lastAt = Date.now();
    io.to(channel(r)).emit('respawn', { id: s.id, x: p.x, y: p.y, hp: p.hp, max: p.max });
    emitRoom(r);
  });

  s.on('botsUpdate', d => {
    const r = roomByCode(s.data.roomCode);
    if (!r || r.status !== 'IN_MATCH' || r.mode !== 'SURVIVAL COOP' || r.hostId !== s.id || !d || !Array.isArray(d.bots)) return;
    r.bots = d.bots.slice(0, 30).map(b => ({
      x: num(b.x, 0, 10000, 0), y: num(b.y, -400, 3000, 0), hp: num(b.hp, 0, 20000, 0), max: num(b.max, 1, 20000, 100),
      aim: num(b.aim, -20, 20, 0), face: b.face < 0 ? -1 : 1, op: str(b.op, 20, 'EMO_G'), wi: num(b.wi, 0, 20, 0),
      kd: str(b.kd, 2, 'G'), vr: num(b.vr, 0, 9, 0), sz: num(b.sz, 0, 3, 0), bi: num(b.bi, 0, 40, 0), vx: num(b.vx, -1200, 1200, 0),
      g: b.g ? 1 : 0, dead: !!b.dead
    }));
    if (Array.isArray(d.bullets)) {
      r.botBullets = d.bullets.slice(0, 80).map(b => ({
        x: num(b.x, 0, 10000, 0), y: num(b.y, -400, 3000, 0), vx: num(b.vx, -3000, 3000, 0), vy: num(b.vy, -3000, 3000, 0),
        d: num(b.d, 0, 150, 10), l: num(b.l, 0, 3, 1)
      }));
    }
    s.to(channel(r)).emit('botsUpdate', { bots: r.bots, bullets: r.botBullets });
  });

  s.on('disconnect', () => detach(s));
});

setInterval(() => {                                             // safety net + cleanup
  const now = Date.now();
  for (const r of [...rooms.values()]) {
    if (r.status === 'IN_MATCH' && now >= r.endsAt) finish(r);
    if (r.status === 'FINISHED' && now - (r.finishedAt || now) > 15 * 60000) clearRoom(r);
  }
}, 1000);

server.listen(PORT, () => console.log(`WARFARE Multiplayer Server v${VERSION} running on port ${PORT}`));
