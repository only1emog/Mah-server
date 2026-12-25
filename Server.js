const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());
app.get('/', (req, res) => res.send('DEATH STRYKE server dey run'));

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

io.on('connection', socket => {
  console.log('Player join:', socket.id);
  socket.on('joinRoom', room => {
    socket.join(room);
    socket.to(room).emit('playerJoined', socket.id);
  });
  socket.on('playerMove', data => {
    socket.to(data.room).emit('playerMove', { id: socket.id, ...data });
  });
  socket.on('shoot', data => {
    socket.to(data.room).emit('shoot', { id: socket.id, ...data });
  });
  socket.on('disconnect', () => io.emit('playerLeft', socket.id));
});

server.listen(process.env.PORT || 3000, () => console.log('Server running'));
