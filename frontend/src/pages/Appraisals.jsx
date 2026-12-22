import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../context/AuthContext";
import CardHead from "../components/CardHead";
import { DueChip, RatingChip, defaultDue, fmtDate, fmtScore, waitingFor } from "../components/Appraisal";
import AppraisalForms from "../components/AppraisalForms";
import PageTabs from "../components/PageTabs";

// Performance Review — the list. Reviews are annual, mid-year, probationary
// (regularization) or special. HR starts them (one at a time, or annual /
// mid-year for everyone whose job title matches a role form) and sees the
// summary by role, as the workbook's Summary Dashboard does. Everyone else
// sees their own and the ones they evaluate. The sheet is pages/Appraisal.jsx.

export const REVIEW_TYPES = [
  { key: "annual", short: "Annual", label: "Annual Review" },
  { key: "midyear", short: "Mid-year", label: "Mid-year Review" },
  { key: "probationary", short: "Probationary", label: "Probationary / Regularization Review" },
  { key: "special", short: "Special", label: "Special Review" },
];

const THIS_YEAR = new Date().getFullYear();

function StageChip({ a }) {
  const tone = a.status === "completed" ? "completed" : a.status === "signoff" ? "approved" : a.returned_note ? "rejected" : "pending";
  return <span className={`badge badge-${tone}`}>{a.returned_note && a.status === "self" ? "Returned" : a.status_label}</span>;
}

export default function Appraisals() {
  const { user } = useAuth();
  const isHr = user.role === "admin" || user.role === "hr";
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const tab = isHr && pathname.startsWith("/appraisals/forms") ? "forms" : "list";
  const [year, setYear] = useState(THIS_YEAR);
  const [type, setType] = useState("");
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);
  const [bulk, setBulk] = useState(false);

  const load = () =>
    api
      .get(`/appraisals?year=${year}${type ? `&type=${type}` : ""}`)
      .then(setData)
      .catch((err) => setError(err.message));

  useEffect(() => {
    if (tab === "list") load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [year, type, tab]);

  const rows = data?.rows || [];
  const years = useMemo(() => [...new Set([THIS_YEAR, THIS_YEAR - 1, ...(data?.years || [])])].sort((a, b) => b - a), [data]);
  const mine = rows.filter((r) => r.your_turn);
  const myOwn = rows.filter((r) => r.viewer.is_subject);
  const iEvaluate = rows.filter((r) => !r.viewer.is_subject && r.viewer.is_evaluator);

  // The Summary Dashboard: one line per role form.
  const byForm = useMemo(() => {
    const m = new Map();
    for (const r of rows) {
      const k = r.form_name || "—";
      if (!m.has(k)) m.set(k, { form: k, total: 0, done: 0, scores: [] });
      const g = m.get(k);
      g.total++;
      if (r.status === "signoff" || r.status === "completed") {
        g.done++;
        if (r.final_score !== null) g.scores.push(r.final_score);
      }
    }
    const bands = data?.bands || [];
    return [...m.values()].map((g) => {
      const avg = g.scores.length ? Math.round((g.scores.reduce((s, x) => s + x, 0) / g.scores.length) * 100) / 100 : null;
      const band = avg === null ? null : bands.find((b) => avg >= b.min - 1e-9);
      return { ...g, avg, band };
    });
  }, [rows, data]);

  const counts = useMemo(() => {
    const c = { self: 0, evaluator: 0, signoff: 0, completed: 0, overdue: 0 };
    for (const r of rows) {
      c[r.status]++;
      if (r.overdue) c.overdue++;
    }
    return c;
  }, [rows]);

  const table = (list, { showEmployee = true } = {}) => (
    <div className="table-wrap apr-table-wrap">
      <table className="sticky-head apr-table stack-on-phone">
        <thead>
          <tr>
            {showEmployee && <th>Employee</th>}
            <th>Review · evaluator</th>
            <th>Stage</th>
            <th>Due</th>
            <th className="num">Score</th>
            <th>Rating</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {list.map((a) => {
            const w = waitingFor(a);
            return (
              <tr key={a.id}>
                {showEmployee && (
                  <td>
                    <strong>{a.employee_name}</strong>
                    <div className="subtitle">{a.job_title || "—"}</div>
                  </td>
                )}
                <td>
                  <span className="apr-type" data-type={a.eval_type}>{a.eval_type_short || "Annual"}</span>{" "}
                  {a.form_name}
                  {a.year !== year && <span className="subtitle"> · {a.year}</span>}
                  {a.title && <div className="subtitle">“{a.title}”</div>}
                  <div className="subtitle">{a.evaluator_name || "HR / Admin"}</div>
                </td>
                <td>
                  <StageChip a={a} />
                  {w && <div className="subtitle apr-waiting-name">Waiting for {w.name}</div>}
                </td>
                <td><DueChip due={a.due_date} status={a.status} compact /></td>
                <td className="num">{fmtScore(a.final_score)}</td>
                <td>{a.final_score !== null ? <RatingChip band={a.rating_band} tone={a.band_tone} /> : "—"}</td>
                <td>
                  <Link className={`btn btn-sm ${a.your_turn ? "" : "btn-secondary"}`} to={`/appraisals/${a.id}`}>
                    {a.your_turn ? "Your turn →" : "Open"}
                  </Link>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Performance Review</h1>
          <p className="subtitle">
            {isHr
              ? "Annual, mid-year, probationary and special reviews on the rating sheet for each role"
              : "Your performance reviews, and any you evaluate"}
          </p>
        </div>
        {isHr && tab === "list" && (
          <div className="apr-head-actions">
            <button className="btn btn-secondary" onClick={() => setBulk(true)}>Start for everyone</button>
            <button className="btn" data-tour="start-review" onClick={() => setStarting(true)}>+ Start review</button>
          </div>
        )}
      </div>

      {isHr && (
        <PageTabs
          label="Performance Review"
          tabs={[
            { key: "list", label: "📝 Reviews" },
            { key: "forms", label: "🗂️ Forms by role" },
          ]}
          active={tab}
          onSelect={(k) => navigate(k === "forms" ? "/appraisals/forms" : "/appraisals")}
        />
      )}

      {error && <div className="error-banner">{error}</div>}

      {tab === "forms" ? (
        <AppraisalForms />
      ) : (
        <>
          <div className="apr-year">
            <label htmlFor="apr-year">Year</label>
            <select id="apr-year" value={year} onChange={(e) => setYear(Number(e.target.value))}>
              {years.map((y) => (
                <option key={y} value={y}>{y}</option>
              ))}
            </select>
            <label htmlFor="apr-type">Type</label>
            <select id="apr-type" value={type} onChange={(e) => setType(e.target.value)}>
              <option value="">All types</option>
              {REVIEW_TYPES.map((t) => (
                <option key={t.key} value={t.key}>{t.short}</option>
              ))}
            </select>
          </div>

          {!data ? (
            <div className="page-loading">Loading…</div>
          ) : (
            <>
              {mine.length > 0 && (
                <div className="card apr-yourturn">
                  <CardHead icon="clock" tone="amber" title="Waiting for you" subtitle={`${mine.length} review${mine.length === 1 ? "" : "s"} need your action`} />
                  {table(mine)}
                </div>
              )}

              {isHr ? (
                <>
                  <div className="apr-counts">
                    {[
                      ["self", "Self-assessment"],
                      ["evaluator", "Evaluator review"],
                      ["signoff", "Employee sign-off"],
                      ["completed", "Completed"],
                      ["overdue", "Overdue"],
                    ].map(([k, l]) => (
                      <div key={k} className="apr-count" data-alert={k === "overdue" && counts[k] > 0 ? "1" : undefined}>
                        <span className="apr-count-num">{counts[k]}</span>
                        <span>{l}</span>
                      </div>
                    ))}
                  </div>

                  <div className="card">
                    <CardHead icon="chart" tone="blue" title={`Summary by role — ${year}`} subtitle="Average weighted score of the reviews the evaluator has sent" />
                    {byForm.length === 0 ? (
                      <div className="empty-state">No reviews for {year} yet. Start one, or start them for everyone.</div>
                    ) : (
                      <div className="table-wrap">
                        <table className="stack-on-phone">
                          <thead>
                            <tr>
                              <th>Role / Position</th>
                              <th>Reviews</th>
                              <th>Evaluated</th>
                              <th>Average weighted score</th>
                              <th>Rating category</th>
                            </tr>
                          </thead>
                          <tbody>
                            {byForm.map((g) => (
                              <tr key={g.form}>
                                <td><strong>{g.form}</strong></td>
                                <td className="num">{g.total}</td>
                                <td className="num">{g.done}</td>
                                <td className="num">{fmtScore(g.avg)}</td>
                                <td>{g.band ? <RatingChip band={g.band.label} tone={g.band.tone} /> : "—"}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>

                  <div className="card">
                    <CardHead icon="star" tone="violet" title={`All reviews — ${year}`} />
                    {rows.length === 0 ? <div className="empty-state">None yet.</div> : table(rows)}
                  </div>
                </>
              ) : (
                <>
                  <div className="card">
                    <CardHead icon="star" tone="violet" title="My reviews" />
                    {myOwn.length === 0 ? (
                      <div className="empty-state">No reviews for you in {year} yet.</div>
                    ) : (
                      table(myOwn, { showEmployee: false })
                    )}
                  </div>
                  {iEvaluate.length > 0 && (
                    <div className="card">
                      <CardHead icon="users" tone="blue" title="Reviews I evaluate" />
                      {table(iEvaluate)}
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </>
      )}

      {starting && (
        <StartDialog
          year={year}
          onClose={() => setStarting(false)}
          onStarted={(id) => {
            setStarting(false);
            navigate(`/appraisals/${id}`);
          }}
        />
      )}
      {bulk && (
        <BulkDialog
          year={year}
          onClose={() => setBulk(false)}
          onDone={() => {
            setBulk(false);
            load();
          }}
        />
      )}
    </div>
  );
}

// When a review of each type should be signed off, by default.
function dueFor(type, year, periodEnd) {
  if (type === "midyear") return `${year}-07-31`;
  if (type === "probationary") return periodEnd || "";
  if (type === "special") return "";
  return defaultDue(year);
}

function StartDialog({ year: initialYear, onClose, onStarted }) {
  const { user } = useAuth();
  const [year, setYear] = useState(initialYear);
  const [type, setType] = useState("annual");
  const [info, setInfo] = useState(null);
  const [form, setForm] = useState({ employee_id: "", form_id: "", evaluator_id: "", title: "", period_start: "", period_end: "", due_date: defaultDue(initialYear) });
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const periodic = type === "annual" || type === "midyear";
  const typeInfo = REVIEW_TYPES.find((t) => t.key === type);

  useEffect(() => {
    api.get(`/appraisals/people?year=${year}&type=${type}`).then(setInfo).catch((err) => setError(err.message));
  }, [year, type]);

  const people = info?.people || [];
  const chosen = people.find((p) => String(p.id) === String(form.employee_id));

  // The suggested period for this person and type: the year (or half-year) from
  // 1 January or the hire date; for probation, the six months from hiring.
  const datesFor = (p) => ({
    period_start: p?.period_start || "",
    period_end: p?.period_end || "",
  });

  const pick = (id) => {
    const p = people.find((x) => String(x.id) === String(id));
    const d = datesFor(p);
    setForm((f) => ({
      ...f,
      employee_id: id,
      form_id: p?.form_id ? String(p.form_id) : "",
      evaluator_id: p?.manager_id ? String(p.manager_id) : "",
      ...d,
      due_date: type === "probationary" ? dueFor(type, year, d.period_end) : f.due_date,
    }));
  };

  // A new year or type brings a new list; keep the chosen person's dates in step.
  useEffect(() => {
    if (!info) return;
    const p = (info.people || []).find((x) => String(x.id) === String(form.employee_id));
    const d = p ? datesFor(p) : { period_start: "", period_end: "" };
    setForm((f) => ({ ...f, ...d, due_date: dueFor(type, year, d.period_end) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info]);

  const submit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError("");
    try {
      const res = await api.post("/appraisals", {
        eval_type: type,
        year,
        title: type === "special" ? form.title : undefined,
        employee_id: Number(form.employee_id),
        form_id: Number(form.form_id),
        evaluator_id: form.evaluator_id ? Number(form.evaluator_id) : null,
        period_start: form.period_start || undefined,
        period_end: form.period_end || undefined,
        due_date: form.due_date || null,
      });
      onStarted(res.id);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  let periodNote;
  if (chosen?.hired_after) {
    periodNote = (
      <p className="apr-warn">
        {chosen.name} was hired on {fmtDate(chosen.hire_date)}, after this period. There is nothing to review yet.
      </p>
    );
  } else if (chosen?.first_year) {
    periodNote = (
      <p className="apr-note apr-hint">
        🆕 {chosen.name} was hired on {fmtDate(chosen.hire_date)}, less than a year ago — the period starts on the hire date.
      </p>
    );
  } else if (type === "probationary") {
    periodNote = chosen && !chosen.hire_date ? (
      <p className="apr-warn">{chosen.name} has no hire date on file. Enter the probation period by hand.</p>
    ) : (
      <p className="subtitle apr-hint">
        The {info?.probation_months || 6} months of probation from the hire date. The evaluator ends the review with a recommendation:
        regularize, extend probation, or do not regularize.
      </p>
    );
  } else if (type === "special") {
    periodNote = <p className="subtitle apr-hint">The dates this review covers, e.g. the project from mobilization to hand-over.</p>;
  } else if (type === "midyear") {
    periodNote = <p className="subtitle apr-hint">The first half of {year}, 1 January to 30 June. For someone hired during it, from the hire date.</p>;
  } else {
    periodNote = (
      <p className="subtitle apr-hint">
        The whole year, 1 January to 31 December {year}. For someone hired during the year it starts on the hire date.
      </p>
    );
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <h2>Start a performance review</h2>
        {error && <div className="error-banner">{error}</div>}
        <div className="form-row">
          <label>Type of review</label>
          <div className="apr-typepick" role="radiogroup" aria-label="Type of review">
            {REVIEW_TYPES.map((t) => (
              <label key={t.key} className="apr-typeopt" data-on={type === t.key ? "1" : undefined}>
                <input type="radio" name="eval_type" value={t.key} checked={type === t.key} onChange={() => setType(t.key)} />
                <span>{t.short}</span>
              </label>
            ))}
          </div>
          <p className="subtitle apr-hint">{typeInfo.label}. Same rating sheet for the role, self-assessment, evaluator and sign-off.</p>
        </div>
        <div className="grid grid-2">
          {periodic ? (
            <div className="form-row">
              <label>Year being reviewed</label>
              <input
                type="number"
                min="2000"
                max="2100"
                value={year}
                onChange={(e) => setYear(Number(e.target.value) || THIS_YEAR)}
                required
              />
            </div>
          ) : type === "special" ? (
            <div className="form-row">
              <label>Title</label>
              <input
                value={form.title}
                maxLength={120}
                placeholder="e.g. Plant 2 project hand-over"
                onChange={(e) => setForm({ ...form, title: e.target.value })}
                required
              />
            </div>
          ) : null}
          <div className="form-row">
            <label>Employee</label>
            <select value={form.employee_id} onChange={(e) => pick(e.target.value)} required>
              <option value="">Choose…</option>
              {people.map((p) => (
                <option key={p.id} value={p.id} disabled={!!p.appraisal_id || Number(p.id) === Number(user.employee_id)}>
                  {p.name}
                  {p.position ? ` — ${p.position}` : ""}
                  {p.status !== "active" ? ` (${p.status})` : ""}
                  {p.appraisal_id ? ` · already has ${year} ${typeInfo.short.toLowerCase()}` : ""}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="form-row">
          <label>Form (by role)</label>
          <select value={form.form_id} onChange={(e) => setForm({ ...form, form_id: e.target.value })} required>
            <option value="">Choose…</option>
            {(info?.forms || []).map((f) => (
              <option key={f.id} value={f.id}>{f.name}</option>
            ))}
          </select>
          {chosen && (
            <p className="subtitle apr-hint">
              {chosen.form_name
                ? `Picked from the job title "${chosen.position}".`
                : `No form matches the job title "${chosen.position || "none"}" — choose the closest one.`}
            </p>
          )}
        </div>
        <div className="form-row">
          <label>Evaluator</label>
          <select value={form.evaluator_id} onChange={(e) => setForm({ ...form, evaluator_id: e.target.value })}>
            <option value="">HR / Admin evaluate</option>
            {people
              .filter((p) => p.status === "active" && String(p.id) !== String(form.employee_id))
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {chosen && Number(chosen.manager_id) === Number(p.id) ? " (manager)" : ""}
                  {!p.has_login ? " — cannot sign in" : ""}
                </option>
              ))}
          </select>
          <p className="subtitle apr-hint">Their manager by default. HR and admins can always evaluate too.</p>
        </div>
        <div className="grid grid-2">
          <div className="form-row">
            <label>Period from</label>
            <input
              type="date"
              value={form.period_start}
              required={!periodic}
              onChange={(e) => setForm({ ...form, period_start: e.target.value })}
            />
          </div>
          <div className="form-row">
            <label>Period to</label>
            <input
              type="date"
              value={form.period_end}
              required={!periodic}
              onChange={(e) => {
                const end = e.target.value;
                setForm((f) => ({ ...f, period_end: end, due_date: type === "probationary" && f.due_date === f.period_end ? end : f.due_date }));
              }}
            />
          </div>
        </div>
        {periodNote}
        <div className="form-row">
          <label>Due date</label>
          <input type="date" value={form.due_date} onChange={(e) => setForm({ ...form, due_date: e.target.value })} />
          <p className="subtitle apr-hint">
            {type === "probationary"
              ? "By default the last day of probation, so the decision is made before it ends."
              : "When the whole review should be signed off. Shown to everyone on it, and flagged once it passes."}
          </p>
        </div>
        {chosen && !chosen.has_login && (
          <p className="apr-warn">
            {chosen.name} cannot sign in, so they cannot rate themselves or sign off. You can skip the self-assessment on the sheet.
          </p>
        )}
        <div className="modal-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn" disabled={saving}>{saving ? "Starting…" : "Start review"}</button>
        </div>
      </form>
    </div>
  );
}

function BulkDialog({ year: initialYear, onClose, onDone }) {
  const [year, setYear] = useState(initialYear);
  const [type, setType] = useState("annual");
  const [due, setDue] = useState(defaultDue(initialYear));
  const typeName = type === "midyear" ? "mid-year review" : "annual review";
  const [preview, setPreview] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  // Everyone in the preview is ticked; HR unticks whoever should wait.
  const [excluded, setExcluded] = useState(() => new Set());

  useEffect(() => {
    setPreview(null);
    setExcluded(new Set());
    api.post("/appraisals/bulk", { year, eval_type: type, dry_run: true }).then(setPreview).catch((err) => setError(err.message));
  }, [year, type]);

  const candidates = preview ? preview.will_start : [];
  const included = candidates.filter((p) => !excluded.has(p.id));
  const toggle = (id) =>
    setExcluded((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  const allTicked = candidates.length > 0 && excluded.size === 0;

  const go = async () => {
    setSaving(true);
    setError("");
    try {
      setResult(
        await api.post("/appraisals/bulk", { year, eval_type: type, due_date: due || null, employee_ids: included.map((p) => p.id) })
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const shown = result ? { will_start: result.started, skipped: result.skipped } : preview;
  return (
    <div className="modal-backdrop" onClick={result ? onDone : onClose}>
      <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
        <h2>{result ? `Started ${result.started.length} ${typeName}${result.started.length === 1 ? "" : "s"}` : "Start reviews for everyone"}</h2>
        {error && <div className="error-banner">{error}</div>}
        {!result && (
          <div className="grid grid-3" style={{ maxWidth: 640 }}>
            <div className="form-row">
              <label>Type of review</label>
              <select
                value={type}
                onChange={(e) => {
                  const t = e.target.value;
                  setDue(dueFor(t, year));
                  setType(t);
                }}
              >
                <option value="annual">Annual</option>
                <option value="midyear">Mid-year</option>
              </select>
            </div>
            <div className="form-row">
              <label>Year being reviewed</label>
              <input
                type="number"
                min="2000"
                max="2100"
                value={year}
                onChange={(e) => {
                  const y = Number(e.target.value) || THIS_YEAR;
                  if (due === dueFor(type, year)) setDue(dueFor(type, y));
                  setYear(y);
                }}
              />
            </div>
            <div className="form-row">
              <label>Due date</label>
              <input type="date" value={due} onChange={(e) => setDue(e.target.value)} />
            </div>
          </div>
        )}
        {!shown ? (
          <div className="page-loading">Checking…</div>
        ) : (
          <>
            <p className="subtitle">
              {result
                ? "Each one is waiting for the employee's self-assessment. Employees who can sign in were e-mailed."
                : `Every active employee without a ${year} ${typeName}, on the form their job title matches. Their manager is the evaluator. Untick anyone who should wait. Probationary and special reviews are started one by one.`}
            </p>
            {shown.will_start.length > 0 && (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      {!result && (
                        <th style={{ width: 32 }}>
                          <input
                            type="checkbox"
                            aria-label="Include everyone"
                            checked={allTicked}
                            ref={(el) => {
                              if (el) el.indeterminate = excluded.size > 0 && included.length > 0;
                            }}
                            onChange={() => setExcluded(allTicked ? new Set(candidates.map((p) => p.id)) : new Set())}
                          />
                        </th>
                      )}
                      <th>{result ? "Started" : "Will start"}</th>
                      <th>Job title</th>
                      <th>Form</th>
                      <th>Period from</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.will_start.map((p) => (
                      <tr key={p.id} style={!result && excluded.has(p.id) ? { opacity: 0.45 } : undefined}>
                        {!result && (
                          <td>
                            <input type="checkbox" aria-label={`Include ${p.name}`} checked={!excluded.has(p.id)} onChange={() => toggle(p.id)} />
                          </td>
                        )}
                        <td>{p.name}</td>
                        <td>{p.position || "—"}</td>
                        <td>{p.form_name}</td>
                        <td>
                          {p.period_start ? fmtDate(p.period_start) : "—"}
                          {p.first_year && <div className="subtitle">🆕 hired {fmtDate(p.hire_date)}</div>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {shown.will_start.length === 0 && !result && <div className="empty-state">Nobody to start — everyone matched already has one.</div>}
            {shown.skipped.length > 0 && (
              <>
                <h3 className="apr-sub">Left out ({shown.skipped.length})</h3>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Employee</th>
                        <th>Job title</th>
                        <th>Why</th>
                      </tr>
                    </thead>
                    <tbody>
                      {shown.skipped.map((p) => (
                        <tr key={p.id}>
                          <td>{p.name}</td>
                          <td>{p.position || "—"}</td>
                          <td>{p.reason}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="subtitle apr-hint">
                  Start those by hand and choose the closest form, or add their job title to a form under Forms by role.
                </p>
              </>
            )}
          </>
        )}
        <div className="modal-actions">
          {result ? (
            <button className="btn" onClick={onDone}>Done</button>
          ) : (
            <>
              <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
              <button className="btn" disabled={saving || !preview || included.length === 0} onClick={go}>
                {saving ? "Starting…" : included.length === 1 ? "Start 1 review" : `Start ${preview ? included.length : ""} reviews`}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
