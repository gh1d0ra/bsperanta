// Guest share links: a page link with ?apikey=<key> signs the visitor in as a
// guest (read-only) until the link expires, without a username or password.
// Shared by the site (worker.js) and the MCP server (mcp.js).
//
// Only a SHA-256 hash of each key is stored. Opening a link sets the normal
// session cookie (marked with the link's id) and redirects to the same page
// without the key, so the key does not stay in the address bar or history.
// Revoking a link also ends the sessions it opened: getSessionUser checks it.

export const SHARE_PARAM = "apikey";
export const SHARE_DEFAULT_DAYS = 7;
export const SHARE_MAX_DAYS = 30;
const SHARE_PERMISSION = "guest";

let shareTableReady = false;
export async function ensureShareTable(env) {
  if (shareTableReady) return;
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS SHARE_LINKS (
       linkId INTEGER PRIMARY KEY AUTOINCREMENT,
       keyHash TEXT NOT NULL UNIQUE,
       label TEXT NOT NULL DEFAULT '',
       permission TEXT NOT NULL DEFAULT 'guest',
       createdBy TEXT NOT NULL DEFAULT '',
       createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
       expiresAt INTEGER NOT NULL,
       revoked INTEGER NOT NULL DEFAULT 0
     )`
  ).run();
  shareTableReady = true;
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function newKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Creates a link; returns { linkId, key, expiresAt } (the key is shown only now).
export async function createShareLink(env, { days, label, createdBy }) {
  await ensureShareTable(env);
  days = Math.round(Number(days) || SHARE_DEFAULT_DAYS);
  if (days < 1 || days > SHARE_MAX_DAYS) throw new Error(`days must be between 1 and ${SHARE_MAX_DAYS}.`);
  const key = newKey();
  const expiresAt = Math.floor(Date.now() / 1000) + days * 86400;
  const row = await env.DB.prepare(
    "INSERT INTO SHARE_LINKS (keyHash, label, permission, createdBy, expiresAt) VALUES (?, ?, ?, ?, ?) RETURNING linkId"
  )
    .bind(await sha256Hex(key), String(label || "").trim().slice(0, 100), SHARE_PERMISSION, String(createdBy || ""), expiresAt)
    .first();
  return { linkId: row.linkId, key, expiresAt };
}

// The link for a key, if it is still valid.
export async function findShareLink(env, key) {
  if (!key || key.length > 100) return null;
  await ensureShareTable(env);
  const link = await env.DB.prepare("SELECT * FROM SHARE_LINKS WHERE keyHash = ?").bind(await sha256Hex(key)).first();
  return link && isLive(link) ? link : null;
}

export async function shareLinkIsLive(env, linkId) {
  await ensureShareTable(env);
  const link = await env.DB.prepare("SELECT * FROM SHARE_LINKS WHERE linkId = ?").bind(linkId).first();
  return !!link && isLive(link);
}

function isLive(link) {
  return !link.revoked && link.expiresAt > Date.now() / 1000;
}

export async function listShareLinks(env) {
  await ensureShareTable(env);
  const { results } = await env.DB.prepare(
    "SELECT linkId, label, createdBy, createdAt, expiresAt, revoked FROM SHARE_LINKS ORDER BY linkId DESC LIMIT 50"
  ).all();
  return results.map((l) => ({ ...l, live: isLive(l) }));
}

export async function revokeShareLink(env, linkId) {
  await ensureShareTable(env);
  const res = await env.DB.prepare("UPDATE SHARE_LINKS SET revoked = 1 WHERE linkId = ?").bind(linkId).run();
  return res.meta.changes > 0;
}

// The session a link opens: a guest, until the link expires.
export function shareSessionPayload(link) {
  return {
    name: "guest-link",
    title: link.label ? `Guest (${link.label})` : "Guest",
    permission: link.permission,
    shareLinkId: link.linkId,
    exp: link.expiresAt,
  };
}
