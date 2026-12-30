'use strict';

const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');
const { createFileStore, createPgStore } = require('./store');
const ai = require('./ai');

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

// Skid — the built-in AI. Any message containing "@skid" summons Skid into the room.
const AI_NAME = 'Skid';
const AI_UID = 'skid-ai';
const AI_MENTION = /(^|[^a-z0-9_])@skid(?![a-z0-9_])/i;
const AI_ROOM_WINDOW_MS = 60 * 1000;
const AI_ROOM_MAX_PER_WINDOW = 6; // AI replies per room per minute
const AI_ROOM_MAX_QUEUE = 3;      // queued @skid requests per room
const AI_DIRECT_WINDOW_MS = 60 * 1000;
const AI_DIRECT_MAX_PER_WINDOW = 15; // one-on-one requests per IP per minute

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
    res.json({ ok: true, storage: store.kind, ai: ai.status() });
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

// One-on-one chat with Skid: stateless, the browser sends recent turns as context.
const aiDirectHits = new Map();
function allowAiDirect(ip) {
  const now = Date.now();
  const hits = (aiDirectHits.get(ip) || []).filter((t) => now - t < AI_DIRECT_WINDOW_MS);
  if (hits.length >= AI_DIRECT_MAX_PER_WINDOW) {
    aiDirectHits.set(ip, hits);
    return false;
  }
  hits.push(now);
  aiDirectHits.set(ip, hits);
  if (aiDirectHits.size > 5000) aiDirectHits.clear();
  return true;
}

app.post('/api/ai/chat', async (req, res) => {
  if (!ai.isEnabled()) {
    return res.status(503).json({ error: 'Skid is turned off right now.' });
  }
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  if (!allowAiDirect(ip)) {
    return res.status(429).json({ error: 'Whoa, slow down a little — Skid needs a moment. Try again in a minute.' });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const raw = Array.isArray(body.messages) ? body.messages.slice(-12) : [];
  const messages = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const role = item.role === 'assistant' ? 'assistant' : item.role === 'user' ? 'user' : null;
    if (!role) continue;
    const content = cleanText(item.content, 1000);
    if (!content) continue;
    const prev = messages[messages.length - 1];
    if (prev && prev.role === role) {
      prev.content = cleanText(prev.content + '\n' + content, 1800);
    } else {
      messages.push({ role, content });
    }
  }
  while (messages.length && messages[messages.length - 1].role !== 'user') messages.pop();
  if (!messages.length) {
    return res.status(400).json({ error: 'Say something to Skid first.' });
  }

  try {
    const reply = await ai.chat([{ role: 'system', content: ai.SYSTEM_DIRECT }, ...messages], {
      maxTokens: 700,
      temperature: 0.7,
      timeoutMs: 40000,
      maxChars: 3500,
    });
    res.json({ reply });
  } catch (err) {
    console.error('Skid direct chat failed:', err && err.message ? err.message : err);
    res.status(502).json({ error: ai.friendlyError(err) });
  }
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// Chat room page (the frontend reads the room id from the URL).
app.get('/r/:id', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'chat.html'));
});

// Skid's one-on-one chat page.
app.get('/skid', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'skid.html'));
});

app.use(express.static(PUBLIC_DIR, { maxAge: 0 }));

// Central error handler (Express 5 forwards rejected async handlers here).
app.use((err, req, res, next) => {
  // Body parser errors (bad JSON / oversized payload) are the client's fault.
  if (err && (err.type === 'entity.parse.failed' || err.type === 'entity.too.large')) {
    const status = err.type === 'entity.too.large' ? 413 : 400;
    if (req.path.startsWith('/api/')) {
      return res.status(status).json({ error: status === 413 ? 'Request is too large.' : 'Invalid JSON body.' });
    }
    return res.status(status).send('Bad request.');
  }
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

/** roomId -> number of AI replies currently being generated (drives "Skid is typing…") */
const aiPending = new Map();

/** roomId -> { chain: Promise, pending: number, hits: number[] } per-room sequential AI queue */
const aiQueues = new Map();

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
  if (!set || set.size === 0) return;
  const typers = [];
  for (const client of set) {
    if (!client.meta || !client.meta.typing) continue;
    const { name, uid } = client.meta;
    if (!typers.some((t) => t.name === name && t.uid === uid)) typers.push({ name, uid });
  }
  if ((aiPending.get(roomId) || 0) > 0) typers.push({ name: AI_NAME, uid: AI_UID });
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

  let name = cleanName(ev.name, MAX_NAME) || 'Guest';
  // "Skid" is the AI's reserved name, so nobody can pass themselves off as the bot.
  if (/^@?skid(\s*(ai|bot))?$/i.test(name)) name = 'Skid (guest)';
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

  // "@skid" anywhere in a message summons the AI into the room.
  if (AI_MENTION.test(text)) scheduleAiReply(meta.roomId, message);
}

/* ------------------------------------------------------------------ */
/* Skid in group chats                                                 */
/* ------------------------------------------------------------------ */

// Queue an AI reply for a room. Replies run one at a time per room so the
// conversation stays coherent, and are rate limited per room.
function scheduleAiReply(roomId, triggerMessage) {
  if (!ai.isEnabled()) return;

  let state = aiQueues.get(roomId);
  if (!state) {
    state = { chain: Promise.resolve(), pending: 0, hits: [] };
    aiQueues.set(roomId, state);
  }

  const now = Date.now();
  state.hits = state.hits.filter((t) => now - t < AI_ROOM_WINDOW_MS);
  if (state.hits.length >= AI_ROOM_MAX_PER_WINDOW) {
    broadcast(roomId, { type: 'system', text: 'Skid is taking a short break — try again in a minute.', ts: now });
    return;
  }
  if (state.pending >= AI_ROOM_MAX_QUEUE) {
    broadcast(roomId, { type: 'system', text: 'Skid already has a few questions queued — give it a moment.', ts: now });
    return;
  }

  state.hits.push(now);
  state.pending += 1;
  aiPending.set(roomId, (aiPending.get(roomId) || 0) + 1);
  broadcastTyping(roomId, null);

  state.chain = state.chain.then(async () => {
    try {
      await generateSkidReply(roomId, triggerMessage);
    } catch (err) {
      console.error('Skid reply failed:', err && err.message ? err.message : err);
      broadcast(roomId, { type: 'system', text: "Skid couldn't reply right now — try again in a moment.", ts: Date.now() });
    } finally {
      state.pending -= 1;
      const left = (aiPending.get(roomId) || 1) - 1;
      if (left > 0) aiPending.set(roomId, left);
      else aiPending.delete(roomId);
      if (state.pending === 0 && !rooms.has(roomId)) aiQueues.delete(roomId);
      broadcastTyping(roomId, null);
    }
  });
}

function pushTurn(messages, role, content) {
  const prev = messages[messages.length - 1];
  if (prev && prev.role === role) {
    prev.content = cleanText(prev.content + '\n' + content, 5000);
  } else {
    messages.push({ role, content });
  }
}

async function generateSkidReply(roomId, triggerMessage) {
  const room = await store.getRoom(roomId);
  if (!room) return;

  // Give Skid the recent room conversation for context.
  const history = await store.getMessages(roomId, 24);
  const messages = [{ role: 'system', content: ai.SYSTEM_GROUP }];
  let triggerIncluded = false;
  for (const m of history) {
    const text = cleanText(m.text, 1200);
    if (!text) continue;
    if (m.id === triggerMessage.id) triggerIncluded = true;
    if (m.from && m.from.uid === AI_UID) pushTurn(messages, 'assistant', text);
    else pushTurn(messages, 'user', ((m.from && m.from.name) || 'Guest') + ': ' + text);
  }
  if (!triggerIncluded) {
    const fallback = cleanText(triggerMessage.text, 1200);
    if (fallback) pushTurn(messages, 'user', (triggerMessage.from.name || 'Guest') + ': ' + fallback);
  }

  const reply = await ai.chat(messages, { maxTokens: 400, temperature: 0.75, timeoutMs: 30000, maxChars: 1500 });
  const botMessage = {
    id: crypto.randomUUID(),
    from: { name: AI_NAME, uid: AI_UID },
    text: reply,
    ts: Date.now(),
    bot: true,
  };
  await store.addMessage(roomId, botMessage);
  broadcast(roomId, { type: 'message', message: botMessage });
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
    const aiInfo = ai.status();
    const aiLine = aiInfo.enabled
      ? `${aiInfo.provider} / ${aiInfo.model}${aiInfo.keyless ? ' (keyless fallback - heavily rate limited)' : ''}`
      : 'disabled';
    console.log(`\n  SkidChat is running  [storage: ${store.kind}]`);
    console.log(`  Skid AI: ${aiLine}`);
    console.log(`  Local:   http://localhost:${PORT}`);
    if (store.kind === 'file') console.log(`  Network: http://<your-LAN-IP>:${PORT}`);
    console.log('');
  });
}

main();
