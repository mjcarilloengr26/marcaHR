import { useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import { THIS_BUILD, buildTimeLocal, fetchReleased, isNewer, updateNow } from "../utils/version";

const PAGE = 40;
const when = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};

// Admin only: which build is running where, and every revision so far.
export default function Revisions() {
  const [data, setData] = useState(null);
  const [released, setReleased] = useState(undefined);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [shown, setShown] = useState(PAGE);

  useEffect(() => {
    api.get("/system/revisions").then(setData).catch((e) => setError(e.message));
    fetchReleased().then(setReleased);
  }, []);

  const rows = useMemo(() => {
    const list = data?.entries || [];
    const q = search.trim().toLowerCase();
    return q ? list.filter((e) => e.subject.toLowerCase().includes(q) || e.commit?.startsWith(q)) : list;
  }, [data, search]);

  const newer = isNewer(released);
  const server = data?.server;
  const inHistory = (data?.entries || []).some((e) => e.commit === THIS_BUILD.build);

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Builds &amp; Revisions</h1>
          <p className="subtitle">Which version of the portal is running, and what changed in each release.</p>
        </div>
      </div>
      {error && <div className="error-banner">{error}</div>}

      <div className="rev-builds">
        <div className="card rev-build">
          <span className="rev-label">This browser</span>
          <code className="rev-code">{THIS_BUILD.build}</code>
          <span className="subtitle">Built {buildTimeLocal(THIS_BUILD.built_at)}</span>
          {newer ? (
            <span className="badge badge-pending">Update available</span>
          ) : released ? (
            <span className="badge badge-active">Up to date</span>
          ) : null}
        </div>
        <div className="card rev-build">
          <span className="rev-label">Latest portal release</span>
          {released ? (
            <>
              <code className="rev-code">{released.build}</code>
              <span className="subtitle">Released {buildTimeLocal(released.built_at)}</span>
              {newer && (
                <button type="button" className="btn btn-primary btn-sm" onClick={() => updateNow(released)}>Update now</button>
              )}
            </>
          ) : (
            <span className="subtitle">{released === undefined ? "Checking…" : "Not published here (local copy)."}</span>
          )}
        </div>
        <div className="card rev-build">
          <span className="rev-label">Server</span>
          {server ? (
            <>
              <code className="rev-code">{server.commit}</code>
              <span className="subtitle">Running since {when(server.startedAt)}</span>
            </>
          ) : (
            <span className="subtitle">{error ? "—" : "Checking…"}</span>
          )}
        </div>
      </div>

      <div className="card">
        <div className="rev-head">
          <h2 style={{ margin: 0 }}>Revision history</h2>
          <input
            type="search"
            placeholder="Search changes or a build code"
            value={search}
            onChange={(e) => { setSearch(e.target.value); setShown(PAGE); }}
            aria-label="Search revision history"
          />
        </div>
        {!data && !error ? (
          <div className="page-loading">Loading…</div>
        ) : (
          <>
            {data && !inHistory && !search && (
              <p className="subtitle">
                This browser's build <code>{THIS_BUILD.build}</code> is a portal-only release made after the server's last update; its notes appear here once the server is next updated.
              </p>
            )}
            <div className="table-wrap">
              <table className="table rev-table">
                <thead>
                  <tr>
                    <th>Released</th>
                    <th>Build</th>
                    <th>Changes</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.slice(0, shown).map((e) => {
                    const parts = e.subject.split(/;\s+/).filter(Boolean);
                    return (
                      <tr key={`${e.commit}-${e.date}`}>
                        <td style={{ whiteSpace: "nowrap" }}>{when(e.date)}</td>
                        <td style={{ whiteSpace: "nowrap" }}>
                          <code>{e.commit}</code>
                          {e.commit === THIS_BUILD.build && <span className="badge badge-active rev-tag">this browser</span>}
                          {server && e.commit === server.commit && <span className="badge badge-pending rev-tag">server</span>}
                        </td>
                        <td>
                          {parts.length > 1 ? (
                            <ul className="rev-changes">{parts.map((p, i) => <li key={i}>{p}</li>)}</ul>
                          ) : (
                            e.subject
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {!rows.length && (
                    <tr>
                      <td colSpan={3} className="subtitle">{search ? "Nothing matches." : "No revisions recorded yet — the history is written with the next deploy."}</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            {rows.length > shown && (
              <button type="button" className="btn btn-secondary btn-sm" style={{ marginTop: 10 }} onClick={() => setShown((n) => n + PAGE)}>
                Show older ({rows.length - shown} more)
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
