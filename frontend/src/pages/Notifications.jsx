import { useCallback, useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../api/client";
import { useAppSettings } from "../context/AppSettingsContext";
import CardHead from "../components/CardHead";
import { KIND_ICON, timeAgo, preview } from "../utils/notify";

// Notifications: everything the app has told you — the same messages it
// e-mails — newest first. Read ones are cleared after 90 days.
export default function Notifications() {
  const { formatDateTime } = useAppSettings();
  const [params] = useSearchParams();
  const [filter, setFilter] = useState({ unread: false, kind: "" });
  const [data, setData] = useState(null);
  const [openId, setOpenId] = useState(Number(params.get("show")) || null);
  const [error, setError] = useState("");

  const query = useCallback(
    (before) => `/notifications?limit=30${filter.unread ? "&unread=1" : ""}${filter.kind ? `&kind=${filter.kind}` : ""}${before ? `&before=${before}` : ""}`,
    [filter]
  );
  useEffect(() => {
    setData(null);
    api.get(query()).then(setData).catch((ex) => setError(ex.message));
  }, [query]);

  const changed = (unread) => {
    window.dispatchEvent(new Event("notifications:changed"));
    setData((d) => (d ? { ...d, unread } : d));
  };
  const more = () => api.get(query(data.items[data.items.length - 1].id)).then((r) => setData({ ...r, items: [...data.items, ...r.items] }));
  const mark = async (n, unread) => {
    const r = await api.post(`/notifications/${n.id}/read`, unread ? { unread: true } : {});
    setData((d) => ({ ...d, items: d.items.map((x) => (x.id === n.id ? { ...x, read_at: unread ? null : x.read_at || "now" } : x)) }));
    changed(r.unread);
  };
  const toggle = (n) => {
    setOpenId(openId === n.id ? null : n.id);
    if (!n.read_at) mark(n, false);
  };
  const readAll = async () => {
    await api.post("/notifications/read-all", {});
    setData((d) => ({ ...d, items: d.items.map((x) => ({ ...x, read_at: x.read_at || "now" })) }));
    changed(0);
  };

  if (error) return <div className="card"><div className="error-banner">{error}</div></div>;
  return (
    <div className="pay-page">
      <div className="page-header">
        <div>
          <h1>Notifications</h1>
          <p className="subtitle">Approvals, decisions and reminders — the same messages the app e-mails you. Read ones are cleared after 90 days.</p>
        </div>
        {data?.unread > 0 && <button type="button" className="btn btn-secondary" onClick={readAll}>Mark all read ({data.unread})</button>}
      </div>
      <div className="card">
        <CardHead icon="inbox" title={data ? `${data.unread} unread` : "Notifications"} />
        <div className="form-inline pay-filters">
          <div className="form-row">
            <label>Show</label>
            <select value={filter.unread ? "unread" : "all"} onChange={(e) => setFilter({ ...filter, unread: e.target.value === "unread" })}>
              <option value="all">All</option>
              <option value="unread">Unread only</option>
            </select>
          </div>
          {data?.kinds?.length > 1 && (
            <div className="form-row">
              <label>About</label>
              <select value={filter.kind} onChange={(e) => setFilter({ ...filter, kind: e.target.value })}>
                <option value="">Everything</option>
                {data.kinds.map((k) => <option key={k.kind} value={k.kind}>{k.label} ({k.n})</option>)}
              </select>
            </div>
          )}
        </div>
        {!data ? (
          <p className="pay-hint">Loading…</p>
        ) : data.items.length === 0 ? (
          <p className="pay-hint">{filter.unread ? "You have read everything." : "Nothing yet. Approvals, decisions and reminders will show here."}</p>
        ) : (
          <ul className="notif-list notif-page">
            {data.items.map((n) => (
              <li key={n.id} className={`notif-row${n.read_at ? "" : " is-unread"}`}>
                <button type="button" className="notif-item" aria-expanded={openId === n.id} onClick={() => toggle(n)}>
                  <span className="notif-icon" aria-hidden="true">{KIND_ICON[n.kind] || KIND_ICON.general}</span>
                  <span className="notif-text">
                    <span className="notif-title">{n.title}</span>
                    {openId !== n.id && preview(n.body) && <span className="notif-preview">{preview(n.body)}</span>}
                    <span className="notif-meta" title={formatDateTime(n.created_at)}>{n.kind_label} · {timeAgo(n.created_at)}</span>
                  </span>
                  {!n.read_at && <span className="notif-dot" aria-label="unread" />}
                </button>
                {openId === n.id && (
                  <div className="notif-body">
                    {n.body && <p className="notif-full">{n.body}</p>}
                    <div className="pay-fund-actions">
                      {n.link && <Link className="btn btn-sm" to={n.link}>Open</Link>}
                      {n.read_at && <button type="button" className="btn btn-secondary btn-sm" onClick={() => mark(n, true)}>Mark unread</button>}
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {data?.more && <button type="button" className="btn btn-secondary" onClick={more}>Show older</button>}
      </div>
    </div>
  );
}
