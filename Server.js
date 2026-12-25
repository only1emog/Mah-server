const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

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

app.get('/', (req, res) => {
  res.json({
    name: 'WARFARE Multiplayer Server',
    status: 'online',
    version: '1.0.0',
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    playersOnline: io.engine.clientsCount,
    activeRooms: rooms.size
  });
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

function getRoom(roomId) {
  if (!rooms.has(roomId)) rooms.set(roomId, new Map());
  return rooms.get(roomId);
}

io.on('connection', (socket) => {
  let currentRoom = null;
  let lastShotAt = 0;

  socket.on('joinRoom', ({ roomId, playerName } = {}) => {
    roomId = String(roomId || 'global').slice(0, 32);
    const room = getRoom(roomId);

    if (room.size >= MAX_PLAYERS_PER_ROOM) {
      socket.emit('roomFull', { roomId });
      return;
    }

    currentRoom = roomId;
    socket.join(roomId);

    const player = {
      id: socket.id,
      name: String(playerName || 'Player').slice(0, 20),
      x: 0,
      y: 0,
      z: 0,
      rotation: 0,
      health: 100
    };

    room.set(socket.id, player);
    socket.emit('joinedRoom', {
      roomId,
      player,
      players: Array.from(room.values())
    });
    socket.to(roomId).emit('playerJoined', player);

    console.log(`[JOIN] ${player.name} joined ${roomId} (${room.size}/${MAX_PLAYERS_PER_ROOM})`);
  });

  socket.on('playerMove', (data) => {
    if (!currentRoom || !data) return;

    const player = rooms.get(currentRoom)?.get(socket.id);
    if (!player) return;

    player.x = Number(data.x) || 0;
    player.y = Number(data.y) || 0;
    player.z = Number(data.z) || 0;
    player.rotation = Number(data.rotation) || 0;

    socket.to(currentRoom).emit('playerMove', player);
  });

  socket.on('shoot', (data) => {
    if (!currentRoom) return;

    const now = Date.now();
    if (now - lastShotAt < 100) return;
    lastShotAt = now;

    socket.to(currentRoom).emit('shoot', {
      id: socket.id,
      ...data
    });
  });

  socket.on('disconnect', (reason) => {
    if (currentRoom) {
      const room = rooms.get(currentRoom);
      room?.delete(socket.id);

      if (room && room.size === 0) rooms.delete(currentRoom);
      socket.to(currentRoom).emit('playerLeft', socket.id);
    }

    console.log(`[LEAVE] ${socket.id} (${reason})`);
  });
});

server.listen(PORT, () => {
  console.log(`WARFARE Multiplayer Server running on port ${PORT}`);
});
