import { handleMcp, today } from "./mcp.js";
import { NOTE_KINDS, cleanNote, insertNote, serviceNotes } from "./notes.js";
import { programTableSql, getProgram, cleanProgram, saveProgram, cleanNotice, NOTICE_MAX } from "./program.js";
import {
  SHARE_PARAM, createShareLink, findShareLink, shareLinkIsLive, listShareLinks, revokeShareLink, shareSessionPayload,
} from "./share.js";
import { publishLive, liveState, openLiveSocket } from "./live.js";

const SESSION_COOKIE = "session";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // admins: 7 days, then they sign in again
// Everyone else (the tablets): 30 days, started over when the site is opened.
const READER_SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;
const RENEW_AFTER_SECONDS = 60 * 60 * 24; // at most one renewal a day

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(files) {
  const enc = new TextEncoder();
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const { name, data } of files) {
    const nameBytes = enc.encode(name);
    const crc = crc32(data);
    const size = data.length;

    const localHeader = new DataView(new ArrayBuffer(30));
    localHeader.setUint32(0, 0x04034b50, true);
    localHeader.setUint16(4, 20, true);
    localHeader.setUint16(6, 0, true);
    localHeader.setUint16(8, 0, true);
    localHeader.setUint16(10, 0, true);
    localHeader.setUint16(12, 0, true);
    localHeader.setUint32(14, crc, true);
    localHeader.setUint32(18, size, true);
    localHeader.setUint32(22, size, true);
    localHeader.setUint16(26, nameBytes.length, true);
    localHeader.setUint16(28, 0, true);
    localChunks.push(new Uint8Array(localHeader.buffer), nameBytes, data);

    const centralHeader = new DataView(new ArrayBuffer(46));
    centralHeader.setUint32(0, 0x02014b50, true);
    centralHeader.setUint16(4, 20, true);
    centralHeader.setUint16(6, 20, true);
    centralHeader.setUint16(8, 0, true);
    centralHeader.setUint16(10, 0, true);
    centralHeader.setUint16(12, 0, true);
    centralHeader.setUint16(14, 0, true);
    centralHeader.setUint32(16, crc, true);
    centralHeader.setUint32(20, size, true);
    centralHeader.setUint32(24, size, true);
    centralHeader.setUint16(28, nameBytes.length, true);
    centralHeader.setUint16(30, 0, true);
    centralHeader.setUint16(32, 0, true);
    centralHeader.setUint16(34, 0, true);
    centralHeader.setUint16(36, 0, true);
    centralHeader.setUint32(38, 0, true);
    centralHeader.setUint32(42, offset, true);
    centralChunks.push(new Uint8Array(centralHeader.buffer), nameBytes);

    offset += 30 + nameBytes.length + size;
  }

  const centralSize = centralChunks.reduce((sum, c) => sum + c.length, 0);
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(4, 0, true);
  eocd.setUint16(6, 0, true);
  eocd.setUint16(8, files.length, true);
  eocd.setUint16(10, files.length, true);
  eocd.setUint32(12, centralSize, true);
  eocd.setUint32(16, offset, true);
  eocd.setUint16(20, 0, true);

  const totalLen = offset + centralSize + 22;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const chunk of [...localChunks, ...centralChunks, new Uint8Array(eocd.buffer)]) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}

function bufToHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBuf(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
  return bytes;
}

async function verifyPassword(stored, plaintext) {
  const [scheme, iterStr, saltHex, hashHex] = stored.split("$");
  if (scheme !== "pbkdf2") return false;
  const iterations = parseInt(iterStr, 10);
  const salt = hexToBuf(saltHex);
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey("raw", enc.encode(plaintext), "PBKDF2", false, ["deriveBits"]);
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    keyMaterial,
    256
  );
  return bufToHex(derived) === hashHex;
}

async function signSession(payload, secret) {
  const body = btoa(JSON.stringify(payload));
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(body));
  return `${body}.${bufToHex(sig)}`;
}

async function verifySession(token, secret) {
  if (!token || !token.includes(".")) return null;
  const [body, sig] = token.split(".");
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const expected = bufToHex(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
  if (expected !== sig) return null;
  try {
    const payload = JSON.parse(atob(body));
    if (payload.exp < Date.now() / 1000) return null;
    return payload;
  } catch {
    return null;
  }
}

function getCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  const match = header.match(new RegExp(`${name}=([^;]+)`));
  return match ? match[1] : null;
}

async function getSessionUser(request, env) {
  const token = getCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const user = await verifySession(token, env.SESSION_SECRET);
  // A session opened by a share link ends when the link is revoked.
  if (user && user.shareLinkId && !(await shareLinkIsLive(env, user.shareLinkId))) return null;
  return user;
}

function sessionCookie(token, maxAge) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.max(0, Math.floor(maxAge))}`;
}

// POST /api/share/open {key}: a page opened with ?apikey=<key> sends the key
// here (assets/share-link.js); a valid key signs the visitor in as a guest
// until the link expires. Pages are served without running the worker, so
// this cannot happen on the page request itself.
async function openShareLink(request, env) {
  const { key } = await request.json().catch(() => ({}));
  const link = await findShareLink(env, typeof key === "string" ? key : "");
  if (!link) return json({ error: "This link has expired or was revoked." }, 400);
  const payload = shareSessionPayload(link);
  return json({ ok: true }, 200, {
    "Set-Cookie": sessionCookie(await signSession(payload, env.SESSION_SECRET), payload.exp - Date.now() / 1000),
  });
}

function sessionTtl(user) {
  return isAdmin(user) ? SESSION_TTL_SECONDS : READER_SESSION_TTL_SECONDS;
}

// Identifies the password a session was opened with, without revealing it:
// changing the password stops the older sessions from being renewed.
async function passwordMark(storedPassword) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(storedPassword));
  return bufToHex(buf).slice(0, 16);
}

// The session of a users row: its payload and the cookie that carries it.
async function accountSession(env, row) {
  const ttl = sessionTtl(row);
  const payload = {
    name: row.name,
    title: row.user_title,
    permission: row.permission,
    pw: await passwordMark(row.password),
    exp: Math.floor(Date.now() / 1000) + ttl,
  };
  return { payload, cookie: sessionCookie(await signSession(payload, env.SESSION_SECRET), ttl) };
}

// Starts a reader's 30 days over, with the account as it is now. Null when
// there is nothing to renew: admins, guest links (they end when the link does),
// a session renewed today, or an account that was removed or has a new password.
// Sessions from before `pw` existed are renewed once without that check.
async function renewSession(env, user) {
  if (isAdmin(user) || user.shareLinkId) return null;
  if (user.exp - Date.now() / 1000 > READER_SESSION_TTL_SECONDS - RENEW_AFTER_SECONDS) return null;
  const row = await env.DB.prepare("SELECT name, password, user_title, permission FROM users WHERE name = ?").bind(user.name).first();
  if (!row || isAdmin(row)) return null;
  if (user.pw && user.pw !== (await passwordMark(row.password))) return null;
  return accountSession(env, row);
}

function isAdmin(user) {
  return !!user && typeof user.permission === "string" && user.permission.includes("admin");
}

// Who may read the songs, lists and programs: accounts whose permission has
// one of these words (e.g. "cart, youth member"), and admins.
const READ_PERMISSIONS = ["member", "band", "choir", "guest", "admin"];
function canReadSongs(user) {
  if (!user || typeof user.permission !== "string") return false;
  const words = user.permission.toLowerCase().split(/[\s,]+/);
  return isAdmin(user) || READ_PERMISSIONS.some((w) => words.includes(w));
}

async function requireAdmin(request, env) {
  const user = await getSessionUser(request, env);
  if (!isAdmin(user)) return null;
  return user;
}

function getRealIp(request) {
  return request.headers.get("CF-Connecting-IP") || "unknown";
}

const ACTIVE_SONG_TYPE_EXCLUDE = ["nastere", "paste", "seceris", "none"];

// Pre-planned services: a dated, named song list (e.g. 2026-12-25 "Crăciun").
// Tables are created on first use, so no manual D1 migration is needed.
let serviceTablesReady = false;
async function ensureServiceTables(env) {
  if (serviceTablesReady) return;
  await env.DB.batch([
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS SERVICES (
         serviceId INTEGER PRIMARY KEY AUTOINCREMENT,
         serviceDate TEXT NOT NULL,
         serviceName TEXT NOT NULL DEFAULT '',
         createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
       )`
    ),
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS SERVICE_SONGS (
         serviceId INTEGER NOT NULL,
         songId INTEGER NOT NULL,
         songOrder INTEGER NOT NULL,
         PRIMARY KEY (serviceId, songId)
       )`
    ),
    // Bible verses and comments shown above a song, for one service only: the
    // same song on another Sunday has its own (or none).
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS SERVICE_NOTES (
         noteId INTEGER PRIMARY KEY AUTOINCREMENT,
         serviceId INTEGER NOT NULL,
         songId INTEGER NOT NULL,
         kind TEXT NOT NULL CHECK (kind IN ('verse', 'comment')),
         reference TEXT NOT NULL DEFAULT '',
         content TEXT NOT NULL DEFAULT '',
         noteOrder INTEGER NOT NULL,
         createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
       )`
    ),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS SERVICE_NOTES_BY_SERVICE ON SERVICE_NOTES (serviceId, songId)"),
    // The running order: songs and the moments between them (see program.js).
    env.DB.prepare(programTableSql()),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS SERVICE_PROGRAM_BY_SERVICE ON SERVICE_PROGRAM (serviceId, itemOrder)"),
  ]);
  // SERVICES.notice: a message shown at the top of the program and versuri
  // pages for that service (e.g. a change of order). Added on first use.
  const { results: cols } = await env.DB.prepare("PRAGMA table_info(SERVICES)").all();
  if (!cols.some((c) => c.name === "notice")) {
    await env.DB.prepare("ALTER TABLE SERVICES ADD COLUMN notice TEXT NOT NULL DEFAULT ''").run();
  }
  // SERVICES.deletedAt: set when a service is deleted. The row, its songs, notes
  // and program stay in the database; clear it to bring the service back.
  if (!cols.some((c) => c.name === "deletedAt")) {
    await env.DB.prepare("ALTER TABLE SERVICES ADD COLUMN deletedAt TEXT").run();
  }
  serviceTablesReady = true;
}

function zipResponse(songs, filename) {
  const enc = new TextEncoder();
  const files = songs.map((s) => {
    const safeName = s.songName.replace(/[\\/:*?"<>|]/g, "").trim();
    return { name: `${safeName}.txt`, data: enc.encode(s.songContent) };
  });
  return new Response(buildZip(files), {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${filename}"`,
    },
  });
}

// SONGS.baseKey: the song's original key (e.g. "D", "Em"), kept apart from the
// title and lyrics so it is never exported. Added on first use if missing.
let songColumnsReady = false;
async function ensureSongColumns(env) {
  if (songColumnsReady) return;
  const { results } = await env.DB.prepare("PRAGMA table_info(SONGS)").all();
  const has = (name) => results.some((c) => c.name === name);
  if (!has("baseKey")) {
    await env.DB.prepare("ALTER TABLE SONGS ADD COLUMN baseKey TEXT").run();
  }
  // Sunday planning (used by the MCP server): a song is left out of Sunday
  // suggestions until snoozedUntil (YYYY-MM-DD), or for good while
  // recommendDisabled = 1. Neither hides the song anywhere else.
  if (!has("snoozedUntil")) {
    await env.DB.prepare("ALTER TABLE SONGS ADD COLUMN snoozedUntil TEXT").run();
  }
  if (!has("recommendDisabled")) {
    await env.DB.prepare("ALTER TABLE SONGS ADD COLUMN recommendDisabled INTEGER NOT NULL DEFAULT 0").run();
  }
  // First-Sunday theme (Jesus's suffering and our salvation through His
  // sacrifice): 1 = about it, 0 = not, NULL = not decided (lyrics are guessed).
  if (!has("sacrificeTheme")) {
    await env.DB.prepare("ALTER TABLE SONGS ADD COLUMN sacrificeTheme INTEGER").run();
  }
  // The congregational song type was renamed from "obste" to "comune".
  await env.DB.prepare("UPDATE SONGS SET songType = 'comune' WHERE songType = 'obste'").run();
  songColumnsReady = true;
}

function cleanKey(key) {
  return typeof key === "string" ? key.trim().slice(0, 10) : "";
}

// Every song of a list with its chords, in one response, so the page can show
// the whole list without further network calls. idsSql selects the songIds.
async function fullSongs(env, idsSql, binds) {
  const [songs, chords] = await env.DB.batch([
    env.DB.prepare(`SELECT * FROM SONGS WHERE songId IN (${idsSql})`).bind(...binds),
    env.DB.prepare(
      `SELECT songId, stanzaNumber, lineNumber, chords FROM SONG_CHORDS_NEW
       WHERE songId IN (${idsSql}) ORDER BY songId, stanzaNumber, lineNumber`
    ).bind(...binds),
  ]);
  const bySong = {};
  for (const c of chords.results) {
    (bySong[c.songId] ||= []).push({ stanzaNumber: c.stanzaNumber, lineNumber: c.lineNumber, chords: c.chords });
  }
  return songs.results.map((s) => ({ ...s, chords: bySong[s.songId] || [] }));
}

async function handleServicesApi(request, env, url) {
  const { pathname } = url;
  const method = request.method;
  await ensureServiceTables(env);

  if (pathname === "/api/services" && method === "GET") {
    // Today's and upcoming services; ?all=1 adds the past ones. Never deleted ones.
    const all = url.searchParams.get("all") === "1";
    const { results } = await env.DB.prepare(
      `SELECT sv.serviceId, sv.serviceDate, sv.serviceName, sv.notice,
              (SELECT COUNT(*) FROM SERVICE_SONGS ss WHERE ss.serviceId = sv.serviceId) AS songCount
       FROM SERVICES sv
       WHERE sv.deletedAt IS NULL AND sv.serviceDate >= ?
       ORDER BY sv.serviceDate, sv.serviceId`
    )
      .bind(all ? "" : today())
      .all();
    return json(results);
  }

  if (pathname === "/api/services" && method === "POST") {
    if (!(await requireAdmin(request, env))) return json({ error: "Unauthorized" }, 401);
    const { date, name } = await request.json();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) return json({ error: "Invalid date" }, 400);
    const row = await env.DB.prepare(
      "INSERT INTO SERVICES (serviceDate, serviceName) VALUES (?, ?) RETURNING serviceId"
    )
      .bind(date, (name || "").trim())
      .first();
    return json({ ok: true, serviceId: row.serviceId });
  }

  const notesMatch = pathname.match(/^\/api\/services\/(\d+)\/notes(?:\/(\d+))?$/);
  if (notesMatch) return handleServiceNotes(request, env, parseInt(notesMatch[1], 10), notesMatch[2] ? parseInt(notesMatch[2], 10) : null);

  const programMatch = pathname.match(/^\/api\/services\/(\d+)\/program$/);
  if (programMatch) return handleServiceProgram(request, env, parseInt(programMatch[1], 10));

  const m = pathname.match(/^\/api\/services\/(\d+)(?:\/(songs|reorder|export|full)(?:\/(\d+))?)?$/);
  if (!m) return json({ error: "Not found" }, 404);
  const serviceId = parseInt(m[1], 10);
  const sub = m[2];
  const songId = m[3] ? parseInt(m[3], 10) : null;

  const service = await env.DB.prepare("SELECT * FROM SERVICES WHERE serviceId = ? AND deletedAt IS NULL").bind(serviceId).first();
  if (!service) return json({ error: "Service not found" }, 404);

  if (!sub && method === "DELETE") {
    if (!(await requireAdmin(request, env))) return json({ error: "Unauthorized" }, 401);
    // Only marked as deleted: nothing is removed from the database.
    await env.DB.prepare("UPDATE SERVICES SET deletedAt = CURRENT_TIMESTAMP WHERE serviceId = ?").bind(serviceId).run();
    return json({ ok: true });
  }

  if (sub === "songs" && !songId && method === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT s.songId, s.songName FROM SERVICE_SONGS ss JOIN SONGS s ON s.songId = ss.songId
       WHERE ss.serviceId = ? ORDER BY ss.songOrder`
    )
      .bind(serviceId)
      .all();
    return json(results);
  }

  if (sub === "full" && method === "GET") {
    return json(await fullSongs(env, "SELECT songId FROM SERVICE_SONGS WHERE serviceId = ?", [serviceId]));
  }

  if (sub === "export" && method === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT s.songId, s.songName, s.songContent FROM SERVICE_SONGS ss JOIN SONGS s ON s.songId = ss.songId
       WHERE ss.serviceId = ? ORDER BY ss.songOrder`
    )
      .bind(serviceId)
      .all();
    const label = `${service.serviceDate} ${service.serviceName}`.replace(/[^\w\- ]/g, "").trim().replace(/ +/g, "-");
    return zipResponse(results, `${label || "service"}.zip`);
  }

  if (!(await requireAdmin(request, env))) return json({ error: "Unauthorized" }, 401);

  if (sub === "songs" && !songId && method === "POST") {
    const body = await request.json();
    await env.DB.prepare(
      `INSERT OR IGNORE INTO SERVICE_SONGS (serviceId, songId, songOrder)
       VALUES (?, ?, (SELECT IFNULL(MAX(songOrder), 0) + 1 FROM SERVICE_SONGS WHERE serviceId = ?))`
    )
      .bind(serviceId, parseInt(body.songId, 10), serviceId)
      .run();
    return json({ ok: true });
  }

  if (sub === "songs" && songId && method === "DELETE") {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM SERVICE_NOTES WHERE serviceId = ? AND songId = ?").bind(serviceId, songId),
      env.DB.prepare("DELETE FROM SERVICE_PROGRAM WHERE serviceId = ? AND songId = ?").bind(serviceId, songId),
      env.DB.prepare("DELETE FROM SERVICE_SONGS WHERE serviceId = ? AND songId = ?").bind(serviceId, songId),
    ]);
    return json({ ok: true });
  }

  if (sub === "reorder" && method === "PUT") {
    const { songIds } = await request.json();
    await env.DB.batch(
      songIds.map((id, i) =>
        env.DB.prepare("UPDATE SERVICE_SONGS SET songOrder = ? WHERE serviceId = ? AND songId = ?").bind(i + 1, serviceId, id)
      )
    );
    return json({ ok: true });
  }

  return json({ error: "Not found" }, 404);
}

// /api/services/:id/notes       GET (everyone), POST {songId, kind, reference, content}
// /api/services/:id/notes/:note PUT {reference, content}, DELETE
async function handleServiceNotes(request, env, serviceId, noteId) {
  const method = request.method;
  const service = await env.DB.prepare("SELECT serviceId FROM SERVICES WHERE serviceId = ? AND deletedAt IS NULL").bind(serviceId).first();
  if (!service) return json({ error: "Service not found" }, 404);

  if (!noteId && method === "GET") return json(await serviceNotes(env, serviceId));

  if (!(await requireAdmin(request, env))) return json({ error: "Unauthorized" }, 401);
  const body = method === "DELETE" ? {} : await request.json();

  if (!noteId && method === "POST") {
    const songId = parseInt(body.songId, 10);
    if (!NOTE_KINDS.includes(body.kind)) return json({ error: "kind must be verse or comment" }, 400);
    const onList = await env.DB.prepare("SELECT 1 FROM SERVICE_SONGS WHERE serviceId = ? AND songId = ?").bind(serviceId, songId).first();
    if (!onList) return json({ error: "That song is not in this service" }, 400);
    const note = cleanNote(body.kind, body.reference, body.content);
    if (typeof note === "string") return json({ error: note }, 400);
    return json({ ok: true, noteId: await insertNote(env, serviceId, songId, body.kind, note.reference, note.content) });
  }

  const existing = noteId
    ? await env.DB.prepare("SELECT * FROM SERVICE_NOTES WHERE noteId = ? AND serviceId = ?").bind(noteId, serviceId).first()
    : null;
  if (!existing) return json({ error: "Not found" }, 404);

  if (method === "PUT") {
    const note = cleanNote(existing.kind, body.reference, body.content);
    if (typeof note === "string") return json({ error: note }, 400);
    await env.DB.prepare("UPDATE SERVICE_NOTES SET reference = ?, content = ? WHERE noteId = ?")
      .bind(note.reference, note.content, noteId)
      .run();
    return json({ ok: true });
  }

  if (method === "DELETE") {
    await env.DB.prepare("DELETE FROM SERVICE_NOTES WHERE noteId = ?").bind(noteId).run();
    return json({ ok: true });
  }

  return json({ error: "Not found" }, 404);
}

// /api/services/:id/program  GET (everyone): {service, items}
//                            PUT {items: [{kind: "song", songId, note} | {kind: "moment", title, note}]}
//                            replaces the whole program (admin).
async function handleServiceProgram(request, env, serviceId) {
  const service = await env.DB.prepare("SELECT * FROM SERVICES WHERE serviceId = ? AND deletedAt IS NULL").bind(serviceId).first();
  if (!service) return json({ error: "Service not found" }, 404);
  if (request.method === "GET") return json({ service, items: await getProgram(env, serviceId) });
  if (request.method !== "PUT") return json({ error: "Not found" }, 404);
  if (!(await requireAdmin(request, env))) return json({ error: "Unauthorized" }, 401);
  const body = await request.json();
  const items = await cleanProgram(env, body.items);
  if (typeof items === "string") return json({ error: items }, 400);
  // The notice is saved with the program when it is sent.
  if (body.notice !== undefined) {
    const notice = cleanNotice(body.notice);
    if (notice === null) return json({ error: `The notice is longer than ${NOTICE_MAX} characters.` }, 400);
    await env.DB.prepare("UPDATE SERVICES SET notice = ? WHERE serviceId = ?").bind(notice, serviceId).run();
  }
  await saveProgram(env, serviceId, items);
  return json({ ok: true, items: await getProgram(env, serviceId) });
}

async function handleApi(request, env, url) {
  const { pathname } = url;
  const method = request.method;
  await ensureSongColumns(env);

  // Songs are for members: every route needs a login except signing in and
  // out, and the one published song shown on the church screen (raw pages).
  const PUBLIC_ROUTES = ["/api/me", "/api/login", "/api/logout", "/api/published", "/api/published/song", "/api/share/open"];
  if (pathname === "/api/share/open" && method === "POST") return openShareLink(request, env);
  if (!PUBLIC_ROUTES.includes(pathname) || (pathname.startsWith("/api/published") && method !== "GET")) {
    const user = await getSessionUser(request, env);
    if (!user) return json({ error: "Login required", loginRequired: true }, 401);
    if (!canReadSongs(user)) return json({ error: "This account has no access to the songs", noAccess: true }, 403);
  }

  // The live channel (src/live.js): tablets that follow the published song.
  if (pathname === "/api/live/ws" && method === "GET") {
    return openLiveSocket(request, env, { admin: isAdmin(await getSessionUser(request, env)) });
  }
  if (pathname === "/api/live" && method === "GET") return json(await liveState(env));

  if (pathname === "/api/services" || pathname.startsWith("/api/services/")) {
    return handleServicesApi(request, env, url);
  }

  if (pathname === "/api/me" && method === "GET") {
    const user = await getSessionUser(request, env);
    if (!user) return json({ loggedIn: false });
    const renewed = await renewSession(env, user);
    const now = renewed ? renewed.payload : user;
    return json(
      { loggedIn: true, username: now.name, title: now.title, permission: now.permission, canRead: canReadSongs(now) },
      200,
      renewed ? { "Set-Cookie": renewed.cookie } : {}
    );
  }

  if (pathname === "/api/login" && method === "POST") {
    const { username, password } = await request.json();
    if (!username || !password) return json({ error: "Missing credentials" }, 400);
    const row = await env.DB.prepare(
      "SELECT name, password, user_title, permission FROM users WHERE LOWER(name) = LOWER(?)"
    )
      .bind(username)
      .first();
    if (!row || !(await verifyPassword(row.password, password))) {
      return json({ error: "Numele sau Parola este incorecta!" }, 401);
    }
    const { payload, cookie } = await accountSession(env, row);
    await env.DB.prepare("INSERT INTO history (user, ipaddress) VALUES (?, ?)")
      .bind(row.name, getRealIp(request))
      .run();
    return json(
      { loggedIn: true, username: row.name, title: row.user_title, permission: row.permission, canRead: canReadSongs(payload) },
      200,
      {
        "Set-Cookie": cookie,
      }
    );
  }

  if (pathname === "/api/logout" && method === "POST") {
    return json({ ok: true }, 200, {
      "Set-Cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
    });
  }

  if (pathname === "/api/songs" && method === "GET") {
    const showAll = url.searchParams.get("all") === "1";
    const typeFilter = showAll
      ? ""
      : `AND s.songType NOT IN (${ACTIVE_SONG_TYPE_EXCLUDE.map(() => "?").join(",")})`;
    const stmt = env.DB.prepare(
      `SELECT s.songId, s.songName, s.songType, s.baseKey, m.sangCount, m.lastSang
       FROM SONGS s
       LEFT JOIN (
         SELECT songId, COUNT(*) as sangCount, MAX(sangDateTime) as lastSang
         FROM SONGS_METRICS GROUP BY songId
       ) m ON s.songId = m.songId
       WHERE s.songIsActive = 1 ${typeFilter}
       ORDER BY s.songName`
    );
    const { results } = showAll ? await stmt.all() : await stmt.bind(...ACTIVE_SONG_TYPE_EXCLUDE).all();
    return json(results);
  }

  const songMatch = pathname.match(/^\/api\/songs\/(\d+)$/);
  if (songMatch && method === "GET") {
    const songId = parseInt(songMatch[1], 10);
    const song = await env.DB.prepare("SELECT * FROM SONGS WHERE songId = ?").bind(songId).first();
    if (!song) return json({ error: "Not found" }, 404);
    const { results: chords } = await env.DB.prepare(
      "SELECT stanzaNumber, lineNumber, chords FROM SONG_CHORDS_NEW WHERE songId = ? ORDER BY stanzaNumber, lineNumber"
    )
      .bind(songId)
      .all();
    return json({ ...song, chords });
  }

  if (songMatch && method === "PUT") {
    const admin = await requireAdmin(request, env);
    if (!admin) return json({ error: "Unauthorized" }, 401);
    const songId = parseInt(songMatch[1], 10);
    const { content, type, baseKey } = await request.json();
    await env.DB.prepare(
      "UPDATE SONGS SET songContent = ?, songType = ?, baseKey = COALESCE(?, baseKey), lastUpdated = CURRENT_TIMESTAMP WHERE songId = ?"
    )
      .bind(content, type || "other", baseKey === undefined ? null : cleanKey(baseKey), songId)
      .run();
    return json({ ok: true });
  }

  if (songMatch && method === "DELETE") {
    const admin = await requireAdmin(request, env);
    if (!admin) return json({ error: "Unauthorized" }, 401);
    const songId = parseInt(songMatch[1], 10);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM SONG_CHORDS_NEW WHERE songId = ?").bind(songId),
      env.DB.prepare("DELETE FROM SONGS_METRICS WHERE songId = ?").bind(songId),
      env.DB.prepare("DELETE FROM SONGS_SELECTED WHERE songId = ?").bind(songId),
      env.DB.prepare("DELETE FROM SONGS WHERE songId = ?").bind(songId),
    ]);
    await ensureServiceTables(env);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM SERVICE_NOTES WHERE songId = ?").bind(songId),
      env.DB.prepare("DELETE FROM SERVICE_PROGRAM WHERE songId = ?").bind(songId),
      env.DB.prepare("DELETE FROM SERVICE_SONGS WHERE songId = ?").bind(songId),
    ]);
    return json({ ok: true });
  }

  const chordsMatch = pathname.match(/^\/api\/songs\/(\d+)\/chords$/);
  if (chordsMatch && method === "POST") {
    const admin = await requireAdmin(request, env);
    if (!admin) return json({ error: "Unauthorized" }, 401);
    const songId = parseInt(chordsMatch[1], 10);
    const { entries } = await request.json();
    for (const e of entries) {
      await env.DB.prepare(
        `INSERT INTO SONG_CHORDS_NEW (songId, stanzaNumber, lineNumber, chords, updated)
         VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(songId, stanzaNumber, lineNumber) DO UPDATE SET chords = excluded.chords, updated = CURRENT_TIMESTAMP`
      )
        .bind(songId, e.stanza, e.line, e.chords)
        .run();
    }
    return json({ ok: true });
  }

  const sangMatch = pathname.match(/^\/api\/songs\/(\d+)\/sang$/);
  if (sangMatch && method === "POST") {
    const admin = await requireAdmin(request, env);
    if (!admin) return json({ error: "Unauthorized" }, 401);
    const songId = parseInt(sangMatch[1], 10);
    await env.DB.prepare("INSERT INTO SONGS_METRICS (songId, sangDateTime) VALUES (?, CURRENT_DATE)")
      .bind(songId)
      .run();
    return json({ ok: true });
  }

  if (pathname === "/api/songs" && method === "POST") {
    const admin = await requireAdmin(request, env);
    if (!admin) return json({ error: "Unauthorized" }, 401);
    const { name, content, type, baseKey } = await request.json();
    if (!name || !content) return json({ error: "Missing fields" }, 400);
    await env.DB.prepare(
      "INSERT INTO SONGS (songName, songContent, songType, baseKey, songIsActive, addDateTime) VALUES (?, ?, ?, ?, 1, CURRENT_TIMESTAMP)"
    )
      .bind(name, content, type || "other", cleanKey(baseKey))
      .run();
    return json({ ok: true });
  }

  if (pathname === "/api/selected" && method === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT s.songId, s.songName FROM SONGS s, SONGS_SELECTED se
       WHERE s.songId = se.songId ORDER BY se.songOrder`
    ).all();
    return json(results);
  }

  if (pathname === "/api/selected/full" && method === "GET") {
    return json(await fullSongs(env, "SELECT songId FROM SONGS_SELECTED", []));
  }

  if (pathname === "/api/selected/export" && method === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT s.songId, s.songName, s.songContent FROM SONGS s, SONGS_SELECTED se
       WHERE s.songId = se.songId ORDER BY se.songOrder`
    ).all();
    return zipResponse(results, "selected-songs.zip");
  }

  if (pathname === "/api/selected" && method === "POST") {
    const admin = await requireAdmin(request, env);
    if (!admin) return json({ error: "Unauthorized" }, 401);
    const { songId } = await request.json();
    const maxRow = await env.DB.prepare("SELECT IFNULL(MAX(songOrder), 0) + 1 as nextOrder FROM SONGS_SELECTED").first();
    await env.DB.prepare("INSERT INTO SONGS_SELECTED (songId, category, songOrder) VALUES (?, '', ?)")
      .bind(songId, maxRow.nextOrder)
      .run();
    return json({ ok: true });
  }

  if (pathname === "/api/selected/reorder" && method === "PUT") {
    const admin = await requireAdmin(request, env);
    if (!admin) return json({ error: "Unauthorized" }, 401);
    const { songIds } = await request.json();
    for (let i = 0; i < songIds.length; i++) {
      await env.DB.prepare("UPDATE SONGS_SELECTED SET songOrder = ? WHERE songId = ?")
        .bind(i + 1, songIds[i])
        .run();
    }
    return json({ ok: true });
  }

  const unselectMatch = pathname.match(/^\/api\/selected\/(\d+)$/);
  if (unselectMatch && method === "DELETE") {
    const admin = await requireAdmin(request, env);
    if (!admin) return json({ error: "Unauthorized" }, 401);
    const songId = parseInt(unselectMatch[1], 10);
    await env.DB.prepare("DELETE FROM SONGS_SELECTED WHERE songId = ?").bind(songId).run();
    return json({ ok: true });
  }

  if (pathname === "/api/published" && method === "GET") {
    const row = await env.DB.prepare("SELECT songId FROM PUBLISHED_SONG WHERE id = 1").first();
    return json({ songId: row ? row.songId : null });
  }

  // The published song itself, with its chords, for the church screen.
  if (pathname === "/api/published/song" && method === "GET") {
    const row = await env.DB.prepare("SELECT songId FROM PUBLISHED_SONG WHERE id = 1").first();
    if (!row || !row.songId) return json({ songId: null });
    const songs = await fullSongs(env, "SELECT ?", [row.songId]);
    return json(songs[0] ? { songId: row.songId, song: songs[0] } : { songId: null });
  }

  // Guest share links (admins): GET lists them, POST {days, label} makes one
  // (its key is shown only in this answer), DELETE /:id revokes one.
  const shareMatch = pathname.match(/^\/api\/share-links(?:\/(\d+))?$/);
  if (shareMatch) {
    const admin = await requireAdmin(request, env);
    if (!admin) return json({ error: "Unauthorized" }, 401);
    if (!shareMatch[1] && method === "GET") return json(await listShareLinks(env));
    if (!shareMatch[1] && method === "POST") {
      const body = await request.json().catch(() => ({}));
      try {
        const link = await createShareLink(env, { days: body.days, label: body.label, createdBy: admin.name });
        return json({ ok: true, ...link, param: SHARE_PARAM });
      } catch (e) {
        return json({ error: e.message }, 400);
      }
    }
    if (shareMatch[1] && method === "DELETE") {
      return json({ ok: await revokeShareLink(env, parseInt(shareMatch[1], 10)) });
    }
    return json({ error: "Not found" }, 404);
  }

  if (pathname === "/api/published" && method === "POST") {
    const admin = await requireAdmin(request, env);
    if (!admin) return json({ error: "Unauthorized" }, 401);
    // {songId, listId, steps}: the song, the list it was opened from (0 is
    // "Selected") and the semitones it is transposed by.
    const body = await request.json();
    const songId = parseInt(body.songId, 10);
    const song = await env.DB.prepare("SELECT songId, songName FROM SONGS WHERE songId = ?").bind(songId || 0).first();
    if (!song) return json({ error: "Song not found" }, 404);
    await env.DB.prepare(
      `INSERT INTO PUBLISHED_SONG (id, songId, updatedAt) VALUES (1, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(id) DO UPDATE SET songId = excluded.songId, updatedAt = CURRENT_TIMESTAMP`
    )
      .bind(songId)
      .run();
    // The church screen reads the table above; if the live channel fails, it
    // still changes, and the admin is told the tablets did not.
    try {
      const followers = await publishLive(env, {
        songId,
        songName: song.songName,
        listId: parseInt(body.listId, 10) || 0,
        steps: Math.max(-6, Math.min(6, parseInt(body.steps, 10) || 0)),
      });
      return json({ ok: true, followers });
    } catch (e) {
      console.error("live publish failed", e);
      return json({ ok: true, followers: null });
    }
  }

  return json({ error: "Not found" }, 404);
}

export { LiveRoom } from "./live.js";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      try {
        return await handleMcp(request, env, url, { ensureSongColumns, ensureServiceTables });
      } catch (err) {
        return json({ jsonrpc: "2.0", id: null, error: { code: -32603, message: err.message } }, 500);
      }
    }
    if (url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(request, env, url);
      } catch (err) {
        return json({ error: err.message }, 500);
      }
    }
    return env.ASSETS.fetch(request);
  },
};
