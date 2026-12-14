import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import CardHead from "./CardHead";
import PastRecords from "./PastRecords";
import GanttChart from "./GanttChart";
import { calendarFor, isoToday, rowsFromProject, scheduleForChart } from "../utils/workingDays";

// Gantt > Create links. Admins, and the owner of a project, send a link to a
// subcontractor or employee with no portal login; what comes back waits here
// until it is approved (and lands on the chart) or sent back with a note.
// The public side is pages/GanttLink.jsx; the rules are in
// backend/src/routes/ganttLinks.routes.js.

const STATE = {
  waiting: { badge: "badge-pending", text: "Waiting for review" },
  returned: { badge: "badge-rejected", text: "Sent back" },
  unused: { badge: "badge-open", text: "Not sent yet" },
  approved: { badge: "badge-approved", text: "Approved" },
  applied: { badge: "badge-approved", text: "Corrections applied" },
  off: { badge: "badge-cancelled", text: "Turned off" },
  expired: { badge: "badge-cancelled", text: "Expired" },
};
const LIVE = new Set(["waiting", "returned", "unused", "applied"]);

const nice = (stamp, withTime = true) => {
  if (!stamp) return "—";
  const d = new Date(`${stamp.replace(" ", "T")}Z`);
  if (Number.isNaN(d.getTime())) return stamp;
  return withTime ? d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : d.toLocaleDateString(undefined, { dateStyle: "medium" });
};

const linkUrl = (token) => `${window.location.origin}/gantt-link/${token}`;

export default function GanttLinks({ onWaiting }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [creating, setCreating] = useState(false);
  const [reviewing, setReviewing] = useState(null);

  const load = useCallback(async () => {
    try {
      const d = await api.get("/gantt-links");
      setData(d);
      onWaiting?.(d.waiting);
    } catch (e) {
      setError(e.message);
    }
  }, [onWaiting]);
  useEffect(() => {
    load();
  }, [load]);

  const turnOff = async (l) => {
    if (!window.confirm(`Turn off the link for "${l.label}"? It stops working straight away. Anything already sent stays here.`)) return;
    try {
      await api.post(`/gantt-links/${l.id}/revoke`);
      setNotice(`The link for "${l.label}" is off.`);
      load();
    } catch (e) {
      setError(e.message);
    }
  };

  if (!data) return error ? <div className="error-banner">{error}</div> : <div className="page-loading">Loading…</div>;

  const live = data.links.filter((l) => LIVE.has(l.state));
  const closed = data.links.filter((l) => !LIVE.has(l.state));

  const table = (rows) => (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th>Who it is for</th>
            <th>For</th>
            <th>Status</th>
            <th>Sent by</th>
            <th>Last sent</th>
            <th>Works until</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((l) => (
            <tr key={l.id}>
              <td><strong>{l.label}</strong></td>
              <td>
                {l.mode === "view"
                  ? `View & correct · ${l.project_code} — ${l.project_name}`
                  : l.mode === "existing"
                  ? `Add tasks · ${l.project_code} — ${l.project_name}`
                  : l.result_project_code
                    ? `New project → ${l.result_project_code}`
                    : `New project${l.owner_name ? ` (owner: ${l.owner_name})` : ""}`}
              </td>
              <td>
                <span className={`badge ${STATE[l.state].badge}`}>{STATE[l.state].text}</span>
                {l.revision > 1 && <span className="subtitle" style={{ margin: "0 0 0 6px" }}>v{l.revision}</span>}
              </td>
              <td>{l.sent_by ? `${l.sent_by}${l.sent_by_company ? ` · ${l.sent_by_company}` : ""}` : "—"}</td>
              <td>{l.submitted_at ? nice(l.submitted_at) : "—"}</td>
              <td>{nice(l.expires_at, false)}</td>
              <td className="col-actions">
                {l.submission_id && (
                  <button className={`btn btn-sm${l.state === "waiting" ? "" : " btn-secondary"}`} onClick={() => setReviewing(l.id)}>
                    {l.state === "waiting" ? "Review" : "View"}
                  </button>
                )}
                {LIVE.has(l.state) && (
                  <button className="btn btn-secondary btn-sm" onClick={() => turnOff(l)}>Turn off</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  return (
    <>
      {error && <div className="error-banner">{error}</div>}
      {notice && <div className="success-banner">{notice}</div>}

      <div className="card">
        <CardHead
          icon="gantt"
          tone="teal"
          title="Create links"
          subtitle={
            <>
              Send a link to a subcontractor or an employee without portal access. They draft the schedule; nothing goes on
              the chart until you approve it, and they can reopen the link to make changes until then.
            </>
          }
        >
          <button className="btn" onClick={() => setCreating(true)} disabled={!data.canCreateNew && data.projects.length === 0}>
            + New link
          </button>
        </CardHead>
        {live.length === 0 ? (
          <p className="subtitle" style={{ margin: 0 }}>No open links. Press <strong>+ New link</strong> to send one.</p>
        ) : (
          table(live)
        )}
      </div>

      <PastRecords title="Closed links" count={closed.length} hint="Approved, turned off or expired.">
        {() => table(closed)}
      </PastRecords>

      {creating && (
        <NewLinkDialog
          data={data}
          onClose={() => setCreating(false)}
          onCreated={() => load()}
        />
      )}
      {reviewing && (
        <ReviewDialog
          id={reviewing}
          owners={data.owners}
          onClose={() => setReviewing(null)}
          onDone={(msg) => {
            setReviewing(null);
            setNotice(msg);
            load();
          }}
        />
      )}
    </>
  );
}

function NewLinkDialog({ data, onClose, onCreated }) {
  const [form, setForm] = useState({
    mode: data.projects.length ? "existing" : "new",
    project_id: data.projects[0]?.id || "",
    owner_id: "",
    label: "",
    days: 30,
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [made, setMade] = useState(null);
  const [copied, setCopied] = useState("");

  const create = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError("");
    try {
      const r = await api.post("/gantt-links", form);
      setMade(r);
      onCreated();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const url = made ? linkUrl(made.token) : "";
  const what = made?.link.mode === "existing" ? `your tasks for ${made.link.project_code} — ${made.link.project_name}` : "the schedule for the new project";
  const message = !made
    ? ""
    : made.link.mode === "view"
      ? `Hi ${made.link.label}, here is the schedule for ${made.link.project_code} — ${made.link.project_name}: ${url}\nNo sign-in is needed. If anything is wrong, press "Suggest a correction" on the page. The link works until ${nice(made.link.expires_at, false)}.`
      : `Hi ${made.link.label}, please draft ${what} here: ${url}\nNo sign-in is needed. The link works until ${nice(made.link.expires_at, false)}; you can reopen it to make changes until it is approved.`;
  const copy = async (text, which) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(which);
    } catch {
      setCopied("");
      window.prompt("Copy this:", text);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="New create link">
        {!made ? (
          <form onSubmit={create}>
            <h2>New link</h2>
            {error && <div className="error-banner">{error}</div>}
            <div className="form-row">
              <label>What it is for</label>
              <div className="gl-radios">
                <label className="gl-check">
                  <input type="radio" name="mode" checked={form.mode === "existing"} disabled={!data.projects.length} onChange={() => setForm({ ...form, mode: "existing" })} />
                  Add tasks to an existing project
                </label>
                <label className="gl-check">
                  <input type="radio" name="mode" checked={form.mode === "view"} disabled={!data.projects.length} onChange={() => setForm({ ...form, mode: "view" })} />
                  View a project&apos;s chart and suggest corrections (no download)
                </label>
                {data.canCreateNew && (
                  <label className="gl-check">
                    <input type="radio" name="mode" checked={form.mode === "new"} onChange={() => setForm({ ...form, mode: "new" })} />
                    A new project and its schedule
                  </label>
                )}
              </div>
            </div>
            {form.mode !== "new" ? (
              <div className="form-row">
                <label htmlFor="nl-project">Project</label>
                <select id="nl-project" value={form.project_id} onChange={(e) => setForm({ ...form, project_id: Number(e.target.value) })}>
                  {data.projects.map((p) => (
                    <option key={p.id} value={p.id}>{p.code} — {p.name}</option>
                  ))}
                </select>
                <p className="subtitle" style={{ margin: "4px 0 0" }}>
                  They will see this project&apos;s name, task names, dates and progress — no amounts, no people, no task notes.
                  {form.mode === "view" ? " Their corrections wait for your approval; the link stays open for later ones." : ""}
                </p>
              </div>
            ) : (
              <div className="form-row">
                <label htmlFor="nl-owner">Project owner (optional)</label>
                <select id="nl-owner" value={form.owner_id} onChange={(e) => setForm({ ...form, owner_id: e.target.value })}>
                  <option value="">— decide when approving —</option>
                  {data.owners.map((o) => (
                    <option key={o.id} value={o.id}>{o.name}</option>
                  ))}
                </select>
                <p className="subtitle" style={{ margin: "4px 0 0" }}>The owner can review what comes back, alongside the admins.</p>
              </div>
            )}
            <div className="form-row">
              <label htmlFor="nl-label">Who it is for *</label>
              <input id="nl-label" value={form.label} maxLength={120} placeholder="e.g. ABC Electrical — Juan" onChange={(e) => setForm({ ...form, label: e.target.value })} />
            </div>
            <div className="form-row">
              <label htmlFor="nl-days">Works for</label>
              <select id="nl-days" value={form.days} onChange={(e) => setForm({ ...form, days: Number(e.target.value) })}>
                {data.lifetimes.map((d) => (
                  <option key={d} value={d}>{d} days</option>
                ))}
              </select>
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
              <button className="btn" disabled={saving}>{saving ? "Creating…" : "Create link"}</button>
            </div>
          </form>
        ) : (
          <>
            <h2>Link ready</h2>
            <p className="subtitle">
              Send it to <strong>{made.link.label}</strong>. This is the only time the link is shown — copy it now. If it is
              lost, turn it off and make another.
            </p>
            <div className="form-row">
              <label htmlFor="nl-url">Link</label>
              <input id="nl-url" readOnly value={url} onFocus={(e) => e.target.select()} />
            </div>
            <div className="gl-copy">
              <button className="btn" onClick={() => copy(message, "message")}>{copied === "message" ? "Message copied ✓" : "Copy message"}</button>
              <button className="btn btn-secondary" onClick={() => copy(url, "link")}>{copied === "link" ? "Link copied ✓" : "Copy link only"}</button>
              {typeof navigator.share === "function" && (
                <button className="btn btn-secondary" onClick={() => navigator.share({ title: "Project schedule", text: message }).catch(() => {})}>Share…</button>
              )}
            </div>
            <div className="modal-actions">
              <button className="btn btn-secondary" onClick={onClose}>Done</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function ReviewDialog({ id, owners, onClose, onDone }) {
  const [d, setD] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [approve, setApprove] = useState({ code: "", name: "", client_name: "", owner_id: "" });
  const [returning, setReturning] = useState(false);
  const [note, setNote] = useState("");

  useEffect(() => {
    api
      .get(`/gantt-links/${id}`)
      .then((r) => {
        setD(r);
        const p = r.submission?.data?.project;
        if (p) setApprove((a) => ({ ...a, name: p.name || "", client_name: p.client_name || "", owner_id: r.link.owner_id || "" }));
      })
      .catch((e) => setError(e.message));
  }, [id]);

  const cal = useMemo(() => calendarFor(d?.workingWeek?.days), [d]);
  const chart = useMemo(() => {
    if (!d?.submission) return null;
    const data = d.submission.data;
    const changed = new Map((data.changes || []).map((c) => [c.id, c]));
    // Corrections are drawn in place of the task they correct, keeping its
    // progress, so the preview is the chart as it would be after approval.
    const current = d.project ? rowsFromProject(d.project, cal) : [];
    const rows = current.map((r) => {
      const c = changed.get(Number(r.key.slice(1)));
      return c ? { ...r, ...c, key: r.key, percent_complete: r.percent_complete } : r;
    });
    return scheduleForChart({
      code: d.project?.code,
      name: d.project?.name || data.project?.name,
      startDate: d.project ? d.project.start_date : data.project?.start_date,
      targetEndDate: d.project ? d.project.target_end_date : data.project?.target_end_date,
      tasks: [...rows, ...data.tasks],
      cal,
    });
  }, [d, cal]);

  const act = async (path, body, msg) => {
    setBusy(true);
    setError("");
    try {
      await api.post(`/gantt-links/${id}/${path}`, body);
      onDone(msg);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  const sub = d?.submission;
  const data = sub?.data;
  const nameOf = (ref) => {
    if (!ref) return "";
    if (ref.startsWith("t")) return d.project?.tasks.find((t) => `t${t.id}` === ref)?.name || "task";
    return data.tasks.find((t) => t.key === ref)?.name || "task";
  };
  const waiting = d?.link.state === "waiting";

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal modal-wide" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Review schedule">
        {!d ? (
          error ? <div className="error-banner">{error}</div> : <div className="page-loading">Loading…</div>
        ) : (
          <>
            <h2>
              {d.link.mode === "view"
                ? `Corrections for ${d.link.project_code} — ${d.link.project_name}`
                : d.link.mode === "existing"
                ? `Tasks for ${d.link.project_code} — ${d.link.project_name}` : `New project: ${data?.project?.name || ""}`}
            </h2>
            <p className="subtitle" style={{ marginTop: 0 }}>
              From <strong>{data.submitter.name}</strong>
              {data.submitter.company ? ` · ${data.submitter.company}` : ""} · {data.submitter.contact} · link &ldquo;{d.link.label}&rdquo; ·
              {sub.revision > 1 ? ` version ${sub.revision},` : ""} sent {nice(sub.submitted_at)}
            </p>
            {sub.review_note && (
              <p className="gl-note">
                <strong>{sub.status === "returned" ? "Sent back with:" : "Earlier sent back with:"}</strong> {sub.review_note}
              </p>
            )}
            {error && <div className="error-banner">{error}</div>}

            {data.project && (
              <dl className="gl-facts">
                <div><dt>Client or site</dt><dd>{data.project.client_name || "—"}</dd></div>
                <div><dt>Start</dt><dd>{data.project.start_date || "—"}</dd></div>
                <div><dt>Target end</dt><dd>{data.project.target_end_date || "—"}</dd></div>
                {data.project.description && <div className="gl-facts-wide"><dt>Scope</dt><dd>{data.project.description}</dd></div>}
              </dl>
            )}

            {(data.changes || []).length > 0 && (
              <>
                <h3 className="gl-h2">Corrections to {data.changes.length} task{data.changes.length === 1 ? "" : "s"}</h3>
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>Task</th>
                        <th>What changes</th>
                        <th>Now</th>
                        <th>Proposed</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.changes.flatMap((c) => {
                        const now = d.project?.tasks.find((t) => t.id === c.id);
                        if (!now) return [<tr key={c.id}><td colSpan={4}>A task that is no longer in the project</td></tr>];
                        const nowPreds = (d.project.dependencies || [])
                          .filter((x) => x.task_id === c.id)
                          .map((x) => `${nameOf(`t${x.depends_on_id}`)}${x.lag_days ? ` +${x.lag_days}d` : ""}`)
                          .sort()
                          .join(", ");
                        const newPreds = c.predecessors.map((p) => `${nameOf(p.ref)}${p.lag_days ? ` +${p.lag_days}d` : ""}`).sort().join(", ");
                        const rows = [
                          ["Name", now.name, c.name],
                          ["Start", now.start_date, c.start_date],
                          ["End", now.end_date, c.end_date],
                          ["Milestone", now.is_milestone ? "yes" : "no", c.is_milestone ? "yes" : "no"],
                          ["Phase", now.parent_id ? nameOf(`t${now.parent_id}`) : "—", c.parent ? nameOf(c.parent) : "—"],
                          ["Waits on", nowPreds || "—", newPreds || "—"],
                        ].filter(([, a, b]) => String(a) !== String(b));
                        if (c.notes) rows.push(["Note", "", c.notes]);
                        if (!rows.length) rows.push(["—", "no change", ""]);
                        return rows.map(([what, a, b], i) => (
                          <tr key={`${c.id}-${what}`}>
                            <td>{i === 0 ? <strong>{now.name}</strong> : ""}</td>
                            <td>{what}</td>
                            <td>{a}</td>
                            <td><strong>{b}</strong></td>
                          </tr>
                        ));
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}

            {data.tasks.length > 0 && (
            <>
            {d.link.mode === "view" && <h3 className="gl-h2">New tasks</h3>}
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Task</th>
                    <th>Start</th>
                    <th>End</th>
                    <th>Days</th>
                    <th>Phase</th>
                    <th>Waits on</th>
                    <th>Notes</th>
                  </tr>
                </thead>
                <tbody>
                  {data.tasks.map((t, i) => (
                    <tr key={t.key}>
                      <td>{i + 1}</td>
                      <td><strong>{t.name}</strong>{t.is_milestone ? " ◆" : ""}</td>
                      <td>{t.start_date}</td>
                      <td>{t.end_date}</td>
                      <td>{t.is_milestone ? "milestone" : t.duration_days}</td>
                      <td>{nameOf(t.parent) || "—"}</td>
                      <td>{t.predecessors.length ? t.predecessors.map((p) => `${nameOf(p.ref)}${p.lag_days ? ` +${p.lag_days}d` : ""}`).join(", ") : "—"}</td>
                      <td>{t.notes || ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            </>
            )}

            {chart && chart.tasks.length > 0 && (
              <div className="gl-review-chart">
                <GanttChart projects={chart.projects} tasks={chart.tasks} dependencies={chart.dependencies} workingWeek={d.workingWeek} today={isoToday()} zoom="fit" />
              </div>
            )}

            {waiting && !returning && d.link.mode === "new" && (
              <div className="gl-grid">
                <div className="form-row">
                  <label htmlFor="rv-code">Project code *</label>
                  <input id="rv-code" value={approve.code} maxLength={40} onChange={(e) => setApprove({ ...approve, code: e.target.value })} />
                </div>
                <div className="form-row">
                  <label htmlFor="rv-name">Project name</label>
                  <input id="rv-name" value={approve.name} maxLength={200} onChange={(e) => setApprove({ ...approve, name: e.target.value })} />
                </div>
                <div className="form-row">
                  <label htmlFor="rv-client">Client or site</label>
                  <input id="rv-client" value={approve.client_name} maxLength={200} onChange={(e) => setApprove({ ...approve, client_name: e.target.value })} />
                </div>
                {owners.length > 0 && (
                  <div className="form-row">
                    <label htmlFor="rv-owner">Owner</label>
                    <select id="rv-owner" value={approve.owner_id} onChange={(e) => setApprove({ ...approve, owner_id: e.target.value })}>
                      <option value="">— none —</option>
                      {owners.map((o) => (
                        <option key={o.id} value={o.id}>{o.name}</option>
                      ))}
                    </select>
                  </div>
                )}
              </div>
            )}

            {waiting && returning && (
              <div className="form-row">
                <label htmlFor="rv-note">What should they change? *</label>
                <textarea id="rv-note" rows={3} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
                <p className="subtitle" style={{ margin: "4px 0 0" }}>They see this when they reopen the link.</p>
              </div>
            )}

            <div className="modal-actions">
              <button className="btn btn-secondary" onClick={onClose} disabled={busy}>Close</button>
              {waiting && !returning && (
                <>
                  <button className="btn btn-secondary" onClick={() => setReturning(true)} disabled={busy}>Send back…</button>
                  <button
                    className="btn"
                    disabled={busy}
                    onClick={() =>
                      act(
                        "approve",
                        d.link.mode === "new" ? approve : {},
                        d.link.mode === "view"
                          ? `Approved — ${(data.changes || []).length} correction(s) and ${data.tasks.length} new task(s) applied to the chart.`
                          : `Approved — ${data.tasks.length} task${data.tasks.length === 1 ? "" : "s"} added to the chart.`
                      )
                    }
                  >
                    {busy ? "Saving…" : d.link.mode === "new" ? "Approve and create project" : d.link.mode === "view" ? "Approve and apply" : "Approve and add tasks"}
                  </button>
                </>
              )}
              {waiting && returning && (
                <>
                  <button className="btn btn-secondary" onClick={() => setReturning(false)} disabled={busy}>Back</button>
                  <button className="btn" disabled={busy || note.trim().length < 3} onClick={() => act("return", { note }, `Sent back to ${data.submitter.name}.`)}>
                    {busy ? "Sending…" : "Send back"}
                  </button>
                </>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
