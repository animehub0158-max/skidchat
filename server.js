'use strict';

const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');
const { createFileStore, createPgStore } = require('./store');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const DATABASE_URL = process.env.DATABASE_URL || '';

// Accent colours a room can be customised with.
const ACCENTS = new Set([
  '#8b5cf6', '#22d3ee', '#a3e635', '#fbbf24',
  '#fb7185', '#fb923c', '#60a5fa', '#34d399',
]);

const MAX_MSG = 2000;
const MAX_NAME = 24;
const MAX_ROOM_NAME = 40;
const MAX_WELCOME = 200;
const HISTORY_LIMIT = 500;
const ID_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
const ID_LEN = 12;

/* ------------------------------------------------------------------ */
/* Storage                                                             */
/* ------------------------------------------------------------------ */

/** @type {ReturnType<typeof createFileStore> | ReturnType<typeof createPgStore>} */
let store = null;

// Neon's dashboard connection strings often end with `channel_binding=require`.
// node-postgres does not implement channel binding and ignores the parameter, but
// we drop it so the URL is clean and portable across Postgres providers.
function normalizePgUrl(url) {
  try {
    const u = new URL(url);
    u.searchParams.delete('channel_binding');
    return u.toString();
  } catch (_) {
    return url;
  }
}

function buildStore() {
  if (DATABASE_URL) {
    const url = normalizePgUrl(DATABASE_URL);
    const sslOpt = /[?&]sslmode=(disable|false)/i.test(url) ? false : undefined;
    return createPgStore(url, { ssl: sslOpt });
  }
  return createFileStore({ dataDir: DATA_DIR });
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function newRoomId() {
  let id = '';
  for (let i = 0; i < ID_LEN; i++) id += ID_ALPHABET[crypto.randomInt(ID_ALPHABET.length)];
  return id;
}

// Strip disallowed control characters, normalise newlines and cap length.
function cleanText(value, max) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, max);
}

function cleanName(value, max) {
  return cleanText(value, max + 8).replace(/\s+/g, ' ').trim().slice(0, max);
}

function publicRoom(room) {
  return {
    id: room.id,
    name: room.name,
    accent: room.accent,
    welcome: room.welcome || '',
    createdAt: Number(room.createdAt) || 0,
  };
}

/* ------------------------------------------------------------------ */
/* HTTP API                                                            */
/* ------------------------------------------------------------------ */

const app = express();
app.disable('x-powered-by');
// One reverse proxy hop in front (Render, Fly, Nginx...) so req.ip is the real client.
app.set('trust proxy', 1);
app.use(express.json({ limit: '16kb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

app.get('/api/health', async (req, res) => {
  try {
    await store.ping();
    res.json({ ok: true, storage: store.kind });
  } catch (err) {
    console.error('Health check failed:', err.message);
    res.status(503).json({ ok: false, storage: store.kind });
  }
});

// Simple per-IP room creation limit (10 rooms per 10 minutes).
const createHits = new Map();
function allowCreate(ip) {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const hits = (createHits.get(ip) || []).filter((t) => now - t < windowMs);
  if (hits.length >= 10) {
    createHits.set(ip, hits);
    return false;
  }
  hits.push(now);
  createHits.set(ip, hits);
  if (createHits.size > 5000) createHits.clear();
  return true;
}

app.post('/api/rooms', async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  if (!allowCreate(ip)) {
    return res.status(429).json({ error: 'Too many chats created. Try again in a few minutes.' });
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const name = cleanName(body.name, MAX_ROOM_NAME) || 'Untitled chat';
  const accentRaw = typeof body.accent === 'string' ? body.accent.toLowerCase() : '';
  const accent = ACCENTS.has(accentRaw) ? accentRaw : '#8b5cf6';
  const welcome = cleanText(body.welcome, MAX_WELCOME);

  let id = newRoomId();
  for (let i = 0; i < 5 && (await store.getRoom(id)); i++) id = newRoomId();

  const room = { id, name, accent, welcome, createdAt: Date.now() };
  await store.createRoom(room);
  res.status(201).json(publicRoom(room));
});

async function loadRoom(req, res) {
  const id = String(req.params.id || '').toLowerCase();
  const room = await store.getRoom(id);
  if (!room) {
    res.status(404).json({ error: 'Chat not found' });
    return null;
  }
  return room;
}

app.get('/api/rooms/:id', async (req, res) => {
  const room = await loadRoom(req, res);
  if (!room) return;
  res.json(publicRoom(room));
});

app.get('/api/rooms/:id/messages', async (req, res) => {
  const room = await loadRoom(req, res);
  if (!room) return;
  const messages = await store.getMessages(room.id, HISTORY_LIMIT);
  res.json({ messages });
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// Chat room page (the frontend reads the room id from the URL).
app.get('/r/:id', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'chat.html'));
});

app.use(express.static(PUBLIC_DIR, { maxAge: 0 }));

// Central error handler (Express 5 forwards rejected async handlers here).
app.use((err, req, res, next) => {
  console.error('Request error:', err && err.message ? err.message : err);
  if (res.headersSent) return next(err);
  if (req.path.startsWith('/api/')) {
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
  return res.status(500).send('Something went wrong.');
});

/* ------------------------------------------------------------------ */
/* Realtime chat over WebSocket                                        */
/* ------------------------------------------------------------------ */

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });

/** roomId -> Set<WebSocket> of joined clients */
const rooms = new Map();

function roomSet(roomId) {
  let set = rooms.get(roomId);
  if (!set) {
    set = new Set();
    rooms.set(roomId, set);
  }
  return set;
}

function send(ws, obj) {
  if (ws.readyState === 1) {
    try { ws.send(JSON.stringify(obj)); } catch (_) { /* ignore */ }
  }
}

function broadcast(roomId, obj, except) {
  const set = rooms.get(roomId);
  if (!set) return;
  for (const client of set) {
    if (client === except) continue;
    send(client, obj);
  }
}

function broadcastPresence(roomId) {
  const set = rooms.get(roomId);
  broadcast(roomId, { type: 'presence', online: set ? set.size : 0 });
}

function broadcastTyping(roomId, except) {
  const set = rooms.get(roomId);
  if (!set) return;
  const typers = [];
  for (const client of set) {
    if (!client.meta || !client.meta.typing) continue;
    const { name, uid } = client.meta;
    if (!typers.some((t) => t.name === name && t.uid === uid)) typers.push({ name, uid });
  }
  for (const client of set) {
    if (client === except) continue;
    send(client, { type: 'typing', typers });
  }
}

function leave(ws) {
  const meta = ws.meta;
  if (!meta || !meta.joined) return;
  meta.joined = false;
  meta.typing = false;
  const set = rooms.get(meta.roomId);
  if (set) {
    set.delete(ws);
    if (set.size === 0) rooms.delete(meta.roomId);
  }
  if (set && set.size > 0) {
    broadcast(meta.roomId, { type: 'presence', online: set.size });
    broadcast(meta.roomId, { type: 'system', text: `${meta.name} left`, ts: Date.now() });
    broadcastTyping(meta.roomId, null);
  }
}

async function handleJoin(ws, ev) {
  const roomId = typeof ev.roomId === 'string' ? ev.roomId.toLowerCase() : '';
  const room = await store.getRoom(roomId);
  if (!room) {
    send(ws, { type: 'error', message: 'That chat no longer exists.' });
    return;
  }
  if (ws.meta && ws.meta.joined) leave(ws);

  const name = cleanName(ev.name, MAX_NAME) || 'Guest';
  const uid = typeof ev.uid === 'string' ? ev.uid.slice(0, 40) : '';
  const hits = ws.meta && Array.isArray(ws.meta.hits) ? ws.meta.hits : [];

  ws.meta = { joined: true, roomId, name, uid, typing: false, hits };
  const set = roomSet(roomId);
  set.add(ws);

  send(ws, { type: 'joined', you: { name }, online: set.size });
  broadcast(roomId, { type: 'presence', online: set.size });
  if (!ev.silent) {
    broadcast(roomId, { type: 'system', text: `${name} joined`, ts: Date.now() }, ws);
  }
}

async function handleMessage(ws, ev) {
  const meta = ws.meta;
  const now = Date.now();

  // Rate limit: max 8 messages per 3 seconds per connection.
  meta.hits = meta.hits.filter((t) => now - t < 3000);
  if (meta.hits.length >= 8) {
    send(ws, { type: 'error', message: 'Slow down a little — too many messages.' });
    return;
  }

  const text = cleanText(ev.text, MAX_MSG);
  if (!text) return;

  meta.hits.push(now);
  if (meta.typing) {
    meta.typing = false;
    broadcastTyping(meta.roomId, ws);
  }

  const message = { id: crypto.randomUUID(), from: { name: meta.name, uid: meta.uid }, text, ts: now };
  await store.addMessage(meta.roomId, message);
  broadcast(meta.roomId, { type: 'message', message });
}

function fail(ws, label, err) {
  console.error(`${label} failed:`, err && err.message ? err.message : err);
  send(ws, { type: 'error', message: 'The server had a hiccup — please try again.' });
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.meta = { joined: false, roomId: null, name: '', uid: '', typing: false, hits: [] };

  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let ev;
    try { ev = JSON.parse(raw.toString()); } catch (_) { return; }
    if (!ev || typeof ev !== 'object') return;

    if (ev.type === 'join') {
      handleJoin(ws, ev).catch((err) => fail(ws, 'Join', err));
      return;
    }
    if (!ws.meta || !ws.meta.joined) return;

    if (ev.type === 'message') {
      handleMessage(ws, ev).catch((err) => fail(ws, 'Message', err));
    } else if (ev.type === 'typing') {
      ws.meta.typing = !!ev.isTyping;
      broadcastTyping(ws.meta.roomId, ws);
    }
  });

  ws.on('close', () => leave(ws));
  ws.on('error', () => { /* close handler takes care of cleanup */ });
});

// Drop dead connections that stop answering pings.
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) { /* ignore */ }
  }
}, 30000);
wss.on('close', () => clearInterval(heartbeat));

/* ------------------------------------------------------------------ */
/* Start / shutdown                                                    */
/* ------------------------------------------------------------------ */

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Set PORT to another value, e.g. PORT=3100 npm start`);
  } else {
    console.error('Server error:', err.message);
  }
  process.exit(1);
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  Promise.resolve()
    .then(() => (store ? store.close() : null))
    .catch(() => {})
    .then(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

async function main() {
  store = buildStore();
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await store.init();
      break;
    } catch (err) {
      console.error(`Storage init failed (${store.kind}, attempt ${attempt}/3):`, err.message);
      if (attempt === 3) process.exit(1);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }

  server.listen(PORT, HOST, () => {
    console.log(`\n  SkidChat is running  [storage: ${store.kind}]`);
    console.log(`  Local:   http://localhost:${PORT}`);
    if (store.kind === 'file') console.log(`  Network: http://<your-LAN-IP>:${PORT}`);
    console.log('');
  });
}

main();
