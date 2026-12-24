'use strict';
/*
 * Table Rooms relay server.
 *
 * A room is a handful of phones and one host. The host's phone runs the game
 * rules; this server only carries messages: the host's state to the others,
 * the others' moves back to the host, plus text chat and voice frames.
 * No game logic lives here, so nothing about a game has to be redeployed.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const MAX_PLAYERS = 4;
const MAX_TEXT = 4096;
const MAX_BINARY = 16384;

const rooms = new Map();
let nextId = 1;

/* ---------------------------------------------------------------- accounts */
/* One account per player: a name and a password, kept as a salted scrypt hash.
   The account hands the app a token it can use again on the next launch. */

const ACCOUNTS_FILE = process.env.ACCOUNTS_FILE || path.join(__dirname, 'accounts.json');
let accounts = {};

function loadAccounts() {
  try {
    accounts = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
  } catch (e) {
    accounts = {};
  }
}

function saveAccounts() {
  try {
    fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(accounts));
  } catch (e) {
    /* a host with no disk still works, accounts just live in memory */
  }
}

function keyOf(name) {
  return String(name || '').trim().toLowerCase();
}

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 32).toString('hex');
}

function newToken() {
  return crypto.randomBytes(24).toString('hex');
}

function register(name, password) {
  const clean = String(name || '').trim().slice(0, 20);
  if (clean.length < 2) return { error: 'الاسم قصير' };
  if (String(password || '').length < 4) return { error: 'الباسورد لازم 4 حروف على الأقل' };
  const key = keyOf(clean);
  if (accounts[key]) return { error: 'الاسم ده مستخدم، جرب اسم تاني' };
  const salt = crypto.randomBytes(16).toString('hex');
  const token = newToken();
  accounts[key] = { name: clean, salt, hash: hashPassword(password, salt), token };
  saveAccounts();
  return { name: clean, token };
}

function login(name, password) {
  const account = accounts[keyOf(name)];
  if (!account) return { error: 'مفيش حساب بالاسم ده' };
  if (hashPassword(password, account.salt) !== account.hash) return { error: 'الباسورد غلط' };
  account.token = newToken();
  saveAccounts();
  return { name: account.name, token: account.token };
}

function accountByToken(token) {
  if (!token) return null;
  for (const key of Object.keys(accounts)) {
    if (accounts[key].token === token) return accounts[key];
  }
  return null;
}

loadAccounts();

function newCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 100; attempt++) {
    let code = '';
    for (let i = 0; i < 5; i++) code += alphabet[Math.floor(Math.random() * alphabet.length)];
    if (!rooms.has(code)) return code;
  }
  return null;
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(obj)); } catch (e) { /* gone */ }
  }
}

function broadcast(room, obj, except) {
  const data = JSON.stringify(obj);
  for (const player of room.players) {
    if (player === except) continue;
    if (player.ws.readyState !== 1) continue;
    try { player.ws.send(data); } catch (e) { /* gone */ }
  }
}

function roster(room) {
  return room.players.map((player, seat) => ({
    seat,
    name: player.name,
    host: player.id === room.hostId,
    mic: !!player.mic
  }));
}

function broadcastRoster(room) {
  broadcast(room, { t: 'players', room: room.code, game: room.game, started: room.started, players: roster(room) });
}

function findRoomOf(ws) {
  return ws.roomCode ? rooms.get(ws.roomCode) : null;
}

function leave(ws) {
  const room = findRoomOf(ws);
  if (!room) return;
  const index = room.players.findIndex((p) => p.ws === ws);
  if (index < 0) return;
  const [gone] = room.players.splice(index, 1);
  ws.roomCode = null;
  broadcast(room, { t: 'left', seat: index, name: gone.name });
  if (room.players.length === 0) {
    rooms.delete(room.code);
    return;
  }
  if (room.hostId === gone.id) {
    room.hostId = room.players[0].id;
    broadcast(room, { t: 'host', name: room.players[0].name });
  }
  broadcastRoster(room);
}

function cleanName(name) {
  const text = String(name || '').replace(/[\r\n\t]/g, ' ').trim();
  return text.slice(0, 24) || 'لاعب';
}

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return;
  }
  // The app's update check: the newest version and where to download it.
  if (url === '/version.json') {
    try {
      const body = fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(body);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('no version');
    }
    return;
  }
  // The newest app file itself.
  if (url === '/app.apk') {
    try {
      const stat = fs.statSync(path.join(__dirname, 'app.apk'));
      res.writeHead(200, {
        'Content-Type': 'application/vnd.android.package-archive',
        'Content-Length': stat.size,
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(path.join(__dirname, 'app.apk')).pipe(res);
    } catch (e) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('no apk');
    }
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Table Rooms server');
});

const wss = new WebSocketServer({ server, maxPayload: MAX_BINARY });

wss.on('connection', (ws) => {
  ws.id = 'p' + nextId++;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      const room = findRoomOf(ws);
      if (!room || !room.started) return;
      if (data.length > MAX_BINARY) return;
      for (const player of room.players) {
        if (player.ws === ws) continue;
        if (player.ws.readyState !== 1) continue;
        try { player.ws.send(data, { binary: true }); } catch (e) { /* gone */ }
      }
      return;
    }

    let msg;
    try {
      msg = JSON.parse(data.toString('utf8'));
    } catch (e) {
      send(ws, { t: 'error', msg: 'bad json' });
      return;
    }
    if (!msg || typeof msg.t !== 'string') return;

    if (msg.t === 'register' || msg.t === 'login') {
      const result = msg.t === 'register'
        ? register(msg.name, msg.password)
        : login(msg.name, msg.password);
      if (result.error) {
        send(ws, { t: 'error', msg: result.error });
        return;
      }
      ws.account = result.name;
      send(ws, { t: 'account', name: result.name, token: result.token });
      return;
    }

    if (msg.t === 'auth') {
      const account = accountByToken(msg.token);
      if (!account) {
        send(ws, { t: 'error', msg: 'الحساب مش معروف، سجل دخول تاني' });
        return;
      }
      ws.account = account.name;
      send(ws, { t: 'account', name: account.name, token: account.token });
      return;
    }

    if (msg.t === 'create') {
      if (!ws.account) { send(ws, { t: 'error', msg: 'سجل دخول الأول' }); return; }
      const code = newCode();
      if (!code) { send(ws, { t: 'error', msg: 'الخادم مليان، جرب تاني' }); return; }
      const room = {
        code,
        hostId: ws.id,
        game: String(msg.game || 'domino'),
        started: false,
        players: []
      };
      room.players.push({ id: ws.id, name: cleanName(ws.account), ws, mic: false });
      rooms.set(code, room);
      ws.roomCode = code;
      send(ws, { t: 'joined', room: code, seat: 0, host: true, game: room.game });
      broadcastRoster(room);
      return;
    }

    if (msg.t === 'join') {
      if (!ws.account) { send(ws, { t: 'error', msg: 'سجل دخول الأول' }); return; }
      const code = String(msg.room || '').toUpperCase().trim();
      const room = rooms.get(code);
      if (!room) { send(ws, { t: 'error', msg: 'مفيش غرفة بالكود ده' }); return; }
      if (room.started) { send(ws, { t: 'error', msg: 'اللعبة بدأت خلاص' }); return; }
      if (room.players.length >= MAX_PLAYERS) { send(ws, { t: 'error', msg: 'الغرفة مليانة' }); return; }
      const seat = room.players.length;
      room.players.push({ id: ws.id, name: cleanName(ws.account), ws, mic: false });
      ws.roomCode = code;
      send(ws, { t: 'joined', room: code, seat, host: false, game: room.game });
      broadcastRoster(room);
      return;
    }

    const room = findRoomOf(ws);
    if (!room) { send(ws, { t: 'error', msg: 'انت مش في غرفة' }); return; }
    const me = room.players.find((p) => p.ws === ws);

    if (msg.t === 'start') {
      if (ws.id !== room.hostId) { send(ws, { t: 'error', msg: 'المضيف بس اللي يبدأ' }); return; }
      if (room.players.length < 2) { send(ws, { t: 'error', msg: 'محتاج لاعب تاني على الأقل' }); return; }
      room.started = true;
      room.seed = Math.floor(Math.random() * 1000000000);
      broadcast(room, { t: 'started', room: room.code, game: room.game, seed: room.seed, players: roster(room) });
      return;
    }

    if (msg.t === 'state' || msg.t === 'move' || msg.t === 'deal') {
      if (msg.t === 'state' && ws.id !== room.hostId) return;
      const out = Object.assign({}, msg, { from: me ? me.name : '', seat: room.players.indexOf(me) });
      broadcast(room, out, ws);
      return;
    }

    if (msg.t === 'dm') {
      const target = Number(msg.to);
      const text = String(msg.text || '').slice(0, MAX_TEXT);
      const sender = room.players.indexOf(me);
      if (!text.trim() || !(target >= 0) || target >= room.players.length || target === sender) return;
      const payload = { t: 'dm', from: me ? me.name : '', seat: sender, to: target, text };
      send(room.players[target].ws, payload);
      send(ws, payload);
      return;
    }

    if (msg.t === 'chat') {
      const text = String(msg.text || '').slice(0, MAX_TEXT);
      if (!text.trim()) return;
      broadcast(room, { t: 'chat', from: me ? me.name : '', seat: room.players.indexOf(me), text }, null);
      return;
    }

    if (msg.t === 'mic') {
      if (me) me.mic = !!msg.on;
      broadcast(room, { t: 'mic', seat: room.players.indexOf(me), on: !!msg.on, name: me ? me.name : '' });
      return;
    }

    if (msg.t === 'bye') {
      leave(ws);
      return;
    }
  });

  ws.on('close', () => leave(ws));
  ws.on('error', () => leave(ws));
});

const keepAlive = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) { ws.terminate(); return; }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) { /* gone */ }
  });
}, 30000);

wss.on('close', () => clearInterval(keepAlive));

server.listen(PORT, () => {
  console.log('Table Rooms server on port ' + PORT);
});
