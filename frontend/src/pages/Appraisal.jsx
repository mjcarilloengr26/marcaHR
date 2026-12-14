import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api, downloadFile } from "../api/client";
import { useAppSettings } from "../context/AppSettingsContext";
import { AppraisalRoute, DueChip, RatingChip, RatingPicker, SCALE, fmtDate, fmtScore } from "../components/Appraisal";

// One performance review (annual, mid-year, probationary or special), laid out like the workbook's role sheet: the header
// block, the rating scale, the criteria by section with weight, self rating,
// manager rating and weighted score, the total and its rating band, the band
// table, the three write-up boxes, and the acknowledgement and sign-off.
//
// The route (Started → Self-assessment → Evaluator review → Employee sign-off
// → Completed) sits above the sheet. Each person edits only their own column:
// the employee the self ratings, the evaluator the manager ratings and the
// write-up. Scores are worked out as you rate.

const BANDS_FALLBACK = [];

function scoreOf(form, ratings) {
  const items = (form?.sections || []).flatMap((s) => s.items);
  if (!items.length) return null;
  let sum = 0;
  for (const it of items) {
    const v = ratings?.[it.ref];
    if (!v) return null;
    sum += (it.weight / 100) * v;
  }
  return Math.round(sum * 100) / 100;
}

function partialOf(form, ratings) {
  const items = (form?.sections || []).flatMap((s) => s.items);
  return Math.round(items.reduce((s, it) => s + (ratings?.[it.ref] ? (it.weight / 100) * ratings[it.ref] : 0), 0) * 100) / 100;
}

export default function Appraisal() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { formatDateTime } = useAppSettings();
  const [a, setA] = useState(null);
  const [bands, setBands] = useState(BANDS_FALLBACK);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [missing, setMissing] = useState([]);
  const [self, setSelf] = useState({});
  const [mgr, setMgr] = useState({});
  // The employee's certification at the bottom; ticked fresh each time they send.
  const [certify, setCertify] = useState(false);
  const [text, setText] = useState({ self_notes: "", achievements: "", growth: "", action_plan: "", comment: "", recommendation: "", recommendation_note: "" });
  const [returning, setReturning] = useState(false);
  const [changing, setChanging] = useState(false);

  const take = (row) => {
    setA(row);
    setSelf(row.self_ratings || {});
    setMgr(row.manager_ratings || {});
    setText({
      self_notes: row.self_notes || "",
      achievements: row.achievements || "",
      growth: row.growth || "",
      action_plan: row.action_plan || "",
      comment: row.employee_comment || "",
      recommendation: row.recommendation || "",
      recommendation_note: row.recommendation_note || "",
    });
    setDirty(false);
    setMissing([]);
  };

  const load = () =>
    api
      .get(`/appraisals/${id}`)
      .then((r) => {
        setBands(r.bands || []);
        take(r.appraisal);
      })
      .catch((err) => setError(err.message));

  useEffect(() => {
    setA(null);
    setError("");
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // Unsaved ratings are not lost to a stray tap on the back button.
  useEffect(() => {
    if (!dirty) return undefined;
    const warn = (e) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  // A refusal is said at the top of the page, which on a long sheet is out of
  // sight: bring the first unrated item (or the message) into view.
  useEffect(() => {
    if (!error) return;
    const el =
      document.querySelector(".apr-item[data-missing='1']") ||
      document.querySelector(".apr-cert[data-missing='1']") ||
      document.querySelector(".apr-rec[data-missing='1']") ||
      document.querySelector(".apr-page .error-banner");
    el?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [error, missing]);

  const form = a?.form;
  const selfScore = useMemo(() => scoreOf(form, self), [form, self]);
  const mgrScore = useMemo(() => scoreOf(form, mgr), [form, mgr]);
  const shownScore = a?.final_score ?? mgrScore;
  const band = shownScore === null || shownScore === undefined ? null : bands.find((b) => shownScore >= b.min - 1e-9);

  if (error && !a) return <div className="error-banner">{error}</div>;
  if (!a) return <div className="page-loading">Loading…</div>;

  const can = a.can;
  const items = form.sections.flatMap((s) => s.items);
  const selfDone = items.filter((it) => self[it.ref]).length;
  const mgrDone = items.filter((it) => mgr[it.ref]).length;
  const seeMgr = (!a.viewer.is_subject && (a.viewer.is_hr || a.viewer.is_evaluator)) || a.stage >= 2;
  const showMgrColumn = !a.viewer.is_subject || a.status === "signoff" || a.status === "completed";

  const run = async (fn, okText) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const r = await fn();
      if (r?.appraisal) take(r.appraisal);
      if (okText) setNotice(okText);
      return true;
    } catch (err) {
      setError(err.message);
      const m = String(err.message).match(/Still to rate: ([^.]+)\./);
      if (m) setMissing(m[1].split(", "));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const saveSelf = (submit) => {
    if (submit && !certify) {
      setError("Tick the certification at the bottom of the form before sending.");
      return;
    }
    if (submit && !confirm("Send your self-assessment to your evaluator?\n\nYou cannot change it after sending unless it is returned to you.")) return;
    run(() => api.put(`/appraisals/${a.id}/self`, { ratings: self, self_notes: text.self_notes, submit, certify: submit ? certify : undefined }), submit ? "Sent to your evaluator." : "Saved. You can come back and finish it later.");
  };
  const saveEval = (submit) => {
    const recLabel = a.recommendation_options && text.recommendation ? a.recommendation_options[text.recommendation] : "";
    if (submit && !confirm(`Send this review to ${a.employee_name} for sign-off?\n\nScore ${fmtScore(mgrScore)} — ${band?.label || ""}.${recLabel ? `\nRecommendation: ${recLabel}.` : ""}`)) return;
    run(
      () =>
        api.put(`/appraisals/${a.id}/evaluate`, {
          ratings: mgr,
          achievements: text.achievements,
          growth: text.growth,
          action_plan: text.action_plan,
          ...(a.eval_type === "probationary" ? { recommendation: text.recommendation || null, recommendation_note: text.recommendation_note } : {}),
          submit,
        }),
      submit ? `Sent to ${a.employee_name} for sign-off.` : "Saved as a draft."
    );
  };
  const sign = () => {
    if (!confirm("Sign off this review?\n\nSigning means you have read it. It does not mean you agree with every rating — use the comment box to say so.")) return;
    run(() => api.put(`/appraisals/${a.id}/sign`, { comment: text.comment }), "Signed. Thank you.");
  };
  const skipSelf = () => {
    if (!confirm(`Skip ${a.employee_name}'s self-assessment and go straight to the evaluator?\n\nUse this when they cannot sign in.`)) return;
    run(() => api.put(`/appraisals/${a.id}/skip-self`), "Self-assessment skipped. Now with the evaluator.");
  };
  const reopen = () => {
    if (!confirm(`Reopen this review for the evaluator?\n\nIts score comes off ${a.employee_name}'s profile until it is sent again${a.status === "completed" ? ", and their sign-off is cleared" : ""}.`)) return;
    run(() => api.put(`/appraisals/${a.id}/reopen`), "Reopened. The evaluator can change it now.");
  };
  const remove = async () => {
    if (!confirm(`Delete ${a.employee_name}'s ${a.review_name || `${a.year} review`}?\n\nAll its ratings and notes are lost. This cannot be undone.`)) return;
    const ok = await run(() => api.del(`/appraisals/${a.id}`));
    if (ok) navigate("/appraisals");
  };
  const download = () => downloadFile(`/appraisals/${a.id}/export`, `${a.employee_name} ${a.year} appraisal.xlsx`.replace(/[^\w .-]+/g, "")).catch((err) => setError(err.message));

  const setRating = (which, ref, v) => {
    (which === "self" ? setSelf : setMgr)((r) => {
      const next = { ...r };
      if (v) next[ref] = v;
      else delete next[ref];
      return next;
    });
    setMissing((m) => m.filter((x) => x !== ref));
    setDirty(true);
  };
  const setT = (k) => (e) => {
    setText((t) => ({ ...t, [k]: e.target.value }));
    setDirty(true);
  };

  // What this person is asked to do, in one line.
  const ask = can.self
    ? "Give yourself a rating from 1 to 5 on each item. Only you can see it until you send it to your evaluator."
    : can.evaluate
      ? `Rate ${a.employee_name} from 1 to 5 on each item and write the three boxes below${a.eval_type === "probationary" ? ", then give your recommendation" : ""}. ${a.employee_name} sees it only after you send it.`
      : can.sign
        ? "Read your review, add a comment if you wish, and sign it off at the bottom."
        : null;

  return (
    <div className="apr-page">
      <Link to="/appraisals" className="link-btn">← Performance Review</Link>
      <div className="page-header" style={{ marginTop: 12 }}>
        <div>
          <h1>Employee Performance Evaluation — {a.form_name}</h1>
          <p className="subtitle">{form.subtitle}</p>
        </div>
        <div className="apr-head-actions">
          <button className="btn btn-secondary" onClick={download}>⬇ Excel</button>
          <button className="btn btn-secondary" onClick={() => window.print()}>🖨 Print</button>
        </div>
      </div>

      <AppraisalRoute a={a} />

      {ask && <p className="apr-ask">{ask}</p>}
      {error && <div className="error-banner">{error}</div>}
      {notice && <div className="apr-notice" role="status">{notice}</div>}

      <div className="card apr-info">
        <dl>
          <div><dt>Employee name</dt><dd>{a.employee_name}</dd></div>
          <div><dt>Department</dt><dd>{a.department || "—"}</dd></div>
          <div><dt>Employee ID</dt><dd>{a.employee_id}</dd></div>
          <div><dt>Review period</dt><dd>{a.period_start} to {a.period_end}
              {a.first_year && <div className="subtitle">🆕 Hired {a.hire_date} — less than a year in the job</div>}
            </dd></div>
          <div><dt>Job title</dt><dd>{a.job_title || a.form_name}</dd></div>
          <div><dt>Evaluator name</dt><dd>{a.evaluated_by_name || a.evaluator_name || "HR / Admin"}</dd></div>
          <div><dt>Date of review</dt><dd>{a.evaluated_at ? formatDateTime(a.evaluated_at) : "—"}</dd></div>
          <div><dt>Evaluation type</dt><dd>{a.eval_type_label || "Annual Review"}{a.title ? `: ${a.title}` : ` · ${a.year}`}</dd></div>
          <div>
            <dt>Due date</dt>
            <dd>
              {a.due_date ? fmtDate(a.due_date) : "—"} {a.due_date && a.status !== "completed" && <DueChip due={a.due_date} status={a.status} alertOnly />}
            </dd>
          </div>
        </dl>
        {can.edit && (
          <button className="btn btn-sm btn-secondary" onClick={() => setChanging(true)}>Change evaluator, dates or form</button>
        )}
      </div>

      <p className="apr-scale">
        <strong>Rating scale:</strong>{" "}
        {SCALE.map((s, i) => (
          <span key={s.value}>
            {i > 0 && " · "}
            <b>{s.value}</b> = {s.label}
          </span>
        ))}
      </p>

      <div className="card apr-sheet-card">
        <table className="apr-sheet">
          <thead>
            <tr>
              <th>Ref ID</th>
              <th>Performance criteria & competencies</th>
              <th className="num">Weight</th>
              <th>Self rating (1–5)</th>
              {showMgrColumn && <th>Manager rating (1–5)</th>}
              {showMgrColumn && <th className="num">Weighted score</th>}
            </tr>
          </thead>
          <tbody>
            {form.sections.map((s) => (
              <SectionBlock
                key={s.title}
                s={s}
                self={self}
                mgr={mgr}
                can={can}
                missing={missing}
                showMgr={showMgrColumn}
                seeMgr={seeMgr}
                selfVisible={a.viewer.is_subject || a.stage >= 1}
                skipped={a.self_skipped}
                onRate={setRating}
              />
            ))}
          </tbody>
          <tfoot>
            <tr className="apr-total-row">
              <td colSpan={2} data-label="">Total weighted score</td>
              <td className="num" data-label="Total weight">{a.total_weight}%</td>
              <td data-label="Self score">
                {a.self_skipped ? "Skipped" : selfScore !== null ? fmtScore(selfScore) : `${selfDone} of ${items.length} rated`}
              </td>
              {showMgrColumn && (
                <td data-label="Manager">{mgrScore !== null || a.final_score !== null ? "" : `${mgrDone} of ${items.length} rated`}</td>
              )}
              {showMgrColumn && (
                <td className="num apr-total" data-label="Weighted score">
                  {shownScore !== null && shownScore !== undefined ? fmtScore(shownScore) : partialOf(form, mgr) ? <span className="subtitle">{fmtScore(partialOf(form, mgr))} so far</span> : "—"}
                </td>
              )}
            </tr>
          </tfoot>
        </table>
        {showMgrColumn && (
          <div className="apr-result">
            <span>Overall rating</span>
            {band ? <RatingChip score={shownScore} band={band.label} tone={band.tone} size="lg" /> : <RatingChip />}
            {a.status === "evaluator" && band && <span className="subtitle">(not sent yet)</span>}
          </div>
        )}
      </div>

      <div className="card">
        <h3 className="apr-h">Overall rating band interpretation</h3>
        <div className="table-wrap">
          <table className="apr-bands">
            <thead>
              <tr>
                <th>Score band</th>
                <th>Rating category</th>
                <th>Performance definition</th>
              </tr>
            </thead>
            <tbody>
              {bands.map((b) => (
                <tr key={b.label} data-here={showMgrColumn && band?.label === b.label ? "1" : undefined}>
                  <td className="num">{b.range}</td>
                  <td><RatingChip band={b.long} tone={b.tone} /></td>
                  <td>{b.meaning}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {(can.self || a.self_notes) && (
        <TextBox
          title="Your notes for your evaluator"
          label={can.self ? "Your notes for your evaluator" : `${a.employee_name}'s own notes`}
          hint="Optional: what you achieved this year, anything your evaluator should know."
          value={text.self_notes}
          editable={can.self}
          onChange={setT("self_notes")}
          titleOverride={can.self ? null : `${a.employee_name}'s own notes (self-assessment)`}
        />
      )}

      {seeMgr && (
        <>
          <TextBox title="Key achievements & contributions this period" value={text.achievements} editable={can.evaluate} onChange={setT("achievements")} />
          <TextBox title="Areas for technical & professional growth" value={text.growth} editable={can.evaluate} onChange={setT("growth")} />
          <TextBox title="Action plan & future goals (next review period)" value={text.action_plan} editable={can.evaluate} onChange={setT("action_plan")} />
        </>
      )}

      {a.eval_type === "probationary" && seeMgr && (
        <div className="card apr-rec" data-missing={can.evaluate && /recommendation|extend the probation/i.test(error) ? "1" : undefined}>
          <h3 className="apr-h">Recommendation (probationary / regularization)</h3>
          {can.evaluate ? (
            <>
              <div className="apr-rec-opts" role="radiogroup" aria-label="Recommendation">
                {Object.entries(a.recommendation_options || {}).map(([k, l]) => (
                  <label key={k} className="apr-typeopt" data-on={text.recommendation === k ? "1" : undefined} data-rec={k}>
                    <input
                      type="radio"
                      name="recommendation"
                      value={k}
                      checked={text.recommendation === k}
                      onChange={() => {
                        setText((t) => ({ ...t, recommendation: k }));
                        setDirty(true);
                      }}
                    />
                    <span>{l}</span>
                  </label>
                ))}
              </div>
              <div className="form-row">
                <label htmlFor="apr-rec-note">{text.recommendation === "extend" ? "How long to extend, and why (required)" : "Note (optional)"}</label>
                <textarea id="apr-rec-note" rows={2} maxLength={500} value={text.recommendation_note} onChange={setT("recommendation_note")} />
              </div>
            </>
          ) : a.recommendation_label ? (
            <p className="apr-rec-result" data-rec={a.recommendation}>
              <strong>{a.recommendation_label}</strong>
              {a.recommendation_note && <span> — {a.recommendation_note}</span>}
            </p>
          ) : (
            <p className="apr-unsigned">The evaluator has not given a recommendation yet.</p>
          )}
        </div>
      )}

      <div className="card apr-signoff">
        <h3 className="apr-h">Acknowledgement & sign-off</h3>
        <div className="apr-sign-grid">
          <div>
            <span className="apr-sign-label">Employee signature</span>
            {a.signed_at ? (
              <p className="apr-signed">✓ {a.signed_by_name}<small>Signed in the portal · {formatDateTime(a.signed_at)}</small></p>
            ) : (
              <p className="apr-unsigned">Not signed yet</p>
            )}
          </div>
          <div>
            <span className="apr-sign-label">Evaluator signature</span>
            {a.evaluated_at ? (
              <p className="apr-signed">✓ {a.evaluated_by_name}<small>Signed in the portal · {formatDateTime(a.evaluated_at)}</small></p>
            ) : (
              <p className="apr-unsigned">Not signed yet</p>
            )}
          </div>
        </div>
        {can.sign ? (
          <div className="form-row">
            <label htmlFor="apr-comment">Your comment (optional)</label>
            <textarea id="apr-comment" rows={3} maxLength={2000} value={text.comment} onChange={setT("comment")} placeholder="Anything you want on record about this review" />
          </div>
        ) : (
          a.employee_comment && (
            <p className="apr-comment">
              <strong>{a.employee_name}'s comment:</strong> “{a.employee_comment}”
            </p>
          )
        )}
      </div>

      <div className="card apr-cert" data-missing={can.self && !certify && error.includes("certification") ? "1" : undefined}>
        <h3 className="apr-h">Employee certification</h3>
        {can.self ? (
          <label className="apr-cert-check">
            <input type="checkbox" checked={certify} onChange={(e) => setCertify(e.target.checked)} />
            <span>{a.certification_text}</span>
          </label>
        ) : a.self_certification ? (
          <>
            <blockquote className="apr-cert-text">{a.self_certification}</blockquote>
            <p className="apr-signed">
              ✓ Certified by {a.self_submitted_by_name}
              <small>Ticked in the portal when sending the self-assessment · {formatDateTime(a.self_submitted_at)}</small>
            </p>
          </>
        ) : a.self_skipped ? (
          <p className="apr-unsigned">No certification: HR skipped the self-assessment, so {a.employee_name} did not answer it.</p>
        ) : (
          <>
            <blockquote className="apr-cert-text">{a.certification_text}</blockquote>
            <p className="apr-unsigned">{a.employee_name} ticks this when sending the self-assessment.</p>
          </>
        )}
      </div>

      {(can.self || can.evaluate || can.sign || can.skip_self || can.reopen || can.delete) && (
        <div className="apr-actions">
          {error ? <span className="apr-bar-error" role="alert">{error}</span> : dirty && <span className="apr-dirty">Unsaved changes</span>}
          {can.self && (
            <>
              <button className="btn btn-secondary" disabled={busy} onClick={() => saveSelf(false)}>Save draft</button>
              <button className="btn" disabled={busy} onClick={() => saveSelf(true)}>
                Send to evaluator {selfDone < items.length ? `(${selfDone}/${items.length})` : certify ? "✓" : "· tick the certification"}
              </button>
            </>
          )}
          {can.evaluate && (
            <>
              <button className="btn btn-secondary" disabled={busy} onClick={() => saveEval(false)}>Save draft</button>
              <button className="btn btn-secondary" disabled={busy} onClick={() => setReturning(true)}>Return to employee</button>
              <button className="btn" disabled={busy} onClick={() => saveEval(true)}>
                Send for sign-off {mgrDone < items.length ? `(${mgrDone}/${items.length})` : "✓"}
              </button>
            </>
          )}
          {can.sign && <button className="btn" disabled={busy} onClick={sign}>Sign off</button>}
          {can.skip_self && <button className="btn btn-secondary" disabled={busy} onClick={skipSelf}>Skip self-assessment</button>}
          {can.reopen && <button className="btn btn-secondary" disabled={busy} onClick={reopen}>Reopen</button>}
          {can.delete && <button className="btn btn-danger" disabled={busy} onClick={remove}>Delete</button>}
        </div>
      )}

      {returning && (
        <ReturnDialog
          name={a.employee_name}
          onClose={() => setReturning(false)}
          onSend={async (note) => {
            const ok = await run(() => api.put(`/appraisals/${a.id}/return`, { note }), `Returned to ${a.employee_name}.`);
            if (ok) setReturning(false);
          }}
          busy={busy}
        />
      )}
      {changing && (
        <ChangeDialog
          a={a}
          onClose={() => setChanging(false)}
          onSaved={(row) => {
            take(row);
            setChanging(false);
            setNotice("Changes saved.");
          }}
        />
      )}
    </div>
  );
}

function SectionBlock({ s, self, mgr, can, missing, showMgr, seeMgr, selfVisible, skipped, onRate }) {
  const cols = showMgr ? 6 : 4;
  return (
    <>
      <tr className="apr-section-row">
        <td colSpan={cols}>Section: {s.title}</td>
      </tr>
      {s.items.map((it) => {
        const m = mgr[it.ref];
        const miss = missing.includes(it.ref);
        return (
          <tr key={it.ref} className="apr-item" data-missing={miss ? "1" : undefined}>
            <td className="apr-ref" data-label="Ref">{it.ref}</td>
            <td className="apr-crit" data-label="">{it.text}</td>
            <td className="num" data-label="Weight">{it.weight}%</td>
            <td data-label="Self rating">
              {can.self ? (
                <RatingPicker value={self[it.ref] || null} onChange={(v) => onRate("self", it.ref, v)} label={`Self rating for ${it.ref}`} missing={miss} />
              ) : skipped ? (
                <span className="subtitle">—</span>
              ) : selfVisible && self[it.ref] ? (
                <span className="apr-val">{self[it.ref]}</span>
              ) : (
                <span className="subtitle">—</span>
              )}
            </td>
            {showMgr && (
              <td data-label="Manager rating">
                {can.evaluate ? (
                  <RatingPicker value={m || null} onChange={(v) => onRate("mgr", it.ref, v)} label={`Manager rating for ${it.ref}`} missing={miss} />
                ) : seeMgr && m ? (
                  <span className="apr-val">{m}</span>
                ) : (
                  <span className="subtitle">—</span>
                )}
              </td>
            )}
            {showMgr && (
              <td className="num" data-label="Weighted">
                {m ? fmtScore((it.weight / 100) * m) : "—"}
              </td>
            )}
          </tr>
        );
      })}
    </>
  );
}

function TextBox({ title, titleOverride, hint, value, editable, onChange }) {
  const heading = titleOverride || title;
  return (
    <div className="card apr-textbox">
      <h3 className="apr-h">{heading}</h3>
      {editable ? (
        <>
          {hint && <p className="subtitle apr-hint">{hint}</p>}
          <textarea rows={4} maxLength={4000} value={value} onChange={onChange} aria-label={heading} />
        </>
      ) : value ? (
        <p className="apr-text">{value}</p>
      ) : (
        <p className="subtitle">Not written yet.</p>
      )}
    </div>
  );
}

function ReturnDialog({ name, onClose, onSend, busy }) {
  const [note, setNote] = useState("");
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          onSend(note);
        }}
      >
        <h2>Return to {name}</h2>
        <p className="subtitle">Their self-assessment opens again for them to change and send back. Your draft ratings are kept.</p>
        <div className="form-row">
          <label htmlFor="apr-return">What should they change?</label>
          <textarea id="apr-return" rows={3} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} required />
        </div>
        <div className="modal-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn" disabled={busy || !note.trim()}>Return</button>
        </div>
      </form>
    </div>
  );
}

function ChangeDialog({ a, onClose, onSaved }) {
  const [info, setInfo] = useState(null);
  const [f, setF] = useState({
    evaluator_id: a.evaluator_id ? String(a.evaluator_id) : "",
    period_start: a.period_start || "",
    period_end: a.period_end || "",
    due_date: a.due_date || "",
    form_id: a.form_id ? String(a.form_id) : "",
  });
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const formLocked = a.form_locked;

  useEffect(() => {
    api.get(`/appraisals/people?year=${a.year}`).then(setInfo).catch((err) => setError(err.message));
  }, [a.year]);

  const save = async (e) => {
    e.preventDefault();
    if (!formLocked && f.form_id && Number(f.form_id) !== Number(a.form_id)) {
      if (!confirm("Change the form? Any ratings already entered on this review are cleared.")) return;
    }
    setSaving(true);
    setError("");
    try {
      const body = {
        evaluator_id: f.evaluator_id ? Number(f.evaluator_id) : null,
        period_start: f.period_start,
        period_end: f.period_end,
        due_date: f.due_date || null,
      };
      if (!formLocked && f.form_id) body.form_id = Number(f.form_id);
      const r = await api.put(`/appraisals/${a.id}`, body);
      onSaved(r.appraisal);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={save}>
        <h2>Change {a.employee_name}'s review</h2>
        {error && <div className="error-banner">{error}</div>}
        <div className="form-row">
          <label>Evaluator</label>
          <select value={f.evaluator_id} onChange={(e) => setF({ ...f, evaluator_id: e.target.value })}>
            <option value="">HR / Admin evaluate</option>
            {(info?.people || [])
              .filter((p) => p.status === "active" && Number(p.id) !== Number(a.employee_id))
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {!p.has_login ? " — cannot sign in" : ""}
                </option>
              ))}
          </select>
        </div>
        <div className="grid grid-2">
          <div className="form-row">
            <label>Period from</label>
            <input type="date" value={f.period_start} onChange={(e) => setF({ ...f, period_start: e.target.value })} required />
          </div>
          <div className="form-row">
            <label>Period to</label>
            <input type="date" value={f.period_end} onChange={(e) => setF({ ...f, period_end: e.target.value })} required />
          </div>
        </div>
        <div className="form-row">
          <label>Due date</label>
          <input type="date" value={f.due_date} onChange={(e) => setF({ ...f, due_date: e.target.value })} />
        </div>
        <div className="form-row">
          <label>Form (by role)</label>
          <select value={f.form_id} disabled={formLocked} onChange={(e) => setF({ ...f, form_id: e.target.value })}>
            {!f.form_id && <option value="">{a.form_name} (deleted form)</option>}
            {(info?.forms || []).map((x) => (
              <option key={x.id} value={x.id}>{x.name}</option>
            ))}
          </select>
          {formLocked && <p className="subtitle apr-hint">The form can only be changed before the self-assessment is sent.</p>}
        </div>
        <div className="modal-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn" disabled={saving}>{saving ? "Saving…" : "Save changes"}</button>
        </div>
      </form>
    </div>
  );
}
