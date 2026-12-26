import { Fragment, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api/client";
import { useAppSettings } from "../context/AppSettingsContext";
import CardHead from "../components/CardHead";
import StatTile, { ExactFigures } from "../components/StatTile";

// Sales commission — Admin only. Who earned what in a period, from the cash
// customers paid and the project's profit margin, plus the rates that turn a
// margin into a commission.

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const PROBLEM = {
  no_project: "Invoice has no project, so there is no margin to rate it by",
  no_contract_value: "The project has no contract value, so its margin is unknown",
  no_fx_rate: "USD invoice without an exchange rate",
};

export function PeriodPicker({ period, setPeriod }) {
  const now = new Date();
  const years = [0, 1, 2, 3].map((k) => now.getFullYear() - k);
  return (
    <div className="form-inline pay-filters">
      <div className="form-row">
        <label>Year</label>
        <select value={period.year} onChange={(e) => setPeriod({ ...period, year: Number(e.target.value) })}>
          {years.map((y) => <option key={y} value={y}>{y}</option>)}
        </select>
      </div>
      <div className="form-row">
        <label>Period</label>
        <select value={period.kind} onChange={(e) => setPeriod({ ...period, kind: e.target.value })}>
          <option value="month">Month</option>
          <option value="quarter">Quarter</option>
          <option value="year">Whole year</option>
        </select>
      </div>
      {period.kind === "month" && (
        <div className="form-row">
          <label>Month</label>
          <select value={period.month} onChange={(e) => setPeriod({ ...period, month: Number(e.target.value) })}>
            {MONTHS.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
          </select>
        </div>
      )}
      {period.kind === "quarter" && (
        <div className="form-row">
          <label>Quarter</label>
          <select value={period.quarter} onChange={(e) => setPeriod({ ...period, quarter: Number(e.target.value) })}>
            {[1, 2, 3, 4].map((q) => <option key={q} value={q}>Q{q}</option>)}
          </select>
        </div>
      )}
    </div>
  );
}

export function periodQuery(period) {
  const q = new URLSearchParams({ year: String(period.year) });
  if (period.kind === "month") q.set("month", String(period.month));
  if (period.kind === "quarter") q.set("quarter", String(period.quarter));
  return q.toString();
}

export function usePeriod() {
  const now = new Date();
  return useState({ year: now.getFullYear(), kind: "month", month: now.getMonth() + 1, quarter: Math.floor(now.getMonth() / 3) + 1 });
}

const tierText = (t) => (t.to === null || t.to === "" ? `${t.from}% and up` : `${t.from}% – ${t.to}%`);

function Settings({ onSaved }) {
  const [s, setS] = useState(null);
  const [tiers, setTiers] = useState([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const load = () =>
    api.get("/commission/settings").then((x) => {
      setS(x);
      setTiers(x.tiers.map((t) => ({ from: String(t.from), to: t.to === null ? "" : String(t.to), rate: String(t.rate) })));
    }).catch((ex) => setError(ex.message));
  useEffect(() => {
    load();
  }, []);
  const setTier = (i, k, v) => setTiers((list) => list.map((t, j) => (j === i ? { ...t, [k]: v } : t)));
  const save = async () => {
    setError("");
    setNotice("");
    setBusy(true);
    try {
      await api.put("/commission/settings", { tiers: tiers.map((t) => ({ ...t, to: t.to === "" ? null : t.to })), exclude_vat: s.exclude_vat, count_withholding: s.count_withholding });
      await load();
      setNotice("Commission settings saved.");
      onSaved();
    } catch (ex) {
      setError(ex.message);
    } finally {
      setBusy(false);
    }
  };
  if (!s) return <div className="card">{error ? <div className="error-banner">{error}</div> : "Loading…"}</div>;
  return (
    <div className="card">
      <CardHead icon="settings" title="Commission rates" subtitle="The project's profit margin decides the rate; the rate is paid on what the customer has actually paid." />
      <div className="table-wrap">
        <table>
          <thead><tr><th>Profit margin from (%)</th><th>to (%)</th><th>Commission (%)</th><th aria-label="Remove" /></tr></thead>
          <tbody>
            {tiers.map((t, i) => (
              <tr key={i}>
                <td><input inputMode="decimal" value={t.from} onChange={(e) => setTier(i, "from", e.target.value)} style={{ width: 100 }} /></td>
                <td><input inputMode="decimal" value={t.to} onChange={(e) => setTier(i, "to", e.target.value)} placeholder="and up" style={{ width: 100 }} /></td>
                <td><input inputMode="decimal" value={t.rate} onChange={(e) => setTier(i, "rate", e.target.value)} style={{ width: 90 }} /></td>
                <td><button type="button" className="link-button" onClick={() => setTiers((l) => l.filter((_, j) => j !== i))}>Remove</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="pay-hint">
        Both ends count (10 to 29.99 includes 29.99). Leave "to" blank on the top tier. A margin below every tier earns no commission.
      </p>
      <label className="pay-switch">
        <input type="checkbox" checked={s.exclude_vat} onChange={(e) => setS({ ...s, exclude_vat: e.target.checked })} />
        <span>
          <strong>Pay commission on the amount without VAT</strong>
          <small>Collections are VAT-inclusive; with this on, the 12% VAT on each invoice is taken off before the rate is applied.</small>
        </span>
      </label>
      <label className="pay-switch">
        <input type="checkbox" checked={s.count_withholding} onChange={(e) => setS({ ...s, count_withholding: e.target.checked })} />
        <span>
          <strong>Count tax the customer withheld (2307) as collected</strong>
          <small>A customer who withholds tax has paid it to the BIR for us, so the invoice is settled. Off: only cash received counts.</small>
        </span>
      </label>
      {notice && <p className="success-banner">{notice}</p>}
      {error && <div className="error-banner">{error}</div>}
      <div className="modal-actions">
        <button type="button" className="btn btn-secondary" onClick={() => setTiers((l) => [...l, { from: "", to: "", rate: "" }])}>+ Add tier</button>
        <button type="button" className="btn" disabled={busy} onClick={save}>{busy ? "Saving…" : "Save"}</button>
      </div>
    </div>
  );
}

export default function Commission() {
  const { money } = useAppSettings();
  const [period, setPeriod] = usePeriod();
  const [data, setData] = useState(null);
  const [open, setOpen] = useState(null);
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);
  useEffect(() => {
    setData(null);
    setError("");
    api.get(`/commission/summary?${periodQuery(period)}`).then(setData).catch((ex) => setError(ex.message));
  }, [period, tick]);

  const pr = data?.problems;
  return (
    <div className="pay-page">
      <div className="page-header">
        <div>
          <h1>Sales commission</h1>
          <p className="subtitle">Earned on what customers paid in the period, at the rate set by each project's profit margin. Salespeople see only their own figure, under My Commission.</p>
        </div>
      </div>
      <div className="card">
        <CardHead icon="coins" title="Commission summary" subtitle={data ? `Payments received ${data.from} to ${data.to}` : ""} />
        <PeriodPicker period={period} setPeriod={setPeriod} />
        {error && <div className="error-banner">{error}</div>}
        {!data ? !error && <p>Loading…</p> : (
          <>
            <ExactFigures>
              <div className="grid grid-4 tiles pay-tiles pay-recon-tiles">
                <StatTile icon="coins" tone="green" value={money(data.totals.commission)} label="Commission earned" hint={`${data.people.filter((p) => p.salesperson_id).length} salespeople`} />
                <StatTile icon="wallet" tone="blue" value={money(data.totals.collected)} label="Collected" hint={`${data.totals.receipts} payment line${data.totals.receipts === 1 ? "" : "s"}`} />
                <StatTile icon="receipt" tone="amber" value={money(data.totals.base)} label={data.settings.exclude_vat ? "Collected without VAT" : "Commission base"} />
                <StatTile icon="percent" tone="blue" value={data.settings.tiers.map((t) => `${t.rate}%`).join(" · ")} label="Rates" hint={data.settings.tiers.map(tierText).join(" · ")} />
              </div>
            </ExactFigures>

            {pr && (pr.sop_unlinked.reports > 0 || pr.no_project || pr.no_contract_value || pr.no_salesperson || pr.no_fx_rate) && (
              <div className="pay-alert pay-alert-warn">
                <strong>Check before paying out:</strong>
                <ul style={{ margin: "6px 0 0 18px", padding: 0 }}>
                  {pr.sop_unlinked.reports > 0 && (
                    <li>
                      {money(pr.sop_unlinked.amount)} of SOP in {pr.sop_unlinked.reports} expense report{pr.sop_unlinked.reports === 1 ? "" : "s"} has no project, so it is not taken off any project's profit.{" "}
                      <Link to="/expenses">Open Expenses</Link> and pick each report's project.
                    </li>
                  )}
                  {pr.no_project > 0 && <li>{pr.no_project} payment{pr.no_project === 1 ? " is" : "s are"} on invoices with no project — no commission until the invoice is put on a project.</li>}
                  {pr.no_contract_value > 0 && <li>{pr.no_contract_value} payment{pr.no_contract_value === 1 ? " is" : "s are"} on projects with no contract value — enter it on the project to work out the margin.</li>}
                  {pr.no_salesperson > 0 && <li>{pr.no_salesperson} payment{pr.no_salesperson === 1 ? " has" : "s have"} no salesperson — set the owner on the order.</li>}
                  {pr.no_fx_rate > 0 && <li>{pr.no_fx_rate} USD payment{pr.no_fx_rate === 1 ? " has" : "s have"} no exchange rate on the invoice.</li>}
                </ul>
              </div>
            )}

            {data.people.length === 0 ? (
              <p className="pay-hint">No customer payments recorded in this period.</p>
            ) : (
              <div className="table-wrap">
                <table className="stack-on-phone">
                  <thead><tr><th>Salesperson</th><th className="num">Payments</th><th className="num">Collected</th><th className="num">Base</th><th className="num">Commission</th></tr></thead>
                  <tbody>
                    {data.people.map((p) => {
                      const key = p.salesperson_id || "none";
                      return (
                        <Fragment key={key}>
                          <tr className="pay-row" onClick={() => setOpen(open === key ? null : key)}>
                            <td>{open === key ? "▾" : "▸"} {p.name}{p.position ? <div className="pay-sub">{p.position}</div> : null}</td>
                            <td className="num" data-label="Payments">{p.receipts}</td>
                            <td className="num" data-label="Collected">{money(p.collected)}</td>
                            <td className="num" data-label="Base">{money(p.base)}</td>
                            <td className="num" data-label="Commission"><strong>{money(p.commission)}</strong></td>
                          </tr>
                          {open === key && (
                            <tr>
                              <td colSpan={5} style={{ padding: 0 }}>
                                <div className="table-wrap">
                                  <table className="stack-on-phone">
                                    <thead><tr><th>Paid on</th><th>Invoice</th><th>Project</th><th className="num">Margin</th><th className="num">Rate</th><th className="num">Base</th><th className="num">Commission</th></tr></thead>
                                    <tbody>
                                      {p.lines.map((l, i) => (
                                        <tr key={i}>
                                          <td data-label="Paid on">{l.received_on}{l.kind === "withholding" ? <div className="pay-sub">2307 tax withheld</div> : null}</td>
                                          <td data-label="Invoice">{l.invoice_number}<div className="pay-sub">{l.customer_name}{l.share < 1 ? ` · ${Math.round(l.share * 100)}% share` : ""}</div></td>
                                          <td data-label="Project">{l.project || "—"}{l.problem ? <div className="pay-sub pay-missing">{PROBLEM[l.problem]}</div> : null}</td>
                                          <td className="num" data-label="Margin">{l.margin_percent === null ? "—" : `${l.margin_percent}%`}</td>
                                          <td className="num" data-label="Rate">{l.rate === null ? "—" : `${l.rate}%`}</td>
                                          <td className="num" data-label="Base">{money(l.base)}</td>
                                          <td className="num" data-label="Commission">{money(l.commission)}</td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                    <tr className="pay-recon-total">
                      <td>Total</td>
                      <td className="num">{data.totals.receipts}</td>
                      <td className="num">{money(data.totals.collected)}</td>
                      <td className="num">{money(data.totals.base)}</td>
                      <td className="num">{money(data.totals.commission)}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            )}
            <p className="pay-hint">
              The margin is each project's margin today: contract value less purchase orders, expense reports (SOP included) and stock issued, as on the Projects page.
              It moves as costs come in, so figures for an open project can change. Payments are credited to the order's owner; an invoice without an order is shared among the project's order owners by order value.
            </p>
          </>
        )}
      </div>
      <Settings onSaved={() => setTick((n) => n + 1)} />
    </div>
  );
}
