// The running order of a service (SERVICE_PROGRAM): its songs with the other
// moments between them (welcome, prayer, sermon...), shown at /program/.
// Shared by the site API (worker.js) and the MCP server (mcp.js).
//
// A "song" item points at a song of the site; a "moment" item is only text.
// Either can carry a note, e.g. "Grup", "Flaut" or who leads it. Saving a
// program also adds its songs to the service's song list (SERVICE_SONGS) and
// puts that list in the program's order, so the versuri page and the
// ProPresenter export follow the program.

export const PROGRAM_KINDS = ["song", "moment"];
export const NOTICE_MAX = 1000;

// A service's notice (SERVICES.notice), trimmed; null when it is too long.
// An empty notice clears it.
export function cleanNotice(text) {
  const notice = typeof text === "string" ? text.replace(/\r\n?/g, "\n").trim() : "";
  return notice.length > NOTICE_MAX ? null : notice;
}
const TITLE_MAX = 200;
const NOTE_MAX = 500;
const ITEMS_MAX = 100;

export function programTableSql() {
  return `CREATE TABLE IF NOT EXISTS SERVICE_PROGRAM (
     itemId INTEGER PRIMARY KEY AUTOINCREMENT,
     serviceId INTEGER NOT NULL,
     itemOrder INTEGER NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('song', 'moment')),
     songId INTEGER,
     title TEXT NOT NULL DEFAULT '',
     note TEXT NOT NULL DEFAULT ''
   )`;
}

export async function getProgram(env, serviceId) {
  const { results } = await env.DB.prepare(
    `SELECT p.itemId, p.kind, p.songId, p.title, p.note, s.songName, s.baseKey
     FROM SERVICE_PROGRAM p LEFT JOIN SONGS s ON s.songId = p.songId
     WHERE p.serviceId = ? ORDER BY p.itemOrder, p.itemId`
  )
    .bind(serviceId)
    .all();
  return results;
}

// Checks the items of a whole program; returns the clean list or an error string.
export async function cleanProgram(env, items) {
  if (!Array.isArray(items)) return "items must be a list.";
  if (items.length > ITEMS_MAX) return `A program has at most ${ITEMS_MAX} items.`;
  const out = [];
  for (const [i, raw] of items.entries()) {
    const n = i + 1;
    const kind = raw && raw.kind ? raw.kind : raw && raw.songId ? "song" : "moment";
    if (!PROGRAM_KINDS.includes(kind)) return `Item ${n}: kind must be song or moment.`;
    const title = typeof raw.title === "string" ? raw.title.trim() : "";
    const note = typeof raw.note === "string" ? raw.note.trim() : "";
    if (title.length > TITLE_MAX) return `Item ${n}: the title is longer than ${TITLE_MAX} characters.`;
    if (note.length > NOTE_MAX) return `Item ${n}: the note is longer than ${NOTE_MAX} characters.`;
    if (kind === "song") {
      const songId = parseInt(raw.songId, 10);
      if (!songId) return `Item ${n}: a song item needs a songId.`;
      const song = await env.DB.prepare("SELECT songId FROM SONGS WHERE songId = ?").bind(songId).first();
      if (!song) return `Item ${n}: there is no song #${songId}.`;
      out.push({ kind, songId, title: "", note });
    } else {
      if (!title) return `Item ${n}: a moment needs a title.`;
      out.push({ kind, songId: null, title, note });
    }
  }
  return out;
}

// Replaces the whole program with clean items (from cleanProgram).
export async function saveProgram(env, serviceId, items) {
  const stmts = [env.DB.prepare("DELETE FROM SERVICE_PROGRAM WHERE serviceId = ?").bind(serviceId)];
  items.forEach((it, i) => {
    stmts.push(
      env.DB.prepare(
        "INSERT INTO SERVICE_PROGRAM (serviceId, itemOrder, kind, songId, title, note) VALUES (?, ?, ?, ?, ?, ?)"
      ).bind(serviceId, i + 1, it.kind, it.songId, it.title, it.note)
    );
  });
  // The program's songs join the song list, and the list takes the program's
  // order; songs on the list but not in the program keep their place after them.
  const programSongs = [...new Set(items.filter((it) => it.kind === "song").map((it) => it.songId))];
  for (const songId of programSongs) {
    stmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO SERVICE_SONGS (serviceId, songId, songOrder)
         VALUES (?, ?, (SELECT IFNULL(MAX(songOrder), 0) + 1 FROM SERVICE_SONGS WHERE serviceId = ?))`
      ).bind(serviceId, songId, serviceId)
    );
  }
  await env.DB.batch(stmts);
  if (!programSongs.length) return;
  const { results } = await env.DB.prepare("SELECT songId FROM SERVICE_SONGS WHERE serviceId = ? ORDER BY songOrder")
    .bind(serviceId)
    .all();
  const order = [...programSongs, ...results.map((r) => r.songId).filter((id) => !programSongs.includes(id))];
  await env.DB.batch(
    order.map((id, i) =>
      env.DB.prepare("UPDATE SERVICE_SONGS SET songOrder = ? WHERE serviceId = ? AND songId = ?").bind(i + 1, serviceId, id)
    )
  );
}
