// The build this page is running, and a way to ask which build is released.
// version.json is written by vite.config.js at build time; locally (vite dev)
// there is none, so the answer is simply "nothing newer".
export const THIS_BUILD = { build: __BUILD_ID__, built_at: __BUILD_TIME__ };

export async function fetchReleased() {
  try {
    const r = await fetch(`/version.json?t=${Date.now()}`, { cache: "no-store" });
    if (!r.ok) return null;
    const v = await r.json();
    return v && typeof v.build === "string" ? v : null;
  } catch {
    return null;
  }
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

export const updateNow = () => window.location.reload();
