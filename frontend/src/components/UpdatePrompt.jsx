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

// A portal left open keeps running the build it loaded. When a newer one is
// released, say so and let the person take it when it suits them: reloading
// on our own could throw away a form they are halfway through.
//
// Phones are why it asks so often: a shortcut or a tab the browser restores
// from memory can bring back a page loaded days ago, with its timers asleep the
// whole time. So it also asks whenever the page is shown again (including a
// restore from the back-forward cache) and when the person moves to another page.
export default function UpdatePrompt() {
  const [released, setReleased] = useState(null);
  const [stuck, setStuck] = useState(UPDATE_DID_NOT_TAKE);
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
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", check);
    window.addEventListener("pageshow", onShow);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", check);
      window.removeEventListener("pageshow", onShow);
    };
  }, [check]);

  useEffect(() => {
    if (Date.now() - lastCheck.current > NAV_CHECK_GAP) check();
  }, [pathname, check]);

  if (stuck) {
    // "Update now" ran and the same old build came back: this address keeps
    // handing out an old copy. The live site at its own address is current.
    return (
      <div className="modal-backdrop update-prompt-backdrop">
        <div className="modal update-prompt" role="dialog" aria-modal="true" aria-labelledby="update-prompt-title">
          <div className="update-prompt-icon" aria-hidden="true">⚠️</div>
          <h2 id="update-prompt-title">The update did not load</h2>
          <p>
            This page is still on build <code>{__BUILD_ID__}</code>. Open the portal at <strong>www.marca-group.com</strong> to get the
            latest version{onCanonicalSite() ? "" : " — you may need to sign in again there"}.
          </p>
          <p className="subtitle" style={{ margin: 0 }}>
            If this keeps happening from a home-screen shortcut, tap the button below, then save that page to your home screen again.
          </p>
          <div className="modal-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => {
                // Updating here just failed; offering it again a second later
                // would only repeat that. Ask again after the usual snooze.
                sessionStorage.setItem(SNOOZE_KEY, JSON.stringify({ build: "*", until: Date.now() + SNOOZE }));
                setReleased(null);
                setStuck(false);
              }}
            >
              Close
            </button>
            <button type="button" className="btn btn-primary" onClick={openLiveSite} autoFocus>Open www.marca-group.com</button>
          </div>
        </div>
      </div>
    );
  }

  if (!released) return null;
  const later = () => {
    sessionStorage.setItem(SNOOZE_KEY, JSON.stringify({ build: released.build, until: Date.now() + SNOOZE }));
    setReleased(null);
  };
  return (
    <div className="modal-backdrop update-prompt-backdrop">
      <div className="modal update-prompt" role="dialog" aria-modal="true" aria-labelledby="update-prompt-title">
        <div className="update-prompt-icon" aria-hidden="true">🚀</div>
        <h2 id="update-prompt-title">New update available</h2>
        <p>
          A newer version of the portal was released on <strong>{buildTimeLocal(released.built_at)}</strong>. Update now to get the
          latest features and fixes — it only takes a moment.
        </p>
        {released.elsewhere && (
          <p>
            This shortcut opens an older copy of the portal. <strong>Update now</strong> takes you to www.marca-group.com, where you may
            need to sign in again.
          </p>
        )}
        <p className="subtitle" style={{ margin: 0 }}>
          Finish or save anything you are typing first. You are on build <code>{__BUILD_ID__}</code>; the new one is <code>{released.build}</code>.
        </p>
        <div className="modal-actions">
          <button type="button" className="btn btn-secondary" onClick={later}>Later</button>
          <button type="button" className="btn btn-primary" onClick={() => updateNow(released)} autoFocus>Update now</button>
        </div>
      </div>
    </div>
  );
}
