# Biserica Speranța: church website and worship-song manager

[![Test and deploy](https://github.com/gh1d0ra/bsperanta/actions/workflows/deploy.yml/badge.svg)](https://github.com/gh1d0ra/bsperanta/actions/workflows/deploy.yml)

**Live site: <https://sperantanc.com>** · Songs app: <https://sperantanc.com/versuri/>

This is the website of a Romanian Baptist church in Raleigh, North Carolina, plus the
tool its worship team uses every Sunday. Musicians open the songs with chords on a
phone or tablet, transpose them, and plan which songs are sung at each service. The
pages they use keep working offline, and a projector view follows the song being led.

It started in 2009 as a PHP + MySQL site on shared hosting. It now runs as a single
**serverless Cloudflare Worker** with a **Cloudflare D1** (SQLite) database, static
assets served from Cloudflare's edge, and deployment through **GitHub Actions** on every
push to `main`. There is no build step, no framework and no runtime dependency.

| Home page | Songs with chords |
| --- | --- |
| ![Home page](docs/screenshots/home.png) | ![Song with chords, opened from the Sunday plan](docs/screenshots/versuri.png) |

## Features

- **Song library.** More than 300 songs with lyrics and chords stored per line, a base key
  for each song, and song types (Sunday, Christmas, Easter, harvest and others).
- **Chords and transposing.** Chords sit above the lyrics and can be transposed up or
  down with ♭ / ♯. The text can be made bigger or smaller for a music stand.
- **Service planning.** Dated services ("Dec 6", "Christmas") each with an ordered list
  of songs, plus a "Selected" list for the current service. Admins can add, remove
  and reorder songs.
- **Offline.** A service worker caches the songs page and its libraries, and the song
  library and upcoming services are kept in `localStorage`, so the app works with no signal.
- **Projector view.** `/versuri/raw/` and `/versuri/rawChords/` poll the *published* song
  and show it full-screen, so the leader's choice appears on the screens.
- **ProPresenter export.** Any song list downloads as a ZIP of `.txt` files. The ZIP
  writer is hand-written (CRC-32 and stored entries), so the Worker needs no
  library.
- **AI planning assistant.** An [MCP](https://modelcontextprotocol.io) server at `/mcp`
  lets an AI assistant suggest and plan Sunday songs. It follows the church's rules:
  5 congregational songs each Sunday, rotation by when a song was last sung, songs
  that can be snoozed or left out, and warnings for songs with no key or chords.
- **Accounts.** Admin login with PBKDF2-hashed passwords and HMAC-signed `HttpOnly`
  session cookies. Visitors can read everything, and only admins can change data.
- Light and dark themes follow the device setting. The pages use Bootstrap 5.3.

## Architecture

```mermaid
flowchart LR
    Browser["Browser / phone<br/>(HTML + vanilla JS,<br/>service worker)"]
    AI["AI assistant<br/>(MCP client)"]
    subgraph CF["Cloudflare edge"]
        W["Worker<br/>src/worker.js"]
        MCP["MCP handler<br/>src/mcp.js"]
        A["Static assets<br/>(HTML, CSS, JS)"]
        DB[("D1 database<br/>(SQLite)")]
    end
    Browser -- "/, /versuri/, /contact/" --> W
    Browser -- "/api/*  (JSON)" --> W
    AI -- "/mcp  (JSON-RPC, bearer token)" --> W
    W -- "everything else" --> A
    W --> MCP
    W --> DB
    MCP --> DB
```

One Worker (`src/worker.js`) gets every request and routes it by path:

| Path | Handled by | Notes |
| --- | --- | --- |
| `/api/*` | `handleApi()` in `src/worker.js` | JSON REST API. GETs are public. Writes need an admin session. |
| `/mcp`, `/mcp/<token>` | `handleMcp()` in `src/mcp.js` | Stateless MCP over Streamable HTTP (JSON-RPC 2.0), guarded by the `MCP_TOKEN` secret. |
| anything else | `env.ASSETS` | The repository root is served as static files. Source, scripts, tests and docs are kept out by `.assetsignore`. |

**Front end.** Each page is one HTML file with inline vanilla JavaScript that calls
the API with `fetch`:

| Page | Purpose |
| --- | --- |
| `/` and `/contact/` | Church home and contact pages |
| `/versuri/` | The songs app: search, chords, transpose, services, admin editing |
| `/versuri/all/` | Every song, including seasonal ones |
| `/versuri/raw/`, `/versuri/rawChords/` | Full-screen projector views of the published song |

**Main API endpoints**

| Method | Endpoint | Auth |
| --- | --- | --- |
| `POST` | `/api/login`, `/api/logout` | Public |
| `GET` | `/api/me` | Public (reads the session) |
| `GET` | `/api/songs[?all=1]`, `/api/songs/:id` | Public |
| `POST`, `PUT`, `DELETE` | `/api/songs`, `/api/songs/:id`, `/api/songs/:id/chords`, `/api/songs/:id/sang` | Admin |
| `GET` | `/api/selected`, `/api/selected/full`, `/api/selected/export` | Public |
| `POST`, `PUT`, `DELETE` | `/api/selected`, `/api/selected/reorder`, `/api/selected/:id` | Admin |
| `GET` | `/api/services`, `/api/services/:id/{songs,full,export}` | Public |
| `POST`, `PUT`, `DELETE` | `/api/services`, `/api/services/:id/{songs,reorder}` | Admin |
| `GET` / `POST` | `/api/published` | Public / Admin |

**Security**

- Passwords are PBKDF2-SHA-256 hashes (100,000 iterations, random salt) and are checked
  with Web Crypto.
- A session is a signed token (`base64(payload).hmac-sha256`) in a
  `HttpOnly; Secure; SameSite=Lax` cookie that lasts 7 days. The Worker keeps no
  server-side session state.
- Every SQL statement uses bound parameters.
- Each login is recorded in `history` with the client IP (`CF-Connecting-IP`).
- The MCP token is compared in constant time.

## Database design

D1 is SQLite at the edge. The first tables were migrated from the original MySQL
database (`scripts/convert-dump.js`). Later additions are made by the Worker itself
the first time they are needed (`CREATE TABLE IF NOT EXISTS`, plus an `ALTER TABLE`
when `PRAGMA table_info` shows a missing column), so a deploy never needs a separate
migration step.

```mermaid
erDiagram
    SONGS ||--o{ SONG_CHORDS_NEW : "has chords per line"
    SONGS ||--o{ SONGS_METRICS : "sung on"
    SONGS ||--o{ SONGS_SELECTED : "in current list"
    SONGS ||--o{ SERVICE_SONGS : "planned in"
    SERVICES ||--o{ SERVICE_SONGS : "contains"
    SONGS ||--o| PUBLISHED_SONG : "on the projector"
    users ||--o{ history : "logins"

    SONGS {
        int songId PK
        text songName UK
        text songContent "lyrics, stanzas split by blank lines"
        text songType "obste, nastere, paste, seceris, ..."
        int songIsActive
        text baseKey "original key, e.g. D or Em"
        text snoozedUntil "left out of suggestions until this date"
        int recommendDisabled
        text addDateTime
        text lastUpdated
    }
    SONG_CHORDS_NEW {
        int id PK
        int songId FK
        int stanzaNumber
        int lineNumber
        text chords "UNIQUE(songId, stanzaNumber, lineNumber)"
    }
    SONGS_METRICS {
        int songId FK
        text sangDateTime
    }
    SONGS_SELECTED {
        int songId FK
        int songOrder
        text category
    }
    SERVICES {
        int serviceId PK
        text serviceDate "YYYY-MM-DD"
        text serviceName
    }
    SERVICE_SONGS {
        int serviceId PK, FK
        int songId PK, FK
        int songOrder
    }
    PUBLISHED_SONG {
        int id PK "always 1"
        int songId FK
    }
    users {
        int id PK
        text name UK
        text password "pbkdf2$iterations$salt$hash"
        text user_title
        text permission
    }
    history {
        int id PK
        text user
        text ipaddress
        text time
    }
```

Design notes:

- **Chords are kept apart from lyrics**, one row per (stanza, line). Lyrics stay clean
  for projection and export, and chords can be edited and transposed on their own.
  The `UNIQUE` key makes saving a chord line an upsert (`ON CONFLICT … DO UPDATE`).
- **The sing history is append-only** (`SONGS_METRICS`). "Times sung" and "last sung"
  are worked out with `GROUP BY` when needed, which the song rotation and the MCP
  suggestions rely on.
- **Several statements are sent together** with `env.DB.batch()`, so a whole song list
  with its chords loads in one database round trip.

## Running locally

Needs Node.js 22 or newer.

```bash
npm test                 # unit tests, no Cloudflare account needed
npx wrangler dev         # local Worker + local D1 at http://localhost:8787
```

`wrangler dev` uses a local, empty D1 database. To load a copy of the real data:

```bash
npx wrangler d1 export bsperanta-versuri --remote --output d1/data.sql
npx wrangler d1 execute bsperanta-versuri --local --file d1/data.sql
```

Local secrets go in `.dev.vars`, which git ignores:

```
SESSION_SECRET=any-long-random-string
MCP_TOKEN=another-long-random-string
```

## Tests

`test/worker.test.mjs` uses Node's built-in test runner (`node:test`), so there is
nothing to install. It runs the real Worker `fetch` handler against an in-memory fake
of D1 and the assets binding. The tests cover:

- routing, 404s, and turning errors into JSON 500s;
- login against a PBKDF2 hash, the session cookie's flags, and that tampered, wrongly
  signed or expired sessions are rejected;
- admin-only writes refused for visitors and non-admins;
- deleting a song cascades across every table;
- the ZIP export, parsed back and checked against `zlib.crc32`;
- the MCP endpoint's token check.

## Deployment

Deployment is continuous, from `.github/workflows/deploy.yml`:

1. On every push and pull request, the **test** job runs `npm test` on Node 22.
2. On a push to `main`, once the tests pass, the **deploy** job runs
   `cloudflare/wrangler-action`. It uploads the Worker and the static assets with
   `wrangler deploy`, and the new version is live worldwide within seconds.

The repository needs these GitHub Actions secrets: `CLOUDFLARE_API_TOKEN` (Workers and D1
edit permissions) and `CLOUDFLARE_ACCOUNT_ID`.

Secrets the Worker reads at runtime, set once with `wrangler secret put <NAME>`:

| Secret | Used for |
| --- | --- |
| `SESSION_SECRET` | HMAC key for session cookies |
| `MCP_TOKEN` | Bearer token for the `/mcp` endpoint |

`wrangler.toml` binds the D1 database as `DB` and the repository root as `ASSETS`. The
custom domain is attached to the Worker in the Cloudflare dashboard. To deploy by hand:
`npx wrangler deploy`.

## Repository layout

```
src/worker.js        Worker entry: routing, REST API, auth, ZIP export
src/mcp.js           MCP server (Sunday song planning tools)
index.html, contact/ Church pages
versuri/             Songs app, projector views, service worker
assets/              Shared CSS and theme script
scripts/             One-off migration tools (MySQL → D1, key extraction)
test/                Node test suite
.github/workflows/   CI: test, then deploy to Cloudflare
```

## Tech stack

JavaScript (ES modules) · Cloudflare Workers · Cloudflare D1 (SQLite) · Web Crypto ·
Model Context Protocol · Bootstrap 5.3 · Service Workers · GitHub Actions · Node test runner
