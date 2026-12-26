import { useEffect, useState } from "react";
import { api } from "../api/client";
import { useAppSettings } from "../context/AppSettingsContext";
import CardHead from "../components/CardHead";
import StatTile, { ExactFigures } from "../components/StatTile";
import { PeriodPicker, periodQuery, usePeriod } from "./Commission";

// A salesperson's own commission: what they have earned on payments their
// customers made. Only the actual figure — no rates, margins or other people.
export default function MyCommission() {
  const { money } = useAppSettings();
  const [period, setPeriod] = usePeriod();
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    setData(null);
    setError("");
    api.get(`/commission/mine?${periodQuery(period)}`).then(setData).catch((ex) => setError(ex.message));
  }, [period]);
  return (
    <div className="pay-page">
      <div className="page-header">
        <div>
          <h1>My commission</h1>
          <p className="subtitle">Earned when your customers pay. A part payment earns part of the commission.</p>
        </div>
      </div>
      <div className="card">
        <CardHead icon="coins" title="Commission earned" subtitle={data?.from ? `Payments received ${data.from} to ${data.to}` : ""} />
        <PeriodPicker period={period} setPeriod={setPeriod} />
        {error && <div className="error-banner">{error}</div>}
        {!data ? !error && <p>Loading…</p> : (
          <>
            <ExactFigures>
              <div className="grid grid-2 tiles pay-tiles pay-recon-tiles">
                <StatTile icon="coins" tone="green" value={money(data.total)} label="Commission" hint={`${data.lines.length} payment${data.lines.length === 1 ? "" : "s"}`} />
                <StatTile icon="wallet" tone="blue" value={money(data.collected)} label="Collected from your customers" />
              </div>
            </ExactFigures>
            {data.lines.length === 0 ? (
              <p className="pay-hint">No commission earned in this period yet.</p>
            ) : (
              <div className="table-wrap">
                <table className="stack-on-phone">
                  <thead><tr><th>Paid on</th><th>Customer</th><th>Invoice</th><th>Project</th><th className="num">Collected</th><th className="num">Commission</th></tr></thead>
                  <tbody>
                    {data.lines.map((l, i) => (
                      <tr key={i}>
                        <td data-label="Paid on">{l.received_on}</td>
                        <td data-label="Customer">{l.customer_name}</td>
                        <td data-label="Invoice">{l.invoice_number}{l.order_number ? <div className="pay-sub">{l.order_number}</div> : null}</td>
                        <td data-label="Project">{l.project || "—"}</td>
                        <td className="num" data-label="Collected">{money(l.collected)}</td>
                        <td className="num" data-label="Commission"><strong>{money(l.commission)}</strong></td>
                      </tr>
                    ))}
                    <tr className="pay-recon-total">
                      <td colSpan={4}>Total</td>
                      <td className="num">{money(data.collected)}</td>
                      <td className="num">{money(data.total)}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            )}
            <p className="pay-hint">Figures are worked out by Finance from recorded customer payments and may change until a project is closed. Ask Finance or an Admin about a payment you don't see here.</p>
          </>
        )}
      </div>
    </div>
  );
}
