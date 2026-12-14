import { useCallback, useEffect, useState } from "react";
import { buildTimeLocal, fetchReleased, isNewer, updateNow } from "../utils/version";

const CHECK_EVERY = 5 * 60 * 1000;
const SNOOZE = 30 * 60 * 1000;
const SNOOZE_KEY = "hr_app_update_snooze";

// A portal left open keeps running the build it loaded. When a newer one is
// released, say so and let the person take it when it suits them: reloading
// on our own could throw away a form they are halfway through.
export default function UpdatePrompt() {
  const [released, setReleased] = useState(null);

  const check = useCallback(async () => {
    const v = await fetchReleased();
    if (!isNewer(v)) return;
    const snooze = JSON.parse(sessionStorage.getItem(SNOOZE_KEY) || "null");
    if (snooze && snooze.build === v.build && Date.now() < snooze.until) return;
    setReleased(v);
  }, []);

  useEffect(() => {
    check();
    const timer = setInterval(check, CHECK_EVERY);
    const onVisible = () => document.visibilityState === "visible" && check();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", check);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", check);
    };
  }, [check]);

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
        <p className="subtitle" style={{ margin: 0 }}>
          Finish or save anything you are typing first. You are on build <code>{__BUILD_ID__}</code>; the new one is <code>{released.build}</code>.
        </p>
        <div className="modal-actions">
          <button type="button" className="btn btn-secondary" onClick={later}>Later</button>
          <button type="button" className="btn btn-primary" onClick={updateNow} autoFocus>Update now</button>
        </div>
      </div>
    </div>
  );
}
