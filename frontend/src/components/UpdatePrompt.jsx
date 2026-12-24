import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { buildTimeLocal, fetchReleased, isNewer, onCanonicalSite, openLiveSite, settleUpdate, updateNow } from "../utils/version";

const CHECK_EVERY = 5 * 60 * 1000;
// Moving between pages asks again, but not more often than this.
const NAV_CHECK_GAP = 60 * 1000;
const SNOOZE = 30 * 60 * 1000;
const SNOOZE_KEY = "hr_app_update_snooze";

// At import, before the first render: takes ?_v= out of the address and learns
// whether an "Update now" just failed to bring in the new build.
const UPDATE_DID_NOT_TAKE = settleUpdate();

// "Update now" pop-up, laid out like the UPS 1935 portal's (owner request
// 23-Dec-2026). A portal opened from a home-screen shortcut keeps running the
// build it first loaded, often for days, so a fix only reached people who
// deleted the shortcut and made it again. The page asks which build is live:
// when it opens, every 5 minutes, whenever it is shown again (a shortcut
// brought back from the background, or a back-forward cache restore), on
// moving to another page, and at once when the page's own code files have gone
// (a page left open across a deploy). It never reloads by itself, since that
// could throw away a form someone is filling in; "Later" asks again in 30 min.
export default function UpdatePrompt() {
  const [released, setReleased] = useState(null);
  const [stuck, setStuck] = useState(UPDATE_DID_NOT_TAKE);
  const [busy, setBusy] = useState(false);
  const lastCheck = useRef(0);
  const { pathname } = useLocation();

  const check = useCallback(async () => {
    lastCheck.current = Date.now();
    const v = await fetchReleased();
    if (!isNewer(v)) return;
    const snooze = JSON.parse(sessionStorage.getItem(SNOOZE_KEY) || "null");
    if (snooze && (snooze.build === v.build || snooze.build === "*") && Date.now() < snooze.until) return;
    setReleased(v);
  }, []);

  useEffect(() => {
    check();
    const timer = setInterval(check, CHECK_EVERY);
    const onVisible = () => document.visibilityState === "visible" && check();
    const onShow = (e) => e.persisted && check();
    // A page left open across a deploy asks for code files the new build no
    // longer has: ask at once rather than wait for the timer.
    const onError = (e) => {
      const why = String(("reason" in e ? e.reason?.message || e.reason : e.message) ?? "");
      if (/dynamically imported module|Importing a module script failed|Loading chunk|ChunkLoadError/i.test(why)) check();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", check);
    window.addEventListener("pageshow", onShow);
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onError);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", check);
      window.removeEventListener("pageshow", onShow);
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onError);
    };
  }, [check]);

  useEffect(() => {
    if (Date.now() - lastCheck.current > NAV_CHECK_GAP) check();
  }, [pathname, check]);

  if (stuck) {
    // "Update now" ran and the same old build came back.
    const close = () => {
      // Updating just failed here; offering it again a second later would
      // only repeat that. Ask again after the usual snooze.
      sessionStorage.setItem(SNOOZE_KEY, JSON.stringify({ build: "*", until: Date.now() + SNOOZE }));
      setReleased(null);
      setStuck(false);
    };
    return (
      <UpdateCard title="The update did not load" onClose={close}>
        <p>
          This page is still on the old version. Close the portal completely (swipe it away from your open apps), then open it again
          from your shortcut.
        </p>
        {!onCanonicalSite() && (
          <p className="update-card-note">This shortcut opens an older copy of the portal. Open www.marca-group.com and save that page to your home screen instead.</p>
        )}
        <div className="update-card-actions">
          {onCanonicalSite() ? (
            <button type="button" className="btn btn-primary update-card-main" onClick={close} autoFocus>OK</button>
          ) : (
            <>
              <button type="button" className="btn btn-secondary" onClick={close}>Close</button>
              <button type="button" className="btn btn-primary update-card-main" onClick={openLiveSite} autoFocus>Open www.marca-group.com</button>
            </>
          )}
        </div>
      </UpdateCard>
    );
  }

  if (!released) return null;
  const later = () => {
    sessionStorage.setItem(SNOOZE_KEY, JSON.stringify({ build: released.build, until: Date.now() + SNOOZE }));
    setReleased(null);
  };
  const update = () => {
    setBusy(true);
    updateNow(released);
  };
  return (
    <UpdateCard title="A new version of the portal is ready">
      <p>Update now to get the latest fixes. Anything you have typed on this page and not yet saved will be lost, so save it first or tap Later.</p>
      {released.elsewhere && (
        <p className="update-card-note">This shortcut opens an older copy of the portal. Update now takes you to www.marca-group.com, where you may need to sign in again.</p>
      )}
      <div className="update-card-actions">
        <button type="button" className="btn btn-secondary" onClick={later} disabled={busy}>Later</button>
        <button type="button" className="btn btn-primary update-card-main" onClick={update} disabled={busy} autoFocus>
          <RefreshIcon spinning={busy} /> {busy ? "Updating…" : "Update now"}
        </button>
      </div>
      <p className="update-card-build">
        Build <code>{__BUILD_ID__}</code> → <code>{released.build}</code>
        {released.built_at && <><br />Released {buildTimeLocal(released.built_at)}</>}
      </p>
    </UpdateCard>
  );
}

function UpdateCard({ title, children, onClose }) {
  return (
    <div className="modal-backdrop update-card-backdrop" onKeyDown={(e) => e.key === "Escape" && onClose?.()}>
      <div className="update-card" role="alertdialog" aria-modal="true" aria-labelledby="update-card-title">
        <div className="update-card-head">
          <span className="update-card-icon" aria-hidden="true">
            <RefreshIcon />
          </span>
          <h2 id="update-card-title">{title}</h2>
        </div>
        {children}
      </div>
    </div>
  );
}

function RefreshIcon({ spinning = false }) {
  return (
    <svg className={spinning ? "update-spin" : undefined} width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 12a9 9 0 0 1 15.5-6.2L21 8" />
      <path d="M21 3v5h-5" />
      <path d="M21 12a9 9 0 0 1-15.5 6.2L3 16" />
      <path d="M3 21v-5h5" />
    </svg>
  );
}
