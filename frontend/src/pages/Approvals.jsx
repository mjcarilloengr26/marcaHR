import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api/client";
import { useAppSettings } from "../context/AppSettingsContext";
import CardHead from "../components/CardHead";
import ApprovalDelegation from "../components/ApprovalDelegation";

// Approvals → Waiting for me: everything across the app this person can
// approve right now, by their own role (Admin, HR, Finance, manager, or
// standing in for a manager). Each row opens the item where it is approved.

export default function Approvals() {
  const { money } = useAppSettings();
  const [data, setData] = useState(null);
  const [type, setType] = useState("");
  const [error, setError] = useState("");
  const load = () => api.get("/approvals").then(setData).catch((ex) => setError(ex.message));
  useEffect(() => {
    load();
  }, []);
  if (error) return <div className="card"><div className="error-banner">{error}</div></div>;
  if (!data) return <div className="card">Loading…</div>;
  const types = [...new Map(data.items.map((x) => [x.type, x.type_label])).entries()];
  const list = data.items.filter((x) => !type || x.type === type);
  const late = data.settings.remind_after_days;
  return (
    <div className="pay-page">
      <div className="page-header">
        <div>
          <h1>Approvals</h1>
          <p className="subtitle">Everything waiting for your approval, oldest first. Open an item to approve or return it. Below: who approves for you while you are away.</p>
        </div>
      </div>
      {data.covering?.some((d) => d.state === "active") && (
        <div className="pay-alert pay-alert-info">
          You are approving for {data.covering.filter((d) => d.state === "active").map((d) => `${d.employee_name} (until ${d.ends_on})`).join(", ")} — their payment requests and DTRs are on this list.
        </div>
      )}
      <div className="card">
        <CardHead
          icon="inbox"
          title={`Waiting for me (${data.items.length})`}
          subtitle={data.overdue ? `${data.overdue} waiting ${late} days or more` : "Nothing is overdue."}
        />
        {types.length > 1 && (
          <div className="form-inline pay-filters">
            <div className="form-row">
              <label>Show</label>
              <select value={type} onChange={(e) => setType(e.target.value)}>
                <option value="">Everything ({data.items.length})</option>
                {types.map(([k, label]) => <option key={k} value={k}>{label} ({data.items.filter((x) => x.type === k).length})</option>)}
              </select>
            </div>
          </div>
        )}
        {list.length === 0 ? (
          <p className="pay-hint">Nothing is waiting for you.</p>
        ) : (
          <div className="table-wrap">
            <table className="stack-on-phone">
              <thead><tr><th>What</th><th>For</th><th>From</th><th className="num">Amount</th><th>Your step</th><th>Waiting</th><th aria-label="Open" /></tr></thead>
              <tbody>
                {list.map((x) => (
                  <tr key={x.key}>
                    <td>
                      <span className="badge badge-pending" style={{ whiteSpace: "nowrap" }}>{x.type_label}</span>
                      {x.ref ? <div className="pay-sub">{x.ref}</div> : null}
                    </td>
                    <td data-label="For">{x.title}</td>
                    <td data-label="From">{x.who || "—"}</td>
                    <td className="num" data-label="Amount">{x.amount != null ? money(x.amount) : "—"}</td>
                    <td data-label="Your step">{x.step || "—"}</td>
                    <td data-label="Waiting">
                      {x.days >= late ? <strong className="pay-missing">{x.days} days</strong> : x.days === 0 ? "today" : `${x.days} day${x.days === 1 ? "" : "s"}`}
                    </td>
                    <td><Link className="btn btn-secondary btn-sm" to={x.link}>Open</Link></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <ApprovalDelegation data={data} onChanged={load} />
    </div>
  );
}
