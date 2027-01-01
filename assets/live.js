// "Urmărește live" on the versuri page: a device that follows opens each song
// the admin publishes, by itself. Uses the page's own functions (loadSong, api,
// currentList...), so it is loaded only there. The server side is src/live.js.
//
// The song arrives over a WebSocket. While that is down (a network that blocks
// it, or a dropped connection) the page asks /api/live every few seconds
// instead, and keeps trying to reconnect. Following is remembered on the device.
(function () {
  const STORE = "versuriLiveFollow";
  const RECENT_MS = 3 * 60 * 60 * 1000; // an older song is from another service: not opened
  const PING_MS = 25000;
  const PONG_WAIT_MS = 6000;
  const POLL_MS = 4000;
  const RETRY_MAX_MS = 15000;

  let started = false;
  let follow = false;
  let socket = null;
  let connected = false;
  let retryMs = 1000;
  let retryTimer = null, pingTimer = null, pongTimer = null, pollTimer = null, toastTimer = null;
  let polledOk = false;
  let live = null;     // the last published song: {songId, songName, listId, steps, at, receivedAt, ageMs}
  let openedAt = 0;    // `at` of the last one opened here, so a repeat does not pull the page back
  let scrolledByHand = false; // since the live song was opened
  let wakeLock = null;

  const el = (id) => document.getElementById(id);
  const isAdminPage = () => !!(me.loggedIn && me.permission && me.permission.includes("admin"));
  const isRecent = () => !!live && live.ageMs + (Date.now() - live.receivedAt) < RECENT_MS;

  // ---- Connection ----
  function wanted() { return started && (follow || isAdminPage()); }

  function connect() {
    clearTimeout(retryTimer);
    if (!wanted() || socket) return;
    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${scheme}//${location.host}/api/live/ws?follow=${follow ? 1 : 0}`);
    socket = ws;
    ws.onopen = () => {
      if (ws !== socket) return;
      connected = true;
      retryMs = 1000;
      clearInterval(pingTimer);
      pingTimer = setInterval(ping, PING_MS);
      renderLive();
    };
    ws.onmessage = (e) => {
      if (ws !== socket) return;
      if (e.data === "pong") { clearTimeout(pongTimer); pongTimer = null; return; }
      const msg = JSON.parse(e.data);
      if (msg.type === "song") receive(msg);
      if (msg.type === "count") el("followerCount").textContent = `(${msg.followers})`;
    };
    ws.onclose = () => { if (ws === socket) { drop(); retryLater(); } };
  }

  function drop() {
    const ws = socket;
    socket = null;
    connected = false;
    clearInterval(pingTimer);
    clearTimeout(pongTimer);
    pongTimer = null;
    if (ws) try { ws.close(); } catch (e) { /* already closed */ }
    el("followerCount").textContent = "";
    renderLive();
  }

  function retryLater() {
    clearTimeout(retryTimer);
    if (!wanted()) return;
    // Spread out, so the tablets do not all come back at the same moment.
    retryTimer = setTimeout(connect, retryMs * (0.7 + Math.random() * 0.6));
    retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
  }

  // A connection can die without a close event (Wi-Fi drop, tablet asleep).
  function ping() {
    if (!connected || pongTimer) return;
    try { socket.send("ping"); } catch (e) { /* the timeout below reconnects */ }
    pongTimer = setTimeout(() => { drop(); connect(); }, PONG_WAIT_MS);
  }

  function reconnectNow() {
    if (!wanted()) return;
    retryMs = 1000;
    if (connected) ping();
    else { drop(); connect(); }
  }

  async function poll() {
    if (!follow || connected || document.hidden) return;
    try {
      const msg = await api("/api/live");
      polledOk = true;
      if (msg) receive(msg);
    } catch (e) {
      polledOk = false;
    }
    renderLive();
  }

  // ---- The published song ----
  function receive(msg) {
    if (live && msg.at < live.at) return;
    live = { ...msg, receivedAt: Date.now() };
    if (follow && isRecent() && live.at > openedAt) {
      // Do not close a window someone is typing in; the button opens the song.
      const open = document.querySelector(".modal.show");
      if (!open || open.id === "songsModal") { openLiveSong(); return; }
    }
    renderLive();
    renderSelected();
  }

  // Puts the base key at the top of the screen. At once, not smoothly: the list
  // may still change the page's height while the song is opening.
  function scrollToKey() {
    const toKey = (gap) => window.scrollTo({ top: el("keyBar").getBoundingClientRect().top + window.scrollY - gap, behavior: "instant" });
    toKey(8);
    const menuBottom = el("topBar").getBoundingClientRect().bottom;
    if (menuBottom > 0) toKey(menuBottom + 8); // the menu stays on screen: stop below it
  }

  async function openLiveSong() {
    if (!live) return;
    const target = live;
    scrolledByHand = false;
    openedAt = target.at;
    if (el("songsModal").classList.contains("show")) modal("songsModal").hide();
    transposeBy[target.songId] = target.steps || 0;
    await loadSong(target.songId); // from the saved copy when there is one, so it shows at once
    if (live !== target) return;
    scrollToKey();
    // The list it came from, for its verses and comments.
    if (target.listId !== currentList || !selectedSongs.some((s) => s.songId === target.songId)) {
      if (target.listId && !services.some((s) => s.serviceId === target.listId)) await loadServices();
      if (live !== target) return;
      if (!target.listId || services.some((s) => s.serviceId === target.listId)) await switchList(target.listId);
      // The new list above may be longer or shorter: keep the key in place,
      // unless someone has scrolled by hand meanwhile.
      if (live === target && !scrolledByHand) scrollToKey();
    }
    // The saved copy may be older than the last edit.
    try {
      const fresh = await api(`/api/songs/${target.songId}`);
      const changed = JSON.stringify(fresh) !== JSON.stringify(songCache[target.songId]);
      songCache[target.songId] = fresh;
      if (changed && currentSong && currentSong.songId === target.songId) { currentSong = fresh; renderSong(); }
    } catch (e) { /* offline: the saved copy stays */ }
  }

  // ---- Keeping the screen on ----
  async function updateWakeLock() {
    if (!navigator.wakeLock) return;
    try {
      if (follow && !document.hidden && !wakeLock) {
        const lock = await navigator.wakeLock.request("screen");
        wakeLock = lock;
        lock.addEventListener("release", () => { if (wakeLock === lock) wakeLock = null; });
      }
      if (!follow && wakeLock) await wakeLock.release();
    } catch (e) { /* refused, e.g. low battery */ }
  }

  // ---- What the page shows ----
  function renderLive() {
    if (!started) return;
    const status = el("liveStatus");
    const ok = connected || polledOk;
    status.className = !follow ? "" : ok ? "on" : "warn";
    status.textContent = !follow ? "Cântarea se deschide singură când e publicată"
      : ok ? "● Conectat" : "Se reconectează…";
    const away = follow && isRecent() && !(currentSong && currentSong.songId === live.songId);
    el("liveBackBtn").style.display = away ? "" : "none";
    if (away) el("liveBackBtn").textContent = `↩ Live: ${live.songName}`;
  }

  function setLiveFollow(on) {
    follow = on;
    try { on ? localStorage.setItem(STORE, "1") : localStorage.removeItem(STORE); } catch (e) {}
    openedAt = 0; // turning it on opens the current song, here or when it arrives
    polledOk = false;
    clearInterval(pollTimer);
    if (follow) pollTimer = setInterval(poll, POLL_MS);
    clearTimeout(retryTimer);
    retryMs = 1000;
    drop(); // the server is told who follows when the socket opens
    connect();
    updateWakeLock();
    renderSelected();
    if (follow && isRecent()) openLiveSong();
  }

  function startLive() {
    started = true;
    let saved = false;
    try { saved = localStorage.getItem(STORE) === "1"; } catch (e) {}
    el("liveFollow").checked = saved;
    setLiveFollow(saved);
    for (const type of ["wheel", "touchmove"]) window.addEventListener(type, () => { scrolledByHand = true; }, { passive: true });
    window.addEventListener("online", reconnectNow);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) return;
      reconnectNow();
      updateWakeLock();
    });
  }

  function liveToast(text) {
    const t = el("liveToast");
    t.textContent = text;
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("show"), 3500);
  }

  window.isLiveSong = (songId) => isRecent() && live.songId === songId;
  window.openLiveSong = openLiveSong;
  window.renderLive = renderLive;
  window.setLiveFollow = setLiveFollow;
  window.startLive = startLive;
  window.liveToast = liveToast;
})();
