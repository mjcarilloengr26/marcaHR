import { useEffect, useState } from "react";
import { api } from "../api/client";
import CardHead from "./CardHead";

// Performance Review → Forms by role. One rating sheet per role: sections of
// criteria, each with a weight; the weights must add up to 100%. "Job title
// words" pick the form automatically for an employee whose position contains
// one of them (e.g. "electrician" for "Electrician II").
//
// An appraisal keeps a copy of its form, so editing here only affects
// appraisals started afterwards.

const blankForm = () => ({
  name: "",
  subtitle: "",
  job_titles: "",
  jd_summary: "",
  jd_duties: "",
  jd_qualifications: "",
  sections: [{ title: "", items: [{ text: "", weight: "" }] }],
});

function total(sections) {
  return Math.round(sections.flatMap((s) => s.items).reduce((sum, it) => sum + (Number(it.weight) || 0), 0) * 100) / 100;
}

export default function AppraisalForms() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(null); // { id?, form }
  const [open, setOpen] = useState(null);

  const load = () =>
    api
      .get("/appraisals/forms")
      .then(setData)
      .catch((err) => setError(err.message));

  useEffect(() => {
    load();
  }, []);

  const edit = (f, copy) =>
    setEditing({
      id: copy ? null : f.id,
      used: copy ? 0 : f.used,
      form: {
        name: copy ? `${f.name} (copy)` : f.name,
        subtitle: copy ? "" : f.subtitle || "",
        job_titles: copy ? "" : (f.job_titles || []).join(", "),
        jd_summary: f.job_description?.summary || "",
        jd_duties: (f.job_description?.duties || []).join("\n"),
        jd_qualifications: (f.job_description?.qualifications || []).join("\n"),
        sections: f.sections.map((s) => ({ title: s.title, items: s.items.map((it) => ({ text: it.text, weight: String(it.weight) })) })),
      },
    });

  const archive = async (f) => {
    setError("");
    try {
      await api.put(`/appraisals/forms/${f.id}`, { active: !f.active });
      load();
    } catch (err) {
      setError(err.message);
    }
  };

  const remove = async (f) => {
    if (
      !confirm(
        `Delete the form "${f.name}"?${f.used ? `\n\n${f.used} appraisal${f.used === 1 ? " was" : "s were"} started on it. They keep their own copy and are not affected.` : ""}\n\nThis cannot be undone. Archive it instead to keep it out of new appraisals.`
      )
    )
      return;
    setError("");
    try {
      await api.del(`/appraisals/forms/${f.id}`);
      load();
    } catch (err) {
      setError(err.message);
    }
  };

  if (!data) return error ? <div className="error-banner">{error}</div> : <div className="page-loading">Loading…</div>;

  return (
    <div>
      {error && <div className="error-banner">{error}</div>}
      <div className="card">
        <CardHead icon="clipboard" tone="teal" title="Forms by role" subtitle="Each role's rating sheet. Weights must add up to 100%.">
          <button className="btn btn-sm" onClick={() => setEditing({ id: null, used: 0, form: blankForm() })}>+ New form</button>
        </CardHead>
        <div className="apr-forms">
          {data.forms.map((f) => {
            const count = f.sections.reduce((n, s) => n + s.items.length, 0);
            const isOpen = open === f.id;
            return (
              <div key={f.id} className="apr-form-card" data-archived={f.active ? undefined : "1"}>
                <div className="apr-form-top">
                  <div>
                    <h3>
                      {f.name} {!f.active && <span className="badge badge-neutral">Archived</span>}
                    </h3>
                    <p className="subtitle">
                      {f.sections.length} sections · {count} criteria · weights {f.total_weight}%
                      {f.used ? ` · used by ${f.used}` : ""}
                    </p>
                    <p className="subtitle">
                      Picked for job titles with: {f.job_titles.length ? f.job_titles.map((t) => `“${t}”`).join(", ") : "— (choose it by hand)"}
                    </p>
                  </div>
                  <div className="apr-form-actions">
                    <button className="btn btn-sm btn-secondary" onClick={() => setOpen(isOpen ? null : f.id)} aria-expanded={isOpen}>
                      {isOpen ? "Hide" : "View"}
                    </button>
                    <button className="btn btn-sm btn-secondary" onClick={() => edit(f)}>Edit</button>
                    <button className="btn btn-sm btn-secondary" onClick={() => edit(f, true)}>Copy</button>
                    <button className="btn btn-sm btn-secondary" onClick={() => archive(f)}>{f.active ? "Archive" : "Restore"}</button>
                    <button className="btn btn-sm btn-danger" onClick={() => remove(f)}>Delete</button>
                  </div>
                </div>
                {isOpen && (
                  <div className="table-wrap">
                    <table className="apr-form-view">
                      <thead>
                        <tr>
                          <th>Ref ID</th>
                          <th>Performance criteria & competencies</th>
                          <th className="num">Weight</th>
                        </tr>
                      </thead>
                      <tbody>
                        {f.sections.map((s) => (
                          <SectionRows key={s.title} s={s} />
                        ))}
                        <tr className="apr-total-row">
                          <td colSpan={2}>Total weight</td>
                          <td className="num">{f.total_weight}%</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
      {editing && (
        <FormEditor
          editing={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            load();
          }}
        />
      )}
    </div>
  );
}

function SectionRows({ s }) {
  return (
    <>
      <tr className="apr-section-row">
        <td colSpan={3}>Section: {s.title}</td>
      </tr>
      {s.items.map((it) => (
        <tr key={it.ref}>
          <td>{it.ref}</td>
          <td>{it.text}</td>
          <td className="num">{it.weight}%</td>
        </tr>
      ))}
    </>
  );
}

function FormEditor({ editing, onClose, onSaved }) {
  const [form, setForm] = useState(editing.form);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const sum = total(form.sections);
  const ok = Math.abs(sum - 100) < 0.001;

  const setSection = (si, patch) => setForm((f) => ({ ...f, sections: f.sections.map((s, i) => (i === si ? { ...s, ...patch } : s)) }));
  const setItem = (si, ii, patch) =>
    setSection(si, { items: form.sections[si].items.map((it, i) => (i === ii ? { ...it, ...patch } : it)) });
  const move = (arr, i, d) => {
    const next = [...arr];
    const j = i + d;
    if (j < 0 || j >= next.length) return arr;
    [next[i], next[j]] = [next[j], next[i]];
    return next;
  };

  let ref = 0;

  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError("");
    const body = {
      name: form.name,
      subtitle: form.subtitle,
      job_titles: form.job_titles.split(",").map((t) => t.trim()).filter(Boolean),
      job_description: { summary: form.jd_summary, duties: form.jd_duties, qualifications: form.jd_qualifications },
      sections: form.sections.map((s) => ({ title: s.title, items: s.items.map((it) => ({ text: it.text, weight: Number(it.weight) })) })),
    };
    try {
      if (editing.id) await api.put(`/appraisals/forms/${editing.id}`, body);
      else await api.post("/appraisals/forms", body);
      onSaved();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form className="modal modal-wide apr-editor" onClick={(e) => e.stopPropagation()} onSubmit={save}>
        <h2>{editing.id ? `Edit form — ${editing.form.name}` : "New form"}</h2>
        {editing.used > 0 && (
          <p className="apr-warn">
            {editing.used} appraisal{editing.used === 1 ? " was" : "s were"} started on this form. They keep the version they started with; your changes apply to new ones.
          </p>
        )}
        {error && <div className="error-banner">{error}</div>}
        <div className="grid grid-2">
          <div className="form-row">
            <label>Role / form name</label>
            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} maxLength={80} required placeholder="e.g. Foreman" />
          </div>
          <div className="form-row">
            <label>Job title words (comma-separated)</label>
            <input value={form.job_titles} onChange={(e) => setForm({ ...form, job_titles: e.target.value })} placeholder="e.g. foreman, leadman" />
          </div>
        </div>
        <div className="form-row">
          <label>Subtitle</label>
          <input
            value={form.subtitle}
            onChange={(e) => setForm({ ...form, subtitle: e.target.value })}
            maxLength={160}
            placeholder={`Performance Evaluation Framework & Rating Sheet for ${form.name || "…"}`}
          />
        </div>

        <fieldset className="apr-ed-section jd-ed">
          <legend>Job description</legend>
          <p className="subtitle">Shown with “View Job Description” on the profile and Overview of everyone on this role.</p>
          <div className="form-row">
            <label>Job summary</label>
            <textarea rows={2} maxLength={800} value={form.jd_summary} onChange={(e) => setForm({ ...form, jd_summary: e.target.value })} placeholder="One or two sentences on what the role is for" />
          </div>
          <div className="grid grid-2">
            <div className="form-row">
              <label>Duties & responsibilities (one per line)</label>
              <textarea rows={7} value={form.jd_duties} onChange={(e) => setForm({ ...form, jd_duties: e.target.value })} />
            </div>
            <div className="form-row">
              <label>Qualifications (one per line)</label>
              <textarea rows={7} value={form.jd_qualifications} onChange={(e) => setForm({ ...form, jd_qualifications: e.target.value })} />
            </div>
          </div>
        </fieldset>

        {form.sections.map((s, si) => (
          <fieldset key={si} className="apr-ed-section">
            <legend>Section {si + 1}</legend>
            <div className="apr-ed-row">
              <input
                className="apr-ed-title"
                value={s.title}
                onChange={(e) => setSection(si, { title: e.target.value })}
                placeholder="Section title, e.g. Safety & Compliance"
                aria-label={`Section ${si + 1} title`}
                required
              />
              <button type="button" className="btn btn-sm btn-secondary" aria-label="Move section up" onClick={() => setForm((f) => ({ ...f, sections: move(f.sections, si, -1) }))}>↑</button>
              <button type="button" className="btn btn-sm btn-secondary" aria-label="Move section down" onClick={() => setForm((f) => ({ ...f, sections: move(f.sections, si, 1) }))}>↓</button>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                disabled={form.sections.length === 1}
                onClick={() => setForm((f) => ({ ...f, sections: f.sections.filter((_, i) => i !== si) }))}
              >
                Remove section
              </button>
            </div>
            {s.items.map((it, ii) => {
              ref += 1;
              const r = `C-${String(ref).padStart(2, "0")}`;
              return (
                <div key={ii} className="apr-ed-item">
                  <span className="apr-ed-ref">{r}</span>
                  <input
                    className="apr-ed-text"
                    value={it.text}
                    onChange={(e) => setItem(si, ii, { text: e.target.value })}
                    placeholder="Criterion"
                    aria-label={`${r} criterion`}
                    required
                  />
                  <span className="apr-ed-weight">
                    <input
                      type="number"
                      min="0.01"
                      max="100"
                      step="0.01"
                      inputMode="decimal"
                      value={it.weight}
                      onChange={(e) => setItem(si, ii, { weight: e.target.value })}
                      aria-label={`${r} weight in percent`}
                      required
                    />
                    %
                  </span>
                  <button type="button" className="btn btn-sm btn-secondary" aria-label="Move up" onClick={() => setSection(si, { items: move(s.items, ii, -1) })}>↑</button>
                  <button
                    type="button"
                    className="btn btn-sm btn-secondary"
                    aria-label="Remove criterion"
                    disabled={s.items.length === 1}
                    onClick={() => setSection(si, { items: s.items.filter((_, i) => i !== ii) })}
                  >
                    ✕
                  </button>
                </div>
              );
            })}
            <button type="button" className="btn btn-sm btn-secondary" onClick={() => setSection(si, { items: [...s.items, { text: "", weight: "" }] })}>
              + Criterion
            </button>
          </fieldset>
        ))}
        <button
          type="button"
          className="btn btn-sm btn-secondary"
          onClick={() => setForm((f) => ({ ...f, sections: [...f.sections, { title: "", items: [{ text: "", weight: "" }] }] }))}
        >
          + Section
        </button>

        <p className="apr-ed-total" data-ok={ok ? "1" : "0"} role="status">
          Total weight: <strong>{sum}%</strong> {ok ? "✓" : `— must be exactly 100% (${sum < 100 ? `${Math.round((100 - sum) * 100) / 100}% to add` : `${Math.round((sum - 100) * 100) / 100}% too much`})`}
        </p>
        <div className="modal-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn" disabled={saving || !ok}>{saving ? "Saving…" : "Save form"}</button>
        </div>
      </form>
    </div>
  );
}
