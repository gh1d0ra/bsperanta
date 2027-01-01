// Live channel: when an admin publishes a song, every tablet that follows opens
// it right away. One Durable Object (LiveRoom) keeps a WebSocket to each device
// and remembers the last published song, so a tablet that connects late or
// reconnects catches up. The sockets hibernate: an idle room costs nothing.
//
//   GET /api/live/ws?follow=1   the WebSocket (follow=0: an admin page that only
//                               wants the count of followers)
//   GET /api/live               the last published song, for devices whose
//                               network blocks WebSockets (assets/live.js polls it)
//
// Messages to the page:
//   {type: "song", songId, songName, listId, steps, at, ageMs}
//   {type: "count", followers}  (admins only)

import { DurableObject } from "cloudflare:workers";

export class LiveRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Answered without waking the room.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async state() {
    const last = await this.ctx.storage.get("last");
    return last ? { type: "song", ...last, ageMs: Date.now() - last.at } : null;
  }

  // Saves and sends a song; returns how many following devices it was sent to.
  async publish({ songId, songName, listId, steps }) {
    const before = await this.ctx.storage.get("last");
    // `at` always grows, so a page can tell a new publish from a repeat.
    const at = Math.max(Date.now(), before ? before.at + 1 : 0);
    await this.ctx.storage.put("last", { songId, songName, listId, steps, at });
    const message = JSON.stringify(await this.state());
    for (const ws of this.ctx.getWebSockets()) send(ws, message);
    return this.followers();
  }

  async fetch(request) {
    const url = new URL(request.url);
    const tags = [];
    if (url.searchParams.get("follow") === "1") tags.push("follower");
    if (url.searchParams.get("admin") === "1") tags.push("admin");
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, tags);
    const state = await this.state();
    if (state) send(server, JSON.stringify(state));
    this.sendCount();
    return new Response(null, { status: 101, webSocket: client });
  }

  followers(except) {
    return this.ctx.getWebSockets("follower").filter((ws) => ws !== except && ws.readyState === WebSocket.OPEN).length;
  }

  sendCount(except) {
    const message = JSON.stringify({ type: "count", followers: this.followers(except) });
    for (const ws of this.ctx.getWebSockets("admin")) if (ws !== except) send(ws, message);
  }

  webSocketMessage() {} // the pages only send "ping", answered above

  webSocketClose(ws) {
    try { ws.close(); } catch (e) { /* already closed */ }
    this.sendCount(ws);
  }

  webSocketError(ws) {
    this.sendCount(ws);
  }
}

function send(ws, message) {
  try { ws.send(message); } catch (e) { /* closing; it catches up when it reconnects */ }
}

function room(env) {
  return env.LIVE.get(env.LIVE.idFromName("main"));
}

export function publishLive(env, song) {
  return room(env).publish(song);
}

export function liveState(env) {
  return room(env).state();
}

// The caller has already checked that the user may read the songs.
export function openLiveSocket(request, env, { admin }) {
  const url = new URL(request.url);
  if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
  // Browsers let any site open a WebSocket here; accept only our own pages.
  if (request.headers.get("Origin") !== url.origin) return new Response("Forbidden", { status: 403 });
  const follow = url.searchParams.get("follow") === "1" ? "1" : "0";
  return room(env).fetch(new Request(`https://live/?follow=${follow}&admin=${admin ? "1" : "0"}`, request));
}
