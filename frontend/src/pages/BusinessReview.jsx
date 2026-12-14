import { useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import { useAppSettings } from "../context/AppSettingsContext";
import StatTile, { ExactFigures } from "../components/StatTile";
import CardHead from "../components/CardHead";

const MONTHS = ["", "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"];

// The review is written as markdown with a known, small set of constructs —
// headings, paragraphs, bullets and bold. Rendering that subset directly beats
// pulling in a markdown library for six tag types.
function Narrative({ text }) {
  const blocks = [];
  let list = null;

  const inline = (s, key) => {
    // **bold** is the only inline markup the prompt asks for.
    const parts = s.split(/(\*\*[^*]+\*\*)/g).filter(Boolean);
    return (
      <span key={key}>
        {parts.map((p, i) =>
          p.startsWith("**") && p.endsWith("**") ? <strong key={i}>{p.slice(2, -2)}</strong> : p
        )}
      </span>
    );
  };

  const flush = () => {
    if (list) {
      blocks.push(
        <ul key={`ul-${blocks.length}`} style={{ margin: "0 0 14px", paddingLeft: 20, lineHeight: 1.65 }}>
          {list.map((li, i) => (
            <li key={i} style={{ marginBottom: 6 }}>{inline(li, i)}</li>
          ))}
        </ul>
      );
      list = null;
    }
  };

  for (const raw of (text || "").split("\n")) {
    const line = raw.trimEnd();
    if (line.startsWith("## ")) {
      flush();
      blocks.push(
        <h3 key={`h-${blocks.length}`} style={{ fontSize: "calc(15px * var(--font-scale))", margin: "22px 0 8px" }}>
          {line.slice(3)}
        </h3>
      );
    } else if (line.startsWith("- ")) {
      list = list || [];
      list.push(line.slice(2));
    } else if (line.trim() === "") {
      flush();
    } else {
      flush();
      blocks.push(
        <p key={`p-${blocks.length}`} style={{ margin: "0 0 12px", lineHeight: 1.7 }}>
          {inline(line, 0)}
        </p>
      );
    }
  }
  flush();
  return <div>{blocks}</div>;
}

// A figure with its previous-period counterpart, so movement is visible without
// the reader doing arithmetic.
function Figure({ icon, tone, label, value, previous, money, suffix = "" }) {
  const fmt = (v) =>
    v === null || v === undefined ? "—" : money ? money(v) : `${Number(v).toLocaleString()}${suffix}`;
  const delta =
    typeof value === "number" && typeof previous === "number" && previous !== 0
      ? ((value - previous) / Math.abs(previous)) * 100
      : null;
  const up = delta !== null && delta >= 0;

  return (
    <StatTile icon={icon} tone={tone} value={fmt(value)} label={label}>
      <div className="subtitle" style={{ fontSize: "max(12px, calc(11px * var(--font-scale)))", margin: "2px 0 0" }}>
        was {fmt(previous)}
        {delta !== null && (
          <span style={{ color: up ? "var(--success)" : "var(--danger)", marginLeft: 6 }}>
            {up ? "▲" : "▼"} {Math.abs(delta).toFixed(0)}%
          </span>
        )}
      </div>
    </StatTile>
  );
}

export default function BusinessReview() {
  const { money } = useAppSettings();
  const now = new Date();

  const [periodType, setPeriodType] = useState("monthly");
  const [index, setIndex] = useState(now.getMonth() + 1);
  const [year, setYear] = useState(now.getFullYear());

  const [review, setReview] = useState(null);
  const [history, setHistory] = useState([]);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [emailing, setEmailing] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  // Only the answer for the period still selected is shown. Changing the
  // month quickly sends one request per choice, and whichever came back last
  // used to win — so the page could show September's figures under "October",
  // and the e-mail button would have named one month while sending another.
  const latest = useRef(0);
  const load = () => {
    const ticket = ++latest.current;
    setLoading(true);
    return api
      .get(`/business-review?period_type=${periodType}&year=${year}&index=${index}`)
      .then((r) => {
        if (ticket === latest.current) setReview(r);
      })
      .catch((err) => {
        if (ticket === latest.current) setError(err.message);
      })
      .finally(() => {
        if (ticket === latest.current) setLoading(false);
      });
  };

  const loadHistory = () =>
    api.get("/business-review/history").then(setHistory).catch(() => {});

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [periodType, year, index]);

  useEffect(() => {
    loadHistory();
  }, []);

  const changeType = (type) => {
    setPeriodType(type);
    if (type === "monthly") setIndex(now.getMonth() + 1);
    else if (type === "quarterly") setIndex(Math.floor(now.getMonth() / 3) + 1);
    else setIndex(0);
  };

  // Sends the review on screen, as stored, to the admins. For a month whose
  // scheduled e-mail never went — or simply to send it again.
  const emailThis = async () => {
    const label = review?.period?.label || "this review";
    if (!confirm(`E-mail the ${label} review to the admins now?`)) return;
    setEmailing(true);
    setError("");
    setNotice("");
    try {
      // The period of the review on screen, not of the dropdowns: if the two
      // ever disagree, what gets sent must be what the person is looking at.
      const p = review.period;
      const r = await api.post("/business-review/email", { period_type: p.type, year: p.year, index: p.index });
      setNotice(
        `${r.period} review sent to ${r.sent.join(", ")}` + (r.failed?.length ? ` — failed for ${r.failed.join(", ")}` : ".")
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setEmailing(false);
    }
  };

  const generate = async () => {
    setGenerating(true);
    setError("");
    setNotice("");
    try {
      const written = await api.post("/business-review/generate", {
        period_type: periodType,
        year,
        index,
      });
      setReview(written);
      loadHistory();
    } catch (err) {
      setError(err.message);
    } finally {
      setGenerating(false);
    }
  };

  // The printable report is a protected endpoint, so it cannot simply be
  // opened as a URL — a new tab carries no Authorization header. Fetch it with
  // the session's token and hand the markup to the new window instead.
  //
  // The window is opened first, synchronously, inside the click. Opening it
  // after the await would make it a popup rather than a user action, and every
  // browser blocks that.
  const openPrintable = async () => {
    const win = window.open("", "_blank");
    if (!win) {
      setError("Your browser blocked the report window. Allow pop-ups for this site and try again.");
      return;
    }
    win.document.write("<p style='font:14px system-ui;padding:24px;color:#6b7280'>Preparing the report…</p>");
    setPrinting(true);
    setError("");
    try {
      const html = await api.get(
        `/business-review/print?period_type=${periodType}&year=${year}&index=${index}`
      );
      win.document.open();
      win.document.write(html);
      win.document.close();
    } catch (err) {
      win.close();
      setError(err.message);
    } finally {
      setPrinting(false);
    }
  };

  const openFromHistory = (h) => {
    setPeriodType(h.period_type);
    setYear(h.period_year);
    setIndex(h.period_index);
  };

  const f = review?.factSheet;
  const cur = f?.current;
  const prev = f?.previous;
  const thin = f && f.dataVolume.eventsThisPeriod < 15;

  return (
    <ExactFigures>
    <div>
      <div className="page-header">
        <div>
          <h1>Business Review</h1>
          <p className="subtitle">
            The company's own figures for a period, and what they say
          </p>
        </div>
        <div className="col-actions">
          <button className="btn btn-secondary" onClick={openPrintable} disabled={loading || printing}>
            {printing ? "Preparing…" : "Print report"}
          </button>
          {review?.id && (
            <button className="btn btn-secondary" onClick={emailThis} disabled={emailing || generating || loading}>
              {emailing ? "Sending…" : "E-mail this review"}
            </button>
          )}
          <button className="btn" onClick={generate} disabled={generating || loading}>
            {generating ? "Writing… (about a minute)" : review?.narrative ? "Regenerate" : "Generate review"}
          </button>
        </div>
      </div>

      {error && <div className="error-banner">{error}</div>}
      {notice && <div className="success-banner">{notice}</div>}

      <div className="card">
        <div className="form-inline">
          <div className="form-row">
            <label>Period</label>
            <select value={periodType} onChange={(e) => changeType(e.target.value)}>
              <option value="monthly">Monthly</option>
              <option value="quarterly">Quarterly</option>
              <option value="yearly">Yearly</option>
            </select>
          </div>
          {periodType === "monthly" && (
            <div className="form-row">
              <label>Month</label>
              <select value={index} onChange={(e) => setIndex(Number(e.target.value))}>
                {MONTHS.slice(1).map((m, i) => (
                  <option key={m} value={i + 1}>{m}</option>
                ))}
              </select>
            </div>
          )}
          {periodType === "quarterly" && (
            <div className="form-row">
              <label>Quarter</label>
              <select value={index} onChange={(e) => setIndex(Number(e.target.value))}>
                {[1, 2, 3, 4].map((q) => (
                  <option key={q} value={q}>Q{q}</option>
                ))}
              </select>
            </div>
          )}
          <div className="form-row">
            <label>Year</label>
            <input type="number" value={year} onChange={(e) => setYear(Number(e.target.value))} />
          </div>
        </div>
      </div>

      {loading && <div className="empty-state">Loading the figures…</div>}

      {!loading && f && (
        <>
          <div className="card">
            <CardHead
              icon="chart"
              tone="blue"
              title={f.period.label}
              subtitle={
                <>
                  {f.period.start} to {f.period.end} · compared with {f.comparedWith.label} ·{" "}
                  {f.dataVolume.eventsThisPeriod} events recorded
                </>
              }
            />

            {thin && (
              <div
                style={{
                  margin: "12px 0 4px",
                  padding: "10px 14px",
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                  background: "var(--badge-pending-bg)",
                  color: "var(--warning)",
                  fontSize: "calc(13px * var(--font-scale))",
                }}
              >
                Only {f.dataVolume.eventsThisPeriod} events were recorded in this period. Treat anything
                below as a description of what happened, not as a trend.
              </div>
            )}

            <div className="grid grid-4 tiles" style={{ marginTop: 14 }}>
              <Figure icon="banknote" tone="green" label="Revenue" value={cur.profitAndLoss.totals.totalRevenue}
                previous={prev.profitAndLoss.totals.totalRevenue} money={money} />
              <Figure icon="receipt" tone="rose" label="Costs" value={cur.profitAndLoss.totals.totalCosts}
                previous={prev.profitAndLoss.totals.totalCosts} money={money} />
              <Figure icon="trend" tone="violet" label="Net profit" value={cur.profitAndLoss.totals.netProfit}
                previous={prev.profitAndLoss.totals.netProfit} money={money} />
              <Figure icon="coins" tone="green" label="Collected" value={cur.revenue.collectedValue}
                previous={prev.revenue.collectedValue} money={money} />
            </div>

            <div className="grid grid-4 tiles" style={{ marginTop: 12 }}>
              <Figure icon="handshake" tone="green" label="Opportunities won" value={cur.sales.won} previous={prev.sales.won} />
              <Figure icon="target" tone="green" label="Won value" value={cur.sales.wonValue} previous={prev.sales.wonValue} money={money} />
              <Figure icon="file" tone="teal" label="Invoiced" value={cur.revenue.invoicedValue}
                previous={prev.revenue.invoicedValue} money={money} />
              <Figure icon="cart" tone="teal" label="Purchase orders" value={cur.procurement.purchaseValue}
                previous={prev.procurement.purchaseValue} money={money} />
            </div>

            <h3 style={{ fontSize: "calc(14px * var(--font-scale))", margin: "20px 0 8px" }}>Where things stand today</h3>
            <div className="table-scroll">
              <table className="sticky-head">
                <tbody>
                  <tr><td>Open pipeline</td><td>{cur.sales.openPipelineCount} worth {money(cur.sales.openPipelineValue)}</td></tr>
                  <tr><td>Stalled {f.standing.staleThresholdDays}+ days</td><td>{f.standing.stalledOpportunities.count} worth {money(f.standing.stalledOpportunities.value)}</td></tr>
                  <tr><td>Receivables outstanding</td><td>{money(f.standing.receivables.outstanding)} ({money(f.standing.receivables.overdue)} overdue)</td></tr>
                  <tr><td>Stock on hand</td><td>{money(f.standing.inventory.stockValue)} · {f.standing.inventory.atReorderLevel} of {f.standing.inventory.items} at reorder level</td></tr>
                  <tr><td>Assets still issued</td><td>{f.standing.assetsStillIssued.count} worth {money(f.standing.assetsStillIssued.value)}</td></tr>
                  <tr><td>Pending asset requests</td><td>{f.standing.pendingAssetRequests}</td></tr>
                  <tr><td>Active headcount</td><td>{f.standing.activeHeadcount}</td></tr>
                </tbody>
              </table>
            </div>
          </div>

          <div className="card">
            <CardHead icon="file" tone="violet" title="The review" />
            {review.narrative ? (
              <>
                <Narrative text={review.narrative} />
                <p className="subtitle" style={{ fontSize: "calc(12px * var(--font-scale))", marginTop: 18 }}>
                  Written {review.generatedAt} by {review.model}
                  {review.usage.inputTokens
                    ? ` · ${review.usage.inputTokens} in / ${review.usage.outputTokens} out`
                    : ""}
                  {review.generatedByName ? ` · requested by ${review.generatedByName}` : " · scheduled"}
                  . Every figure it cites comes from the numbers above.
                </p>
              </>
            ) : review.narrativeError ? (
              <div className="error-banner" style={{ marginBottom: 0 }}>{review.narrativeError}</div>
            ) : (
              <div className="empty-state">
                No review written for {f.period.label} yet. The figures above are live — press
                Generate review to have them read and commented on.
              </div>
            )}
          </div>
        </>
      )}

      {history.length > 0 && (
        <div className="card">
          <CardHead icon="history" tone="violet" title="Previously written" />
          <div className="table-scroll">
            <table className="sticky-head">
              <thead>
                <tr>
                  <th>Period</th>
                  <th>Written</th>
                  <th>By</th>
                  <th>Status</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {history.map((h) => (
                  <tr key={h.id}>
                    <td>{h.period_label}</td>
                    <td style={{ whiteSpace: "nowrap" }}>{(h.created_at || "").slice(0, 16)}</td>
                    <td>{h.generated_by_name || "Scheduled"}</td>
                    <td>
                      {h.has_narrative ? (
                        <span className="badge badge-approved">written</span>
                      ) : (
                        <span className="badge badge-rejected" title={h.narrative_error || ""}>figures only</span>
                      )}
                    </td>
                    <td>
                      <button className="link-btn" onClick={() => openFromHistory(h)}>Open →</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
    </ExactFigures>
  );
}
