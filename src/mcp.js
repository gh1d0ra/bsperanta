// MCP server for planning Sunday songs, served by the Worker at /mcp.
//
// Streamable HTTP transport, stateless: every JSON-RPC request is a POST and
// gets a plain JSON reply. Access needs the MCP_TOKEN secret, sent either as
// "Authorization: Bearer <token>" or as the last path segment (/mcp/<token>)
// for clients that cannot send headers.

const SERVER_INFO = { name: "bsperanta-songs", version: "1.0.0" };
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const TIMEZONE = "America/New_York";
const SUNDAY_TYPE = "obste";
const SUNDAY_TARGET = 5;
const DEFAULT_SERVICE_NAME = "Duminică";

// ---------- dates (all YYYY-MM-DD in the church's timezone) ----------

function today() {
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

function songLine(song, forDate, prefix = "-") {
  const key = song.baseKey ? ` [${song.baseKey}]` : "";
  const sung = song.lastSang ? `last sung ${song.lastSang}, ${song.sangCount}×` : "never sung";
  const f = flags(song, forDate);
  return `${prefix} #${song.songId} ${song.songName}${key} (${song.songType}; ${sung})${f.length ? "  " + f.join("  ") : ""}`;
}

async function getSong(env, songId) {
  const song = await env.DB.prepare(`${SONG_SELECT} WHERE s.songId = ?`).bind(songId).first();
  if (!song) throw new ToolError(`No song #${songId}.`);
  return song;
}

async function findService(env, date) {
  return env.DB.prepare("SELECT * FROM SERVICES WHERE serviceDate = ? ORDER BY serviceId LIMIT 1").bind(date).first();
}

async function serviceSongs(env, serviceId) {
  const { results } = await env.DB.prepare(
    `${SONG_SELECT} JOIN SERVICE_SONGS ss ON ss.songId = s.songId WHERE ss.serviceId = ? ORDER BY ss.songOrder`
  )
    .bind(serviceId)
    .all();
  return results;
}

async function candidates(env, date, { limit = 15, type = SUNDAY_TYPE, includeSnoozed = false, includeDisabled = false } = {}) {
  // Songs already planned for this or any later service are not suggested again.
  const { results } = await env.DB.prepare(
    `${SONG_SELECT}
     WHERE s.songIsActive = 1 AND s.songType = ?
       AND (? = 1 OR IFNULL(s.recommendDisabled, 0) = 0)
       AND (? = 1 OR s.snoozedUntil IS NULL OR s.snoozedUntil <= ?)
       AND s.songId NOT IN (SELECT ss.songId FROM SERVICE_SONGS ss JOIN SERVICES sv ON sv.serviceId = ss.serviceId
                            WHERE sv.serviceDate >= ?)
     ORDER BY m.lastSang IS NULL, m.lastSang, s.songName
     LIMIT ?`
  )
    .bind(type, includeDisabled ? 1 : 0, includeSnoozed ? 1 : 0, date, today(), limit)
    .all();
  return results;
}

function planSummary(date, service, songs) {
  const lines = [`Sunday ${date}${service ? ` — service #${service.serviceId} "${service.serviceName}"` : " — no service created yet"}`];
  const obste = songs.filter((s) => s.songType === SUNDAY_TYPE).length;
  if (!songs.length) lines.push("(no songs selected)");
  songs.forEach((s, i) => lines.push(songLine(s, date, `${i + 1}.`)));
  lines.push("");
  lines.push(
    obste >= SUNDAY_TARGET
      ? `✓ ${obste}/${SUNDAY_TARGET} "${SUNDAY_TYPE}" songs selected.`
      : `⚠ ${obste}/${SUNDAY_TARGET} "${SUNDAY_TYPE}" songs selected — ${SUNDAY_TARGET - obste} more needed.`
  );
  const warn = songs.filter((s) => flags(s, date).some((f) => f.startsWith("⚠")));
  if (warn.length) lines.push(`⚠ ${warn.length} selected song(s) are missing a base key or chords — fix them before Sunday.`);
  return lines.join("\n");
}

// ---------- tools ----------

const dateProp = (what) => ({ type: "string", description: `${what} (YYYY-MM-DD). Defaults to the next Sunday (today if it is Sunday).` });
const songIdProp = { type: "integer", description: "The song's id (the #number shown in listings)." };

const TOOLS = [
  {
    name: "get_sunday_plan",
    description:
      `Show the songs planned for a Sunday, in order, with warnings for songs missing a base key or chords, and whether the rule of ${SUNDAY_TARGET} "${SUNDAY_TYPE}" songs is met.`,
    inputSchema: { type: "object", properties: { date: dateProp("The Sunday") } },
    annotations: { readOnlyHint: true },
    async run(env, { date }) {
      date = checkDate(date || nextSunday());
      const service = await findService(env, date);
      return planSummary(date, service, service ? await serviceSongs(env, service.serviceId) : []);
    },
  },
  {
    name: "suggest_sunday_songs",
    description:
      `Suggest "${SUNDAY_TYPE}" songs for a Sunday: active songs, least recently sung first, leaving out snoozed and disabled songs and songs already planned for an upcoming service. Shows how many are still needed to reach ${SUNDAY_TARGET}. Each song is flagged if it is missing a base key or chords. Does not change anything.`,
    inputSchema: {
      type: "object",
      properties: {
        date: dateProp("The Sunday to plan"),
        limit: { type: "integer", minimum: 1, maximum: 100, description: "How many candidates to list (default 15)." },
        type: { type: "string", description: `Song type to suggest (default "${SUNDAY_TYPE}").` },
        include_snoozed: { type: "boolean", description: "Also list snoozed songs." },
        include_disabled: { type: "boolean", description: "Also list songs disabled for suggestions (only when the user asks)." },
      },
    },
    annotations: { readOnlyHint: true },
    async run(env, { date, limit, type, include_snoozed, include_disabled }) {
      date = checkDate(date || nextSunday());
      const service = await findService(env, date);
      const planned = service ? await serviceSongs(env, service.serviceId) : [];
      const have = planned.filter((s) => s.songType === SUNDAY_TYPE).length;
      const list = await candidates(env, date, {
        limit: Math.min(Math.max(parseInt(limit, 10) || 15, 1), 100),
        type: type || SUNDAY_TYPE,
        includeSnoozed: !!include_snoozed,
        includeDisabled: !!include_disabled,
      });
      const head = `Sunday ${date}: ${have}/${SUNDAY_TARGET} "${SUNDAY_TYPE}" songs planned${have < SUNDAY_TARGET ? `, ${SUNDAY_TARGET - have} more needed` : ""}.`;
      return [head, "", "Candidates (least recently sung first):", ...list.map((s) => songLine(s, date))].join("\n") +
        (list.length ? "" : "\n(none)");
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
        type: { type: "string", description: "Only this song type, e.g. obste." },
        missing_only: { type: "boolean", description: "Only songs missing a base key or chords." },
      },
    },
    annotations: { readOnlyHint: true },
    async run(env, { query, type, missing_only }) {
      const where = ["s.songName LIKE ?"];
      const binds = [`%${(query || "").trim()}%`];
      if (type) (where.push("s.songType = ?"), binds.push(type));
      const { results } = await env.DB.prepare(`${SONG_SELECT} WHERE ${where.join(" AND ")} ORDER BY s.songName LIMIT 200`)
        .bind(...binds)
        .all();
      const list = missing_only ? results.filter((s) => flags(s).some((f) => f.startsWith("⚠"))) : results;
      return list.length ? `${list.length} song(s):\n` + list.map((s) => songLine(s)).join("\n") : "No songs found.";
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
          .bind(date, DEFAULT_SERVICE_NAME)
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
      await env.DB.prepare("DELETE FROM SERVICE_SONGS WHERE serviceId = ? AND songId = ?").bind(service.serviceId, song_id).run();
      return "Removed.\n\n" + planSummary(date, service, await serviceSongs(env, service.serviceId));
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
         FROM SERVICES sv WHERE sv.serviceDate >= ? ORDER BY sv.serviceDate, sv.serviceId`
      )
        .bind(addDays(today(), -7))
        .all();
      return results.length
        ? results.map((r) => `- ${r.serviceDate} #${r.serviceId} "${r.serviceName}" — ${r.songCount} song(s)`).join("\n")
        : "No services.";
    },
  },
];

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
      `It is Saturday. Show me the plan for Sunday ${nextSunday()} with get_sunday_plan. Point out anything missing: fewer than ${SUNDAY_TARGET} "${SUNDAY_TYPE}" songs, or songs missing a base key or chords. If songs are needed, run suggest_sunday_songs and propose enough to reach ${SUNDAY_TARGET}, but add nothing until I confirm.`,
  },
  {
    name: "plan_sunday",
    description: "Plan the songs for the next Sunday.",
    text: () =>
      `Help me plan Sunday ${nextSunday()}. Show the current plan, then suggest "${SUNDAY_TYPE}" songs to reach ${SUNDAY_TARGET}, flagging any missing a base key or chords. Add only the ones I pick.`,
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
          `Plans the Sunday songs of Biserica Speranța. Every Sunday needs ${SUNDAY_TARGET} "${SUNDAY_TYPE}" songs. Always point out songs missing a base key or chords. Dates are in ${TIMEZONE}; today is ${today()}.`,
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
