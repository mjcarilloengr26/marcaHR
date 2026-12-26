import { useState } from "react";
import { api } from "../api/client";
import CardHead from "./CardHead";

// Approvals page, under the list:
//   Away — who approves for me      anyone; HR and Admin can set it for anyone
//   Current stand-ins               HR and Admin: every one that is on or coming
//   Overdue reminders               Admin: the morning e-mail and when Admins hear
//
// A stand-in signs only the steps that wait on one named manager: the manager
// step of a payment request (petty cash too) and of a DTR. Everything else is
// already shared by a role, so the others in that role cover it.

const today = () => new Date().toLocaleDateString("en-CA");
const STATE = { active: { label: "On now", badge: "approved" }, upcoming: { label: "Coming", badge: "pending" } };

function DelegationTable({ rows, onEnd, showWho }) {
  if (!rows.length) return null;
  return (
    <div className="table-wrap">
      <table className="stack-on-phone">
        <thead><tr>{showWho && <th>Away</th>}<th>Approves instead</th><th>From</th><th>To</th><th>Note</th><th>Status</th><th aria-label="End" /></tr></thead>
        <tbody>
          {rows.map((d) => (
            <tr key={d.id}>
              {showWho && <td>{d.employee_name}</td>}
              <td data-label="Approves instead">{d.delegate_name}</td>
              <td data-label="From">{d.starts_on}</td>
              <td data-label="To">{d.ends_on}</td>
              <td data-label="Note">{d.note || "—"}</td>
              <td data-label="Status"><span className={`badge badge-${STATE[d.state]?.badge || "pending"}`}>{STATE[d.state]?.label || d.state}</span></td>
              <td>{onEnd && <button type="button" className="btn btn-secondary btn-sm" onClick={() => onEnd(d)}>End</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function ApprovalDelegation({ data, onChanged }) {
  const { me, people } = data;
  const [f, setF] = useState({ employee_id: "", delegate_employee_id: "", starts_on: today(), ends_on: today(), note: "" });
  const [s, setS] = useState({ ...data.settings });
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const forOther = me.manages && f.employee_id && Number(f.employee_id) !== Number(me.employee_id);

  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const body = { ...f };
      if (!forOther) delete body.employee_id;
      const out = await api.post("/approvals/delegations", body);
      setNotice(`${out.delegate_name} approves for ${out.employee_name} from ${out.starts_on} to ${out.ends_on}. They have been e-mailed.`);
      setF({ ...f, delegate_employee_id: "", note: "" });
      onChanged();
    } catch (ex) {
      setError(ex.message);
    }
    setBusy(false);
  };
  const end = async (d) => {
    setError("");
    try {
      await api.post(`/approvals/delegations/${d.id}/cancel`, {});
      setNotice(`Ended: ${d.delegate_name} no longer approves for ${d.employee_name}.`);
      onChanged();
    } catch (ex) {
      setError(ex.message);
    }
  };
  const saveSettings = async (e) => {
    e.preventDefault();
    setError("");
    try {
      const out = await api.put("/approvals/settings", s);
      setS(out);
      setNotice("Reminder settings saved.");
      onChanged();
    } catch (ex) {
      setError(ex.message);
    }
  };

  return (
    <>
      {notice && <p className="success-banner">{notice}</p>}
      {error && <div className="error-banner">{error}</div>}
      <div className="card">
        <CardHead icon="calendar" title="Away — who approves for me" subtitle="While you are away, the person you choose can approve, as you, the payment requests and DTRs that wait for you as manager. You keep your own right to approve too." />
        {me.employee_id || me.manages ? (
          <form onSubmit={save}>
            <div className="grid grid-2">
              {me.manages && (
                <div className="form-row">
                  <label>Who is away</label>
                  <select value={f.employee_id} onChange={set("employee_id")}>
                    {me.employee_id && <option value="">Me</option>}
                    {!me.employee_id && <option value="">Choose…</option>}
                    {people.filter((p) => Number(p.id) !== Number(me.employee_id)).map((p) => <option key={p.id} value={p.id}>{p.name}{p.position ? ` — ${p.position}` : ""}</option>)}
                  </select>
                </div>
              )}
              <div className="form-row">
                <label>Approves instead</label>
                <select value={f.delegate_employee_id} onChange={set("delegate_employee_id")} required>
                  <option value="">Choose…</option>
                  {people
                    .filter((p) => Number(p.id) !== Number(forOther ? f.employee_id : me.employee_id))
                    .map((p) => <option key={p.id} value={p.id}>{p.name}{p.position ? ` — ${p.position}` : ""}</option>)}
                </select>
              </div>
            </div>
            <div className="grid grid-2">
              <div className="form-row">
                <label>First day away</label>
                <input type="date" value={f.starts_on} min={data.today} onChange={set("starts_on")} required />
              </div>
              <div className="form-row">
                <label>Last day away</label>
                <input type="date" value={f.ends_on} min={f.starts_on || data.today} onChange={set("ends_on")} required />
              </div>
            </div>
            <div className="form-row">
              <label>Note</label>
              <input value={f.note} onChange={set("note")} placeholder="Leave, site visit, training…" />
            </div>
            <div className="modal-actions" style={{ justifyContent: "flex-start" }}>
              <button className="btn" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
            </div>
          </form>
        ) : (
          <p className="pay-hint">Your login is not linked to an employee record.</p>
        )}
        <DelegationTable rows={data.away} onEnd={end} />
        {data.covering.length > 0 && (
          <>
            <h3>You approve for</h3>
            <DelegationTable rows={data.covering} showWho />
          </>
        )}
      </div>

      {me.manages && data.all.length > 0 && (
        <div className="card">
          <CardHead icon="users" title="Current stand-ins" subtitle="Everyone away now or soon, and who approves for them." />
          <DelegationTable rows={data.all} onEnd={end} showWho />
        </div>
      )}

      {me.admin && (
        <div className="card">
          <CardHead icon="clock" title="Overdue reminders" subtitle="Each morning at 8:00, every approver gets one e-mail listing what has waited for them too long; Admins hear about anything waiting longer still." />
          <form onSubmit={saveSettings}>
            <label className="pay-switch">
              <input type="checkbox" checked={s.remind_enabled} onChange={(e) => setS({ ...s, remind_enabled: e.target.checked })} />
              <span><strong>Send the morning reminder</strong></span>
            </label>
            <div className="grid grid-2">
              <div className="form-row">
                <label>Remind the approver after (days)</label>
                <input type="number" min="1" max="60" value={s.remind_after_days} onChange={(e) => setS({ ...s, remind_after_days: Number(e.target.value) })} />
              </div>
              <div className="form-row">
                <label>Tell Admins after (days)</label>
                <input type="number" min="1" max="90" value={s.escalate_after_days} onChange={(e) => setS({ ...s, escalate_after_days: Number(e.target.value) })} />
              </div>
            </div>
            <div className="modal-actions" style={{ justifyContent: "flex-start" }}>
              <button className="btn">Save</button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}
