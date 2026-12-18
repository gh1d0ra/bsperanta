// Guest share links: a page opened with ?apikey=<key> hands the key to the
// API, which signs the visitor in as a guest until the link expires. The key
// is taken out of the address bar at once. Pages wait for window.shareLinkReady
// before loading their data.
(function () {
  const url = new URL(location.href);
  const key = url.searchParams.get("apikey");
  if (!key) return;
  url.searchParams.delete("apikey");
  history.replaceState(null, "", url.pathname + url.search + url.hash);
  window.shareLinkReady = fetch("/api/share/open", {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key }),
  })
    .then((res) => res.json())
    .then((body) => { if (!body.ok) window.shareLinkError = body.error || "This link does not work."; })
    .catch(() => { window.shareLinkError = "Could not open the link. Check the internet connection."; });
})();
