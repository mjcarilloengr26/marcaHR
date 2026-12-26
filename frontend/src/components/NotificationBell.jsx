import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../api/client";
import { KIND_ICON, timeAgo, preview } from "../utils/notify";

// The bell in the top bar: unread count, the latest few, mark read, see all.
// Checks for new ones every minute and whenever the tab comes back into view.
const POLL_MS = 60 * 1000;

export default function NotificationBell() {
  const navigate = useNavigate();
  const [unread, setUnread] = useState(0);
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState(null);
  const box = useRef(null);
  const bell = useRef(null);
  // Placed under the bell but kept on screen: the top bar wraps on narrow
  // windows, so the bell is not always at the right-hand edge.
  const [pos, setPos] = useState(null);
  const place = useCallback(() => {
    const r = bell.current?.getBoundingClientRect();
    if (!r) return;
    const w = Math.min(380, window.innerWidth - 24);
    // Never over the side menu: start no further left than the page area.
    const minLeft = (bell.current.closest(".main-col")?.getBoundingClientRect().left || 0) + 12;
    const left = Math.max(Math.min(r.right - w, window.innerWidth - w - 12), Math.min(minLeft, window.innerWidth - w - 12));
    setPos({ top: r.bottom + 8, left, width: w });
  }, []);

  const count = useCallback(() => {
    if (document.hidden) return;
    api.get("/notifications/count").then((r) => setUnread(r.unread)).catch(() => {});
  }, []);
  const load = useCallback(() => {
    api.get("/notifications?limit=8").then((r) => { setItems(r.items); setUnread(r.unread); }).catch(() => setItems([]));
  }, []);

  useEffect(() => {
    count();
    const t = setInterval(count, POLL_MS);
    const onVis = () => !document.hidden && count();
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("notifications:changed", count);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("notifications:changed", count);
    };
  }, [count]);

  useEffect(() => {
    if (!open) return undefined;
    load();
    place();
    window.addEventListener("resize", place);
    const away = (e) => box.current && !box.current.contains(e.target) && setOpen(false);
    const esc = (e) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
      window.removeEventListener("resize", place);
    };
  }, [open, load, place]);

  const openOne = async (n) => {
    setOpen(false);
    if (!n.read_at) {
      api.post(`/notifications/${n.id}/read`, {}).then((r) => setUnread(r.unread)).catch(() => {});
    }
    navigate(n.link || `/notifications?show=${n.id}`);
  };
  const readAll = async () => {
    await api.post("/notifications/read-all", {}).catch(() => {});
    setUnread(0);
    load();
  };

  return (
    <div className="notif" ref={box}>
      <button
        type="button"
        ref={bell}
        className="notif-bell"
        aria-label={unread ? `Notifications, ${unread} unread` : "Notifications"}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span aria-hidden="true">🔔</span>
        {unread > 0 && <span className="tab-count notif-count">{unread > 99 ? "99+" : unread}</span>}
      </button>
      {open && (
        <div className="notif-panel" role="dialog" aria-label="Notifications" style={pos || undefined}>
          <div className="notif-head">
            <strong>Notifications</strong>
            {unread > 0 && <button type="button" className="link-btn" onClick={readAll}>Mark all read</button>}
          </div>
          {items === null ? (
            <p className="notif-empty">Loading…</p>
          ) : items.length === 0 ? (
            <p className="notif-empty">Nothing yet. Approvals, decisions and reminders will show here.</p>
          ) : (
            <ul className="notif-list">
              {items.map((n) => (
                <li key={n.id}>
                  <button type="button" className={`notif-item${n.read_at ? "" : " is-unread"}`} onClick={() => openOne(n)}>
                    <span className="notif-icon" aria-hidden="true">{KIND_ICON[n.kind] || KIND_ICON.general}</span>
                    <span className="notif-text">
                      <span className="notif-title">{n.title}</span>
                      {preview(n.body) && <span className="notif-preview">{preview(n.body)}</span>}
                      <span className="notif-meta">{n.kind_label} · {timeAgo(n.created_at)}</span>
                    </span>
                    {!n.read_at && <span className="notif-dot" aria-label="unread" />}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <button type="button" className="notif-all" onClick={() => { setOpen(false); navigate("/notifications"); }}>
            See all notifications
          </button>
        </div>
      )}
    </div>
  );
}
