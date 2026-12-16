import { useEffect, useState } from "react";
import { useParams, useNavigate, useLocation, Link } from "react-router-dom";
import { api } from "../api/client";
import { useAppSettings } from "../context/AppSettingsContext";
import { compressImageFile } from "../utils/image";
import DecimalInput from "../components/DecimalInput";
import CardHead from "../components/CardHead";
import { EmployeeRatingsCard } from "../components/Appraisal";
import { JobDescriptionButton } from "../components/JobDescription";
import AwardBadges from "../components/AwardBadges";

// Matches the register: only "active" means the company's property is still out.
const ASSET_STATUS_BADGE = { active: "active", returned: "approved", replaced: "draft" };

// "15 March 1990", read as a calendar date (no timezone shift).
const fmtBirthday = (d) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

export default function EmployeeDetail() {
  const { money } = useAppSettings();
  const { id } = useParams();
  const navigate = useNavigate();
  const routerLocation = useLocation();
  const [employee, setEmployee] = useState(null);
  const [departments, setDepartments] = useState([]);
  const [locations, setLocations] = useState([]);
  const [assets, setAssets] = useState([]);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(Boolean(routerLocation.state?.edit));
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);

  const load = () => {
    api.get(`/employees/${id}`).then((e) => {
      setEmployee(e);
      setForm(e);
    }).catch((err) => setError(err.message));
  };

  useEffect(() => {
    load();
    setEditing(Boolean(routerLocation.state?.edit));
    api.get("/departments").then(setDepartments).catch(() => setError("Could not load departments — department selection may be unavailable. Try reloading the page."));
    api.get("/locations").then(setLocations).catch(() => setError("Could not load locations — location selection may be unavailable. Try reloading the page."));
    // Company property this person holds. Read-only here: the register at
    // /assets is where it is issued and returned, so there is one place that
    // writes it and no second form to keep in step.
    api.get(`/assets?employee_id=${id}`).then(setAssets).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const handleChange = (field) => (e) => setForm({ ...form, [field]: e.target.value });

  const handlePhotoPick = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setError("");
    try {
      const dataUrl = await compressImageFile(file, 500, 0.8);
      setForm((f) => ({ ...f, photo: dataUrl }));
    } catch (err) {
      setError(err.message);
    }
  };

  const handleSave = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError("");
    try {
      const updated = await api.put(`/employees/${id}`, {
        ...form,
        department_id: form.department_id || null,
        location_id: form.location_id || null,
        base_salary: form.base_salary ? Number(form.base_salary) : 0,
        salary_basis: form.salary_basis || "monthly",
      });
      setEmployee(updated);
      setEditing(false);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!confirm(`Delete ${employee.first_name} ${employee.last_name}? This cannot be undone.`)) return;
    try {
      await api.del(`/employees/${id}`);
      navigate("/employees");
    } catch (err) {
      setError(err.message);
    }
  };

  if (error) return <div className="error-banner">{error}</div>;
  if (!employee) return <div className="page-loading">Loading…</div>;

  return (
    <div>
      <Link to="/employees" className="link-btn">
        ← Back to employees
      </Link>
      <div className="page-header" style={{ marginTop: 12 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          {employee.photo ? (
            <img
              src={employee.photo}
              alt={`${employee.first_name} ${employee.last_name}`}
              style={{ width: 56, height: 56, objectFit: "cover", borderRadius: "50%", border: "1px solid var(--border)" }}
            />
          ) : (
            <div
              style={{
                width: 56,
                height: 56,
                borderRadius: "50%",
                background: "var(--surface-muted, #eef0f4)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: "calc(20px * var(--font-scale))",
                color: "var(--text-muted)",
              }}
            >
              {employee.first_name?.[0]}
              {employee.last_name?.[0]}
            </div>
          )}
          <div>
            <h1>{employee.first_name} {employee.last_name}</h1>
            <p className="subtitle">{employee.position || "—"} · {employee.department_name || "No department"}</p>
            <AwardBadges employeeId={employee.id} />
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {!editing && <JobDescriptionButton employeeId={id} />}
          {!editing && (
            <button className="btn btn-secondary" onClick={() => setEditing(true)}>
              Edit
            </button>
          )}
          <button className="btn btn-danger" onClick={handleDelete}>
            Delete
          </button>
        </div>
      </div>

      {!editing ? (
        <div className="card">
          <div className="grid grid-2">
            <div><strong>Email</strong><div>{employee.email}</div></div>
            <div><strong>Phone</strong><div>{employee.phone || "—"}</div></div>
            <div><strong>Department</strong><div>{employee.department_name || "—"}</div></div>
            <div><strong>Location (GPS attendance)</strong><div>{employee.location_name || "—"}</div></div>
            <div><strong>Manager</strong><div>{employee.manager_name || "—"}</div></div>
            <div><strong>Hire date</strong><div>{employee.hire_date || "—"}</div></div>
            <div><strong>Birthday</strong><div>{employee.birth_date ? fmtBirthday(employee.birth_date) : "—"}</div></div>
            <div><strong>Status</strong><div><span className={`badge badge-${employee.status}`}>{employee.status}</span></div></div>
            <div>
              <strong>Base salary</strong>
              <div>
                {money(employee.base_salary)}{" "}
                <span className="subtitle" style={{ fontSize: "calc(12px * var(--font-scale))" }}>
                  {employee.salary_basis === "semi_monthly" ? "per cut-off, paid twice a month" : "per month, paid once a month"}
                </span>
              </div>
            </div>
            <div><strong>Address</strong><div>{employee.address || "—"}</div></div>
          </div>
        </div>
      ) : (
        <form className="card" onSubmit={handleSave}>
          <div className="form-row">
            <label>Profile photo (used as the reference for facial verification at clock-in)</label>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              {form.photo ? (
                <img
                  src={form.photo}
                  alt="Profile preview"
                  style={{ width: 56, height: 56, objectFit: "cover", borderRadius: "50%", border: "1px solid var(--border)" }}
                />
              ) : (
                <div
                  style={{
                    width: 56,
                    height: 56,
                    borderRadius: "50%",
                    background: "var(--surface-muted, #eef0f4)",
                  }}
                />
              )}
              <label className="btn btn-secondary btn-sm" style={{ cursor: "pointer" }}>
                {form.photo ? "Replace photo" : "Upload photo"}
                <input type="file" accept="image/*" onChange={handlePhotoPick} style={{ display: "none" }} />
              </label>
              {form.photo && (
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  // Sits beside Replace photo, and the two are a click apart.
                  // The photo on screen may be the one already on file rather
                  // than one just picked, in which case saving afterwards is
                  // what actually loses it.
                  onClick={() => {
                    if (!confirm("Remove this photo? It goes when the record is saved.")) return;
                    setForm((f) => ({ ...f, photo: "" }));
                  }}
                >
                  Remove
                </button>
              )}
            </div>
          </div>
          <div className="grid grid-2">
            <div className="form-row">
              <label>First name</label>
              <input value={form.first_name} onChange={handleChange("first_name")} required />
            </div>
            <div className="form-row">
              <label>Last name</label>
              <input value={form.last_name} onChange={handleChange("last_name")} required />
            </div>
            <div className="form-row">
              <label>Email</label>
              <input type="email" value={form.email} onChange={handleChange("email")} required />
            </div>
            <div className="form-row">
              <label>Phone</label>
              <input value={form.phone || ""} onChange={handleChange("phone")} />
            </div>
            <div className="form-row">
              <label>Position</label>
              <input value={form.position || ""} onChange={handleChange("position")} />
            </div>
            <div className="form-row">
              <label>Department</label>
              <select value={form.department_id || ""} onChange={handleChange("department_id")}>
                <option value="">—</option>
                {departments.map((d) => (
                  <option key={d.id} value={d.id}>{d.name}</option>
                ))}
              </select>
            </div>
            <div className="form-row">
              <label>Location (for GPS attendance)</label>
              <select value={form.location_id || ""} onChange={handleChange("location_id")}>
                <option value="">—</option>
                {locations.map((loc) => (
                  <option key={loc.id} value={loc.id}>{loc.name}</option>
                ))}
              </select>
            </div>
            <div className="form-row">
              <label>Status</label>
              <select value={form.status} onChange={handleChange("status")}>
                <option value="active">Active</option>
                <option value="inactive">Inactive</option>
                <option value="terminated">Terminated</option>
              </select>
            </div>
            <div className="form-row">
              <label>Hire date</label>
              <input type="date" value={form.hire_date || ""} onChange={handleChange("hire_date")} />
              <span className="subtitle" style={{ fontSize: "calc(12px * var(--font-scale))", display: "block" }}>
                Attendance and payroll are only meaningful from this date onwards.
              </span>
            </div>
            <div className="form-row">
              <label>Birthday</label>
              <input type="date" value={form.birth_date || ""} onChange={handleChange("birth_date")} />
              <span className="subtitle" style={{ fontSize: "calc(12px * var(--font-scale))", display: "block" }}>
                They get a greeting card on the day. Empty: they are asked at their next sign-in.
              </span>
            </div>
            <div className="form-row">
              <label>Base salary</label>
              <DecimalInput value={form.base_salary || ""} onChange={handleChange("base_salary")} />
            </div>
            <div className="form-row">
              <label>Pay schedule</label>
              <select value={form.salary_basis || "monthly"} onChange={handleChange("salary_basis")}>
                <option value="monthly">Monthly — paid once a month</option>
                <option value="semi_monthly">Bi-monthly — paid each cut-off</option>
              </select>
              <p className="subtitle" style={{ margin: "4px 0 0", fontSize: "calc(12px * var(--font-scale))" }}>
                Base salary is the amount for one of these periods. Changing this recalculates their unpaid draft payroll.
              </p>
            </div>
          </div>
          <div className="form-row">
            <label>Address</label>
            <input value={form.address || ""} onChange={handleChange("address")} />
          </div>
          <div className="modal-actions">
            <button type="button" className="btn btn-secondary" onClick={() => { setEditing(false); setForm(employee); }}>
              Cancel
            </button>
            <button type="submit" className="btn" disabled={saving}>
              {saving ? "Saving…" : "Save changes"}
            </button>
          </div>
        </form>
      )}

      {!editing && <EmployeeRatingsCard employeeId={id} />}

      {!editing && (
        <div className="card">
          <CardHead icon="box" tone="teal" title="Company assets" />
          {assets.length === 0 ? (
            <div className="empty-state">Nothing issued to this employee.</div>
          ) : (
            <div className="table-wrap"><table className="sticky-head">
              <thead>
                <tr>
                  <th>Asset</th>
                  <th>Brand</th>
                  <th>Model</th>
                  <th>Serial number</th>
                  <th>Asset tag</th>
                  <th>Issued</th>
                  <th>Returned</th>
                  <th>Status</th>
                  <th>Market value</th>
                </tr>
              </thead>
              <tbody>
                {assets.map((a) => (
                  <tr key={a.id}>
                    <td>{a.asset_type}</td>
                    <td>{a.brand || "—"}</td>
                    <td>{a.model || "—"}</td>
                    <td style={{ fontVariantNumeric: "tabular-nums" }}>{a.serial_number || "—"}</td>
                    <td>{a.asset_tag || "—"}</td>
                    <td style={{ whiteSpace: "nowrap" }}>{a.date_issued}</td>
                    <td style={{ whiteSpace: "nowrap" }}>{a.date_returned || "—"}</td>
                    <td>
                      <span className={`badge badge-${ASSET_STATUS_BADGE[a.status] || "neutral"}`}>{a.status}</span>
                    </td>
                    <td style={{ whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                      {a.market_value == null ? "—" : money(a.market_value)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          )}
          <div style={{ marginTop: 12 }}>
            <Link to="/assets" className="link-btn">Open the asset register →</Link>
          </div>
        </div>
      )}
    </div>
  );
}
