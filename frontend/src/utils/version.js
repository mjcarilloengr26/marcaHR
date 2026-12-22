// The build this page is running, and a way to ask which build is released.
// version.json is written by vite.config.js at build time; locally (vite dev)
// there is none, so the answer is simply "nothing newer".
export const THIS_BUILD = { build: __BUILD_ID__, built_at: __BUILD_TIME__ };

// Where the portal lives. Every deploy is also reachable forever at its own
// fixed vercel.app address; a phone shortcut saved on one of those asks that
// same frozen copy for version.json and would never hear of a newer build.
export const CANONICAL = "https://www.marca-group.com";
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])$/;
export const onCanonicalSite = () =>
  LOCAL_HOST.test(location.hostname) || /(^|\.)marca-group\.com$/.test(location.hostname);

async function getVersion(url) {
  try {
    const r = await fetch(`${url}?t=${Date.now()}`, { cache: "no-store" });
    if (!r.ok) return null;
    const v = await r.json();
    return v && typeof v.build === "string" ? v : null;
  } catch {
    return null;
  }
}

// The newest build there is. Off the portal's own address the live site is
// asked as well (version.json is served to any origin for this), and when it
// is the newer one the answer says so: reloading here would change nothing.
export async function fetchReleased() {
  const here = await getVersion("/version.json");
  if (onCanonicalSite()) return here;
  const live = await getVersion(`${CANONICAL}/version.json`);
  if (live && isNewer(live) && (!here || !here.built_at || (live.built_at || "") >= here.built_at)) {
    return { ...live, elsewhere: true };
  }
  return here;
}

// Newer, not just different: a cache somewhere handing back an older
// version.json must not tell someone on the new build to "update".
export function isNewer(released) {
  if (!released || released.build === THIS_BUILD.build) return false;
  return !released.built_at || released.built_at >= THIS_BUILD.built_at;
}

// "2026-12-14 09:58 UTC" → the reader's own date and time.
export function buildTimeLocal(stamp) {
  const d = new Date(String(stamp || "").replace(" UTC", "Z").replace(" ", "T"));
  return Number.isNaN(d.getTime()) ? stamp || "—" : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

// Marker for "we just tried to update": if the page comes back on the same old
// build, the update did not take and the prompt says what to do instead of
// offering the same button forever.
export const UPDATE_PARAM = "_v";
const TRIED_KEY = "hr_app_update_tried";

function currentPath() {
  const u = new URL(location.href);
  u.searchParams.delete(UPDATE_PARAM);
  return u.pathname + u.search + u.hash;
}

// A plain reload can be answered from the phone's saved copy of the page. A
// new address (?_v=<build>) cannot, so the fresh page and its new files load.
export function updateNow(released) {
  try {
    sessionStorage.setItem(TRIED_KEY, JSON.stringify({ from: THIS_BUILD.build, at: Date.now() }));
  } catch { /* private mode: the update still runs */ }
  if (released?.elsewhere) {
    location.href = CANONICAL + currentPath();
    return;
  }
  const u = new URL(location.href);
  u.searchParams.set(UPDATE_PARAM, released?.build || String(Date.now()));
  location.replace(u.toString());
}

export function openLiveSite() {
  location.href = CANONICAL + currentPath();
}

// Called once at start-up: tidies ?_v= out of the address bar, and reports
// whether an update was just tried and the page is still on the old build.
export function settleUpdate() {
  const u = new URL(location.href);
  if (u.searchParams.has(UPDATE_PARAM)) {
    u.searchParams.delete(UPDATE_PARAM);
    history.replaceState(history.state, "", u.pathname + u.search + u.hash);
  }
  let tried = null;
  try {
    tried = JSON.parse(sessionStorage.getItem(TRIED_KEY) || "null");
    sessionStorage.removeItem(TRIED_KEY);
  } catch { /* nothing recorded */ }
  return !!(tried && tried.from === THIS_BUILD.build && Date.now() - tried.at < 2 * 60 * 1000);
}
