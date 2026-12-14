import { useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { api } from "../api/client";
import GanttChart from "../components/GanttChart";
import { calendarFor, isoToday, rowsFromProject, scheduleForChart } from "../utils/workingDays";

// The page behind a Gantt create link (/gantt-link/:token).
//
// Opened by a subcontractor or an employee with no portal login. They draft a
// schedule — a whole new project, or tasks to add to one that exists — see it
// drawn as they go, and send it for review. Nothing they type reaches the
// portal's chart until an admin or the project's owner approves it. Until then
// the same link reopens what they sent so they can change it and send again.
//
// The draft is also kept in this browser as they type, so closing the tab
// before sending does not lose an afternoon's work.

const blankTask = (n, start) => ({
  key: `n${n}`,
  name: "",
  start_date: start,
  duration_days: 1,
  is_milestone: false,
  parent: "",
  predecessors: [],
  notes: "",
});

// What a correction looks like to compare: the fields someone can change.
const shapeOf = (t) =>
  JSON.stringify([
    String(t.name || "").trim(),
    t.start_date,
    t.is_milestone ? 1 : Number(t.duration_days) || 1,
    Boolean(t.is_milestone),
    t.parent || "",
    [...(t.predecessors || [])].map((p) => `${p.ref}+${Number(p.lag_days) || 0}`).sort(),
    String(t.notes || "").trim(),
  ]);

const STATUS = {
  pending: { tone: "badge-pending", text: "Waiting for review" },
  returned: { tone: "badge-rejected", text: "Sent back for changes" },
  approved: { tone: "badge-approved", text: "Approved" },
};

const nice = (stamp) => {
  if (!stamp) return "";
  const d = new Date(`${stamp.replace(" ", "T")}Z`);
  return Number.isNaN(d.getTime()) ? stamp : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};

export default function GanttLink() {
  const { token } = useParams();
  const draftKey = `gantt-link-draft:${String(token).slice(0, 12)}`;

  const [info, setInfo] = useState(null);
  const [dead, setDead] = useState(null);
  const [brand, setBrand] = useState({ name: "MARCA GROUP", logo: null });

  const [submitter, setSubmitter] = useState({ name: "", company: "", contact: "" });
  const [project, setProject] = useState({ name: "", client_name: "", start_date: "", target_end_date: "", description: "" });
  const [tasks, setTasks] = useState([]);
  const counter = useRef(1);
  // View links open on the chart alone; the form appears when someone wants
  // to correct something (or already has, and is coming back to it).
  const [editing, setEditing] = useState(false);

  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const top = useRef(null);

  useEffect(() => {
    api
      .get("/branding")
      .then((b) => setBrand({ name: b.company_name || "MARCA GROUP", logo: b.logo_data || null }))
      .catch(() => {});
  }, []);

  useEffect(() => {
    let live = true;
    api
      .get(`/gantt-link/${encodeURIComponent(token)}`)
      .then((d) => {
        if (!live) return;
        setInfo(d);
        let draft = null;
        try {
          draft = JSON.parse(localStorage.getItem(draftKey) || "null");
        } catch {
          /* no saved draft */
        }
        // What was sent wins over a local draft once it has been reviewed —
        // the reviewer's note is about the version they saw.
        const sent = d.submission?.data;
        const useDraft =
          draft && d.submission?.status !== "approved" && (!d.submission || draft.savedAt > d.submission.submitted_at);
        const source = useDraft ? draft : sent;
        if (d.mode === "view") {
          const cal0 = calendarFor(d.workingWeek?.days);
          const base = rowsFromProject(d.project, cal0);
          const st = d.submission?.status;
          let rows = base;
          if (useDraft && Array.isArray(draft.tasks)) rows = draft.tasks;
          else if (sent && st !== "approved") {
            const byId = new Map((sent.changes || []).map((c) => [`t${c.id}`, c]));
            rows = [
              ...base.map((r) => (byId.has(r.key) ? { ...r, ...byId.get(r.key), key: r.key, parent: byId.get(r.key).parent || "", notes: byId.get(r.key).notes || "" } : r)),
              ...(sent.tasks || []).map((t) => ({ ...blankTask(0, isoToday()), ...t, parent: t.parent || "", notes: t.notes || "" })),
            ];
          }
          if (source?.submitter) setSubmitter({ name: "", contact: "", ...source.submitter, company: source.submitter?.company || "" });
          setTasks(rows);
          counter.current = rows.reduce((m, t) => (t.key.startsWith("n") ? Math.max(m, Number(t.key.slice(1)) || 0) : m), 0) + 1;
          setEditing(Boolean(useDraft || (sent && st !== "approved")));
          return;
        }
        if (source) {
          setSubmitter({ name: "", contact: "", ...source.submitter, company: source.submitter?.company || "" });
          if (source.project) setProject((p) => ({ ...p, ...Object.fromEntries(Object.entries(source.project).map(([k, v]) => [k, v ?? ""])) }));
          const list = (source.tasks || []).map((t) => ({
            ...blankTask(0, isoToday()),
            ...t,
            parent: t.parent || "",
            notes: t.notes || "",
            predecessors: t.predecessors || [],
          }));
          setTasks(list);
          counter.current = list.reduce((m, t) => Math.max(m, Number(t.key.slice(1)) || 0), 0) + 1;
        } else {
          setTasks([blankTask(1, isoToday())]);
          counter.current = 2;
        }
      })
      .catch((e) => live && setDead(e.message || "This link no longer works."));
    return () => {
      live = false;
    };
  }, [token, draftKey]);

  // A create link closes once approved. A view link stays open: the chart is
  // still there to look at, and another mistake can be reported later.
  const locked = info?.submission?.status === "approved" && info?.mode !== "view";
  const cal = useMemo(() => calendarFor(info?.workingWeek?.days), [info]);

  // Keep the draft in this browser as it changes.
  useEffect(() => {
    if (!info || locked || (info.mode === "view" && !editing)) return;
    const t = setTimeout(() => {
      try {
        localStorage.setItem(draftKey, JSON.stringify({ submitter, project, tasks, savedAt: new Date().toISOString().slice(0, 19).replace("T", " ") }));
      } catch {
        /* storage blocked — the draft just is not kept */
      }
    }, 600);
    return () => clearTimeout(t);
  }, [submitter, project, tasks, info, locked, draftKey, editing]);

  const isView = info?.mode === "view";
  const existing = useMemo(() => (info?.mode === "view" ? [] : info?.project?.tasks || []), [info]);
  const original = useMemo(() => {
    if (info?.mode !== "view") return new Map();
    return new Map(rowsFromProject(info.project, calendarFor(info.workingWeek?.days)).map((r) => [r.key, r]));
  }, [info]);
  const isChanged = (t) => t.key.startsWith("t") && original.has(t.key) && shapeOf(t) !== shapeOf(original.get(t.key));

  const chart = useMemo(() => {
    if (!info) return null;
    return scheduleForChart({
      code: info.project?.code,
      name: info.project?.name || project.name || "New project",
      startDate: info.project ? info.project.start_date : project.start_date,
      targetEndDate: info.project ? info.project.target_end_date : project.target_end_date,
      existing,
      existingDependencies: info.project?.dependencies || [],
      tasks,
      cal,
    });
  }, [info, project, tasks, existing, cal]);

  if (dead) {
    return (
      <div className="gl-shell">
        <Brand brand={brand} />
        <div className="card gl-dead">
          <h1>This link no longer works</h1>
          <p className="subtitle">{dead}</p>
        </div>
      </div>
    );
  }
  if (!info) return <div className="page-loading">Loading…</div>;

  const labelOf = (ref) => {
    const i = tasks.findIndex((t) => t.key === ref);
    if (i < 0 && ref.startsWith("t")) return existing.find((t) => `t${t.id}` === ref)?.name || "a task";
    return i < 0 ? "a task" : tasks[i].name.trim() || `Task ${i + 1}`;
  };

  const update = (key, patch) => setTasks((list) => list.map((t) => (t.key === key ? { ...t, ...patch } : t)));
  const addTask = () => {
    const last = tasks[tasks.length - 1];
    const start = last ? addAfter(last) : project.start_date || isoToday();
    setTasks((list) => [...list, blankTask(counter.current++, start)]);
  };
  // A new task starts the working day after the one above it ends — the usual
  // next step when writing a plan top to bottom.
  const addAfter = (t) => {
    if (!t.start_date) return isoToday();
    const end = t.is_milestone ? cal.nextWorkingDay(t.start_date) : cal.endAfterWorkingDays(t.start_date, t.duration_days);
    const [y, m, d] = end.split("-").map(Number);
    return cal.nextWorkingDay(new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10));
  };
  const remove = (key) =>
    setTasks((list) =>
      list
        .filter((t) => t.key !== key)
        .map((t) => ({
          ...t,
          parent: t.parent === key ? "" : t.parent,
          predecessors: t.predecessors.filter((p) => p.ref !== key),
        }))
    );
  const move = (key, by) =>
    setTasks((list) => {
      const i = list.findIndex((t) => t.key === key);
      const j = i + by;
      if (i < 0 || j < 0 || j >= list.length) return list;
      const next = [...list];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });

  // Anything that already waits on this task, directly or through others, is
  // left out of its "Waits on" choices — picking one would make a loop.
  const downstreamOf = (key) => {
    const out = new Set();
    const stack = [key];
    while (stack.length) {
      const at = stack.pop();
      for (const t of tasks) {
        if (t.predecessors.some((p) => p.ref === at) && !out.has(t.key)) {
          out.add(t.key);
          stack.push(t.key);
        }
      }
    }
    return out;
  };
  // A phase cannot sit inside one of its own sub-tasks.
  const insideOf = (key) => {
    const out = new Set();
    const stack = [key];
    while (stack.length) {
      const at = stack.pop();
      for (const t of tasks) {
        if (t.parent === at && !out.has(t.key)) {
          out.add(t.key);
          stack.push(t.key);
        }
      }
    }
    return out;
  };

  const send = async () => {
    setError("");
    setNotice("");
    setSending(true);
    try {
      const saved = await api.put(`/gantt-link/${encodeURIComponent(token)}`, {
        submitter,
        project: info.mode === "new" ? project : undefined,
        changes: isView
          ? tasks.filter(isChanged).map((t) => ({
              id: Number(t.key.slice(1)),
              name: t.name,
              start_date: t.start_date,
              duration_days: t.is_milestone ? undefined : t.duration_days,
              is_milestone: t.is_milestone,
              parent: t.parent || null,
              predecessors: t.predecessors,
              notes: t.notes,
            }))
          : undefined,
        tasks: tasks.filter((t) => t.key.startsWith("n")).map((t) => ({
          key: t.key,
          name: t.name,
          start_date: t.start_date,
          duration_days: t.is_milestone ? undefined : t.duration_days,
          is_milestone: t.is_milestone,
          parent: t.parent || null,
          predecessors: t.predecessors,
          notes: t.notes,
        })),
      });
      setInfo((d) => ({ ...d, submission: saved }));
      try {
        localStorage.removeItem(draftKey);
      } catch {
        /* nothing to clear */
      }
      setNotice(
        saved.revision > 1
          ? "Your changes were sent. You will hear back once they are reviewed — this link still opens them until then."
          : "Sent for review. You can reopen this link to change it until it is approved."
      );
    } catch (e) {
      setError(e.message);
    } finally {
      setSending(false);
      top.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  const sub = info.submission;
  const status = sub && STATUS[sub.status];
  const changedCount = isView ? tasks.filter(isChanged).length : 0;
  const showForm = !isView || editing;
  const forWhat =
    isView && info.project ? (
      <>
        This is the current schedule for <strong>{info.project.code} — {info.project.name}</strong>. If something is wrong,
        press <strong>Suggest a correction</strong>: fix the tasks or add missing ones, then send. Progress is updated by the
        person each task is assigned to, so it cannot be changed here.
      </>
    ) : info.mode === "existing" && info.project ? (
      <>
        Add your tasks to <strong>{info.project.code} — {info.project.name}</strong>. Its current tasks are on the chart
        below for reference; you can make your tasks wait on them.
      </>
    ) : (
      <>Draft the schedule for a new project: the project itself, then its tasks.</>
    );

  return (
    <div className="gl-shell" ref={top}>
      <Brand brand={brand} />
      <div className="page-header">
        <div>
          <h1>Project schedule</h1>
          <p className="subtitle">
            {forWhat} No sign-in is needed. Nothing {isView ? "changes" : "goes"} on the company&apos;s chart until it is reviewed and approved.
            {" "}This link works until {nice(info.expires_at)}.
          </p>
        </div>
      </div>

      {status && (
        <div className={`card gl-status gl-status-${sub.status}`}>
          <span className={`badge ${status.tone}`}>{status.text}</span>
          <span className="subtitle" style={{ margin: 0 }}>
            {sub.revision > 1 ? `Version ${sub.revision}, sent` : "Sent"} {nice(sub.submitted_at)}
          </span>
          {sub.status === "returned" && sub.review_note && (
            <p className="gl-note">
              <strong>What to change:</strong> {sub.review_note}
            </p>
          )}
          {sub.status === "approved" && (
            <p className="gl-note">
              {isView ? "Your corrections are on the chart below. Thank you." : "It is now on the company's project chart. Thank you."}
            </p>
          )}
        </div>
      )}
      {error && <div className="error-banner">{error}</div>}
      {notice && <div className="success-banner">{notice}</div>}

      {showForm && (
      <fieldset className="gl-fieldset" disabled={locked || sending}>
        <div className="card">
          <h2 className="gl-h2">About you</h2>
          <div className="gl-grid">
            <div className="form-row">
              <label htmlFor="gl-name">Your name *</label>
              <input id="gl-name" value={submitter.name} maxLength={120} autoComplete="name" onChange={(e) => setSubmitter({ ...submitter, name: e.target.value })} />
            </div>
            <div className="form-row">
              <label htmlFor="gl-company">Company</label>
              <input id="gl-company" value={submitter.company} maxLength={120} autoComplete="organization" onChange={(e) => setSubmitter({ ...submitter, company: e.target.value })} />
            </div>
            <div className="form-row">
              <label htmlFor="gl-contact">Phone or e-mail *</label>
              <input id="gl-contact" value={submitter.contact} maxLength={160} onChange={(e) => setSubmitter({ ...submitter, contact: e.target.value })} />
            </div>
          </div>
        </div>

        {info.mode === "new" && (
          <div className="card">
            <h2 className="gl-h2">The project</h2>
            <div className="gl-grid">
              <div className="form-row">
                <label htmlFor="gl-pname">Project name *</label>
                <input id="gl-pname" value={project.name} maxLength={200} onChange={(e) => setProject({ ...project, name: e.target.value })} />
              </div>
              <div className="form-row">
                <label htmlFor="gl-client">Client or site</label>
                <input id="gl-client" value={project.client_name} maxLength={200} onChange={(e) => setProject({ ...project, client_name: e.target.value })} />
              </div>
              <div className="form-row">
                <label htmlFor="gl-start">Start</label>
                <input id="gl-start" type="date" value={project.start_date} onChange={(e) => setProject({ ...project, start_date: e.target.value })} />
              </div>
              <div className="form-row">
                <label htmlFor="gl-target">Target end</label>
                <input id="gl-target" type="date" value={project.target_end_date} min={project.start_date || undefined} onChange={(e) => setProject({ ...project, target_end_date: e.target.value })} />
              </div>
            </div>
            <div className="form-row">
              <label htmlFor="gl-desc">Scope / description</label>
              <textarea id="gl-desc" rows={3} maxLength={2000} value={project.description} onChange={(e) => setProject({ ...project, description: e.target.value })} />
            </div>
          </div>
        )}

        <div className="card">
          <h2 className="gl-h2">Tasks</h2>
          <p className="subtitle" style={{ marginTop: 0 }}>
            Durations count working days ({info.workingWeek?.label || "every day"}). A start that falls on a day off moves
            to the next working day. To group tasks into a phase, add the phase as a task and pick it under &ldquo;Phase&rdquo;.
          </p>
          <ol className="gl-tasks">
            {tasks.map((t, i) => {
              const end = t.start_date ? (t.is_milestone ? cal.nextWorkingDay(t.start_date) : cal.endAfterWorkingDays(t.start_date, t.duration_days)) : "";
              const blocked = downstreamOf(t.key);
              const inside = insideOf(t.key);
              const waitChoices = [
                ...tasks.filter((o) => o.key !== t.key && !blocked.has(o.key)).map((o) => o.key),
                ...existing.map((o) => `t${o.id}`),
              ].filter((ref) => !t.predecessors.some((p) => p.ref === ref));
              const phaseChoices = [
                ...tasks.filter((o) => o.key !== t.key && !o.is_milestone && !inside.has(o.key)).map((o) => o.key),
                ...existing.filter((o) => !o.is_milestone).map((o) => `t${o.id}`),
              ];
              return (
                <li key={t.key} className={`gl-task${isChanged(t) ? " gl-task-changed" : ""}`}>
                  <div className="gl-task-top">
                    <span className="gl-task-no">{i + 1}</span>
                    <input
                      className="gl-task-name"
                      aria-label={`Task ${i + 1} name`}
                      placeholder="Task name"
                      maxLength={200}
                      value={t.name}
                      onChange={(e) => update(t.key, { name: e.target.value })}
                    />
                    {t.key.startsWith("t") ? (
                      <div className="gl-task-tools">
                        <span className="gl-progress">{Number(t.percent_complete) || 0}% done</span>
                        {isChanged(t) && (
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setTasks((list) => list.map((x) => (x.key === t.key ? original.get(t.key) : x)))} aria-label={`Undo changes to task ${i + 1}`}>↺ Undo</button>
                        )}
                      </div>
                    ) : (
                    <div className="gl-task-tools">
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => move(t.key, -1)} disabled={i === 0 || tasks[i - 1].key.startsWith("t")} aria-label={`Move task ${i + 1} up`}>↑</button>
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => move(t.key, 1)} disabled={i === tasks.length - 1} aria-label={`Move task ${i + 1} down`}>↓</button>
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => remove(t.key)} disabled={tasks.length === 1} aria-label={`Remove task ${i + 1}`}>✕</button>
                    </div>
                    )}
                  </div>
                  <div className="gl-grid gl-grid-tight">
                    <div className="form-row">
                      <label>Start</label>
                      <input type="date" value={t.start_date} onChange={(e) => update(t.key, { start_date: e.target.value })} />
                    </div>
                    <div className="form-row">
                      <label>Working days</label>
                      {t.is_milestone ? (
                        <input value="Milestone — one date" disabled />
                      ) : (
                        <input type="number" min={1} max={3650} value={t.duration_days} onChange={(e) => update(t.key, { duration_days: e.target.value })} />
                      )}
                    </div>
                    <div className="form-row">
                      <label>Ends</label>
                      <input value={end} disabled aria-label={`Task ${i + 1} ends`} />
                    </div>
                    <div className="form-row">
                      <label>Phase</label>
                      <select value={t.parent} onChange={(e) => update(t.key, { parent: e.target.value })}>
                        <option value="">— none —</option>
                        {phaseChoices.map((ref) => (
                          <option key={ref} value={ref}>
                            {ref.startsWith("t") && !isView ? `${labelOf(ref)} (already in project)` : labelOf(ref)}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <label className="gl-check">
                    <input type="checkbox" checked={t.is_milestone} onChange={(e) => update(t.key, { is_milestone: e.target.checked })} />
                    Milestone (a single date, such as a handover)
                  </label>
                  <div className="gl-waits">
                    <span className="gl-waits-label">Waits on</span>
                    {t.predecessors.map((p) => (
                      <span key={p.ref} className="gl-chip">
                        {labelOf(p.ref)}
                        <label className="gl-lag">
                          + <input type="number" min={0} max={3650} value={p.lag_days} aria-label={`Days after ${labelOf(p.ref)}`} onChange={(e) => update(t.key, { predecessors: t.predecessors.map((x) => (x.ref === p.ref ? { ...x, lag_days: e.target.value } : x)) })} /> d
                        </label>
                        <button type="button" aria-label={`Stop waiting on ${labelOf(p.ref)}`} onClick={() => update(t.key, { predecessors: t.predecessors.filter((x) => x.ref !== p.ref) })}>✕</button>
                      </span>
                    ))}
                    {waitChoices.length > 0 && (
                      <select
                        value=""
                        aria-label={`Task ${i + 1} waits on`}
                        onChange={(e) => e.target.value && update(t.key, { predecessors: [...t.predecessors, { ref: e.target.value, lag_days: 0 }] })}
                      >
                        <option value="">+ add…</option>
                        {waitChoices.map((ref) => (
                          <option key={ref} value={ref}>
                            {ref.startsWith("t") && !isView ? `${labelOf(ref)} (already in project)` : labelOf(ref)}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  <input className="gl-notes" placeholder={t.key.startsWith("t") ? "Note for the reviewer — what was wrong (optional)" : "Notes (optional)"} maxLength={1000} value={t.notes} onChange={(e) => update(t.key, { notes: e.target.value })} />
                </li>
              );
            })}
          </ol>
          {tasks.length < 200 && (
            <button type="button" className="btn btn-secondary" onClick={addTask}>+ Add task</button>
          )}
        </div>
      </fieldset>
      )}

      {chart && chart.tasks.length > 0 && (
        <div className="card">
          <h2 className="gl-h2">{showForm ? "Preview" : "Current schedule"}</h2>
          <p className="subtitle" style={{ marginTop: 0 }}>
            {showForm
              ? "How it will look on the chart. Tasks that wait on others may move later once approved, to where their links allow."
              : "View only — there is no download from this page."}
          </p>
          <div>
            <GanttChart
              projects={chart.projects}
              tasks={chart.tasks}
              dependencies={chart.dependencies}
              workingWeek={info.workingWeek}
              today={isoToday()}
              zoom="fit"
            />
          </div>
        </div>
      )}

      {isView && !editing && (
        <div className="gl-send">
          <button type="button" className="btn" onClick={() => setEditing(true)}>Suggest a correction</button>
        </div>
      )}

      {!locked && showForm && (
        <div className="gl-send">
          {isView && (
            <span className="subtitle" style={{ margin: 0 }}>
              {changedCount} task{changedCount === 1 ? "" : "s"} changed · {tasks.filter((t) => t.key.startsWith("n")).length} added
            </span>
          )}
          <button type="button" className="btn" onClick={send} disabled={sending}>
            {sending ? "Sending…" : sub ? "Send the changes" : "Send for review"}
          </button>
          <span className="subtitle" style={{ margin: 0 }}>Your draft is kept in this browser until you send it.</span>
        </div>
      )}
    </div>
  );
}

function Brand({ brand }) {
  return (
    <div className="gl-brand">
      {brand.logo ? (
        <img src={brand.logo} alt={brand.name} className="brand-mark brand-mark-img" />
      ) : (
        <span className="brand-mark">{brand.name.trim().charAt(0).toUpperCase() || "M"}</span>
      )}
      <strong>{brand.name}</strong>
    </div>
  );
}
