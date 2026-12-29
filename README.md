# SkidChat

A minimal, dark-mode, **link-only group chat**. Text only, no accounts, no app.

- **Landing page** — short intro + two boxes:
  - **Chat** → opens a typing bar where you paste an invite link (or just the room code) to jump into a room.
  - **Create** → opens a customiser (chat name, accent colour, optional display name + welcome note) and gives you a shareable link.
- **Chat room** — real-time messages over WebSocket, nickname gate on first visit, online count, typing indicator, join/leave notices, message history, copy-link button, auto-reconnect, mobile-friendly.

## Requirements

- Node.js 20+ (tested on Node 26)
- Windows / macOS / Linux

## Run it locally

```powershell
cd F:\SkidChat
npm.cmd install
npm.cmd start
```

Then open **http://localhost:3000**.

To use a different port: `$env:PORT = 3100; npm.cmd start`.
> On Windows PowerShell, if `npm` is blocked by the script execution policy, use `npm.cmd`.

Locally, data is saved to `data/db.json` (rooms + last 1000 messages per room).

## Storage

| `DATABASE_URL` | Storage used |
|---|---|
| *(not set)* | Local JSON file `data/db.json` — great for development |
| set to a Postgres URL | **Postgres** (Neon, Supabase, Render Postgres, …) — tables are created automatically on boot |

Tables: `rooms (id, name, accent, welcome, created_at)` and `messages (seq, id, room_id, name, uid, text, ts)`.
Postgres is what production uses, because free hosts have ephemeral disks.

## Deploy free: Render + Neon + your domain

**Why this combo:** Render's free web service supports custom domains and HTTPS, but its local disk is wiped whenever the service restarts or spins down after 15 minutes idle. Render's own free Postgres expires after 30 days. **Neon's free Postgres** (1 GB, no card, no expiry) keeps rooms and messages permanently, so invite links don't die when the free service sleeps.

| Piece | Cost | Notes |
|---|---|---|
| GitHub repo | free | Render deploys from it |
| Render free web service (Node, Singapore) | free | sleeps after 15 min idle, wakes in ~1 min; WebSocket client auto-reconnects |
| Neon free Postgres | free | `DATABASE_URL` env var |
| Your custom domain | you own it | CNAME → `<service>.onrender.com` |

### Steps

1. Push this folder to a GitHub repo (e.g. `skidchat`).
2. Create a Render account → **New → Blueprint** → select the repo. `render.yaml` sets the Node runtime, free plan, region, build/start commands and health check (`/api/health`).
3. Create a Neon project → copy its **connection string** (starts with `postgresql://…?sslmode=require`) → paste it as `DATABASE_URL` when Render asks (or add it later under the service's Environment tab).
4. After the first deploy, in the Render service: **Settings → Custom Domains → Add Custom Domain**, enter your domain (e.g. `skidchat.yourdomain.com` or the apex `yourdomain.com`), then add the CNAME/A record Render shows at your DNS provider (Cloudflare, GoDaddy, Namecheap…). Render issues the HTTPS certificate automatically.
5. Open `https://your-domain` and create a room — the invite link will use your domain.

Local production check: `$env:DATABASE_URL = "postgresql://…"; npm.cmd start` → `GET /api/health` should return `{"ok":true,"storage":"postgres"}`.

## Project structure

```
F:\SkidChat
├─ server.js            Express + ws server (REST API, WebSocket chat, rate limits)
├─ store.js             Storage backends: local JSON file + Postgres (pg)
├─ render.yaml          Render Blueprint (free plan, Node, custom domain ready)
├─ package.json
├─ data/                local JSON data (created automatically; gitignored)
└─ public/
   ├─ index.html        Landing page (intro + Chat/Create boxes)
   ├─ chat.html         Chat room page
   ├─ favicon.svg
   ├─ css/styles.css    All styles (dark modern UI, responsive)
   └─ js/
      ├─ common.js      Shared helpers (colours, room-code parsing, formatting)
      ├─ landing.js     Landing interactions (panels, join, create, copy/share)
      └─ chat.js        Chat client (WebSocket, rendering, typing, reconnect)
```

## API + protocol (for reference / future features)

| Endpoint / message | Purpose |
|---|---|
| `GET /api/health` | `{ok, storage}` — health check for hosts |
| `POST /api/rooms` `{name, accent, welcome}` | Create a room (limit: 10 per IP per 10 min) |
| `GET /api/rooms/:id` | Public room info (`id, name, accent, welcome, createdAt`) |
| `GET /api/rooms/:id/messages` | Last 500 messages |
| WS `/ws` → `{type:"join", roomId, name, uid, silent?}` | Join a room |
| WS → `{type:"message", text}` | Send a message (max 2000 chars, 8 per 3 s) |
| WS → `{type:"typing", isTyping}` | Typing signal (broadcast as `typing` with `typers: [{name, uid}]`) |
| WS ← `joined`, `presence`, `message`, `system`, `typing`, `error` | Server events |

Rooms can use one of 8 accent colours: `#8b5cf6`, `#22d3ee`, `#a3e635`, `#fbbf24`, `#fb7185`, `#fb923c`, `#60a5fa`, `#34d399`.

## How "link-only" works

- Every room gets a random 12-character code (e.g. `/r/k7m2p9x4q1wz`). There is no room directory.
- Anyone with the link joins with just a display name. **The link is the key** — don't post it publicly if you want the room private.
- No accounts, no emails, no tracking, no cookies.

## Not included yet (on purpose)

- Images, voice notes, calls (text only for now)
- Accounts / passwords / moderation tools
