// Tests for the Worker (src/worker.js), run with Node's built-in test runner:
//   npm test
// D1 and the static-assets binding are replaced by small in-memory fakes, so the
// tests need no Cloudflare account, no wrangler and no network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { crc32 } from "node:zlib";
import worker from "../src/worker.js";

const SECRET = "test-session-secret";
const SONG_COLUMNS = ["songId", "songName", "songContent", "songType", "songIsActive", "lastUpdated",
  "addDateTime", "baseKey", "snoozedUntil", "recommendDisabled"];

// A fake D1 database. `answer(sql, args)` returns the rows for a query; every
// statement that runs is recorded in `calls`.
function fakeDb(answer = () => undefined) {
  const calls = [];
  const respond = (sql, args) => {
    calls.push({ sql, args });
    if (sql.startsWith("PRAGMA table_info(SONGS)")) return SONG_COLUMNS.map((name) => ({ name }));
    return answer(sql, args);
  };
  const statement = (sql, args = []) => ({
    sql,
    args,
    bind: (...bound) => statement(sql, bound),
    first: async () => respond(sql, args) ?? null,
    all: async () => ({ results: respond(sql, args) ?? [] }),
    run: async () => (respond(sql, args), { success: true }),
  });
  return {
    calls,
    prepare: (sql) => statement(sql),
    batch: async (statements) => Promise.all(statements.map((s) => s.all())),
  };
}

function makeEnv(answer) {
  const assetRequests = [];
  return {
    SESSION_SECRET: SECRET,
    DB: fakeDb(answer),
    ASSETS: { fetch: async (req) => (assetRequests.push(new URL(req.url).pathname), new Response("asset")) },
    assetRequests,
  };
}

function call(env, path, { method = "GET", body, cookie, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers["Content-Type"] = "application/json";
  }
  if (cookie) init.headers.Cookie = `session=${cookie}`;
  return worker.fetch(new Request(`https://example.test${path}`, init), env);
}

// A session cookie signed the way the Worker signs it.
function sessionCookie(payload, secret = SECRET) {
  const body = btoa(JSON.stringify(payload));
  const sig = createHmac("sha256", secret).update(body).digest("hex");
  return `${body}.${sig}`;
}

const inAnHour = () => Math.floor(Date.now() / 1000) + 3600;
const adminCookie = () => sessionCookie({ name: "ana", title: "Admin", permission: "admin", exp: inAnHour() });
const memberCookie = () => sessionCookie({ name: "ion", title: "Member", permission: "view", exp: inAnHour() });

function hashPassword(plaintext, iterations = 1000) {
  const salt = randomBytes(16);
  const hash = pbkdf2Sync(plaintext, salt, iterations, 32, "sha256");
  return `pbkdf2$${iterations}$${salt.toString("hex")}$${hash.toString("hex")}`;
}

// ---------- routing ----------

test("non-API paths are served from static assets", async () => {
  const env = makeEnv();
  const res = await call(env, "/versuri/");
  assert.equal(await res.text(), "asset");
  assert.deepEqual(env.assetRequests, ["/versuri/"]);
});

test("unknown API routes return 404 JSON", async () => {
  const res = await call(makeEnv(), "/api/nope");
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: "Not found" });
});

test("a database failure becomes a 500 JSON error", async () => {
  const env = makeEnv((sql) => {
    if (sql.includes("FROM SONGS s")) throw new Error("D1 is down");
  });
  const res = await call(env, "/api/songs");
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: "D1 is down" });
});

// ---------- login and sessions ----------

test("login checks the PBKDF2 password and sets an HttpOnly session cookie", async () => {
  const user = { name: "Ana", password: hashPassword("correct horse"), user_title: "Admin", permission: "admin" };
  const env = makeEnv((sql) => (sql.includes("FROM users") ? user : undefined));

  const wrong = await call(env, "/api/login", { method: "POST", body: { username: "ana", password: "nope" } });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers.get("Set-Cookie"), null);

  const ok = await call(env, "/api/login", { method: "POST", body: { username: "ana", password: "correct horse" } });
  assert.equal(ok.status, 200);
  const setCookie = ok.headers.get("Set-Cookie");
  assert.match(setCookie, /^session=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800$/);

  // The login is written to the history table with the caller's IP.
  const history = env.DB.calls.find((c) => c.sql.startsWith("INSERT INTO history"));
  assert.deepEqual(history.args, ["Ana", "unknown"]);

  // The cookie it issued is accepted by /api/me.
  const token = setCookie.match(/^session=([^;]+)/)[1];
  const me = await (await call(env, "/api/me", { cookie: token })).json();
  assert.deepEqual(me, { loggedIn: true, username: "Ana", title: "Admin", permission: "admin" });
});

test("login without credentials is a 400", async () => {
  const res = await call(makeEnv(), "/api/login", { method: "POST", body: { username: "ana" } });
  assert.equal(res.status, 400);
});

test("/api/me rejects missing, tampered, foreign and expired sessions", async () => {
  const env = makeEnv();
  const loggedOut = { loggedIn: false };
  const valid = adminCookie();
  const [body, sig] = valid.split(".");
  const forged = btoa(JSON.stringify({ name: "x", permission: "admin", exp: inAnHour() }));

  assert.deepEqual(await (await call(env, "/api/me")).json(), loggedOut);
  assert.deepEqual(await (await call(env, "/api/me", { cookie: `${forged}.${sig}` })).json(), loggedOut);
  assert.deepEqual(await (await call(env, "/api/me", { cookie: `${body}.${"0".repeat(64)}` })).json(), loggedOut);
  const otherKey = sessionCookie({ name: "x", permission: "admin", exp: inAnHour() }, "another-secret");
  assert.deepEqual(await (await call(env, "/api/me", { cookie: otherKey })).json(), loggedOut);
  const expired = sessionCookie({ name: "x", permission: "admin", exp: Math.floor(Date.now() / 1000) - 1 });
  assert.deepEqual(await (await call(env, "/api/me", { cookie: expired })).json(), loggedOut);

  assert.equal((await (await call(env, "/api/me", { cookie: valid })).json()).loggedIn, true);
});

test("logout clears the session cookie", async () => {
  const res = await call(makeEnv(), "/api/logout", { method: "POST" });
  assert.match(res.headers.get("Set-Cookie"), /^session=; .*Max-Age=0$/);
});

// ---------- authorization ----------

test("changing songs needs an admin session", async () => {
  const song = { name: "Cântare nouă", content: "Vers 1", type: "obste", baseKey: "  Em  " };
  for (const cookie of [undefined, memberCookie()]) {
    const env = makeEnv();
    const res = await call(env, "/api/songs", { method: "POST", body: song, cookie });
    assert.equal(res.status, 401);
    assert.ok(!env.DB.calls.some((c) => c.sql.startsWith("INSERT INTO SONGS")), "nothing was written");
  }

  const env = makeEnv();
  const res = await call(env, "/api/songs", { method: "POST", body: song, cookie: adminCookie() });
  assert.equal(res.status, 200);
  const insert = env.DB.calls.find((c) => c.sql.startsWith("INSERT INTO SONGS"));
  assert.deepEqual(insert.args, ["Cântare nouă", "Vers 1", "obste", "Em"], "base key is trimmed");
});

test("deleting a song removes its rows from every table", async () => {
  const env = makeEnv();
  const res = await call(env, "/api/songs/7", { method: "DELETE", cookie: adminCookie() });
  assert.equal(res.status, 200);
  for (const table of ["SONG_CHORDS_NEW", "SONGS_METRICS", "SONGS_SELECTED", "SONGS", "SERVICE_SONGS"]) {
    const del = env.DB.calls.find((c) => c.sql.startsWith(`DELETE FROM ${table} `));
    assert.ok(del, `deletes from ${table}`);
    assert.deepEqual(del.args, [7]);
  }
});

test("creating a service validates the date", async () => {
  const res = await call(makeEnv(), "/api/services", {
    method: "POST",
    body: { date: "25/12/2026", name: "Crăciun" },
    cookie: adminCookie(),
  });
  assert.equal(res.status, 400);
});

// ---------- song list ----------

test("the song list hides seasonal types unless all=1", async () => {
  const env = makeEnv(() => []);
  await call(env, "/api/songs");
  await call(env, "/api/songs?all=1");
  const [active, all] = env.DB.calls.filter((c) => c.sql.includes("FROM SONGS s"));
  assert.match(active.sql, /songType NOT IN \(\?,\?,\?,\?\)/);
  assert.deepEqual(active.args, ["nastere", "paste", "seceris", "none"]);
  assert.doesNotMatch(all.sql, /NOT IN/);
});

// ---------- zip export ----------

// Reads the entries of an uncompressed ("stored") zip file.
function readZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = bytes.length - 22;
  assert.equal(view.getUint32(eocd, true), 0x06054b50, "end-of-central-directory record");
  const count = view.getUint16(eocd + 10, true);
  let pos = view.getUint32(eocd + 16, true);
  const entries = [];
  for (let i = 0; i < count; i++) {
    assert.equal(view.getUint32(pos, true), 0x02014b50, "central directory header");
    const crc = view.getUint32(pos + 16, true);
    const size = view.getUint32(pos + 20, true);
    const nameLen = view.getUint16(pos + 28, true);
    const localOffset = view.getUint32(pos + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    assert.equal(view.getUint32(localOffset, true), 0x04034b50, "local file header");
    const dataStart = localOffset + 30 + view.getUint16(localOffset + 26, true);
    const data = bytes.subarray(dataStart, dataStart + size);
    entries.push({ name, crc, text: new TextDecoder().decode(data), crcOk: crc32(data) === crc });
    pos += 46 + nameLen;
  }
  return entries;
}

test("selected songs export as a valid zip of text files", async () => {
  const songs = [
    { songId: 1, songName: "Isus/Hristos: Domnul?", songContent: "Strofa 1\nStrofa 2" },
    { songId: 2, songName: "Măreț e Dumnezeu", songContent: "Vers cu diacritice: ăîșțâ" },
  ];
  const env = makeEnv((sql) => (sql.includes("FROM SONGS s, SONGS_SELECTED") ? songs : undefined));
  const res = await call(env, "/api/selected/export");
  assert.equal(res.headers.get("Content-Type"), "application/zip");
  assert.equal(res.headers.get("Content-Disposition"), 'attachment; filename="selected-songs.zip"');

  const entries = readZip(new Uint8Array(await res.arrayBuffer()));
  assert.deepEqual(entries.map((e) => e.name), ["IsusHristos Domnul.txt", "Măreț e Dumnezeu.txt"]);
  assert.deepEqual(entries.map((e) => e.text), songs.map((s) => s.songContent));
  assert.ok(entries.every((e) => e.crcOk), "every CRC-32 matches its data");
});

// ---------- MCP endpoint ----------

test("the MCP endpoint needs its token", async () => {
  const rpc = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const notConfigured = await call(makeEnv(), "/mcp", { method: "POST", body: rpc });
  assert.equal(notConfigured.status, 503);

  const env = { ...makeEnv(() => []), MCP_TOKEN: "s3cret" };
  const wrong = await call(env, "/mcp", { method: "POST", body: rpc, headers: { Authorization: "Bearer nope" } });
  assert.equal(wrong.status, 401);

  const right = await call(env, "/mcp", { method: "POST", body: rpc, headers: { Authorization: "Bearer s3cret" } });
  assert.equal(right.status, 200);
  const { result } = await right.json();
  assert.ok(result.tools.some((t) => t.name === "suggest_sunday_songs"));
});
