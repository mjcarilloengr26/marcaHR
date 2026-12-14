import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api/client";

// "View Job Description": a button that opens the description of the person's
// role (from the role form their job title matches in Annual Appraisal →
// Forms by role) and the duties HR wrote for that one person.
//
// <JobDescriptionButton employeeId={7} />  — someone's profile (HR, admin, their manager)
// <JobDescriptionButton mine />            — the signed-in employee's own

export function JobDescriptionButton({ employeeId, mine, className = "btn btn-secondary" }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={className} data-tour={mine ? "job-description" : undefined} onClick={() => setOpen(true)}>
        📄 View Job Description
      </button>
      {open && <JobDescriptionDialog employeeId={employeeId} mine={mine} onClose={() => setOpen(false)} />}
    </>
  );
}

function fmtDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function JobDescriptionDialog({ employeeId, mine, onClose }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const [duties, setDuties] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const url = mine ? "/appraisals/my-job-description" : `/appraisals/employee/${employeeId}/job-description`;
    api
      .get(url)
      .then((d) => {
        setData(d);
        setDuties(d.job?.duties || "");
      })
      .catch((err) => setError(err.message));
  }, [employeeId, mine]);

  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && !editing && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editing, onClose]);

  const job = data?.job;
  const jd = job?.role?.job_description;

  const save = async () => {
    setSaving(true);
    setError("");
    try {
      const d = await api.put(`/appraisals/employee/${job.employee.id}/job-description`, { duties });
      setData(d);
      setDuties(d.job?.duties || "");
      setEditing(false);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={editing ? undefined : onClose}>
      <div className="modal modal-wide jd-modal" role="dialog" aria-modal="true" aria-labelledby="jd-title" onClick={(e) => e.stopPropagation()}>
        {!data && !error && <p className="subtitle">Loading…</p>}
        {error && <div className="error-banner">{error}</div>}
        {data && !job && <p className="subtitle">Your account is not linked to an employee record, so there is no job description to show.</p>}
        {job && (
          <div className="jd-print">
            <p className="jd-kicker">Job description</p>
            <h2 id="jd-title">{job.employee.position || job.role?.name || "No job title"}</h2>
            <p className="subtitle">
              {job.employee.name}
              {job.employee.department ? ` · ${job.employee.department}` : ""}
              {job.role ? ` · Role: ${job.role.name}` : ""}
            </p>

            {jd ? (
              <>
                {jd.summary && (
                  <section className="jd-section">
                    <h3>Job summary</h3>
                    <p>{jd.summary}</p>
                  </section>
                )}
                {jd.duties?.length > 0 && (
                  <section className="jd-section">
                    <h3>Duties & responsibilities</h3>
                    <ul>
                      {jd.duties.map((d, i) => (
                        <li key={i}>{d}</li>
                      ))}
                    </ul>
                  </section>
                )}
                {jd.qualifications?.length > 0 && (
                  <section className="jd-section">
                    <h3>Qualifications</h3>
                    <ul>
                      {jd.qualifications.map((d, i) => (
                        <li key={i}>{d}</li>
                      ))}
                    </ul>
                  </section>
                )}
              </>
            ) : (
              <p className="apr-warn">
                {job.role
                  ? `The ${job.role.name} role has no description yet.`
                  : `No role matches the job title "${job.employee.position || "none"}".`}
                {data.can_edit && (
                  <>
                    {" "}
                    Add one under <Link to="/appraisals/forms" onClick={onClose}>Performance Review → Forms by role</Link>
                    {job.role ? "." : ", or write this person's duties below."}
                  </>
                )}
              </p>
            )}

            {(job.duties || editing || data.can_edit) && (
              <section className="jd-section">
                <h3>Specific duties for {job.employee.name}</h3>
                {editing ? (
                  <>
                    <textarea
                      rows={7}
                      maxLength={3000}
                      value={duties}
                      onChange={(e) => setDuties(e.target.value)}
                      placeholder={"One duty per line, e.g.\nIn charge of the Plant 2 maintenance contract\nKeeps the tool room inventory"}
                      autoFocus
                    />
                    <p className="subtitle">Added on top of the role's description, for this person only.</p>
                  </>
                ) : job.duties ? (
                  <>
                    <ul>
                      {job.duties.split("\n").map((d) => d.replace(/^\s*[-•*]\s*/, "").trim()).filter(Boolean).map((d, i) => (
                        <li key={i}>{d}</li>
                      ))}
                    </ul>
                    {job.duties_updated_at && (
                      <p className="subtitle jd-updated">
                        Updated {fmtDate(job.duties_updated_at)}
                        {job.duties_updated_by_name ? ` by ${job.duties_updated_by_name}` : ""}
                      </p>
                    )}
                  </>
                ) : (
                  <p className="subtitle">None yet. Add duties that only this person has, if any.</p>
                )}
              </section>
            )}
          </div>
        )}

        <div className="modal-actions jd-actions">
          {editing ? (
            <>
              <button type="button" className="btn btn-secondary" disabled={saving} onClick={() => { setEditing(false); setDuties(job?.duties || ""); }}>
                Cancel
              </button>
              <button type="button" className="btn" disabled={saving} onClick={save}>
                {saving ? "Saving…" : "Save duties"}
              </button>
            </>
          ) : (
            <>
              {data?.can_edit && job && (
                <button type="button" className="btn btn-secondary" onClick={() => setEditing(true)}>
                  {job.duties ? "Edit specific duties" : "Add specific duties"}
                </button>
              )}
              {job && (
                <button type="button" className="btn btn-secondary" onClick={() => window.print()}>
                  🖨 Print
                </button>
              )}
              <button type="button" className="btn" onClick={onClose}>
                Close
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
