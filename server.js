'use strict';

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json({ limit: '64kb' }));

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS_PER_ROOM = 10;
const startedAt = Date.now();
const rooms = new Map();

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  pingInterval: 10000,
  pingTimeout: 20000
});

app.get('/', (_req, res) => res.json({
  name: 'WARFARE Multiplayer Server',
  status: 'online',
  version: '4.0.0',
  uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
  playersOnline: io.engine.clientsCount,
  activeRooms: rooms.size
}));

app.get('/health', (_req, res) => res.json({ status: 'ok' }));

const VALID_MODES = new Set(['DEATHMATCH', 'SURVIVAL COOP']);
const VALID_MAPS = new Set([
  'original', 'arena', 'city', 'jungle', 'desert', 'warehouse'
]);

const clamp = (v, lo, hi, fallback = lo) =>
  Number.isFinite(Number(v))
    ? Math.max(lo, Math.min(hi, Number(v)))
    : fallback;

const cleanName = v =>
  String(v || 'Player').trim().replace(/\s+/g, ' ').slice(0, 18) || 'Player';

const codeOf = v => String(v || '').trim().toUpperCase().slice(0, 8);
const roomByCode = c => rooms.get(codeOf(c));
const channel = r => `room:${r.code}`;
const playerOf = (r, id) => r && r.players.find(p => p.id === id);

const publicRoom = r => ({
  code: r.code,
  hostName: r.hostName,
  mode: r.mode,
  map: r.map,
  minutes: r.minutes,
  maxPlayers: r.maxPlayers,
  players: r.players.length,
  status: r.status
});

const snapshot = r => ({
  code: r.code,
  hostId: r.hostId,
  hostName: r.hostName,
  mode: r.mode,
  map: r.map,
  minutes: r.minutes,
  privacy: r.privacy,
  maxPlayers: r.maxPlayers,
  status: r.status,
  startedAt: r.startedAt || null,
  endsAt: r.endsAt || null,
  players: r.players.map(p => ({
    id: p.id,
    name: p.name,
    x: p.x,
    y: p.y,
    rotation: p.rotation,
    hp: p.hp,
    max: p.max,
    kills: p.kills,
    dead: p.dead,
    respawnAt: p.respawnAt || 0,
    op: p.op,
    wi: p.wi
  })),
  result: r.result || null
});

function emitRoom(r) {
  io.to(channel(r)).emit('roomUpdate', { room: snapshot(r) });
}

function emitActiveRooms() {
  const list = [...rooms.values()]
    .filter(r => r.privacy === 'PUBLIC' && r.status !== 'FINISHED')
    .map(publicRoom);

  io.emit('activeRooms', { rooms: list });
}

function makeCode() {
  let c;
  do {
    c = Math.random().toString(36).slice(2, 7).toUpperCase();
  } while (rooms.has(c));
  return c;
}

function fail(s, message) {
  s.emit('joinError', { message });
}

function clearRoom(r) {
  if (r.timer) clearTimeout(r.timer);
  rooms.delete(r.code);
  emitActiveRooms();
}

function finish(r) {
  if (!r || r.status !== 'IN_MATCH') return;

  r.status = 'FINISHED';
  if (r.timer) clearTimeout(r.timer);

  const scores = r.players.map(p => ({
    id: p.id,
    name: p.name,
    kills: p.kills || 0,
    hp: p.hp || 0
  })).sort((a, b) => b.kills - a.kills || b.hp - a.hp);

  r.result = {
    winnerId: scores[0]?.id || null,
    winnerName: scores[0]?.name || 'No winner',
    scores
  };

  emitRoom(r);
  emitActiveRooms();
}

function scheduleFinish(r) {
  if (r.timer) clearTimeout(r.timer);
  r.timer = setTimeout(
    () => finish(r),
    Math.max(0, r.endsAt - Date.now())
  );
}

function detach(s) {
  const code = s.data.roomCode;
  if (!code) return;

  s.data.roomCode = null;

  const r = roomByCode(code);
  if (!r) return;

  r.players = r.players.filter(p => p.id !== s.id);
  s.leave(channel(r));

  if (!r.players.length) {
    clearRoom(r);
    return;
  }

  if (r.hostId === s.id) {
    r.hostId = r.players[0].id;
    r.hostName = r.players[0].name;
  }

  emitRoom(r);

  io.to(channel(r)).emit('playerLeft', {
    id: s.id,
    hostId: r.hostId,
    hostName: r.hostName
  });

  emitActiveRooms();
}

function addPlayer(s, r, name) {
  if (r.status === 'FINISHED')
    return fail(s, 'That match has finished.');

  if (r.players.length >= r.maxPlayers)
    return fail(s, 'That room is full.');

  if (playerOf(r, s.id))
    return fail(s, 'You are already in this room.');

  const p = {
    id: s.id,
    name: cleanName(name),
    x: 300,
    y: Math.max(80, 700),
    rotation: 0,
    hp: 100,
    max: 100,
    kills: 0,
    dead: false,
    respawnAt: 0,
    op: 'EMO_G',
    wi: 0,
    lastStateAt: 0
  };

  r.players.push(p);
  s.join(channel(r));
  s.data.roomCode = r.code;

  s.emit('roomJoined', {
    room: snapshot(r),
    isHost: r.hostId === s.id
  });

  emitRoom(r);
  emitActiveRooms();

  if (r.status === 'IN_MATCH') {
    s.emit('matchStarted', {
      room: snapshot(r),
      lateJoin: true
    });

    for (const other of r.players) {
      if (other.id !== s.id) {
        s.emit('playerUpdate', { id: other.id, ...other });
      }
    }

    if (r.mode === 'SURVIVAL COOP') {
      s.emit('botsUpdate', {
        bots: r.bots || []
      });
    }
  }
}

io.on('connection', s => {
  s.data.roomCode = null;

  s.on('createRoom', d => {
    if (s.data.roomCode) detach(s);

    const mode = String(d?.mode || '');
    const map = String(d?.map || '');
    const minutes = Number(d?.minutes);
    const privacy = String(d?.privacy || 'PUBLIC').toUpperCase();

    if (!VALID_MODES.has(mode))
      return fail(s, 'Choose a valid game mode.');

    if (!VALID_MAPS.has(map))
      return fail(s, 'Choose a valid map.');

    if (!Number.isInteger(minutes) || minutes < 3 || minutes > 20)
      return fail(s, 'Match time must be 3–20 minutes.');

    if (!['PUBLIC', 'PRIVATE'].includes(privacy))
      return fail(s, 'Choose PUBLIC or PRIVATE.');

    const requested = Number(d?.maxPlayers);

    const maxPlayers = mode === 'DEATHMATCH'
      ? (Number.isInteger(requested) && requested >= 2 && requested <= 5
          ? requested : 5)
      : 10;

    const name = cleanName(d?.hostName);

    const r = {
      code: makeCode(),
      hostId: s.id,
      hostName: name,
      mode,
      map,
      minutes,
      privacy,
      maxPlayers,
      status: 'WAITING',
      players: [{
        id: s.id,
        name,
        x: 300,
        y: 700,
        rotation: 0,
        hp: 100,
        max: 100,
        kills: 0,
        dead: false,
        respawnAt: 0,
        op: 'EMO_G',
        wi: 0,
        lastStateAt: 0
      }],
      startedAt: 0,
      endsAt: 0,
      timer: null,
      result: null,
      bots: [],
      botBullets: []
    };

    rooms.set(r.code, r);
    s.join(channel(r));
    s.data.roomCode = r.code;

    s.emit('roomCreated', {
      room: snapshot(r),
      isHost: true
    });

    emitRoom(r);
    emitActiveRooms();
  });

  s.on('joinRoom', d => {
    if (s.data.roomCode) detach(s);

    const r = roomByCode(d?.code || d?.roomId);

    if (!r) return fail(s, 'Room not found.');

    addPlayer(s, r, d?.playerName);
  });

  s.on('joinByHost', d => {
    if (s.data.roomCode) detach(s);

    const n = String(d?.hostName || '')
      .trim()
      .toLocaleLowerCase();

    const matches = [...rooms.values()].filter(r =>
      r.hostName.toLocaleLowerCase() === n &&
      r.status !== 'FINISHED' &&
      r.players.length < r.maxPlayers
    );

    s.emit('hostMatches', {
      matches: matches.map(publicRoom)
    });

    if (!matches.length)
      return fail(s, 'No available room found for that host name.');

    addPlayer(s, matches[0], d?.playerName);
  });

  s.on('getRooms', () => {
    s.emit('activeRooms', {
      rooms: [...rooms.values()]
        .filter(r =>
          r.privacy === 'PUBLIC' &&
          r.status !== 'FINISHED'
        )
        .map(publicRoom)
    });
  });

  s.on('startMatch', d => {
    const r = roomByCode(d?.code || s.data.roomCode);

    if (!r) return fail(s, 'Room no longer exists.');

    if (r.hostId !== s.id)
      return fail(s, 'Only the host can start or finish the match.');

    if (d?.finish) {
      finish(r);
      return;
    }

    if (r.status !== 'WAITING')
      return fail(s, 'Match already started.');

    if (r.players.length < 2)
      return fail(s, 'At least 2 players are required.');

    r.status = 'IN_MATCH';
    r.startedAt = Date.now();
    r.endsAt = r.startedAt + r.minutes * 60000;

    r.players.forEach(p => {
      p.hp = 100;
      p.max = 100;
      p.dead = false;
      p.respawnAt = 0;
      p.kills = 0;
      p.x = 300 + Math.random() * 160;
      p.y = 700;
    });

    scheduleFinish(r);
    emitRoom(r);

    io.to(channel(r)).emit('matchStarted', {
      room: snapshot(r)
    });

    emitActiveRooms();
  });

  s.on('leaveRoom', () => detach(s));

  s.on('playerUpdate', d => {
    const r = roomByCode(s.data.roomCode);
    const p = playerOf(r, s.id);

    if (!r || r.status !== 'IN_MATCH' || !p || !d || p.dead)
      return;

    const now = Date.now();
    if (now - p.lastStateAt < 35) return;

    p.lastStateAt = now;
    p.x = clamp(d.x, 0, 10000, p.x);
    p.y = clamp(d.y, 0, 3000, p.y);
    p.rotation = clamp(d.rotation, -1000, 1000, p.rotation);
    p.op = String(d.op || p.op).slice(0, 20);
    p.wi = clamp(d.wi, 0, 20, p.wi);

    io.to(channel(r)).except(s.id).emit('playerUpdate', {
      id: s.id,
      x: p.x,
      y: p.y,
      rotation: p.rotation,
      hp: p.hp,
      max: p.max,
      kills: p.kills,
      dead: p.dead,
      name: p.name,
      op: p.op,
      wi: p.wi
    });
  });

  s.on('shoot', d => {
    const r = roomByCode(s.data.roomCode);

    if (!r || r.status !== 'IN_MATCH' || !d)
      return;

    const p = playerOf(r, s.id);
    if (!p || p.dead) return;

    const isBot = !!d.bot;

    if (isBot && (r.mode !== 'SURVIVAL COOP' || r.hostId !== s.id))
      return;

    const now = Date.now();
    if (now - (s.data.lastShotAt || 0) < 55) return;

    s.data.lastShotAt = now;

    io.to(channel(r)).except(s.id).emit('shoot', {
      id: s.id,
      x: clamp(d.x, 0, 10000, 0),
      y: clamp(d.y, 0, 3000, 0),
      vx: clamp(d.vx, -3000, 3000, 0),
      vy: clamp(d.vy, -3000, 3000, 0),
      weapon: clamp(d.weapon, 0, 20, 0),
      d: clamp(d.d, 0, 100, 18),
      bot: isBot
    });
  });

  s.on('damage', d => {
    const r = roomByCode(s.data.roomCode);

    if (!r || r.status !== 'IN_MATCH' || !d)
      return;

    const amount = clamp(d.amount, 0, 100, 0);
    if (!amount) return;

    const targetKey = String(d.targetId || '');

    if (targetKey.startsWith('BOT:')) {
      if (r.mode !== 'SURVIVAL COOP' || s.id === r.hostId)
        return;

      const botId = clamp(targetKey.slice(4), 0, 29, -1);
      if (!Number.isInteger(botId) || botId < 0) return;

      io.to(r.hostId).emit('damage', {
        botId,
        amount,
        sourceId: s.id
      });

      return;
    }

    const target = playerOf(r, d.targetId);
    if (!target || target.dead) return;

    let source = null;
    const sourceKey = String(d.sourceId || s.id);

    if (sourceKey === 'BOT') {
      if (r.mode !== 'SURVIVAL COOP' || target.id !== s.id)
        return;
    } else {
      source = playerOf(r, sourceKey);

      if (!source || source.dead || target.id === source.id)
        return;

      if (s.id !== source.id && s.id !== target.id)
        return;
    }

    target.hp = Math.max(0, target.hp - amount);

    if (target.hp <= 0) {
      target.dead = true;
      target.respawnAt = Date.now() + 5000;

      if (source) source.kills++;

      io.to(channel(r)).emit('playerDied', {
        id: target.id,
        killerId: source?.id || 'BOT',
        killerName: source?.name || 'BOT',
        kills: source?.kills || 0,
        respawnAt: target.respawnAt
      });
    }

    io.to(channel(r)).emit('damage', {
      id: s.id,
      targetId: target.id,
      hp: target.hp,
      amount,
      killerName: source?.name || 'BOT'
    });

    emitRoom(r);
  });

  s.on('playerDied', () => {
    // Death is server-authoritative; clients cannot declare arbitrary deaths.
  });

  s.on('respawn', d => {
    const r = roomByCode(s.data.roomCode);
    const p = playerOf(r, s.id);

    if (!r || r.status !== 'IN_MATCH' || !p || !p.dead)
      return;

    if (Date.now() < p.respawnAt) return;

    p.dead = false;
    p.hp = clamp(d?.hp, 1, p.max, Math.round(p.max * 0.7));
    p.x = clamp(d?.x, 0, 10000, 300);
    p.y = clamp(d?.y, 0, 3000, 700);
    p.respawnAt = 0;

    io.to(channel(r)).emit('respawn', {
      id: s.id,
      x: p.x,
      y: p.y,
      hp: p.hp
    });

    emitRoom(r);
  });

  s.on('botsUpdate', d => {
    const r = roomByCode(s.data.roomCode);

    if (
      !r ||
      r.status !== 'IN_MATCH' ||
      r.mode !== 'SURVIVAL COOP' ||
      r.hostId !== s.id ||
      !Array.isArray(d?.bots)
    ) return;

    r.bots = d.bots.slice(0, 30).map(b => ({
      x: clamp(b.x, 0, 10000, 0),
      y: clamp(b.y, 0, 3000, 0),
      hp: clamp(b.hp, 0, 10000, 0),
      max: clamp(b.max, 1, 10000, 100),
      aim: clamp(b.aim, -20, 20, 0),
      face: clamp(b.face, -1, 1, 1),
      op: String(b.op || 'EMO_G').slice(0, 20),
      wi: clamp(b.wi, 0, 20, 0),
      dead: !!b.dead
    }));

    if (Array.isArray(d.bullets)) {
      r.botBullets = d.bullets.slice(0, 80).map(b => ({
        x: clamp(b.x, 0, 10000, 0),
        y: clamp(b.y, 0, 3000, 0),
        vx: clamp(b.vx, -3000, 3000, 0),
        vy: clamp(b.vy, -3000, 3000, 0),
        d: clamp(b.d, 0, 100, 10),
        l: clamp(b.l, 0, 3, 1)
      }));
    }

    s.to(channel(r)).emit('botsUpdate', {
      bots: r.bots,
      bullets: r.botBullets
    });
  });

  s.on('disconnect', () => detach(s));
});

setInterval(() => {
  for (const r of rooms.values()) {
    if (r.status === 'IN_MATCH' && Date.now() >= r.endsAt) {
      finish(r);
    }
  }
}, 1000);

server.listen(PORT, () => {
  console.log(`WARFARE Multiplayer Server running on port ${PORT}`);
});
