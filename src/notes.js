// Bible verses and comments attached to a song for one service (SERVICE_NOTES),
// shared by the site API (worker.js) and the MCP server (mcp.js).

export const NOTE_KINDS = ["verse", "comment"];
const NOTE_REF_MAX = 100;
const NOTE_TEXT_MAX = 4000;

// Checks a verse/comment's fields; returns { reference, content } or an error string.
// A verse has a reference (e.g. "Luca 2:7") and/or its text; a comment only text.
export function cleanNote(kind, reference, content) {
  reference = typeof reference === "string" ? reference.trim() : "";
  content = typeof content === "string" ? content.trim() : "";
  if (kind === "comment") reference = "";
  if (!content && !reference) return "A verse or comment needs some text.";
  if (reference.length > NOTE_REF_MAX) return `The reference is longer than ${NOTE_REF_MAX} characters.`;
  if (content.length > NOTE_TEXT_MAX) return `The text is longer than ${NOTE_TEXT_MAX} characters.`;
  return { reference, content };
}

// Adds a verse or comment after the song's others in that service; returns the new noteId.
export async function insertNote(env, serviceId, songId, kind, reference, content) {
  const row = await env.DB.prepare(
    `INSERT INTO SERVICE_NOTES (serviceId, songId, kind, reference, content, noteOrder)
     VALUES (?, ?, ?, ?, ?, (SELECT IFNULL(MAX(noteOrder), 0) + 1 FROM SERVICE_NOTES WHERE serviceId = ? AND songId = ?))
     RETURNING noteId`
  )
    .bind(serviceId, songId, kind, reference, content, serviceId, songId)
    .first();
  return row.noteId;
}

export async function serviceNotes(env, serviceId) {
  const { results } = await env.DB.prepare(
    `SELECT noteId, songId, kind, reference, content FROM SERVICE_NOTES
     WHERE serviceId = ? ORDER BY songId, noteOrder, noteId`
  )
    .bind(serviceId)
    .all();
  return results;
}
