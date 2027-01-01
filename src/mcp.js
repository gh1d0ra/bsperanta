// MCP server for planning Sunday songs, served by the Worker at /mcp.
//
// Streamable HTTP transport, stateless: every JSON-RPC request is a POST and
// gets a plain JSON reply. Access needs the MCP_TOKEN secret, sent either as
// "Authorization: Bearer <token>" or as the last path segment (/mcp/<token>)
// for clients that cannot send headers.

import { NOTE_KINDS, cleanNote, insertNote, serviceNotes } from "./notes.js";
import { getProgram, cleanProgram, saveProgram, cleanNotice, NOTICE_MAX } from "./program.js";
import { SHARE_PARAM, SHARE_DEFAULT_DAYS, SHARE_MAX_DAYS, createShareLink, listShareLinks, revokeShareLink } from "./share.js";

const SERVER_INFO = { name: "bsperanta-songs", version: "1.7.0" };
const SITE = "https://sperantanc.com";
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const TIMEZONE = "America/New_York";
const SUNDAY_TYPE = "comune"; // congregational songs (was "obste")
const SUNDAY_TARGET = 5;
const DEFAULT_SERVICE_NAME = "Duminică";
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// First Sunday of the month (communion): the songs should be about Jesus's
// suffering and our salvation through His sacrifice. A song counts when it is
// tagged (SONGS.sacrificeTheme = 1). Untagged songs are guessed from these
// words: each one found in the lyrics scores 1, in the title 2. A score of 2
// or more is "likely", 1 is "maybe" (often a passing mention), until someone
// tags the song.
const SACRIFICE_RULE = "the songs should be about Jesus's suffering and our salvation through His sacrifice";
const SACRIFICE_WORDS = [
  "cruc", "răstign", "rastign", "jertf", "golgot", "calvar", "sânge", "sange",
  "patimi", "cuie", "spini", "rănil", "ranil", "mielul",
];
const SACRIFICE_HINT_SQL = `(${SACRIFICE_WORDS.map(
  (w) => `(LOWER(s.songContent) LIKE '%${w}%') + 2 * (LOWER(s.songName) LIKE '%${w}%')`
).join(" + ")})`;

// ---------- dates (all YYYY-MM-DD in the church's timezone) ----------

export function today() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TIMEZONE }).format(new Date());
}

function addDays(date, days) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function weekday(date) {
  return new Date(`${date}T12:00:00Z`).getUTCDay(); // 0 = Sunday
}

function nextSunday(from = today()) {
  return addDays(from, (7 - weekday(from)) % 7);
}

function lastSunday(from = today()) {
  return addDays(from, -weekday(from));
}

function isFirstSunday(date) {
  return weekday(date) === 0 && Number(date.slice(8, 10)) <= 7;
}

// Name for a service the MCP creates: Christmas Day on Dec 25, "Duminică" on
// a Sunday, otherwise the weekday.
function defaultServiceName(date) {
  if (date.slice(5) === "12-25") return "Christmas Day";
  return weekday(date) === 0 ? DEFAULT_SERVICE_NAME : WEEKDAYS[weekday(date)];
}

function checkDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) throw new ToolError(`Invalid date "${date}", expected YYYY-MM-DD.`);
  return date;
}

class ToolError extends Error {}

// ---------- data ----------

// Every song column the tools need, with its warning flags and sing history.
const SONG_SELECT = `
  SELECT s.songId, s.songName, s.songType, s.baseKey, s.songIsActive,
         s.snoozedUntil, IFNULL(s.recommendDisabled, 0) AS recommendDisabled,
         s.sacrificeTheme, ${SACRIFICE_HINT_SQL} AS sacrificeHint,
         m.sangCount, m.lastSang,
         EXISTS (SELECT 1 FROM SONG_CHORDS_NEW c
                 WHERE c.songId = s.songId AND TRIM(IFNULL(c.chords, '')) <> '') AS hasChords
  FROM SONGS s
  LEFT JOIN (SELECT songId, COUNT(*) AS sangCount, SUBSTR(MAX(sangDateTime), 1, 10) AS lastSang
             FROM SONGS_METRICS GROUP BY songId) m ON m.songId = s.songId`;

function flags(song, forDate) {
  const out = [];
  if (!song.baseKey || !String(song.baseKey).trim()) out.push("⚠ MISSING BASE KEY");
  if (!song.hasChords) out.push("⚠ MISSING CHORDS");
  if (song.recommendDisabled) out.push("disabled for suggestions");
  if (song.snoozedUntil && song.snoozedUntil > (forDate || today())) out.push(`snoozed until ${song.snoozedUntil}`);
  if (!song.songIsActive) out.push("inactive");
  return out;
}

// "yes" (tagged), "likely" / "maybe" (untagged, guessed from the words) or "no".
function sacrificeStatus(song) {
  if (song.sacrificeTheme === 1) return "yes";
  if (song.sacrificeTheme === 0) return "no";
  return song.sacrificeHint >= 2 ? "likely" : song.sacrificeHint === 1 ? "maybe" : "no";
}

const UNCONFIRMED_FLAG = {
  likely: "✝? likely about the sacrifice, by its words (not confirmed)",
  maybe: "✝?? one passing mention of the cross/blood/sacrifice — check",
};

function themeFlag(song) {
  const st = sacrificeStatus(song);
  return st === "yes" ? "✝ sacrifice theme" : st === "no" ? "⚠ NOT ABOUT THE SACRIFICE" : UNCONFIRMED_FLAG[st];
}

function songLine(song, forDate, prefix = "-") {
  const key = song.baseKey ? ` [${song.baseKey}]` : "";
  const sung = song.lastSang ? `last sung ${song.lastSang}, ${song.sangCount}×` : "never sung";
  const f = flags(song, forDate);
  if (forDate && isFirstSunday(forDate)) f.push(themeFlag(song));
  else if (song.sacrificeTheme === 1) f.push("✝");
  return `${prefix} #${song.songId} ${song.songName}${key} (${song.songType}; ${sung})${f.length ? "  " + f.join("  ") : ""}`;
}

// Lyrics as the site stores them: "\n" line ends, no trailing spaces, no blank
// lines at the start or end. Blank lines inside are kept as sent: each one
// starts a new stanza for the chords (see renderSong in versuri/index.html).
function cleanLyrics(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .join("\n")
    .replace(/^\n+|\n+$/g, "");
}

// A title reduced to its letters and digits, so "Un înger din cer" and
// "un inger din cer!" count as the same song.
function titleKey(name) {
  return String(name)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function checkKey(key) {
  key = typeof key === "string" ? key.trim() : "";
  if (key && !/^[A-G][#b]?m?$/.test(key)) throw new ToolError(`"${key}" is not a key; use e.g. C, Em, F#, Bbm.`);
  return key;
}

// Lines per stanza, counted the way the site keys chords (every blank line
// starts a new stanza).
function layout(text) {
  const out = [0];
  for (const line of String(text || "").split("\n")) {
    if (line.trim() === "") out.push(0);
    else out[out.length - 1]++;
  }
  return out;
}

async function getSong(env, songId) {
  const song = await env.DB.prepare(`${SONG_SELECT} WHERE s.songId = ?`).bind(songId).first();
  if (!song) throw new ToolError(`No song #${songId}.`);
  return song;
}

async function findService(env, date) {
  return env.DB.prepare("SELECT * FROM SERVICES WHERE serviceDate = ? AND deletedAt IS NULL ORDER BY serviceId LIMIT 1").bind(date).first();
}

async function serviceSongs(env, serviceId) {
  const { results } = await env.DB.prepare(
    `${SONG_SELECT} JOIN SERVICE_SONGS ss ON ss.songId = s.songId WHERE ss.serviceId = ? ORDER BY ss.songOrder`
  )
    .bind(serviceId)
    .all();
  return results;
}

async function candidates(
  env,
  date,
  { limit = 15, type = SUNDAY_TYPE, includeSnoozed = false, includeDisabled = false, sacrificeOnly = false } = {}
) {
  // Songs already planned for this or any later service are not suggested again.
  // sacrificeOnly: tagged songs first, then untagged songs whose lyrics match.
  const theme = sacrificeOnly
    ? `AND (s.sacrificeTheme = 1 OR (s.sacrificeTheme IS NULL AND ${SACRIFICE_HINT_SQL} > 0))`
    : "";
  const { results } = await env.DB.prepare(
    `${SONG_SELECT}
     WHERE s.songIsActive = 1 AND s.songType = ?
       AND (? = 1 OR IFNULL(s.recommendDisabled, 0) = 0)
       AND (? = 1 OR s.snoozedUntil IS NULL OR s.snoozedUntil <= ?)
       AND s.songId NOT IN (SELECT ss.songId FROM SERVICE_SONGS ss JOIN SERVICES sv ON sv.serviceId = ss.serviceId
                            WHERE sv.serviceDate >= ? AND sv.deletedAt IS NULL)
       ${theme}
     ORDER BY ${sacrificeOnly ? `IFNULL(s.sacrificeTheme, 0) DESC, MIN(${SACRIFICE_HINT_SQL}, 2) DESC,` : ""} m.lastSang IS NULL, m.lastSang, s.songName
     LIMIT ?`
  )
    .bind(type, includeDisabled ? 1 : 0, includeSnoozed ? 1 : 0, date, today(), limit)
    .all();
  return results;
}

function noteLine(n) {
  const text = n.content.length > 120 ? n.content.slice(0, 117) + "…" : n.content;
  return n.kind === "verse"
    ? `   📖 note ${n.noteId}: ${n.reference || "(verse)"}${text ? ` — ${text.replace(/\s+/g, " ")}` : ""}`
    : `   💬 note ${n.noteId}: ${text.replace(/\s+/g, " ")}`;
}

function planSummary(date, service, songs, notes = []) {
  const lines = [`${WEEKDAYS[weekday(date)]} ${date}${service ? ` — service #${service.serviceId} "${service.serviceName}"` : " — no service created yet"}`];
  const comune = songs.filter((s) => s.songType === SUNDAY_TYPE).length;
  if (!songs.length) lines.push("(no songs selected)");
  songs.forEach((s, i) => {
    lines.push(songLine(s, date, `${i + 1}.`));
    notes.filter((n) => n.songId === s.songId).forEach((n) => lines.push(noteLine(n)));
  });
  lines.push("");
  lines.push(
    comune >= SUNDAY_TARGET
      ? `✓ ${comune}/${SUNDAY_TARGET} "${SUNDAY_TYPE}" songs selected.`
      : `⚠ ${comune}/${SUNDAY_TARGET} "${SUNDAY_TYPE}" songs selected — ${SUNDAY_TARGET - comune} more needed.`
  );
  const warn = songs.filter((s) => flags(s, date).some((f) => f.startsWith("⚠")));
  if (warn.length) lines.push(`⚠ ${warn.length} selected song(s) are missing a base key or chords — fix them before Sunday.`);
  if (isFirstSunday(date)) {
    const onTheme = songs.filter((s) => s.songType === SUNDAY_TYPE && sacrificeStatus(s) !== "no");
    const likely = onTheme.filter((s) => sacrificeStatus(s) !== "yes").length;
    const off = songs.filter((s) => sacrificeStatus(s) === "no").length;
    lines.push("");
    lines.push(`✝ First Sunday of the month: ${SACRIFICE_RULE}.`);
    lines.push(
      `${onTheme.length >= SUNDAY_TARGET ? "✓" : "⚠"} ${onTheme.length}/${SUNDAY_TARGET} "${SUNDAY_TYPE}" songs on that theme` +
        (likely ? ` (${likely} only guessed from their words, not confirmed)` : "") +
        "."
    );
    if (off) lines.push(`⚠ ${off} selected song(s) are not about the sacrifice.`);
  }
  return lines.join("\n");
}

// ---------- tools ----------

const dateProp = (what) => ({ type: "string", description: `${what} (YYYY-MM-DD). Defaults to the next Sunday (today if it is Sunday).` });
const songIdProp = { type: "integer", description: "The song's id (the #number shown in listings)." };

const TOOLS = [
  {
    name: "get_sunday_plan",
    description:
      `Show the songs planned for a Sunday, in order, with the Bible verses and comments added to each song for that Sunday, warnings for songs missing a base key or chords, and whether the rule of ${SUNDAY_TARGET} "${SUNDAY_TYPE}" songs is met.`,
    inputSchema: { type: "object", properties: { date: dateProp("The Sunday") } },
    annotations: { readOnlyHint: true },
    async run(env, { date }) {
      date = checkDate(date || nextSunday());
      const service = await findService(env, date);
      if (!service) return planSummary(date, null, []);
      return planSummary(date, service, await serviceSongs(env, service.serviceId), await serviceNotes(env, service.serviceId));
    },
  },
  {
    name: "add_song_notes",
    description:
      "Add Bible verses and/or comments to a song for one Sunday only (the same song on another Sunday keeps its own). They show above the song's lyrics on the website while that Sunday's list is open, in the order given, after any already there. The song must be on that Sunday's list. A verse has a reference (e.g. \"Luca 2:7\") and its text; a comment has only text.",
    inputSchema: {
      type: "object",
      properties: {
        song_id: songIdProp,
        date: dateProp("The Sunday"),
        notes: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              kind: { type: "string", enum: NOTE_KINDS },
              reference: { type: "string", description: "For a verse: book chapter:verse, e.g. \"Ioan 3:16\"." },
              text: { type: "string", description: "The verse's text, or the comment." },
            },
            required: ["kind"],
          },
        },
      },
      required: ["song_id", "notes"],
    },
    async run(env, { song_id, date, notes }) {
      date = checkDate(date || nextSunday());
      const service = await findService(env, date);
      if (!service) throw new ToolError(`There is no service on ${date}.`);
      const songs = await serviceSongs(env, service.serviceId);
      if (!songs.some((s) => s.songId === song_id)) throw new ToolError(`Song #${song_id} is not on the list for ${date}.`);
      if (!Array.isArray(notes) || !notes.length) throw new ToolError("notes must be a non-empty list.");
      const clean = notes.map((n, i) => {
        if (!NOTE_KINDS.includes(n?.kind)) throw new ToolError(`Note ${i + 1}: kind must be "verse" or "comment".`);
        const c = cleanNote(n.kind, n.reference, n.text);
        if (typeof c === "string") throw new ToolError(`Note ${i + 1}: ${c}`);
        return { kind: n.kind, ...c };
      });
      for (const n of clean) await insertNote(env, service.serviceId, song_id, n.kind, n.reference, n.content);
      return `Added ${clean.length} note(s).\n\n` + planSummary(date, service, songs, await serviceNotes(env, service.serviceId));
    },
  },
  {
    name: "edit_song_note",
    description: "Change the reference or text of a verse or comment (by the note id shown in get_sunday_plan).",
    inputSchema: {
      type: "object",
      properties: {
        note_id: { type: "integer" },
        reference: { type: "string", description: "New reference (verses only). Omit to keep it." },
        text: { type: "string", description: "New text. Omit to keep it." },
      },
      required: ["note_id"],
    },
    async run(env, { note_id, reference, text }) {
      const note = await env.DB.prepare("SELECT * FROM SERVICE_NOTES WHERE noteId = ?").bind(note_id).first();
      if (!note) throw new ToolError(`No note ${note_id}.`);
      const c = cleanNote(note.kind, reference ?? note.reference, text ?? note.content);
      if (typeof c === "string") throw new ToolError(c);
      await env.DB.prepare("UPDATE SERVICE_NOTES SET reference = ?, content = ? WHERE noteId = ?").bind(c.reference, c.content, note_id).run();
      return `Updated note ${note_id}.\n${noteLine({ ...note, ...c })}`;
    },
  },
  {
    name: "remove_song_note",
    description: "Delete a verse or comment (by the note id shown in get_sunday_plan).",
    inputSchema: { type: "object", properties: { note_id: { type: "integer" } }, required: ["note_id"] },
    annotations: { destructiveHint: true },
    async run(env, { note_id }) {
      const note = await env.DB.prepare("SELECT * FROM SERVICE_NOTES WHERE noteId = ?").bind(note_id).first();
      if (!note) throw new ToolError(`No note ${note_id}.`);
      await env.DB.prepare("DELETE FROM SERVICE_NOTES WHERE noteId = ?").bind(note_id).run();
      return `Deleted note ${note_id}.\n${noteLine(note)}`;
    },
  },
  {
    name: "suggest_sunday_songs",
    description:
      `Suggest "${SUNDAY_TYPE}" songs for a Sunday: active songs, least recently sung first, leaving out snoozed and disabled songs and songs already planned for an upcoming service. Shows how many are still needed to reach ${SUNDAY_TARGET}. Each song is flagged if it is missing a base key or chords. On the first Sunday of the month only songs about Jesus's suffering and our salvation through His sacrifice are suggested: confirmed ones first, then ones whose lyrics mention the cross or the sacrifice (not confirmed). Does not change anything.`,
    inputSchema: {
      type: "object",
      properties: {
        date: dateProp("The Sunday to plan"),
        limit: { type: "integer", minimum: 1, maximum: 100, description: "How many candidates to list (default 15)." },
        type: { type: "string", description: `Song type to suggest (default "${SUNDAY_TYPE}").` },
        include_snoozed: { type: "boolean", description: "Also list snoozed songs." },
        include_disabled: { type: "boolean", description: "Also list songs disabled for suggestions (only when the user asks)." },
        any_theme: { type: "boolean", description: "On a first Sunday, also suggest songs not about the sacrifice (only when the user asks)." },
      },
    },
    annotations: { readOnlyHint: true },
    async run(env, { date, limit, type, include_snoozed, include_disabled, any_theme }) {
      date = checkDate(date || nextSunday());
      const service = await findService(env, date);
      const planned = service ? await serviceSongs(env, service.serviceId) : [];
      const first = isFirstSunday(date);
      const sacrificeOnly = first && !any_theme;
      // On a first Sunday, songs off the theme do not count toward the 5.
      const have = planned.filter((s) => s.songType === SUNDAY_TYPE && (!first || sacrificeStatus(s) !== "no")).length;
      const list = await candidates(env, date, {
        limit: Math.min(Math.max(parseInt(limit, 10) || 15, 1), 100),
        type: type || SUNDAY_TYPE,
        includeSnoozed: !!include_snoozed,
        includeDisabled: !!include_disabled,
        sacrificeOnly,
      });
      const what = first ? `"${SUNDAY_TYPE}" songs about the sacrifice` : `"${SUNDAY_TYPE}" songs`;
      const head = [
        `Sunday ${date}: ${have}/${SUNDAY_TARGET} ${what} planned${have < SUNDAY_TARGET ? `, ${SUNDAY_TARGET - have} more needed` : ""}.`,
        ...(first ? [`✝ First Sunday of the month: ${SACRIFICE_RULE}.`] : []),
      ];
      const title = sacrificeOnly
        ? "Candidates (confirmed sacrifice songs first, then likely, then maybe; least recently sung first within each):"
        : "Candidates (least recently sung first):";
      return [...head, "", title, ...list.map((s) => songLine(s, date))].join("\n") + (list.length ? "" : "\n(none)");
    },
  },
  {
    name: "search_songs",
    description:
      "Find songs by name (any type, including snoozed and disabled ones), with their base key, chords status, sing history and snooze/disable status.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Part of the song name. Empty lists every song of the type." },
        type: { type: "string", description: "Only this song type, e.g. comune." },
        missing_only: { type: "boolean", description: "Only songs missing a base key or chords." },
        sacrifice_only: {
          type: "boolean",
          description: "Only songs about the sacrifice: marked yes, or not marked and their lyrics mention the cross or the sacrifice.",
        },
      },
    },
    annotations: { readOnlyHint: true },
    async run(env, { query, type, missing_only, sacrifice_only }) {
      const where = ["s.songName LIKE ?"];
      const binds = [`%${(query || "").trim()}%`];
      if (type) (where.push("s.songType = ?"), binds.push(type));
      const { results } = await env.DB.prepare(`${SONG_SELECT} WHERE ${where.join(" AND ")} ORDER BY s.songName LIMIT 200`)
        .bind(...binds)
        .all();
      let list = missing_only ? results.filter((s) => flags(s).some((f) => f.startsWith("⚠"))) : results;
      if (sacrifice_only) list = list.filter((s) => sacrificeStatus(s) !== "no");
      const line = (s) =>
        songLine(s) + (sacrifice_only && UNCONFIRMED_FLAG[sacrificeStatus(s)] ? "  " + UNCONFIRMED_FLAG[sacrificeStatus(s)] : "");
      return list.length ? `${list.length} song(s):\n` + list.map(line).join("\n") : "No songs found.";
    },
  },
  {
    name: "add_songs_to_sunday",
    description:
      "Add songs to a Sunday's list, at the end and in the order given. Creates the service for that date if there is none. Songs already on the list are skipped. Disabled or snoozed songs can be added when the user asks for them.",
    inputSchema: {
      type: "object",
      properties: {
        song_ids: { type: "array", items: { type: "integer" }, minItems: 1, description: "Song ids to add." },
        date: dateProp("The Sunday"),
      },
      required: ["song_ids"],
    },
    async run(env, { song_ids, date }) {
      date = checkDate(date || nextSunday());
      if (!Array.isArray(song_ids) || !song_ids.length) throw new ToolError("song_ids must be a non-empty list.");
      for (const id of song_ids) await getSong(env, id);
      let service = await findService(env, date);
      if (!service) {
        service = await env.DB.prepare("INSERT INTO SERVICES (serviceDate, serviceName) VALUES (?, ?) RETURNING *")
          .bind(date, defaultServiceName(date))
          .first();
      }
      for (const id of song_ids) {
        await env.DB.prepare(
          `INSERT OR IGNORE INTO SERVICE_SONGS (serviceId, songId, songOrder)
           VALUES (?, ?, (SELECT IFNULL(MAX(songOrder), 0) + 1 FROM SERVICE_SONGS WHERE serviceId = ?))`
        )
          .bind(service.serviceId, id, service.serviceId)
          .run();
      }
      return "Added.\n\n" + planSummary(date, service, await serviceSongs(env, service.serviceId));
    },
  },
  {
    name: "remove_song_from_sunday",
    description: "Remove a song from a Sunday's list.",
    inputSchema: { type: "object", properties: { song_id: songIdProp, date: dateProp("The Sunday") }, required: ["song_id"] },
    annotations: { destructiveHint: true },
    async run(env, { song_id, date }) {
      date = checkDate(date || nextSunday());
      const service = await findService(env, date);
      if (!service) throw new ToolError(`There is no service on ${date}.`);
      await env.DB.batch([
        env.DB.prepare("DELETE FROM SERVICE_NOTES WHERE serviceId = ? AND songId = ?").bind(service.serviceId, song_id),
        env.DB.prepare("DELETE FROM SERVICE_PROGRAM WHERE serviceId = ? AND songId = ?").bind(service.serviceId, song_id),
        env.DB.prepare("DELETE FROM SERVICE_SONGS WHERE serviceId = ? AND songId = ?").bind(service.serviceId, song_id),
      ]);
      return "Removed (with its verses and comments for that Sunday).\n\n" +
        planSummary(date, service, await serviceSongs(env, service.serviceId), await serviceNotes(env, service.serviceId));
    },
  },
  {
    name: "reorder_sunday",
    description: "Set the order of a Sunday's songs. Give every song id on the list, in the new order.",
    inputSchema: {
      type: "object",
      properties: { song_ids: { type: "array", items: { type: "integer" } }, date: dateProp("The Sunday") },
      required: ["song_ids"],
    },
    async run(env, { song_ids, date }) {
      date = checkDate(date || nextSunday());
      const service = await findService(env, date);
      if (!service) throw new ToolError(`There is no service on ${date}.`);
      const current = (await serviceSongs(env, service.serviceId)).map((s) => s.songId).sort();
      if (JSON.stringify([...song_ids].sort()) !== JSON.stringify(current)) {
        throw new ToolError(`song_ids must list exactly the songs on the list: ${current.join(", ")}.`);
      }
      await env.DB.batch(
        song_ids.map((id, i) =>
          env.DB.prepare("UPDATE SERVICE_SONGS SET songOrder = ? WHERE serviceId = ? AND songId = ?").bind(i + 1, service.serviceId, id)
        )
      );
      return planSummary(date, service, await serviceSongs(env, service.serviceId));
    },
  },
  {
    name: "snooze_song",
    description: "Keep a song out of Sunday suggestions for 1 to 52 weeks. It can still be searched for and added by hand.",
    inputSchema: {
      type: "object",
      properties: { song_id: songIdProp, weeks: { type: "integer", minimum: 1, maximum: 52 } },
      required: ["song_id", "weeks"],
    },
    async run(env, { song_id, weeks }) {
      weeks = parseInt(weeks, 10);
      if (!(weeks >= 1 && weeks <= 52)) throw new ToolError("weeks must be between 1 and 52.");
      const song = await getSong(env, song_id);
      const until = addDays(today(), weeks * 7);
      await env.DB.prepare("UPDATE SONGS SET snoozedUntil = ? WHERE songId = ?").bind(until, song_id).run();
      return `Snoozed "${song.songName}" for ${weeks} week(s): it is suggested again from ${until}.`;
    },
  },
  {
    name: "unsnooze_song",
    description: "End a song's snooze now.",
    inputSchema: { type: "object", properties: { song_id: songIdProp }, required: ["song_id"] },
    async run(env, { song_id }) {
      const song = await getSong(env, song_id);
      await env.DB.prepare("UPDATE SONGS SET snoozedUntil = NULL WHERE songId = ?").bind(song_id).run();
      return `"${song.songName}" is no longer snoozed.`;
    },
  },
  {
    name: "set_song_disabled",
    description:
      "Disable a song for Sunday suggestions (never suggested unless the user asks for disabled songs), or enable it again. It stays on the site and can still be added by hand.",
    inputSchema: {
      type: "object",
      properties: { song_id: songIdProp, disabled: { type: "boolean" } },
      required: ["song_id", "disabled"],
    },
    async run(env, { song_id, disabled }) {
      const song = await getSong(env, song_id);
      await env.DB.prepare("UPDATE SONGS SET recommendDisabled = ? WHERE songId = ?").bind(disabled ? 1 : 0, song_id).run();
      return disabled ? `"${song.songName}" is disabled for suggestions.` : `"${song.songName}" can be suggested again.`;
    },
  },
  {
    name: "set_song_sacrifice_theme",
    description:
      "Mark whether a song is about Jesus's suffering and our salvation through His sacrifice (the first-Sunday-of-the-month theme): yes, no, or unset to go back to guessing from the lyrics.",
    inputSchema: {
      type: "object",
      properties: { song_id: songIdProp, value: { type: "string", enum: ["yes", "no", "unset"] } },
      required: ["song_id", "value"],
    },
    async run(env, { song_id, value }) {
      const v = { yes: 1, no: 0, unset: null }[value];
      if (v === undefined) throw new ToolError('value must be "yes", "no" or "unset".');
      const song = await getSong(env, song_id);
      await env.DB.prepare("UPDATE SONGS SET sacrificeTheme = ? WHERE songId = ?").bind(v, song_id).run();
      return {
        yes: `"${song.songName}" is marked as a song about the sacrifice.`,
        no: `"${song.songName}" is marked as not about the sacrifice.`,
        unset: `"${song.songName}" is no longer marked; its lyrics decide again.`,
      }[value];
    },
  },
  {
    name: "set_song_base_key",
    description:
      "Set a song's base key (its original key, e.g. \"C\", \"Em\", \"F#\", \"Bbm\"), shown on the site and used for transposing. An empty key clears it.",
    inputSchema: {
      type: "object",
      properties: {
        song_id: songIdProp,
        key: { type: "string", description: "A note A–G, optionally # or b, optionally m for minor. Empty to clear." },
      },
      required: ["song_id", "key"],
    },
    async run(env, { song_id, key }) {
      key = checkKey(key);
      const song = await getSong(env, song_id);
      await env.DB.prepare("UPDATE SONGS SET baseKey = ? WHERE songId = ?").bind(key || null, song_id).run();
      const was = song.baseKey ? ` (was ${song.baseKey})` : "";
      return key ? `"${song.songName}" base key set to ${key}${was}.` : `"${song.songName}" base key cleared${was}.`;
    },
  },
  {
    name: "create_song",
    description:
      "Add a new song to the site with its title and full lyrics. Search first with search_songs: a title that matches an existing song (ignoring accents, case and punctuation) is refused. Stanzas are separated by a blank line. It does not add the song to a Sunday; use add_songs_to_sunday with the new id.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The song's title." },
        lyrics: { type: "string", description: "The whole song, stanzas separated by a blank line." },
        type: { type: "string", description: "A song type already in use, e.g. comune (congregational), nastere (Christmas), paste (Easter), grup, other." },
        key: { type: "string", description: "Optional base key: a note A–G, optionally # or b, optionally m for minor." },
      },
      required: ["name", "lyrics", "type"],
    },
    async run(env, { name, lyrics, type, key }) {
      name = typeof name === "string" ? name.trim().replace(/\s+/g, " ") : "";
      if (!titleKey(name)) throw new ToolError("name must not be empty.");
      if (name.length > 200) throw new ToolError("name is longer than 200 characters.");
      const text = cleanLyrics(lyrics);
      if (!text) throw new ToolError("lyrics must not be empty.");
      if (text.length > 20000) throw new ToolError("lyrics are longer than 20000 characters.");
      key = checkKey(key);
      type = typeof type === "string" ? type.trim() : "";
      const { results } = await env.DB.prepare("SELECT songId, songName, songType FROM SONGS").all();
      const types = [...new Set(results.map((s) => s.songType).filter(Boolean))].sort();
      if (!types.includes(type)) throw new ToolError(`"${type}" is not a song type in use; use one of: ${types.join(", ")}.`);
      const same = results.find((s) => titleKey(s.songName) === titleKey(name));
      if (same) throw new ToolError(`There is already a song with this title: #${same.songId} ${same.songName}.`);
      const row = await env.DB.prepare(
        "INSERT INTO SONGS (songName, songContent, songType, baseKey, songIsActive, addDateTime) VALUES (?, ?, ?, ?, 1, CURRENT_TIMESTAMP) RETURNING songId"
      )
        .bind(name, text, type, key || null)
        .first();
      return `Created.\n${songLine(await getSong(env, row.songId))}`;
    },
  },
  {
    name: "get_song_lyrics",
    description:
      "Show a song's lyrics exactly as stored on the site: stanzas are separated by a blank line. Use it before set_song_lyrics.",
    inputSchema: { type: "object", properties: { song_id: songIdProp }, required: ["song_id"] },
    annotations: { readOnlyHint: true },
    async run(env, { song_id }) {
      const song = await getSong(env, song_id);
      const row = await env.DB.prepare("SELECT songContent FROM SONGS WHERE songId = ?").bind(song_id).first();
      return `${songLine(song)}\n\n${row.songContent}`;
    },
  },
  {
    name: "set_song_lyrics",
    description:
      "Replace a song's lyrics on the site with the full new text (not a part of it): read them first with get_song_lyrics and send the whole song. Stanzas are separated by a blank line. Chords are stored per stanza and line, so if the song has chords and its stanza or line layout changes, the answer warns that the chords need checking.",
    inputSchema: {
      type: "object",
      properties: {
        song_id: songIdProp,
        lyrics: { type: "string", description: "The whole song, stanzas separated by a blank line." },
      },
      required: ["song_id", "lyrics"],
    },
    annotations: { destructiveHint: true },
    async run(env, { song_id, lyrics }) {
      const text = cleanLyrics(lyrics);
      if (!text) throw new ToolError("lyrics must not be empty.");
      if (text.length > 20000) throw new ToolError("lyrics are longer than 20000 characters.");
      const song = await getSong(env, song_id);
      const row = await env.DB.prepare("SELECT songContent FROM SONGS WHERE songId = ?").bind(song_id).first();
      if (row.songContent === text) return `No change: the lyrics of "${song.songName}" are already this text.`;
      await env.DB.prepare("UPDATE SONGS SET songContent = ?, lastUpdated = CURRENT_TIMESTAMP WHERE songId = ?")
        .bind(text, song_id)
        .run();
      const before = layout(row.songContent);
      const after = layout(text);
      const lines = [
        `Updated the lyrics of "${song.songName}": ${before.filter(Boolean).length} → ${after.filter(Boolean).length} stanza(s), ` +
          `${before.reduce((a, b) => a + b, 0)} → ${after.reduce((a, b) => a + b, 0)} line(s).`,
      ];
      if (song.hasChords && before.join(",") !== after.join(",")) {
        lines.push("⚠ This song has chords, stored by stanza and line, and its layout changed: check the chords on the site.");
      }
      return lines.join("\n");
    },
  },
  {
    name: "list_snoozed_and_disabled",
    description: "List every snoozed song (with the date it comes back) and every song disabled for suggestions.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    async run(env) {
      const { results } = await env.DB.prepare(
        `${SONG_SELECT} WHERE IFNULL(s.recommendDisabled, 0) = 1 OR s.snoozedUntil > ? ORDER BY s.recommendDisabled DESC, s.snoozedUntil, s.songName`
      )
        .bind(today())
        .all();
      return results.length ? results.map((s) => songLine(s)).join("\n") : "No songs are snoozed or disabled.";
    },
  },
  {
    name: "mark_sunday_sung",
    description:
      "Record every song of a Sunday's list as sung on that date. Songs already recorded for that date are skipped, so it is safe to run twice. Defaults to the most recent Sunday.",
    inputSchema: {
      type: "object",
      properties: { date: { type: "string", description: "The Sunday (YYYY-MM-DD). Defaults to the most recent Sunday (today if it is Sunday)." } },
    },
    async run(env, { date }) {
      date = checkDate(date || lastSunday());
      if (date > today()) throw new ToolError(`${date} is in the future.`);
      const service = await findService(env, date);
      if (!service) throw new ToolError(`There is no service on ${date}.`);
      const songs = await serviceSongs(env, service.serviceId);
      const done = [];
      const skipped = [];
      for (const s of songs) {
        const res = await env.DB.prepare(
          `INSERT INTO SONGS_METRICS (songId, sangDateTime)
           SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM SONGS_METRICS WHERE songId = ? AND SUBSTR(sangDateTime, 1, 10) = ?)`
        )
          .bind(s.songId, date, s.songId, date)
          .run();
        (res.meta.changes ? done : skipped).push(s.songName);
      }
      return [
        `Sunday ${date}: marked ${done.length} song(s) as sung.`,
        ...done.map((n) => `✓ ${n}`),
        ...(skipped.length ? ["Already recorded:", ...skipped.map((n) => `- ${n}`)] : []),
      ].join("\n");
    },
  },
  {
    name: "sung_status",
    description: "Check whether the songs of a past Sunday have been recorded as sung. Defaults to the most recent Sunday.",
    inputSchema: { type: "object", properties: { date: { type: "string", description: "The Sunday (YYYY-MM-DD)." } } },
    annotations: { readOnlyHint: true },
    async run(env, { date }) {
      date = checkDate(date || lastSunday());
      const service = await findService(env, date);
      if (!service) return `There is no service on ${date}.`;
      const { results } = await env.DB.prepare(
        `SELECT s.songName, EXISTS (SELECT 1 FROM SONGS_METRICS m WHERE m.songId = s.songId AND SUBSTR(m.sangDateTime, 1, 10) = ?) AS sung
         FROM SERVICE_SONGS ss JOIN SONGS s ON s.songId = ss.songId WHERE ss.serviceId = ? ORDER BY ss.songOrder`
      )
        .bind(date, service.serviceId)
        .all();
      const missing = results.filter((r) => !r.sung).length;
      return [
        `Sunday ${date}: ${results.length - missing}/${results.length} recorded as sung.`,
        ...results.map((r) => `${r.sung ? "✓" : "✗"} ${r.songName}`),
      ].join("\n");
    },
  },
  {
    name: "list_services",
    description: "List services (dated song lists) from the past week onward, with their song counts.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    async run(env) {
      const { results } = await env.DB.prepare(
        `SELECT sv.serviceId, sv.serviceDate, sv.serviceName,
                (SELECT COUNT(*) FROM SERVICE_SONGS ss WHERE ss.serviceId = sv.serviceId) AS songCount
         FROM SERVICES sv WHERE sv.serviceDate >= ? AND sv.deletedAt IS NULL ORDER BY sv.serviceDate, sv.serviceId`
      )
        .bind(addDays(today(), -7))
        .all();
      return results.length
        ? results.map((r) => `- ${r.serviceDate} #${r.serviceId} "${r.serviceName}" — ${r.songCount} song(s)`).join("\n")
        : "No services.";
    },
  },
  {
    name: "rename_service",
    description: "Rename the service on a date (e.g. \"Christmas Day\").",
    inputSchema: {
      type: "object",
      properties: { date: { type: "string", description: "The service's date (YYYY-MM-DD)." }, name: { type: "string", description: "The new name." } },
      required: ["date", "name"],
    },
    async run(env, { date, name }) {
      date = checkDate(date);
      name = typeof name === "string" ? name.trim() : "";
      if (!name) throw new ToolError("name must not be empty.");
      if (name.length > 100) throw new ToolError("name is longer than 100 characters.");
      const service = await findService(env, date);
      if (!service) throw new ToolError(`There is no service on ${date}.`);
      await env.DB.prepare("UPDATE SERVICES SET serviceName = ? WHERE serviceId = ?").bind(name, service.serviceId).run();
      return `Renamed service #${service.serviceId} on ${date}: "${service.serviceName}" → "${name}".`;
    },
  },
  {
    name: "get_service_program",
    description:
      "Show the running order (program) of the service on a date: its songs with the moments between them (welcome, prayer, sermon...), each with its note (e.g. Grup, Flaut). Also lists songs on the service's list that the program leaves out.",
    inputSchema: { type: "object", properties: { date: dateProp("The service's date") } },
    annotations: { readOnlyHint: true },
    async run(env, { date }) {
      date = checkDate(date || nextSunday());
      const service = await findService(env, date);
      if (!service) return `There is no service on ${date}.`;
      return programSummary(date, service, await getProgram(env, service.serviceId), await serviceSongs(env, service.serviceId));
    },
  },
  {
    name: "set_service_program",
    description:
      "Replace the whole running order (program) of the service on a date, creating the service if there is none. Give every item in order: a song as {song_id, note?}, any other moment (welcome, prayer, sermon, offering...) as {title, note?}. The note says who or how, e.g. \"Grup\" or \"Flaut\". The program's songs are added to the service's song list, and the list is put in the program's order. Read it first with get_service_program when changing an existing program.",
    inputSchema: {
      type: "object",
      properties: {
        date: dateProp("The service's date"),
        items: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              song_id: { type: "integer", description: "For a song: its id." },
              title: { type: "string", description: "For a moment that is not a song: what it is, e.g. \"Rugăciune\"." },
              note: { type: "string", description: "Optional: who or how, e.g. \"Grup\", \"Flaut\", a preacher's name." },
            },
          },
        },
      },
      required: ["items"],
    },
    annotations: { destructiveHint: true },
    async run(env, { date, items }) {
      date = checkDate(date || nextSunday());
      if (!Array.isArray(items) || !items.length) throw new ToolError("items must be a non-empty list.");
      const clean = await cleanProgram(
        env,
        items.map((it) =>
          it && it.song_id
            ? { kind: "song", songId: it.song_id, note: it.note }
            : { kind: "moment", title: it && it.title, note: it && it.note }
        )
      );
      if (typeof clean === "string") throw new ToolError(clean);
      let service = await findService(env, date);
      if (!service) {
        service = await env.DB.prepare("INSERT INTO SERVICES (serviceDate, serviceName) VALUES (?, ?) RETURNING *")
          .bind(date, defaultServiceName(date))
          .first();
      }
      await saveProgram(env, service.serviceId, clean);
      return "Program saved.\n\n" +
        programSummary(date, service, await getProgram(env, service.serviceId), await serviceSongs(env, service.serviceId));
    },
  },
  {
    name: "set_service_notice",
    description:
      "Set the notice of the service on a date: a message shown boxed at the top of its program page and of its list on the versuri page, e.g. a change of order. Send an empty text to remove it.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "The service's date (YYYY-MM-DD)." },
        notice: { type: "string", description: `The message, at most ${NOTICE_MAX} characters; empty to remove it.` },
      },
      required: ["date", "notice"],
    },
    async run(env, { date, notice }) {
      date = checkDate(date);
      const clean = cleanNotice(notice);
      if (clean === null) throw new ToolError(`The notice is longer than ${NOTICE_MAX} characters.`);
      const service = await findService(env, date);
      if (!service) throw new ToolError(`There is no service on ${date}.`);
      await env.DB.prepare("UPDATE SERVICES SET notice = ? WHERE serviceId = ?").bind(clean, service.serviceId).run();
      return clean
        ? `Notice set for ${date} (service #${service.serviceId}):\n📢 ${clean}\n\nShown at ${SITE}/program/?list=${service.serviceId}`
        : `Notice removed for ${date}.`;
    },
  },
  {
    name: "create_guest_link",
    description:
      `Make a guest share link: anyone who opens it is signed in as a read-only guest (songs, lyrics, chords, programs) until it expires, without a username or password. Returns links to the program page and the versuri page; the key is shown only once. Default ${SHARE_DEFAULT_DAYS} days, at most ${SHARE_MAX_DAYS}.`,
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "integer", minimum: 1, maximum: SHARE_MAX_DAYS, description: `How long it works. Default ${SHARE_DEFAULT_DAYS}.` },
        label: { type: "string", description: "Optional: who it is for, e.g. visiting choir." },
        date: { type: "string", description: "Optional: a service date (YYYY-MM-DD) whose program the link opens." },
      },
    },
    async run(env, { days, label, date }) {
      let list = "";
      if (date) {
        const service = await findService(env, checkDate(date));
        if (!service) throw new ToolError(`There is no service on ${date}.`);
        list = `list=${service.serviceId}&`;
      }
      let link;
      try {
        link = await createShareLink(env, { days: days ?? SHARE_DEFAULT_DAYS, label, createdBy: "mcp" });
      } catch (e) {
        throw new ToolError(e.message);
      }
      const until = new Date(link.expiresAt * 1000).toLocaleString("en-US", { timeZone: TIMEZONE, dateStyle: "medium", timeStyle: "short" });
      return [
        `Guest link #${link.linkId}${label ? ` (${label})` : ""}, works until ${until} (${TIMEZONE}).`,
        `Program: ${SITE}/program/?${list}${SHARE_PARAM}=${link.key}`,
        `Songs:   ${SITE}/versuri/?${list}${SHARE_PARAM}=${link.key}`,
        "Anyone with the link can read the songs until then. Revoke it early with revoke_guest_link.",
      ].join("\n");
    },
  },
  {
    name: "list_guest_links",
    description: "List the guest share links (newest first) with who they are for, when they expire, and whether they still work. Keys are not shown.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    async run(env) {
      const links = await listShareLinks(env);
      if (!links.length) return "No guest links.";
      return links
        .map((l) => {
          const until = new Date(l.expiresAt * 1000).toLocaleString("en-US", { timeZone: TIMEZONE, dateStyle: "medium", timeStyle: "short" });
          const state = l.revoked ? "revoked" : l.live ? `works until ${until}` : `expired ${until}`;
          return `- #${l.linkId}${l.label ? ` "${l.label}"` : ""}: ${state} (made by ${l.createdBy || "?"} on ${l.createdAt.slice(0, 10)})`;
        })
        .join("\n");
    },
  },
  {
    name: "revoke_guest_link",
    description: "Stop a guest share link now. Anyone signed in through it is signed out on their next page load.",
    inputSchema: { type: "object", properties: { link_id: { type: "integer", description: "The link's #number from list_guest_links." } }, required: ["link_id"] },
    annotations: { destructiveHint: true },
    async run(env, { link_id }) {
      return (await revokeShareLink(env, link_id)) ? `Guest link #${link_id} revoked.` : `No guest link #${link_id}.`;
    },
  },
];

function programSummary(date, service, items, songs) {
  const lines = [`${WEEKDAYS[weekday(date)]} ${date} — service #${service.serviceId} "${service.serviceName}" — program`];
  if (service.notice) lines.push(`📢 Notice: ${service.notice}`);
  if (!items.length) lines.push("(no program yet)");
  const byId = Object.fromEntries(songs.map((s) => [s.songId, s]));
  items.forEach((it, i) => {
    const note = it.note ? ` — ${it.note}` : "";
    if (it.kind === "song") {
      const s = byId[it.songId];
      lines.push(s ? songLine(s, date, `${i + 1}. 🎵`) + note : `${i + 1}. 🎵 #${it.songId} ${it.songName || "?"}${note}`);
    } else {
      lines.push(`${i + 1}. • ${it.title}${note}`);
    }
  });
  const inProgram = new Set(items.filter((it) => it.kind === "song").map((it) => it.songId));
  const left = songs.filter((s) => !inProgram.has(s.songId));
  if (items.length && left.length) {
    lines.push("", "On the song list but not in the program:", ...left.map((s) => songLine(s, date)));
  }
  const warn = songs.filter((s) => inProgram.has(s.songId) && flags(s, date).some((f) => f.startsWith("⚠"))).length;
  if (warn) lines.push("", `⚠ ${warn} song(s) in the program are missing a base key or chords.`);
  lines.push("", `Page: ${SITE}/program/?list=${service.serviceId}`);
  return lines.join("\n");
}

// ---------- prompts (the weekly routines) ----------

const PROMPTS = [
  {
    name: "monday_mark_sung",
    description: "Monday: make sure last Sunday's songs are recorded as sung.",
    text: () =>
      `It is Monday. Run sung_status for last Sunday (${lastSunday()}). If any songs are not recorded as sung, list them and ask me whether to mark them; on my yes, run mark_sunday_sung. If all are recorded, say so in one line.`,
  },
  {
    name: "saturday_review",
    description: "Saturday: review tomorrow's song list.",
    text: () =>
      `It is Saturday. Show me the plan for Sunday ${nextSunday()} with get_sunday_plan. Point out anything missing: fewer than ${SUNDAY_TARGET} "${SUNDAY_TYPE}" songs, or songs missing a base key or chords.${isFirstSunday(nextSunday()) ? ` It is the first Sunday of the month: ${SACRIFICE_RULE}; point out songs that are not.` : ""} If songs are needed, run suggest_sunday_songs and propose enough to reach ${SUNDAY_TARGET}, but add nothing until I confirm.`,
  },
  {
    name: "plan_sunday",
    description: "Plan the songs for the next Sunday.",
    text: () =>
      `Help me plan Sunday ${nextSunday()}. Show the current plan, then suggest "${SUNDAY_TYPE}" songs to reach ${SUNDAY_TARGET}, flagging any missing a base key or chords.${isFirstSunday(nextSunday()) ? ` It is the first Sunday of the month: ${SACRIFICE_RULE}.` : ""} Add only the ones I pick.`,
  },
];

// ---------- JSON-RPC ----------

const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

async function dispatch(env, msg) {
  const { id, method, params = {} } = msg;
  switch (method) {
    case "initialize": {
      const asked = params.protocolVersion;
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {}, prompts: {} },
        serverInfo: SERVER_INFO,
        instructions:
          `Plans the Sunday songs of Biserica Speranța. Every Sunday needs ${SUNDAY_TARGET} "${SUNDAY_TYPE}" songs. Always point out songs missing a base key or chords. On the first Sunday of each month ${SACRIFICE_RULE}; point out songs that are not. Dates are in ${TIMEZONE}; today is ${today()}.`,
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, {
        tools: TOOLS.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })),
      });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${params.name}`);
      try {
        const text = await tool.run(env, params.arguments || {});
        return rpcResult(id, { content: [{ type: "text", text }] });
      } catch (err) {
        return rpcResult(id, { content: [{ type: "text", text: err.message }], isError: true });
      }
    }
    case "prompts/list":
      return rpcResult(id, { prompts: PROMPTS.map(({ name, description }) => ({ name, description })) });
    case "prompts/get": {
      const p = PROMPTS.find((x) => x.name === params.name);
      if (!p) return rpcError(id, -32602, `Unknown prompt: ${params.name}`);
      return rpcResult(id, { description: p.description, messages: [{ role: "user", content: { type: "text", text: p.text() } }] });
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

export async function handleMcp(request, env, url, { ensureSongColumns, ensureServiceTables }) {
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };
  const reply = (body, status = 200) =>
    new Response(body === null ? null : JSON.stringify(body), {
      status,
      headers: { ...cors, ...(body === null ? {} : { "Content-Type": "application/json" }) },
    });

  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

  if (!env.MCP_TOKEN) return reply({ error: "MCP is not configured (MCP_TOKEN secret missing)." }, 503);
  const bearer = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const pathToken = url.pathname.replace(/^\/mcp\/?/, "");
  if (!safeEqual(bearer || pathToken, env.MCP_TOKEN)) return reply({ error: "Unauthorized" }, 401);

  // Stateless server: no SSE stream to offer and no session to end.
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...cors, Allow: "POST, OPTIONS" } });

  let body;
  try {
    body = await request.json();
  } catch {
    return reply(rpcError(null, -32700, "Parse error"), 400);
  }

  await ensureSongColumns(env);
  await ensureServiceTables(env);

  const batch = Array.isArray(body);
  const responses = [];
  for (const msg of batch ? body : [body]) {
    if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      responses.push(rpcError(msg?.id ?? null, -32600, "Invalid request"));
      continue;
    }
    if (msg.id === undefined) continue; // notification: nothing to answer
    responses.push(await dispatch(env, msg));
  }
  if (!responses.length) return reply(null, 202);
  return reply(batch ? responses : responses[0]);
}
