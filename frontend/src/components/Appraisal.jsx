import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api/client";
import { useAppSettings } from "../context/AppSettingsContext";
import CardHead from "./CardHead";

// Shared pieces of Performance Review: the rating band chip, the 1–5
// picker, the approval route (drawn like the DTR's, after GLIDO), and the
// rating cards shown on an employee's profile and on the Overview dashboard.

export const SCALE = [
  { value: 1, label: "Unsatisfactory" },
  { value: 2, label: "Needs Improvement" },
  { value: 3, label: "Meets Expectations" },
  { value: 4, label: "Exceeds Expectations" },
  { value: 5, label: "Outstanding" },
];

export const STAGES = [
  { key: "started", label: "Started" },
  { key: "self", label: "Self-assessment" },
  { key: "evaluator", label: "Evaluator review" },
  { key: "signoff", label: "Employee sign-off" },
  { key: "completed", label: "Completed" },
];

export function fmtScore(n) {
  return n === null || n === undefined || !Number.isFinite(Number(n)) ? "—" : Number(n).toFixed(2);
}

// The default due date offered when starting appraisals for a year: the end
// of January after it, which leaves the first weeks of the new year to finish.
export function defaultDue(year) {
  return `${Number(year) + 1}-01-31`;
}

function todayLocal() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function fmtDate(iso) {
  if (!iso) return "—";
  const d = new Date(`${iso}T00:00:00`);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

// "Due Jan 31, 2027", "Due in 3 days", "Due today", "Overdue by 5 days".
// Once completed the date is only a record, so it is shown plainly.
export function DueChip({ due, status, compact, alertOnly }) {
  if (!due) return compact ? <span className="subtitle">—</span> : <span className="apr-due" data-tone="none">No due date</span>;
  if (status === "completed") return <span className="apr-due" data-tone="done">Due {fmtDate(due)}</span>;
  const days = Math.round((Date.parse(`${due}T00:00:00`) - Date.parse(`${todayLocal()}T00:00:00`)) / 86400000);
  const tone = days < 0 ? "late" : days <= 7 ? "soon" : "ok";
  if (alertOnly && tone === "ok") return null;
  const text =
    days < 0 ? `Overdue by ${-days} day${days === -1 ? "" : "s"}` : days === 0 ? "Due today" : days <= 7 ? `Due in ${days} day${days === 1 ? "" : "s"}` : `Due ${fmtDate(due)}`;
  return (
    <span className="apr-due" data-tone={tone} title={`Due ${fmtDate(due)}`}>
      {days < 0 ? "⚠ " : ""}
      {text}
    </span>
  );
}

export function RatingChip({ score, band, tone, size }) {
  if (!band) return <span className="apr-band" data-tone="none">Not rated yet</span>;
  return (
    <span className="apr-band" data-tone={tone} data-size={size}>
      {score !== null && score !== undefined && <strong>{fmtScore(score)}</strong>}
      <span>{band}</span>
    </span>
  );
}

// Five large buttons rather than a number box: easier to hit on a phone and
// easier to read for anyone, and a rating cannot be typed out of range.
export function RatingPicker({ value, onChange, disabled, label, missing }) {
  return (
    <div className="apr-picker" role="radiogroup" aria-label={label} data-missing={missing ? "1" : undefined}>
      {SCALE.map((s) => (
        <button
          key={s.value}
          type="button"
          role="radio"
          aria-checked={value === s.value}
          className="apr-pick"
          data-on={value === s.value ? "1" : undefined}
          title={`${s.value} = ${s.label}`}
          disabled={disabled}
          onClick={() => onChange(value === s.value ? null : s.value)}
        >
          {s.value}
        </button>
      ))}
    </div>
  );
}

function daysSince(when) {
  if (!when) return null;
  const t = Date.parse(String(when).replace(" ", "T") + "Z");
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.floor((Date.now() - t) / 86400000));
}

function Stamp({ tone = "ok", label, who, at }) {
  const { formatDateTime } = useAppSettings();
  return (
    <p className="dtr-stamp" data-tone={tone}>
      <span className="dtr-stamp-icon" aria-hidden="true">{tone === "no" ? "↩" : tone === "wait" ? "…" : "✓"}</span>
      <span>
        {label} <strong>{who || "—"}</strong>
        {at ? <> · {formatDateTime(at)}</> : null}
      </span>
    </p>
  );
}

// Who the appraisal is waiting for, by name.
export function waitingFor(a) {
  if (a.status === "self") return { role: "Employee", name: a.employee_name, what: "self-assessment" };
  if (a.status === "evaluator") {
    const hasEvaluator = a.evaluator_name && a.evaluator_has_login;
    return { role: hasEvaluator ? "Evaluator" : "HR", name: hasEvaluator ? a.evaluator_name : "HR / Admin", what: "ratings and write-up" };
  }
  if (a.status === "signoff") return { role: "Employee", name: a.employee_name, what: "sign-off" };
  return null;
}

export function AppraisalRoute({ a }) {
  // Stage 0 (Started) is always done; status picks the current one.
  const current = a.status === "completed" ? STAGES.length - 1 : 1 + ["self", "evaluator", "signoff"].indexOf(a.status);
  const returned = a.status === "self" && a.returned_note;
  const subs = {
    started: a.started_by_name,
    self: a.employee_name,
    evaluator: a.evaluator_name || "HR",
    signoff: a.employee_name,
  };
  const wait = waitingFor(a);
  const since =
    a.status === "self" ? a.returned_at || a.started_at : a.status === "evaluator" ? a.self_submitted_at : a.status === "signoff" ? a.evaluated_at : null;
  const waiting = daysSince(since);
  return (
    <div className="dtr-approval apr-route">
      {wait && (
        <div className="dtr-waiting-for" role="status">
          <span className="dtr-waiting-pill">Waiting for</span>
          <span className="dtr-waiting-who">
            <span className="dtr-waiting-group">
              <strong>{wait.role}</strong> · {wait.name} — {wait.what}
            </span>
          </span>
          {a.due_date && <DueChip due={a.due_date} status={a.status} />}
        </div>
      )}
      <ol className="dtr-steps" aria-label="Appraisal progress">
        {STAGES.map((s, i) => {
          const done = i < current || a.status === "completed";
          const here = i === current && a.status !== "completed";
          const failed = here && returned;
          const state = done ? "done" : failed ? "rejected" : here ? "current" : "todo";
          return (
            <li key={s.key} className="dtr-step" data-state={state} aria-current={here ? "step" : undefined}>
              <span className="dtr-step-track">
                <span className="dtr-step-line" data-on={i > 0 && (done || here) ? "1" : "0"} data-hide={i === 0 ? "1" : "0"} />
                <span className="dtr-step-dot">{done ? "✓" : failed ? "↩" : i + 1}</span>
                <span className="dtr-step-line" data-on={done && i < STAGES.length - 1 ? "1" : "0"} data-hide={i === STAGES.length - 1 ? "1" : "0"} />
              </span>
              <span className="dtr-step-label">{s.label}</span>
              {here && <span className="dtr-step-now">{failed ? "Returned" : "Now"}</span>}
              {subs[s.key] && <span className="dtr-step-sub">{subs[s.key]}</span>}
            </li>
          );
        })}
      </ol>
      <section className="dtr-signoffs" aria-label="Signed off by">
        <h4>Signed off by</h4>
        <Stamp label="Started by" who={a.started_by_name} at={a.started_at} />
        {a.self_submitted_at && (
          <Stamp
            label={a.self_skipped ? "Self-assessment skipped by" : "Self-assessment sent by"}
            who={a.self_submitted_by_name}
            at={a.self_submitted_at}
          />
        )}
        {a.evaluated_at && <Stamp label="Evaluated and signed by" who={a.evaluated_by_name} at={a.evaluated_at} />}
        {a.signed_at && <Stamp label="Acknowledged and signed by" who={a.signed_by_name} at={a.signed_at} />}
        {returned && <Stamp tone="no" label="Returned for changes by" who={a.returned_by_name} at={a.returned_at} />}
        {wait && <Stamp tone="wait" label={`Waiting for ${wait.role} —`} who={wait.name} />}
      </section>
      {returned && (
        <div className="dtr-returned">
          <p>Returned for changes</p>
          <q>{a.returned_note}</q>
        </div>
      )}
      {wait && waiting !== null && waiting >= 3 && (
        <p className="dtr-waiting" data-level={waiting >= 7 ? "late" : "slow"}>
          Waiting {waiting} day{waiting === 1 ? "" : "s"} at this stage.
        </p>
      )}
    </div>
  );
}

// "2026 annual review", "probationary (regularization) review"… — from the
// server, or worked out here for an older server that does not send it.
export function reviewNameOf(r) {
  if (!r) return "";
  if (r.review_name) return r.review_name;
  return `${r.year} annual review`;
}
const capital = (t) => t.charAt(0).toUpperCase() + t.slice(1);

// An employee's reviews (all types), for their profile (HR view). The annual
// rating is the official one, so it leads; the table lists every type.
export function EmployeeRatingsCard({ employeeId }) {
  const [ratings, setRatings] = useState(null);
  useEffect(() => {
    api
      .get(`/appraisals/employee/${employeeId}/ratings`)
      .then((r) => setRatings(r.ratings || []))
      .catch(() => setRatings([]));
  }, [employeeId]);
  if (!ratings) return null;
  const latest = ratings.find((r) => (r.eval_type || "annual") === "annual") || ratings[0];
  return (
    <div className="card">
      <CardHead icon="star" tone="violet" title="Performance rating" subtitle="From performance reviews, once the evaluator has sent them" />
      {ratings.length === 0 ? (
        <div className="empty-state">No finished review yet.</div>
      ) : (
        <>
          <div className="apr-latest">
            <div className="apr-latest-score" data-tone={latest.band_tone}>
              <span className="apr-latest-num">{fmtScore(latest.final_score)}</span>
              <span className="apr-latest-of">out of 5</span>
            </div>
            <div>
              <RatingChip band={latest.rating_band} tone={latest.band_tone} />
              <p className="apr-latest-meta">
                {capital(reviewNameOf(latest))} · {latest.form_name}
                {latest.recommendation_label && (
                  <>
                    <br />
                    Recommendation: <strong>{latest.recommendation_label}</strong>
                  </>
                )}
                <br />
                Evaluated by {latest.evaluated_by_name || "—"} ·{" "}
                {latest.status === "completed" ? "signed by the employee" : "waiting for the employee's sign-off"}
              </p>
            </div>
          </div>
          {ratings.length > 1 && (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Review</th>
                    <th>Form</th>
                    <th>Score</th>
                    <th>Rating</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {ratings.map((r) => (
                    <tr key={r.id}>
                      <td>
                        {capital(reviewNameOf(r))}
                        {r.recommendation_label && <div className="subtitle">{r.recommendation_label}</div>}
                      </td>
                      <td>{r.form_name}</td>
                      <td className="num">{fmtScore(r.final_score)}</td>
                      <td><RatingChip band={r.rating_band} tone={r.band_tone} /></td>
                      <td><Link to={`/appraisals/${r.id}`} className="link-btn">Open</Link></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div style={{ marginTop: 12 }}>
            <Link to={`/appraisals/${latest.id}`} className="link-btn">Open the {reviewNameOf(latest)} →</Link>
          </div>
        </>
      )}
    </div>
  );
}

// The signed-in person's own rating and anything waiting on them, for the
// Overview dashboard. Renders nothing when there is nothing to show.
// Pass data (the /appraisals/my-rating answer) when the page already has it.
export function MyAppraisalCard({ data: given }) {
  const [own, setOwn] = useState(null);
  useEffect(() => {
    if (given !== undefined) return;
    api.get("/appraisals/my-rating").then(setOwn).catch(() => setOwn(null));
  }, [given]);
  const data = given !== undefined ? given : own;
  if (!data || (!data.latest && !data.open && !data.to_review)) return null;
  const { latest, previous, open, to_review: toReview } = data;
  const change = latest && previous ? Math.round((latest.final_score - previous.final_score) * 100) / 100 : null;
  return (
    <div className="card apr-my">
      <CardHead icon="star" tone="violet" title="My performance review" />
      {open && (
        <Link to={`/appraisals/${open.id}`} className="apr-todo">
          <span className="apr-todo-pill">Your turn</span>
          <span>
            {open.status === "self"
              ? `Rate yourself for your ${reviewNameOf(open)}`
              : `Read and sign off your ${reviewNameOf(open)}`}
            {open.due_date && (
              <>
                {" "}
                <DueChip due={open.due_date} status={open.status} />
              </>
            )}
          </span>
          <span aria-hidden="true">→</span>
        </Link>
      )}
      {toReview > 0 && (
        <Link to="/appraisals" className="apr-todo">
          <span className="apr-todo-pill">To review</span>
          <span>
            {toReview} review{toReview === 1 ? "" : "s"} waiting for your ratings
          </span>
          <span aria-hidden="true">→</span>
        </Link>
      )}
      {latest ? (
        <div className="apr-latest">
          <div className="apr-latest-score" data-tone={latest.band_tone}>
            <span className="apr-latest-num">{fmtScore(latest.final_score)}</span>
            <span className="apr-latest-of">out of 5</span>
          </div>
          <div>
            <RatingChip band={latest.rating_band} tone={latest.band_tone} />
            <p className="apr-latest-meta">
              {capital(reviewNameOf(latest))} · {latest.form_name}
              {change !== null && (
                <>
                  <br />
                  {change === 0 ? "Same as" : change > 0 ? `Up ${change.toFixed(2)} from` : `Down ${Math.abs(change).toFixed(2)} from`}{" "}
                  {previous.year}
                </>
              )}
            </p>
            <Link to={`/appraisals/${latest.id}`} className="link-btn">See the full review →</Link>
          </div>
        </div>
      ) : (
        !open && !toReview && <div className="empty-state">No finished review yet.</div>
      )}
    </div>
  );
}
