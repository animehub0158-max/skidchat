'use strict';

/**
 * Storage backends for SkidChat.
 *
 *  - File store: zero-config JSON file in ./data, used for local runs.
 *  - Postgres store: used when DATABASE_URL is set (e.g. Neon / Supabase / Render Postgres).
 *
 * Both expose the same async API:
 *   init(), ping(), createRoom(room), getRoom(id), getMessages(roomId, limit),
 *   addMessage(roomId, message), close(), plus `kind` ('file' | 'postgres').
 */

const path = require('path');
const fs = require('fs');

const FILE_MESSAGE_LIMIT = 1000;

/* ------------------------------------------------------------------ */
/* Local JSON file store                                               */
/* ------------------------------------------------------------------ */

function createFileStore(options) {
  const dataDir = (options && options.dataDir) || path.join(__dirname, 'data');
  const dbFile = path.join(dataDir, 'db.json');
  const db = { rooms: {}, messages: {} };
  let saveTimer = null;

  try {
    const raw = fs.readFileSync(dbFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      if (parsed.rooms && typeof parsed.rooms === 'object') db.rooms = parsed.rooms;
      if (parsed.messages && typeof parsed.messages === 'object') db.messages = parsed.messages;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('Could not read data file:', err.message);
  }

  function writeNow() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = dbFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db));
      fs.renameSync(tmp, dbFile);
    } catch (err) {
      console.error('Failed to save data:', err.message);
    }
  }

  function saveSoon() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      writeNow();
    }, 200);
  }

  return {
    kind: 'file',

    async init() { /* loaded in constructor */ },

    async ping() { return true; },

    async createRoom(room) {
      db.rooms[room.id] = {
        id: room.id, name: room.name, accent: room.accent,
        welcome: room.welcome || '', createdAt: room.createdAt,
      };
      db.messages[room.id] = [];
      saveSoon();
    },

    async getRoom(id) {
      const r = db.rooms[id];
      if (!r) return null;
      return { id: r.id, name: r.name, accent: r.accent, welcome: r.welcome || '', createdAt: r.createdAt };
    },

    async getMessages(roomId, limit) {
      const max = Math.max(1, Math.min(Number(limit) || 500, 1000));
      const list = db.messages[roomId] || [];
      return list.slice(-max).map((m) => ({
        id: m.id,
        from: { name: m.from.name, uid: m.from.uid || '' },
        text: m.text,
        ts: m.ts,
      }));
    },

    async addMessage(roomId, message) {
      const list = db.messages[roomId] || (db.messages[roomId] = []);
      list.push(message);
      if (list.length > FILE_MESSAGE_LIMIT) list.splice(0, list.length - FILE_MESSAGE_LIMIT);
      saveSoon();
    },

    async close() {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
        writeNow();
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* Postgres store (Neon, Supabase, Render Postgres, ...)               */
/* ------------------------------------------------------------------ */

function createPgStore(connectionString, options) {
  const opts = options || {};
  let pool = opts.pool;

  if (!pool) {
    const { Pool } = require('pg');
    const looksLocal = /(^|@)(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(connectionString);
    const sslDisabled = /[?&]sslmode=(disable|false)/i.test(connectionString);
    // Hosted Postgres (Neon etc.) requires TLS. Local Postgres usually does not.
    const useSsl = opts.ssl === false ? false : opts.ssl === true ? { rejectUnauthorized: false } : (!looksLocal && !sslDisabled);
    pool = new Pool({
      connectionString,
      max: Number(opts.max) || 5,
      ssl: useSsl ? { rejectUnauthorized: false } : undefined,
      connectionTimeoutMillis: 10000,
      idleTimeoutMillis: 30000,
    });
    pool.on('error', (err) => console.error('Postgres pool error:', err.message));
  }

  return {
    kind: 'postgres',
    pool,

    async init() {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS rooms (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          accent TEXT NOT NULL,
          welcome TEXT NOT NULL DEFAULT '',
          created_at BIGINT NOT NULL
        )
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS messages (
          seq BIGSERIAL PRIMARY KEY,
          id TEXT NOT NULL UNIQUE,
          room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          uid TEXT NOT NULL DEFAULT '',
          text TEXT NOT NULL,
          ts BIGINT NOT NULL
        )
      `);
      await pool.query('CREATE INDEX IF NOT EXISTS messages_room_seq_idx ON messages (room_id, seq)');
    },

    async ping() {
      await pool.query('SELECT 1');
      return true;
    },

    async createRoom(room) {
      await pool.query(
        'INSERT INTO rooms (id, name, accent, welcome, created_at) VALUES ($1, $2, $3, $4, $5)',
        [room.id, room.name, room.accent, room.welcome || '', room.createdAt]
      );
    },

    async getRoom(id) {
      const { rows } = await pool.query(
        'SELECT id, name, accent, welcome, created_at FROM rooms WHERE id = $1',
        [id]
      );
      if (!rows.length) return null;
      const r = rows[0];
      return { id: r.id, name: r.name, accent: r.accent, welcome: r.welcome || '', createdAt: Number(r.created_at) };
    },

    async getMessages(roomId, limit) {
      const max = Math.max(1, Math.min(Number(limit) || 500, 1000));
      const { rows } = await pool.query(
        `SELECT id, name, uid, text, ts FROM (
           SELECT seq, id, name, uid, text, ts
           FROM messages
           WHERE room_id = $1
           ORDER BY seq DESC
           LIMIT $2
         ) latest
         ORDER BY seq ASC`,
        [roomId, max]
      );
      return rows.map((r) => ({
        id: r.id,
        from: { name: r.name, uid: r.uid || '' },
        text: r.text,
        ts: Number(r.ts),
      }));
    },

    async addMessage(roomId, message) {
      await pool.query(
        'INSERT INTO messages (id, room_id, name, uid, text, ts) VALUES ($1, $2, $3, $4, $5, $6)',
        [message.id, roomId, message.from.name, message.from.uid || '', message.text, message.ts]
      );
    },

    async close() {
      await pool.end();
    },
  };
}

module.exports = { createFileStore, createPgStore };
