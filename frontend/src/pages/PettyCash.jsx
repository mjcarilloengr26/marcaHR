import { useEffect, useState } from "react";
import { api, downloadFile } from "../api/client";
import { useAppSettings } from "../context/AppSettingsContext";
import CardHead from "../components/CardHead";
import StatTile, { ExactFigures } from "../components/StatTile";
import DecimalInput from "../components/DecimalInput";
import { compressImageFile, readFileAsDataUrl } from "../utils/image";

// Payments → Petty cash: a fixed float kept by a custodian.
//
//   The custodian records each voucher (what was paid, receipt attached),
//   then asks for a replenishment: the open vouchers become one payment
//   request that goes through the usual approval route. Once it is paid the
//   float is whole again. Finance/Admin set funds up, top them up, take cash
//   back and close them; anyone running the fund records cash counts.

const MAX_FILE = 3 * 1024 * 1024;
const today = () => new Date().toLocaleDateString("en-CA");
const isSop = (c) => String(c || "").trim().toLowerCase() === "sop";

const STATE = {
  open: { label: "Not replenished", badge: "pending" },
  in_replenishment: { label: "On replenishment", badge: "active" },
  replenished: { label: "Replenished", badge: "approved" },
  voided: { label: "Void", badge: "cancelled" },
};
const KIND = { fund: "Opening float", top_up: "Top-up", replenish: "Replenishment", return: "Cash handed back" };
const REQ = { pending: "awaiting approval", approved: "ready to pay", issued: "check issued", paid: "paid", rejected: "returned", cancelled: "cancelled" };

async function readReceipt(file) {
  if (/^image\//.test(file.type)) return { name: file.name.replace(/\.\w+$/, "") + ".jpg", data: await compressImageFile(file, 1800, 0.8) };
  if (file.type === "application/pdf") return { name: file.name, data: await readFileAsDataUrl(file, MAX_FILE) };
  throw new Error("Attach a photo or a PDF of the receipt");
}

function Modal({ title, onClose, children, wide }) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className={`modal${wide ? " modal-wide" : ""}`} onClick={(e) => e.stopPropagation()}>
        <h2 style={{ marginTop: 0 }}>{title}</h2>
        {children}
      </div>
    </div>
  );
}

// ---- Fund set-up ------------------------------------------------------------

function FundForm({ editing, employees, onClose, onSaved }) {
  const [costCenters, setCostCenters] = useState([]);
  const [f, setF] = useState(
    editing
      ? { name: editing.name, custodian_employee_id: String(editing.custodian_employee_id), cost_center: editing.cost_center || "", low_alert_percent: String(editing.low_alert_percent), notes: editing.notes || "" }
      : { name: "", custodian_employee_id: "", amount: "", cost_center: "", low_alert_percent: "25", notes: "" }
  );
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.get("/cost-centers/options").then(setCostCenters).catch(() => {});
  }, []);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const out = editing ? await api.put(`/payments/petty-cash/funds/${editing.id}`, f) : await api.post("/payments/petty-cash/funds", f);
      onSaved(out);
    } catch (ex) {
      setError(ex.message);
      setBusy(false);
    }
  };
  return (
    <Modal title={editing ? "Edit petty cash fund" : "New petty cash fund"} onClose={onClose}>
      <form onSubmit={save}>
        <div className="form-row">
          <label>Name</label>
          <input value={f.name} onChange={set("name")} placeholder="e.g. Head office petty cash" required />
        </div>
        <div className="form-row">
          <label>Custodian — who keeps the cash</label>
          <select value={f.custodian_employee_id} onChange={set("custodian_employee_id")} required>
            <option value="">Choose…</option>
            {employees.map((x) => <option key={x.id} value={x.id}>{x.name}{x.position ? ` — ${x.position}` : ""}</option>)}
          </select>
        </div>
        {!editing && (
          <div className="form-row">
            <label>Float — how much the fund holds</label>
            <DecimalInput value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} placeholder="0.00" required />
            <p className="pay-hint">Saving files a payment request for this amount to the custodian. The fund opens once it is approved and paid.</p>
          </div>
        )}
        <div className="grid grid-2">
          <div className="form-row">
            <label>Cost center</label>
            <select value={f.cost_center} onChange={set("cost_center")}>
              <option value="">None</option>
              {costCenters.map((c) => <option key={c.id} value={c.name}>{c.name}</option>)}
            </select>
          </div>
          <div className="form-row">
            <label>Low-cash alert (% of float)</label>
            <input value={f.low_alert_percent} onChange={set("low_alert_percent")} inputMode="decimal" />
          </div>
        </div>
        <div className="form-row">
          <label>Notes</label>
          <input value={f.notes} onChange={set("notes")} placeholder="Where the cash box is kept, limits per voucher…" />
        </div>
        {error && <div className="error-banner">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn" disabled={busy}>{busy ? "Saving…" : editing ? "Save" : "Set up and request the float"}</button>
        </div>
      </form>
    </Modal>
  );
}

// ---- Voucher --------------------------------------------------------------

function VoucherForm({ fund, categories, editing, onClose, onSaved }) {
  const { money } = useAppSettings();
  const [projects, setProjects] = useState([]);
  const [costCenters, setCostCenters] = useState([]);
  const [v, setV] = useState(
    editing
      ? {
          voucher_date: editing.voucher_date, payee: editing.payee, category: editing.category, amount: String(editing.amount), description: editing.description || "",
          project_id: editing.project_id ? String(editing.project_id) : "", cost_center: editing.cost_center || "", receipt_ref: editing.receipt_ref || "",
          no_receipt: !editing.has_file, no_receipt_reason: editing.no_receipt_reason || "",
        }
      : { voucher_date: today(), payee: "", category: "", amount: "", description: "", project_id: "", cost_center: fund.cost_center || "", receipt_ref: "", no_receipt: false, no_receipt_reason: "" }
  );
  const [file, setFile] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.get("/projects/options").then(setProjects).catch(() => {});
    api.get("/cost-centers/options").then(setCostCenters).catch(() => {});
  }, []);
  const set = (k) => (e) => setV({ ...v, [k]: e.target.value });
  const sop = isSop(v.category);
  const pick = async (e) => {
    const x = e.target.files?.[0];
    if (!x) return;
    try {
      setFile(await readReceipt(x));
      setError("");
    } catch (ex) {
      setError(ex.message);
    }
  };
  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const body = { ...v, no_receipt_reason: v.no_receipt ? v.no_receipt_reason : "", file: v.no_receipt ? null : file };
      delete body.no_receipt;
      const out = editing ? await api.put(`/payments/petty-cash/vouchers/${editing.id}`, body) : await api.post(`/payments/petty-cash/funds/${fund.id}/vouchers`, body);
      onSaved(out);
    } catch (ex) {
      setError(ex.message);
      setBusy(false);
    }
  };
  return (
    <Modal title={editing ? `Edit ${editing.voucher_no}` : "New petty cash voucher"} onClose={onClose}>
      <p className="pay-hint">{fund.name} · {money(fund.cash_on_hand)} on hand</p>
      <form onSubmit={save}>
        <div className="grid grid-2">
          <div className="form-row">
            <label>Date paid</label>
            <input type="date" value={v.voucher_date} max={today()} onChange={set("voucher_date")} required />
          </div>
          <div className="form-row">
            <label>Amount</label>
            <DecimalInput value={v.amount} onChange={(e) => setV({ ...v, amount: e.target.value })} placeholder="0.00" required />
          </div>
        </div>
        <div className="form-row">
          <label>Paid to</label>
          <input value={v.payee} onChange={set("payee")} placeholder="Store, driver, supplier…" required />
        </div>
        <div className="grid grid-2">
          <div className="form-row">
            <label>What for</label>
            <select value={v.category} onChange={set("category")} required>
              <option value="">Choose…</option>
              {categories.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
          <div className="form-row">
            <label>{sop ? "Project (required for SOP)" : "Project"}</label>
            <select value={v.project_id} onChange={set("project_id")} required={sop}>
              <option value="">{sop ? "Pick the project…" : "None"}</option>
              {projects.map((p) => <option key={p.id} value={p.id}>{p.code} — {p.name}</option>)}
            </select>
          </div>
        </div>
        {sop && <p className="pay-hint">SOP is charged to its job, so it counts against that project's profit (and the sales commission on it).</p>}
        <div className="form-row">
          <label>Details</label>
          <input value={v.description} onChange={set("description")} placeholder="Optional" />
        </div>
        <div className="grid grid-2">
          <div className="form-row">
            <label>Cost center</label>
            <select value={v.cost_center} onChange={set("cost_center")}>
              <option value="">None</option>
              {costCenters.map((c) => <option key={c.id} value={c.name}>{c.name}</option>)}
            </select>
          </div>
          <div className="form-row">
            <label>Receipt / OR no.</label>
            <input value={v.receipt_ref} onChange={set("receipt_ref")} placeholder="As printed" disabled={v.no_receipt} />
          </div>
        </div>
        <label className="pay-switch">
          <input type="checkbox" checked={v.no_receipt} onChange={(e) => setV({ ...v, no_receipt: e.target.checked })} />
          <span>No receipt</span>
        </label>
        {v.no_receipt ? (
          <div className="form-row">
            <label>Why there is no receipt</label>
            <input value={v.no_receipt_reason} onChange={set("no_receipt_reason")} placeholder="e.g. tricycle fare" required />
          </div>
        ) : (
          <div className="form-row">
            <label>Receipt (photo or PDF){editing?.has_file ? " — leave empty to keep the one attached" : ""}</label>
            <input type="file" accept="image/*,application/pdf" onChange={pick} required={!editing?.has_file && !file} />
            {file && <p className="pay-hint">Attached: {file.name}</p>}
          </div>
        )}
        {error && <div className="error-banner">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn" disabled={busy}>{busy ? "Saving…" : editing ? "Save" : "Record voucher"}</button>
        </div>
      </form>
    </Modal>
  );
}

// One form for the small actions: top up, hand back, close, count, void.
function ActionForm({ action, fund, banks, onClose, onDone }) {
  const { money } = useAppSettings();
  const [f, setF] = useState({ amount: "", bank_account_id: "", note: "", date: today(), counted_amount: "", reason: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const spec = {
    top_up: { title: "Top up the fund", button: "Request the top-up", path: `/payments/petty-cash/funds/${fund.id}/top-up`, body: { amount: f.amount } },
    return: { title: "Cash handed back", button: "Record", path: `/payments/petty-cash/funds/${fund.id}/return`, body: { amount: f.amount, bank_account_id: f.bank_account_id, note: f.note, date: f.date } },
    close: { title: `Close ${fund.name}`, button: "Close the fund", path: `/payments/petty-cash/funds/${fund.id}/close`, body: { bank_account_id: f.bank_account_id, note: f.note, date: f.date } },
    count: { title: "Cash count", button: "Record the count", path: `/payments/petty-cash/funds/${fund.id}/counts`, body: { counted_amount: f.counted_amount, note: f.note, counted_on: f.date } },
    void: { title: `Void ${action.voucher?.voucher_no}`, button: "Void", path: `/payments/petty-cash/vouchers/${action.voucher?.id}/void`, body: { reason: f.reason } },
    replenish: { title: "Request replenishment", button: "Send for approval", path: `/payments/petty-cash/funds/${fund.id}/replenish`, body: {} },
  }[action.kind];
  const variance = f.counted_amount !== "" ? Math.round((Number(f.counted_amount) - fund.cash_on_hand) * 100) / 100 : null;
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      onDone(await api.post(spec.path, spec.body), action.kind);
    } catch (ex) {
      setError(ex.message);
      setBusy(false);
    }
  };
  const bankPick = (
    <div className="form-row">
      <label>Deposited to (optional)</label>
      <select value={f.bank_account_id} onChange={set("bank_account_id")}>
        <option value="">Not deposited — kept as cash</option>
        {banks.map((b) => <option key={b.id} value={b.id}>{b.bank_name} — {b.account_name}</option>)}
      </select>
      <p className="pay-hint">With a bank account, the deposit goes on its ledger and balance.</p>
    </div>
  );
  return (
    <Modal title={spec.title} onClose={onClose}>
      <form onSubmit={submit}>
        {action.kind === "replenish" && (
          <p>
            {fund.open.count} voucher{fund.open.count === 1 ? "" : "s"} for <strong>{money(fund.open.amount)}</strong> go to the approval route as one payment request to {fund.custodian_name}. They are locked until it is paid or cancelled.
          </p>
        )}
        {action.kind === "top_up" && (
          <div className="form-row">
            <label>Raise the float by</label>
            <DecimalInput value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} placeholder="0.00" required />
            <p className="pay-hint">Files a payment request to the custodian; the float rises when it is paid. Now {money(fund.float)}.</p>
          </div>
        )}
        {action.kind === "return" && (
          <>
            <div className="form-row">
              <label>Amount handed back</label>
              <DecimalInput value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} placeholder="0.00" required />
              <p className="pay-hint">Lowers the float. {money(fund.cash_on_hand)} on hand.</p>
            </div>
            {bankPick}
          </>
        )}
        {action.kind === "close" && (
          <>
            <p>The {money(fund.cash_on_hand)} still on hand is recorded as handed back, and the fund takes no more vouchers.</p>
            {fund.cash_on_hand > 0 && bankPick}
          </>
        )}
        {action.kind === "count" && (
          <>
            <div className="grid grid-2">
              <div className="form-row">
                <label>Cash counted</label>
                <DecimalInput value={f.counted_amount} onChange={(e) => setF({ ...f, counted_amount: e.target.value })} placeholder="0.00" required />
              </div>
              <div className="form-row">
                <label>Counted on</label>
                <input type="date" value={f.date} max={today()} onChange={set("date")} />
              </div>
            </div>
            <p className="pay-hint">
              The books say {money(fund.cash_on_hand)} should be on hand.
              {variance !== null && (variance === 0 ? " The count matches." : <strong className="pay-missing"> {variance > 0 ? "Over" : "Short"} by {money(Math.abs(variance))} — say why below.</strong>)}
            </p>
          </>
        )}
        {action.kind === "void" && (
          <div className="form-row">
            <label>Why is it void?</label>
            <input value={f.reason} onChange={set("reason")} placeholder="Recorded twice, wrong fund…" required />
          </div>
        )}
        {["return", "close", "count"].includes(action.kind) && (
          <div className="form-row">
            <label>Note</label>
            <input value={f.note} onChange={set("note")} placeholder={action.kind === "count" ? "Needed when the count is over or short" : "Optional"} />
          </div>
        )}
        {error && <div className="error-banner">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className={`btn${["void", "close"].includes(action.kind) ? " btn-danger" : ""}`} disabled={busy}>{busy ? "Saving…" : spec.button}</button>
        </div>
      </form>
    </Modal>
  );
}

// ---- One fund ---------------------------------------------------------------

function FundDetail({ id, categories, employees, onClose, onChanged, onOpenRequest }) {
  const { money } = useAppSettings();
  const [d, setD] = useState(null);
  const [show, setShow] = useState("open");
  const [voucher, setVoucher] = useState(null); // {} new, or a voucher to edit
  const [action, setAction] = useState(null);
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const load = () => api.get(`/payments/petty-cash/funds/${id}`).then(setD).catch((ex) => setError(ex.message));
  useEffect(() => {
    load();
  }, [id]);
  const done = (msg) => {
    setNotice(msg);
    setVoucher(null);
    setAction(null);
    setEditing(false);
    load();
    onChanged();
  };
  if (!d) return <Modal title="Petty cash" onClose={onClose}>{error ? <div className="error-banner">{error}</div> : "Loading…"}</Modal>;
  const { fund: f, can } = d;
  const list = d.vouchers.filter((v) => show === "all" || v.state === show);
  const openFile = (v) => downloadFile(`/payments/petty-cash/vouchers/${v.id}/file`, v.file_name || "receipt").catch((ex) => setError(ex.message));
  return (
    <Modal title={f.name} onClose={onClose} wide>
      <p className="pay-hint">
        Kept by <strong>{f.custodian_name}</strong>{f.cost_center ? ` · ${f.cost_center}` : ""}{f.status === "closed" ? ` · closed ${String(f.closed_at || "").slice(0, 10)}` : ""}
        {f.notes ? <><br />{f.notes}</> : null}
      </p>
      <ExactFigures>
        <div className="grid grid-4 tiles pay-tiles pay-recon-tiles">
          <StatTile icon="wallet" tone={f.low ? "red" : "green"} value={money(f.cash_on_hand)} label="Cash on hand" hint={f.low ? `below the ${f.low_alert_percent}% alert` : `alert below ${money(f.low_at)}`} />
          <StatTile icon="coins" tone="blue" value={money(f.float)} label="Float" hint={f.funding_pending ? `${money(f.funding_pending)} being funded` : "what the fund holds"} />
          <StatTile icon="receipt" tone="amber" value={money(f.open.amount)} label="Not replenished" hint={`${f.open.count} voucher${f.open.count === 1 ? "" : "s"}`} />
          <StatTile icon="clock" tone="blue" value={money(f.in_replenishment.amount)} label="On replenishment" hint={`${f.in_replenishment.count} voucher${f.in_replenishment.count === 1 ? "" : "s"}`} />
        </div>
      </ExactFigures>
      {f.float <= 0 && f.status === "active" && (
        <div className="pay-alert pay-alert-info">
          <strong>Not funded yet.</strong> {f.funding_pending ? `The opening float of ${money(f.funding_pending)} is going through approval and payment.` : "Its funding request was cancelled — top it up to fund it."} Vouchers can be recorded once it is paid.
        </div>
      )}
      {f.low && (
        <div className="pay-alert pay-alert-warn">
          <strong>Low on cash.</strong>{" "}
          {f.open.count > 0
            ? `Ask for a replenishment of the ${f.open.count} open voucher${f.open.count === 1 ? "" : "s"} (${money(f.open.amount)}).`
            : f.in_replenishment.count > 0
              ? `A replenishment of ${money(f.in_replenishment.amount)} is going through approval and payment.`
              : "Finance can top it up."}
        </div>
      )}
      {f.last_count && (
        <p className="pay-hint">
          Last count {f.last_count.counted_on}: {money(f.last_count.counted)} against {money(f.last_count.expected)}
          {f.last_count.variance ? <strong className="pay-missing"> — {f.last_count.variance > 0 ? "over" : "short"} {money(Math.abs(f.last_count.variance))}</strong> : " — matched"}
        </p>
      )}
      {notice && <p className="success-banner">{notice}</p>}
      {error && <div className="error-banner">{error}</div>}
      <div className="pay-fund-actions">
        {can.record && <button className="btn" onClick={() => setVoucher({})}>+ Voucher</button>}
        {can.replenish && <button className="btn" onClick={() => setAction({ kind: "replenish" })}>Request replenishment ({money(f.open.amount)})</button>}
        {can.count && <button className="btn btn-secondary" onClick={() => setAction({ kind: "count" })}>Cash count</button>}
        {can.top_up && <button className="btn btn-secondary" onClick={() => setAction({ kind: "top_up" })}>Top up</button>}
        {can.return_cash && <button className="btn btn-secondary" onClick={() => setAction({ kind: "return" })}>Cash handed back</button>}
        {can.manage && f.status === "active" && <button className="btn btn-secondary" onClick={() => setEditing(true)}>Edit</button>}
        {can.manage && f.status === "active" && (
          <button className="btn btn-secondary" disabled={!can.close} title={can.close ? "" : "Replenish or void every voucher, and finish its payment requests, first"} onClick={() => setAction({ kind: "close" })}>Close fund</button>
        )}
      </div>

      <h3>Vouchers</h3>
      <div className="form-inline pay-filters">
        <div className="form-row">
          <label>Show</label>
          <select value={show} onChange={(e) => setShow(e.target.value)}>
            <option value="open">Not replenished</option>
            <option value="in_replenishment">On replenishment</option>
            <option value="replenished">Replenished</option>
            <option value="voided">Void</option>
            <option value="all">All</option>
          </select>
        </div>
      </div>
      {list.length === 0 ? (
        <p className="pay-hint">No vouchers here.</p>
      ) : (
        <div className="table-wrap">
          <table className="stack-on-phone">
            <thead><tr><th>Voucher</th><th>Paid to</th><th>For</th><th className="num">Amount</th><th>Receipt</th><th>Status</th><th aria-label="Actions" /></tr></thead>
            <tbody>
              {list.map((v) => {
                const st = STATE[v.state] || { label: v.state, badge: "pending" };
                return (
                  <tr key={v.id}>
                    <td>{v.voucher_no}<div className="pay-sub">{v.voucher_date}</div></td>
                    <td data-label="Paid to">{v.payee}{v.description ? <div className="pay-sub">{v.description}</div> : null}</td>
                    <td data-label="For">{v.category}{v.project_code ? <div className="pay-sub">📁 {v.project_code} — {v.project_name}</div> : null}</td>
                    <td className="num" data-label="Amount">{money(v.amount)}</td>
                    <td data-label="Receipt">
                      {v.has_file ? <button type="button" className="link-button" onClick={() => openFile(v)}>{v.receipt_ref || "view"}</button> : <span className="pay-sub">None — {v.no_receipt_reason}</span>}
                    </td>
                    <td data-label="Status">
                      <span className={`badge badge-${st.badge}`}>{st.label}</span>
                      {v.request_reference && v.state !== "open" && v.state !== "voided" && (
                        <div className="pay-sub"><button type="button" className="link-button" onClick={() => onOpenRequest(v.request_id)}>{v.request_reference}</button></div>
                      )}
                      {v.state === "voided" && v.void_reason ? <div className="pay-sub">{v.void_reason}</div> : null}
                    </td>
                    <td>
                      {v.state === "open" && f.status === "active" && (can.custodian || can.manage) && (
                        <>
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setVoucher(v)}>Edit</button>{" "}
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setAction({ kind: "void", voucher: v })}>Void</button>
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <details className="pay-aging">
        <summary>Money in and out of the fund ({d.movements.length})</summary>
        <div className="table-wrap">
          <table className="stack-on-phone">
            <thead><tr><th>Date</th><th>What</th><th className="num">Amount</th><th>Payment request</th><th>By</th></tr></thead>
            <tbody>
              {d.movements.map((m) => (
                <tr key={m.id}>
                  <td>{m.movement_date}</td>
                  <td data-label="What">{KIND[m.kind] || m.kind}{m.vouchers ? ` · ${m.vouchers} voucher${m.vouchers === 1 ? "" : "s"}` : ""}{m.note ? <div className="pay-sub">{m.note}</div> : null}{m.bank_entry_id ? <div className="pay-sub">deposited to the bank</div> : null}</td>
                  <td className="num" data-label="Amount">{m.kind === "return" ? "−" : "+"}{money(m.amount)}</td>
                  <td data-label="Payment request">
                    {m.request_id ? <><button type="button" className="link-button" onClick={() => onOpenRequest(m.request_id)}>{m.request_reference}</button> <span className="pay-sub">{REQ[m.request_status] || m.request_status}</span></> : "—"}
                  </td>
                  <td data-label="By">{m.created_by_name || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
      {d.counts.length > 0 && (
        <details className="pay-aging">
          <summary>Cash counts ({d.counts.length})</summary>
          <div className="table-wrap">
            <table className="stack-on-phone">
              <thead><tr><th>Date</th><th className="num">Counted</th><th className="num">Books</th><th className="num">Over / short</th><th>Note</th><th>By</th></tr></thead>
              <tbody>
                {d.counts.map((c) => (
                  <tr key={c.id}>
                    <td>{c.counted_on}</td>
                    <td className="num" data-label="Counted">{money(c.counted_amount)}</td>
                    <td className="num" data-label="Books">{money(c.expected_amount)}</td>
                    <td className="num" data-label="Over / short">{c.variance ? <strong className="pay-missing">{c.variance > 0 ? "+" : "−"}{money(Math.abs(c.variance))}</strong> : "—"}</td>
                    <td data-label="Note">{c.note || "—"}</td>
                    <td data-label="By">{c.counted_by_name || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
      <div className="modal-actions">
        <button className="btn btn-secondary" onClick={onClose}>Close</button>
      </div>

      {voucher && (
        <VoucherForm
          fund={f}
          categories={categories}
          editing={voucher.id ? voucher : null}
          onClose={() => setVoucher(null)}
          onSaved={(out) => done(voucher.id ? `${voucher.voucher_no} saved.` : `${out.voucher.voucher_no} recorded.${out.fund.low ? " The fund is now low on cash." : ""}`)}
        />
      )}
      {action && (
        <ActionForm
          action={action}
          fund={f}
          banks={d.bank_accounts}
          onClose={() => setAction(null)}
          onDone={(out, kind) =>
            done(
              kind === "replenish" || kind === "top_up"
                ? `Payment request ${out.request.reference} filed — it goes through approval, then Finance pays it.`
                : kind === "count"
                  ? out.count.variance ? `Count recorded: ${out.count.variance > 0 ? "over" : "short"} by ${money(Math.abs(out.count.variance))}. Finance and Admin were told.` : "Count recorded — it matches the books."
                  : kind === "void" ? "Voucher voided; its amount is back on hand." : kind === "close" ? "Fund closed." : "Recorded."
            )
          }
        />
      )}
      {editing && <FundForm editing={f} employees={employees} onClose={() => setEditing(false)} onSaved={() => done("Fund saved.")} />}
    </Modal>
  );
}

// ---- The tab ------------------------------------------------------------------

export default function PettyCash({ openFundId, onOpenFund, onOpenRequest, refreshKey, onChanged }) {
  const { money } = useAppSettings();
  const [data, setData] = useState(null);
  const [closed, setClosed] = useState(false);
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);
  useEffect(() => {
    api.get(`/payments/petty-cash${closed ? "?closed=1" : ""}`).then(setData).catch((ex) => setError(ex.message));
  }, [closed, tick, refreshKey]);
  const changed = () => {
    setTick((n) => n + 1);
    onChanged();
  };
  if (error) return <div className="card"><div className="error-banner">{error}</div></div>;
  if (!data) return <div className="card">Loading…</div>;
  const { me, funds } = data;
  const live = funds.filter((x) => x.status === "active");
  return (
    <div className="card">
      <CardHead icon="wallet" title="Petty cash" subtitle="Small cash payments from a fixed float. Record each voucher with its receipt; replenish the open vouchers through the approval route to make the float whole again." />
      {me.seesAll && live.length > 0 && (
        <ExactFigures>
          <div className="grid grid-4 tiles pay-tiles pay-recon-tiles">
            <StatTile icon="coins" tone="blue" value={money(live.reduce((n, x) => n + x.float, 0))} label="Floats" hint={`${live.length} fund${live.length === 1 ? "" : "s"}`} />
            <StatTile icon="wallet" tone="green" value={money(live.reduce((n, x) => n + x.cash_on_hand, 0))} label="Cash on hand" />
            <StatTile icon="receipt" tone="amber" value={money(live.reduce((n, x) => n + x.open.amount, 0))} label="Not replenished" hint={`${live.reduce((n, x) => n + x.open.count, 0)} vouchers`} />
            <StatTile icon="alert" tone={live.some((x) => x.low) ? "red" : "green"} value={String(live.filter((x) => x.low).length)} label="Low on cash" />
          </div>
        </ExactFigures>
      )}
      <div className="form-inline pay-filters">
        {me.seesAll && (
          <label className="pay-switch">
            <input type="checkbox" checked={closed} onChange={(e) => setClosed(e.target.checked)} />
            <span>Show closed funds</span>
          </label>
        )}
        {me.pays && <button className="btn" onClick={() => setAdding(true)}>+ New fund</button>}
      </div>
      {notice && <p className="success-banner">{notice}</p>}
      {funds.length === 0 ? (
        <p className="pay-hint">{me.pays ? "No petty cash funds yet. Tap “+ New fund” to set one up and request its float." : "You do not keep a petty cash fund."}</p>
      ) : (
        <div className="table-wrap">
          <table className="stack-on-phone">
            <thead><tr><th>Fund</th><th>Custodian</th><th className="num">Float</th><th className="num">On hand</th><th className="num">Not replenished</th><th>Status</th></tr></thead>
            <tbody>
              {funds.map((x) => (
                <tr key={x.id} className="pay-row" onClick={() => onOpenFund(x.id)}>
                  <td>{x.name}{x.cost_center ? <div className="pay-sub">{x.cost_center}</div> : null}</td>
                  <td data-label="Custodian">{x.custodian_name}</td>
                  <td className="num" data-label="Float">{money(x.float)}{x.funding_pending ? <div className="pay-sub">+{money(x.funding_pending)} pending</div> : null}</td>
                  <td className="num" data-label="On hand"><strong className={x.low ? "pay-missing" : ""}>{money(x.cash_on_hand)}</strong></td>
                  <td className="num" data-label="Not replenished">{x.open.count ? `${money(x.open.amount)} (${x.open.count})` : "—"}</td>
                  <td data-label="Status">
                    {x.status === "closed" ? <span className="badge badge-cancelled">Closed</span>
                      : x.float <= 0 ? <span className="badge badge-pending">Being funded</span>
                      : x.low ? <span className="badge badge-rejected">Low</span>
                      : <span className="badge badge-approved">OK</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {adding && (
        <FundForm
          employees={data.employees}
          onClose={() => setAdding(false)}
          onSaved={(out) => {
            setAdding(false);
            setNotice(`Fund set up. Payment request ${out.request.reference} for its float is waiting for approval.`);
            changed();
            onOpenFund(out.id);
          }}
        />
      )}
      {openFundId && (
        <FundDetail
          key={openFundId}
          id={openFundId}
          categories={data.categories}
          employees={data.employees}
          onClose={() => onOpenFund(null)}
          onChanged={changed}
          onOpenRequest={onOpenRequest}
        />
      )}
    </div>
  );
}
