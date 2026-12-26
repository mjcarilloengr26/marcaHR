import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, downloadFile } from "../api/client";
import { useAppSettings } from "../context/AppSettingsContext";
import PageTabs from "../components/PageTabs";
import CardHead from "../components/CardHead";
import StatTile, { ExactFigures } from "../components/StatTile";
import DecimalInput from "../components/DecimalInput";
import SuggestInput from "../components/SuggestInput";
import { compressImageFile, readFileAsDataUrl } from "../utils/image";
import PettyCash from "./PettyCash";

// Payments: every peso that leaves the company.
//
//   My requests      file a request for payment (RFP) with its supporting
//                    documents (invoice, billing, quotation) and follow it.
//   Waiting for me   requests at your step of the approval route.
//   To pay           Finance / Admin: approved requests — issue the check, or
//                    record the bank transfer or cash payment with its proof.
//   All requests     Finance / Admin / HR: every request.
//   Register         Finance / Admin / HR: every check and payment, with
//                    totals and a spreadsheet export.
//   Post-dated       checks dated after their issue day, until they clear; daily e-mail reminder.
//   Petty cash       funds kept by a custodian: vouchers, replenishment, counts
//                    (PettyCash.jsx). Custodians see their own fund here too.
//   Settings         the Admin approval limit and the bank accounts, with their
//                    balance forwarded, ledger and low-balance alert.
//
// The route: Manager -> Finance -> Admin (Admin only at or above the limit).
// Approving a cash advance or an expense report files its request here with
// the Manager step already signed.

const STATUS = {
  pending: { label: "Awaiting approval", badge: "pending" },
  approved: { label: "Ready to pay", badge: "active" },
  rejected: { label: "Returned", badge: "rejected" },
  issued: { label: "Check issued", badge: "pending" },
  paid: { label: "Paid", badge: "approved" },
  cancelled: { label: "Cancelled", badge: "cancelled" },
};
const DISB_STATUS = {
  issued: { label: "Issued — not yet released", badge: "pending" },
  released: { label: "Released", badge: "approved" },
  cleared: { label: "Cleared", badge: "approved" },
  voided: { label: "Voided", badge: "rejected" },
};
const METHOD = { check: "Check", bank_transfer: "Bank transfer", cash: "Cash" };
const STEP = { manager: "Manager", finance: "Finance", admin: "Admin" };
// "Hana Ramos for Mara Cruz" when a stand-in signed the manager step.
const signedBy = (st) => (st.decided_by_name ? `${st.decided_by_name}${st.on_behalf_of_name ? ` for ${st.on_behalf_of_name}` : ""}` : null);

const today = () => new Date().toLocaleDateString("en-CA");

function StatusBadge({ status }) {
  const s = STATUS[status] || { label: status, badge: status };
  return <span className={`badge badge-${s.badge}`}>{s.label}</span>;
}

function daysSince(when) {
  if (!when) return 0;
  const t = Date.parse(String(when).replace(" ", "T") + "Z");
  return Number.isFinite(t) ? Math.floor((Date.now() - t) / 86400000) : 0;
}

// ---- Amount in words, for the voucher -----------------------------------
const ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
function under1000(n) {
  const h = Math.floor(n / 100);
  const r = n % 100;
  const parts = [];
  if (h) parts.push(`${ONES[h]} Hundred`);
  if (r) parts.push(r < 20 ? ONES[r] : `${TENS[Math.floor(r / 10)]}${r % 10 ? `-${ONES[r % 10]}` : ""}`);
  return parts.join(" ");
}
export function amountInWords(amount, unit = "Pesos") {
  const cents = Math.round((Number(amount) || 0) * 100);
  let whole = Math.floor(cents / 100);
  const c = cents % 100;
  if (whole === 0) return `Zero ${unit} and ${String(c).padStart(2, "0")}/100 Only`;
  const scales = ["", " Thousand", " Million", " Billion", " Trillion"];
  const parts = [];
  let i = 0;
  while (whole > 0) {
    const chunk = whole % 1000;
    if (chunk) parts.unshift(under1000(chunk) + scales[i]);
    whole = Math.floor(whole / 1000);
    i++;
  }
  return `${parts.join(" ")} ${unit} and ${String(c).padStart(2, "0")}/100 Only`;
}

// ---- Files ----------------------------------------------------------------

const MAX_FILE = 3 * 1024 * 1024;

// Photos are shrunk on the phone (long side 1800px, JPEG) so a 5 MB camera
// picture goes up as a few hundred KB; PDFs go as they are, up to 3 MB.
async function readUpload(file) {
  if (/^image\//.test(file.type)) {
    const data = await compressImageFile(file, 1800, 0.8);
    return { name: file.name.replace(/\.\w+$/, "") + ".jpg", data };
  }
  if (file.type === "application/pdf") {
    const data = await readFileAsDataUrl(file, MAX_FILE);
    return { name: file.name, data };
  }
  throw new Error(`${file.name}: attach a photo or a PDF`);
}

function FilePicker({ files, setFiles, label, hint, required }) {
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const pick = async (e) => {
    const list = [...(e.target.files || [])];
    e.target.value = "";
    if (!list.length) return;
    setErr("");
    setBusy(true);
    try {
      const read = [];
      for (const f of list) read.push(await readUpload(f));
      setFiles((prev) => [...prev, ...read].slice(0, 6));
    } catch (ex) {
      setErr(ex.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="form-row pay-files">
      <label>
        {label}
        {required && <span className="pay-req"> *</span>}
      </label>
      {hint && <p className="pay-hint">{hint}</p>}
      {files.length > 0 && (
        <ul className="pay-file-list">
          {files.map((f, i) => (
            <li key={i}>
              <span className="pay-file-icon" aria-hidden="true">{/pdf/.test(f.data.slice(0, 30)) ? "📄" : "🖼️"}</span>
              <span className="pay-file-name">{f.name}</span>
              <button type="button" className="link-btn" onClick={() => setFiles((prev) => prev.filter((_, j) => j !== i))}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <label className="btn btn-secondary btn-sm pay-file-btn">
        {busy ? "Reading…" : files.length ? "Add another file" : "Choose photo or PDF"}
        <input type="file" accept="image/*,application/pdf" multiple onChange={pick} hidden />
      </label>
      {err && <div className="error-banner" style={{ marginTop: 8 }}>{err}</div>}
    </div>
  );
}

// Opens a stored file: a picture in place, a PDF in a new tab.
function SavedFiles({ requestId, files, canRemove, onChanged }) {
  const { formatDateTime } = useAppSettings();
  const [viewing, setViewing] = useState(null);
  const [err, setErr] = useState("");
  const open = async (f) => {
    setErr("");
    try {
      const full = await api.get(`/payments/${requestId}/files/${f.id}`);
      if (full.mime === "application/pdf") {
        const bin = atob(full.data.split(",")[1]);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const url = URL.createObjectURL(new File([bytes], full.name, { type: "application/pdf" }));
        window.open(url, "_blank", "noopener");
      } else setViewing(full);
    } catch (ex) {
      setErr(ex.message);
    }
  };
  const remove = async (f) => {
    if (!window.confirm(`Remove ${f.name}?`)) return;
    try {
      await api.del(`/payments/${requestId}/files/${f.id}`);
      onChanged();
    } catch (ex) {
      setErr(ex.message);
    }
  };
  if (!files.length) return <p className="pay-hint">None attached.</p>;
  return (
    <>
      <ul className="pay-file-list">
        {files.map((f) => (
          <li key={f.id}>
            <span className="pay-file-icon" aria-hidden="true">{f.mime === "application/pdf" ? "📄" : "🖼️"}</span>
            <button type="button" className="link-btn pay-file-name" onClick={() => open(f)}>
              {f.name}
            </button>
            <small className="pay-file-meta">
              {f.uploaded_by_name || "—"} · {formatDateTime(f.created_at)}
            </small>
            {canRemove?.(f) && (
              <button type="button" className="link-btn" onClick={() => remove(f)}>
                Remove
              </button>
            )}
          </li>
        ))}
      </ul>
      {err && <div className="error-banner">{err}</div>}
      {viewing && (
        <div className="modal-backdrop pay-viewer" onClick={() => setViewing(null)}>
          <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
            <h2 style={{ marginTop: 0 }}>{viewing.name}</h2>
            <img src={viewing.data} alt={viewing.name} style={{ maxWidth: "100%", borderRadius: 8 }} />
            <div className="modal-actions">
              <a className="btn btn-secondary" href={viewing.data} download={viewing.name}>Download</a>
              <button className="btn" onClick={() => setViewing(null)}>Close</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

// ---- Approval route (GLIDO-style milestones) ------------------------------

function PaymentRoute({ r }) {
  const { formatDateTime } = useAppSettings();
  const steps = r.steps || [];
  const paidLike = r.status === "paid" || r.status === "issued";
  // Each signed stage shows who and when, under its circle.
  const stages = [
    { key: "filed", label: "Filed", sub: r.requested_by_name || (r.source !== "manual" ? "automatically" : null), when: r.submitted_at },
    ...steps.map((st) => ({
      key: `s${st.step_no}`,
      label: STEP[st.step_key],
      when: st.status === "approved" || st.status === "rejected" ? st.decided_at : null,
      sub:
        st.status === "approved" || st.status === "rejected"
          ? signedBy(st)
          : st.step_key === "manager"
            ? r.manager_name
            : st.status === "pending"
              ? (r.waiting_on || []).flatMap((w) => w.names).slice(0, 2).join(", ") || null
              : null,
      step: st,
    })),
    { key: "paid", label: r.status === "issued" ? "Check issued" : "Paid", when: r.status === "paid" ? r.paid_at : null },
  ];
  const approvedAll = ["approved", "issued", "paid"].includes(r.status);
  let current;
  if (r.status === "paid") current = stages.length; // all done
  else if (approvedAll) current = stages.length - 1;
  else {
    const i = stages.findIndex((x) => x.step && (x.step.status === "pending" || x.step.status === "rejected"));
    current = i < 0 ? 1 : i;
  }
  const rejected = r.status === "rejected";
  const cancelled = r.status === "cancelled";
  const pendingStep = steps.find((st) => st.status === "pending");
  const rejectedStep = steps.find((st) => st.status === "rejected");
  const prev = pendingStep ? steps.filter((st) => st.step_no < pendingStep.step_no && st.decided_at).pop() : null;
  const waiting = r.status === "pending" ? daysSince(prev?.decided_at || r.submitted_at) : r.status === "approved" ? daysSince(r.decided_at) : null;
  return (
    <div className="dtr-approval pay-route">
      {r.status === "pending" && r.waiting_on?.length > 0 && (
        <div className="dtr-waiting-for" role="status">
          <span className="dtr-waiting-pill">Waiting for approval</span>
          <span className="dtr-waiting-who">
            {r.waiting_on.map((w) => (
              <span key={w.group} className="dtr-waiting-group">
                <strong>{w.label}</strong> · {w.names.length ? w.names.slice(0, 3).join(", ") + (w.names.length > 3 ? ` +${w.names.length - 3}` : "") : "nobody set up yet"}
              </span>
            ))}
            {r.waiting_on[0]?.names.length > 1 && <small>Any one of them can approve it.</small>}
          </span>
        </div>
      )}
      {r.status === "approved" && (
        <div className="dtr-waiting-for" role="status">
          <span className="dtr-waiting-pill">Approved — waiting for payment</span>
          <span className="dtr-waiting-who"><span className="dtr-waiting-group"><strong>Finance or an Admin</strong> · issue the check or record the payment</span></span>
        </div>
      )}
      <ol className="dtr-steps" aria-label="Approval progress">
        {stages.map((s, i) => {
          const done = !cancelled && (i < current || r.status === "paid");
          const here = !cancelled && i === current && r.status !== "paid";
          const failed = here && rejected;
          const state = done ? "done" : failed ? "rejected" : here ? "current" : "todo";
          return (
            <li key={s.key} className="dtr-step" data-state={state} aria-current={here ? "step" : undefined}>
              <span className="dtr-step-track">
                <span className="dtr-step-line" data-on={i > 0 && (done || here) ? "1" : "0"} data-hide={i === 0 ? "1" : "0"} />
                <span className="dtr-step-dot">{done ? "✓" : failed ? "✕" : i + 1}</span>
                <span className="dtr-step-line" data-on={done && i < stages.length - 1 ? "1" : "0"} data-hide={i === stages.length - 1 ? "1" : "0"} />
              </span>
              <span className="dtr-step-label">{s.label}</span>
              {here && !failed && <span className="dtr-step-now">{paidLike && s.key === "paid" ? "To release" : "Waiting"}</span>}
              {s.sub && <span className="dtr-step-sub">{s.sub}</span>}
              {s.when && <time className="dtr-step-sub pay-step-when" dateTime={s.when}>{formatDateTime(s.when)}</time>}
            </li>
          );
        })}
      </ol>
      <section className="dtr-signoffs" aria-label="Verified and approved by">
        <h4>Verified and approved by</h4>
        <p className="dtr-stamp" data-tone="ok">
          <span className="dtr-stamp-icon" aria-hidden="true">✓</span>
          <span>Filed by <strong>{r.requested_by_name || "—"}</strong> · {formatDateTime(r.submitted_at)}</span>
        </p>
        {steps
          .filter((st) => st.status === "approved" || st.status === "rejected")
          .map((st) => (
            <p key={st.step_no} className="dtr-stamp" data-tone={st.status === "rejected" ? "no" : "ok"}>
              <span className="dtr-stamp-icon" aria-hidden="true">{st.status === "rejected" ? "✕" : "✓"}</span>
              <span>
                {st.status === "rejected" ? `Returned by ${STEP[st.step_key]}` : st.step_no === steps.length ? `Approved by ${STEP[st.step_key]}` : `Verified by ${STEP[st.step_key]}`}{" "}
                <strong>{signedBy(st) || "—"}</strong> · {formatDateTime(st.decided_at)}
              </span>
            </p>
          ))}
        {pendingStep && (
          <p className="dtr-stamp" data-tone="wait">
            <span className="dtr-stamp-icon" aria-hidden="true">…</span>
            <span>
              Waiting for <strong>{pendingStep.step_key === "manager" && r.manager_name ? `Manager — ${r.manager_name}` : STEP[pendingStep.step_key]}</strong>
              {pendingStep.step_key === "manager" && r.manager_cover?.length > 0 && <> (away — {r.manager_cover.map((c) => `${c.name} until ${c.ends_on}`).join(", ")} can approve)</>}
            </span>
          </p>
        )}
        {cancelled && (
          <p className="dtr-stamp" data-tone="no">
            <span className="dtr-stamp-icon" aria-hidden="true">✕</span>
            <span>Cancelled by <strong>{r.cancelled_by_name || "—"}</strong> · {formatDateTime(r.cancelled_at)}{r.cancel_reason ? ` — “${r.cancel_reason}”` : ""}</span>
          </p>
        )}
      </section>
      {rejected && rejectedStep?.note && (
        <div className="dtr-returned">
          <p>Returned for changes</p>
          <q>{rejectedStep.note}</q>
        </div>
      )}
      {steps
        .filter((st) => st.status === "approved" && st.note)
        .map((st) => (
          <p key={st.step_no} className="dtr-step-note">
            <strong>{STEP[st.step_key]}:</strong> “{st.note}”
          </p>
        ))}
      {waiting !== null && waiting >= 3 && (
        <p className="dtr-waiting" data-level={waiting >= 7 ? "late" : "slow"}>
          Waiting {waiting} day{waiting === 1 ? "" : "s"} at this stage.
        </p>
      )}
    </div>
  );
}

// A one-line progress for list rows.
function RouteLine({ r }) {
  const { formatDateTime } = useAppSettings();
  const steps = r.steps || [];
  const lastSigned = [...steps].reverse().find((st) => st.status === "approved");
  if (r.status === "pending") {
    const done = steps.filter((st) => st.status === "approved").length;
    const cur = steps.find((st) => st.status === "pending");
    const who = (r.waiting_on || [])[0];
    return (
      <span className="pay-line">
        Step {done + 1} of {steps.length} · <strong>{cur ? STEP[cur.step_key] : "—"}</strong>
        {who?.names?.length ? ` — ${who.names.slice(0, 2).join(", ")}${who.names.length > 2 ? "…" : ""}` : ""}
        {lastSigned && (
          <span className="pay-line-signed">
            {STEP[lastSigned.step_key]} approved: {lastSigned.decided_by_name || "—"}, {formatDateTime(lastSigned.decided_at)}
          </span>
        )}
      </span>
    );
  }
  if (r.status === "rejected") return <span className="pay-line">Returned by {r.decided_by_name || "—"}, {formatDateTime(r.decided_at)}{r.decision_note ? ` — “${r.decision_note}”` : ""}</span>;
  if (r.status === "approved") return <span className="pay-line">Approved by {r.decided_by_name || "—"}, {formatDateTime(r.decided_at)} · with Finance</span>;
  if (r.status === "issued") return <span className="pay-line">Check issued, not yet released</span>;
  if (r.status === "paid") return <span className="pay-line">Paid {formatDateTime(r.paid_at)}</span>;
  return null;
}

function RequestTable({ rows, onOpen, empty, showRequester }) {
  const { money, formatDateTime } = useAppSettings();
  if (!rows.length) return <p className="subtitle" style={{ margin: "8px 0" }}>{empty}</p>;
  return (
    <div className="table-wrap">
      <table className="stack-on-phone pay-table">
        <thead>
          <tr>
            <th>Reference</th>
            <th>Payee</th>
            <th>For</th>
            {showRequester && <th>Filed by</th>}
            <th className="num">Amount</th>
            <th>Status</th>
            <th>Filed</th>
            <th aria-label="Open" />
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="pay-row" onClick={() => onOpen(r.id)}>
              <td><strong>{r.reference}</strong><div className="pay-sub">{r.category_label}</div></td>
              <td>{r.payee}</td>
              <td className="pay-purpose">{r.purpose}</td>
              {showRequester && <td>{r.requested_by_name || "—"}</td>}
              <td className="num">{money(r.amount)}</td>
              <td>
                <StatusBadge status={r.status} />
                <div><RouteLine r={r} /></div>
              </td>
              <td>{formatDateTime(r.submitted_at).split(",")[0]}{r.due_date && <div className="pay-sub">Due {r.due_date}</div>}</td>
              <td><button type="button" className="btn btn-secondary btn-sm" onClick={(e) => { e.stopPropagation(); onOpen(r.id); }}>Open</button></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---- Filing / resending ---------------------------------------------------

const EMPTY = {
  category: "supplier",
  payee: "",
  payee_tin: "",
  payee_address: "",
  amount: "",
  purpose: "",
  payee_supplier_id: "",
  invoice_ref: "",
  invoice_date: "",
  invoice_amount: "",
  due_date: "",
  cost_center: "",
  preferred_method: "check",
  purchase_order_id: "",
  supplier_bill_id: "",
  ewt_atc: "",
  ewt_vat: "",
  ewt_base: "",
};

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// The withholding as the form is filled: base (net of VAT when the supplier is
// VAT-registered, or as typed), tax and the net that goes out.
function ewtPreview(amount, code, vat, typedBase, vatRate = 0.12) {
  if (!code || !(amount > 0)) return null;
  const base = typedBase ? round2(typedBase) : round2(vat ? amount / (1 + vatRate) : amount);
  const tax = round2((base * Number(code.rate)) / 100);
  return { base, tax, net: round2(amount - tax) };
}

// The cost centre's budget against this request, as the server sees it.
function BudgetLine({ b, mode, money }) {
  if (!b) return null;
  if (!b.known) return <small className="pay-hint">{b.name} is not on the cost-centre list, so no budget is checked.</small>;
  if (!b.budgeted) return <small className="pay-hint">No budget set for {b.name} in {b.year} — nothing to check against.</small>;
  return (
    <small className={`pay-hint${b.over ? " pay-missing" : ""}`}>
      Budget {b.name} {b.year}: {money(b.spent)} of {money(b.budget)} used → {money(b.after)} with this request
      {b.over ? ` — over by ${money(b.over_by)}${mode === "block" ? " (will be refused)" : ""}.` : ` — ${money(b.budget - b.after)} left.`}
    </small>
  );
}

// The approval route as words, for the settings card.
function routeText(skipManager, skipFinance, overLimit) {
  const steps = [...(skipManager ? [] : ["Manager"]), ...(skipFinance ? [] : ["Finance"]), ...(overLimit ? ["Admin"] : [])];
  if (skipManager && skipFinance && !overLimit) steps.push("Admin");
  return steps.join(" → ");
}

function RequestForm({ options, editing, prefill, bill, onClose, onSaved }) {
  const { money } = useAppSettings();
  const [form, setForm] = useState(() =>
    editing
      ? { ...Object.fromEntries(Object.keys(EMPTY).map((k) => [k, editing[k] == null ? "" : String(editing[k])])), ewt_vat: editing.ewt_vat ? "1" : "", ewt_base: "" }
      : { ...EMPTY, ...(prefill || {}) }
  );
  const [budget, setBudget] = useState(null);
  const [files, setFiles] = useState([]);
  const [costCenters, setCostCenters] = useState([]);
  const [pos, setPos] = useState([]);
  const [suppliers, setSuppliers] = useState([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  useEffect(() => {
    api.get("/cost-centers/options").then(setCostCenters).catch(() => {});
    api.get("/payments/purchase-orders").then(setPos).catch(() => {});
    api.get("/payments/suppliers").then((rows) => setSuppliers(rows.filter((x) => (x.status || "active") === "active"))).catch(() => {});
  }, []);

  // Picking a supplier record fills in the payee's name, TIN and address;
  // typing a different payee name afterwards unlinks the record.
  const fromSupplier = (f, sup) => ({ ...f, payee_supplier_id: String(sup.id), payee: sup.name, payee_tin: sup.tin || f.payee_tin, payee_address: sup.address || f.payee_address });
  const pickSupplier = (e) => {
    const id = e.target.value;
    const sup = suppliers.find((x) => String(x.id) === id);
    setForm((f) => (sup ? fromSupplier(f, sup) : { ...f, payee_supplier_id: "" }));
  };
  const typePayee = (e) => {
    const v = e.target.value;
    setForm((f) => {
      const linked = suppliers.find((x) => String(x.id) === String(f.payee_supplier_id));
      return { ...f, payee: v, ...(linked && linked.name !== v ? { payee_supplier_id: "" } : {}) };
    });
  };
  const typedName = form.payee.trim().toLowerCase();
  const sameName = !form.payee_supplier_id && typedName ? suppliers.find((x) => x.name.trim().toLowerCase() === typedName) : null;
  const willCreate = !form.payee_supplier_id && !sameName && typedName.length >= 2 && ["supplier", "bill"].includes(form.category);

  const amount = Number(form.amount) || 0;
  const needsAdmin = amount > 0 && amount >= Number(options.admin_threshold);
  const route = [
    ...(options.manager ? [`Manager — ${options.manager.name}`] : []),
    ...(options.skip_finance ? [] : ["Finance"]),
    ...(needsAdmin || (!options.manager && options.skip_finance) ? ["Admin"] : []),
  ];

  // The match, shown as the form is filled: this request against what is left
  // on the PO and on the supplier's invoice. The server enforces the same.
  const po = pos.find((p) => String(p.id) === String(form.purchase_order_id)) || null;
  const editingSameAmount = editing && String(editing.purchase_order_id || "") === String(form.purchase_order_id) ? Number(editing.amount) || 0 : 0;
  const poLeft = po ? Number(po.amount) - Number(po.requested || 0) + (editing?.status === "rejected" ? 0 : editingSameAmount) : null;
  const invAmount = Number(form.invoice_amount) || 0;
  const matchIssues = [
    po && amount > poLeft + 0.001 ? `More than what is left on ${po.po_number} (${money(Math.max(0, poLeft))})` : null,
    invAmount > 0 && amount > invAmount + 0.001 ? `More than the invoice amount (${money(invAmount)})` : null,
    po && form.payee && po.vendor_name && form.payee.trim().toLowerCase() !== po.vendor_name.trim().toLowerCase()
      ? `Payee is not the PO's supplier (${po.vendor_name}) — check it is right`
      : null,
  ].filter(Boolean);

  const pickPo = (e) => {
    const id = e.target.value;
    const po = pos.find((p) => String(p.id) === id);
    setForm((f) => ({
      ...f,
      purchase_order_id: id,
      ...(po && !f.payee ? { payee: po.vendor_name } : {}),
      ...(po && !f.payee_supplier_id
        ? (() => {
            const sup = suppliers.find((x) => x.name.trim().toLowerCase() === po.vendor_name.trim().toLowerCase());
            return sup ? { payee_supplier_id: String(sup.id), payee: sup.name, payee_tin: f.payee_tin || sup.tin || "", payee_address: f.payee_address || sup.address || "" } : {};
          })()
        : {}),
      ...(po && !f.purpose ? { purpose: `${po.po_number}${po.description ? ` — ${po.description}` : ""}` } : {}),
      ...(po && !f.amount && Number(po.amount) > Number(po.requested || 0) ? { amount: String(Number(po.amount) - Number(po.requested || 0)) } : {}),
    }));
  };

  // Withholding tax, for supplier, bill and other payments.
  const ewtAllowed = (options.ewt_categories || []).includes(form.category);
  const ewtCode = ewtAllowed ? (options.ewt_codes || []).find((c) => c.atc === form.ewt_atc) || null : null;
  const ewt = ewtPreview(amount, ewtCode, form.ewt_vat === "1", Number(String(form.ewt_base).replace(/,/g, "")) || 0, options.vat_rate);

  // The budget hint, fetched once typing settles.
  useEffect(() => {
    if (!form.cost_center || options.budget_check === "off") {
      setBudget(null);
      return undefined;
    }
    const t = setTimeout(() => {
      api
        .get(`/payments/budget-check?cost_center=${encodeURIComponent(form.cost_center)}&amount=${amount}${editing ? `&except=${editing.id}` : ""}`)
        .then((x) => setBudget(x.budget))
        .catch(() => setBudget(null));
    }, 350);
    return () => clearTimeout(t);
  }, [form.cost_center, amount, editing, options.budget_check]);

  const save = async (e) => {
    e.preventDefault();
    setError("");
    if (!editing && files.length === 0 && !bill?.has_file) {
      setError("Attach the supporting document — the invoice, billing statement or quotation.");
      return;
    }
    setSaving(true);
    try {
      const body = { ...form, files, ewt_vat: form.ewt_vat === "1", ewt_atc: ewtAllowed ? form.ewt_atc : "", supplier_bill_id: form.supplier_bill_id || null };
      const saved = editing ? await api.put(`/payments/${editing.id}`, body) : await api.post("/payments", body);
      onSaved(saved);
    } catch (ex) {
      setError(ex.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal modal-wide pay-form" onClick={(e) => e.stopPropagation()}>
        <h2 style={{ marginTop: 0 }}>{editing ? `Fix and resend ${editing.reference}` : "Request for payment"}</h2>
        <div className="pay-route-preview" aria-label="Approval route">
          <span className="pay-route-label">Approval route:</span>
          {route.map((r, i) => (
            <span key={r} className="pay-route-chip">
              <span className="pay-route-no">{i + 1}</span>
              {r}
            </span>
          ))}
          <span className="pay-route-chip pay-route-end">→ Finance pays</span>
          <small className="pay-hint" style={{ width: "100%" }}>
            Admin also approves from {money(options.admin_threshold)}.
            {!options.manager && !options.skip_finance && (options.skip_manager ? " Manager approval is switched off, so it goes straight to Finance." : " You have no manager set, so it goes straight to Finance.")}
            {options.skip_finance && " Finance approval is switched off; Finance still pays it."}
            {!options.manager && options.skip_finance && " With no manager step, an Admin approves it."}
          </small>
        </div>
        {bill && (
          <p className="pay-alert pay-alert-info">
            From supplier bill <strong>{bill.bill_no}</strong> — {bill.supplier_name}, {money(bill.amount)} dated {bill.bill_date}, due {bill.due_date}.{" "}
            {money(bill.unrequested)} not yet requested.{bill.has_file ? " The bill's scan is attached for you." : ""}
          </p>
        )}
        <form onSubmit={save}>
          <div className="grid grid-2">
            <div className="form-row">
              <label>What is it for?</label>
              <select value={form.category} onChange={set("category")} required>
                {options.categories.map((c) => (
                  <option key={c.key} value={c.key}>{c.label}</option>
                ))}
              </select>
            </div>
            <div className="form-row">
              <label>Purchase order</label>
              <select value={form.purchase_order_id} onChange={pickPo}>
                <option value="">Not against a PO</option>
                {pos.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.po_number} · {p.vendor_name} · {money(p.amount)}
                    {Number(p.requested) > 0 ? ` · ${money(Math.max(0, Number(p.amount) - Number(p.requested)))} left` : ""}
                  </option>
                ))}
              </select>
              {pos.length === 0 && <small className="pay-hint">No approved purchase orders yet.</small>}
              {po && (
                <small className="pay-hint">
                  {po.po_number}: {money(po.amount)} · already requested {money(po.requested || 0)} · paid {money(po.paid || 0)} · left {money(Math.max(0, poLeft))}
                </small>
              )}
            </div>
            <div className="form-row">
              <label>Supplier record</label>
              <select value={form.payee_supplier_id} onChange={pickSupplier}>
                <option value="">— New supplier or not a supplier (type below) —</option>
                {suppliers.map((x) => (
                  <option key={x.id} value={x.id}>{x.name}{x.tin ? ` · TIN ${x.tin}` : ""}</option>
                ))}
              </select>
              {suppliers.length === 0 && <small className="pay-hint">No supplier records yet — one is made when you file.</small>}
            </div>
            <div className="form-row">
              <label>Payee (who is paid)<span className="pay-req"> *</span></label>
              <SuggestInput field="payee" value={form.payee} onChange={typePayee} required placeholder="Supplier, company or person" />
              {form.payee_supplier_id && <small className="pay-hint">🔗 Linked to the supplier record.</small>}
              {sameName && <small className="pay-hint">🔗 Matches the supplier record “{sameName.name}” — it will be linked.</small>}
              {willCreate && <small className="pay-hint pay-pdc-hint">＋ New supplier — a supplier record is created for “{form.payee.trim()}” when you file.</small>}
            </div>
            <div className="form-row">
              <label>Amount<span className="pay-req"> *</span></label>
              <DecimalInput value={form.amount} onChange={set("amount")} required />
            </div>
            <div className="form-row">
              <label>Payee TIN</label>
              <SuggestInput field="supplier_tin" value={form.payee_tin} onChange={set("payee_tin")} placeholder="000-000-000-000" />
            </div>
            <div className="form-row">
              <label>Payee address</label>
              <SuggestInput field="supplier_address" value={form.payee_address} onChange={set("payee_address")} />
            </div>
            <div className="form-row">
              <label>Supplier's invoice / billing no.</label>
              <input value={form.invoice_ref} onChange={set("invoice_ref")} placeholder="As printed on the invoice" />
            </div>
            <div className="form-row">
              <label>Invoice date</label>
              <input type="date" value={form.invoice_date} onChange={set("invoice_date")} />
            </div>
            <div className="form-row">
              <label>Invoice amount</label>
              <DecimalInput value={form.invoice_amount} onChange={set("invoice_amount")} placeholder="Whole invoice, for part payments" />
            </div>
            <div className="form-row">
              <label>Due date</label>
              <input type="date" value={form.due_date} onChange={set("due_date")} />
            </div>
            <div className="form-row">
              <label>Cost center</label>
              <select value={form.cost_center} onChange={set("cost_center")}>
                <option value="">—</option>
                {costCenters.map((c) => (
                  <option key={c.id} value={c.name}>{c.name}{c.code ? ` · ${c.code}` : ""}</option>
                ))}
              </select>
              <BudgetLine b={budget} mode={options.budget_check} money={money} />
            </div>
            <div className="form-row">
              <label>Pay by</label>
              <select value={form.preferred_method} onChange={set("preferred_method")}>
                {options.methods.map((m) => (
                  <option key={m.key} value={m.key}>{m.label}</option>
                ))}
              </select>
            </div>
          </div>
          {ewtAllowed && (options.ewt_codes || []).length > 0 && (
            <div className="pay-box pay-ewt">
              <h3>Withholding tax (EWT)</h3>
              <div className="grid grid-2">
                <div className="form-row">
                  <label>Tax code (ATC)</label>
                  <select value={form.ewt_atc} onChange={set("ewt_atc")}>
                    <option value="">No withholding / let Finance decide</option>
                    {options.ewt_codes.map((c) => (
                      <option key={c.atc} value={c.atc}>{c.atc} · {c.rate}% · {c.description}</option>
                    ))}
                  </select>
                </div>
                {ewtCode && (
                  <div className="form-row">
                    <label>Amount subject to tax</label>
                    <DecimalInput value={form.ewt_base} onChange={set("ewt_base")} placeholder={ewt ? String(ewt.base) : ""} />
                    <small className="pay-hint">Leave blank to work it out from the amount.</small>
                  </div>
                )}
              </div>
              {ewtCode && (
                <>
                  <label className="pay-switch">
                    <input type="checkbox" checked={form.ewt_vat === "1"} onChange={(e) => setForm((f) => ({ ...f, ewt_vat: e.target.checked ? "1" : "" }))} />
                    <span>
                      <strong>Supplier is VAT-registered</strong>
                      <small>The amount includes 12% VAT, so the tax is worked out on the amount without VAT.</small>
                    </span>
                  </label>
                  {ewt && (
                    <p className="pay-hint">
                      {ewtCode.atc} at {ewtCode.rate}% on {money(ewt.base)} = <strong>{money(ewt.tax)} withheld</strong> · the payment goes out for <strong>{money(ewt.net)}</strong>. A 2307 is given to the supplier.
                    </p>
                  )}
                </>
              )}
            </div>
          )}
          <div className="form-row">
            <label>Purpose / particulars<span className="pay-req"> *</span></label>
            <textarea rows={2} value={form.purpose} onChange={set("purpose")} required placeholder="What is being paid, e.g. 'December electricity, Meralco account 1234'" />
          </div>
          <FilePicker
            files={files}
            setFiles={setFiles}
            label={editing ? "Add supporting documents" : bill?.has_file ? "More supporting documents (optional)" : "Proof of RFP — supporting documents"}
            required={!editing && !bill?.has_file}
            hint="The invoice, billing statement, quotation, contract or receipt that shows the payment is owed. Photos or PDFs, up to 3 MB each."
          />
          {(po || form.invoice_ref) && (
            <div className={`pay-match ${matchIssues.length ? "pay-match-warn" : "pay-match-ok"}`}>
              <strong>Match:</strong> {po ? `${po.po_number} (left ${money(Math.max(0, poLeft))})` : "no PO"} ·{" "}
              {form.invoice_ref ? `invoice ${form.invoice_ref}${invAmount ? ` (${money(invAmount)})` : ""}` : "no invoice no."} · this request {money(amount)}
              {matchIssues.length ? matchIssues.map((m) => <div key={m}>⚠ {m}</div>) : <span> ✓</span>}
            </div>
          )}
          {error && <div className="error-banner">{error}</div>}
          <div className="modal-actions">
            <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn" disabled={saving}>{saving ? "Sending…" : editing ? "Resend for approval" : "Send for approval"}</button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ---- Check voucher (print) -------------------------------------------------

function Voucher({ r, d, company, logo, onClose }) {
  const { money, formatDateTime } = useAppSettings();
  const steps = r.steps || [];
  const signer = (key) => steps.find((st) => st.step_key === key && st.status === "approved");
  const finance = signer("finance");
  const final = [...steps].reverse().find((st) => st.status === "approved");
  return (
    <div className="modal-backdrop voucher-backdrop" onClick={onClose}>
      <div className="modal modal-wide voucher-modal" onClick={(e) => e.stopPropagation()}>
        <div className="voucher-sheet">
          <header className="voucher-head">
            {logo && <img src={logo} alt="" className="voucher-logo" />}
            <div>
              <h2>{company}</h2>
              <p>{d.method === "check" ? "CHECK VOUCHER" : d.method === "cash" ? "CASH VOUCHER" : "PAYMENT VOUCHER"}</p>
            </div>
            <dl className="voucher-no">
              <dt>Voucher no.</dt><dd>{d.voucher_no}</dd>
              <dt>Date</dt><dd>{(d.check_date || d.released_on || d.issued_at || "").slice(0, 10)}</dd>
              <dt>RFP no.</dt><dd>{r.reference}</dd>
            </dl>
          </header>
          <table className="voucher-grid">
            <tbody>
              <tr><th>Payee</th><td colSpan={3}>{r.payee}{r.payee_tin ? ` · TIN ${r.payee_tin}` : ""}</td></tr>
              {r.payee_address && <tr><th>Address</th><td colSpan={3}>{r.payee_address}</td></tr>}
              <tr><th>Particulars</th><td colSpan={3}>{r.purpose}{r.invoice_ref ? ` (Invoice ${r.invoice_ref})` : ""}{r.po_number ? ` · ${r.po_number}` : ""}</td></tr>
              <tr><th>Cost center</th><td>{r.cost_center || "—"}</td><th>Category</th><td>{r.category_label}</td></tr>
              {Number(r.ewt_amount) > 0 && (
                <>
                  <tr><th>Gross amount</th><td colSpan={3}>{money(r.amount)}</td></tr>
                  <tr><th>Less withholding tax</th><td colSpan={3}>{money(r.ewt_amount)} ({r.ewt_atc}, {Number(r.ewt_rate)}% of {money(r.ewt_base)})</td></tr>
                </>
              )}
              <tr className="voucher-amount"><th>{Number(r.ewt_amount) > 0 ? "Net amount" : "Amount"}</th><td colSpan={3}><strong>{money(d.amount)}</strong></td></tr>
              <tr><th>In words</th><td colSpan={3}>{amountInWords(d.amount)}</td></tr>
              <tr>
                <th>Paid by</th>
                <td colSpan={3}>
                  {METHOD[d.method]}
                  {d.method !== "cash" && d.bank_name ? ` · ${d.bank_name} — ${d.account_name}${d.account_number ? ` (${d.account_number})` : ""}` : ""}
                  {d.method === "check" ? ` · Check no. ${d.check_no} dated ${d.check_date}` : ""}
                  {d.reference ? ` · Ref. ${d.reference}` : ""}
                </td>
              </tr>
            </tbody>
          </table>
          <div className="voucher-signs">
            <div><span>Prepared by</span><strong>{d.issued_by_name || ""}</strong><small>{formatDateTime(d.issued_at)}</small></div>
            <div><span>Checked by</span><strong>{finance?.decided_by_name || ""}</strong><small>{finance ? formatDateTime(finance.decided_at) : ""}</small></div>
            <div><span>Approved by</span><strong>{final?.decided_by_name || ""}</strong><small>{final ? formatDateTime(final.decided_at) : ""}</small></div>
            <div><span>Received by (signature over printed name)</span><strong>{d.released_to || ""}</strong><small>{d.released_on ? `Date: ${d.released_on}` : "Date:"}</small></div>
          </div>
          {d.status === "voided" && <p className="voucher-void">VOID — {d.void_reason}</p>}
        </div>
        <div className="modal-actions voucher-actions">
          <button className="btn btn-secondary" onClick={onClose}>Close</button>
          <button className="btn" onClick={() => window.print()}>Print voucher</button>
        </div>
      </div>
    </div>
  );
}

// ---- One request -------------------------------------------------------------

// The account's book balance now and after this payment, with a warning when
// it would go below the low-balance alert or overdraw the account. A warning
// only: the account may be funded before the check is presented.
function BalanceAfter({ bank, amount, money }) {
  const after = Math.round((Number(bank.balance) - amount) * 100) / 100;
  const overdrawn = after < 0;
  const low = !overdrawn && bank.low_balance_alert != null && after < Number(bank.low_balance_alert);
  return (
    <small className={`pay-hint${overdrawn || low ? " pay-missing" : ""}`}>
      Balance {money(bank.balance)} → {money(after)} after this payment
      {overdrawn ? " — this would overdraw the account; fund it first." : low ? ` — below the low-balance alert of ${money(bank.low_balance_alert)}.` : "."}
    </small>
  );
}

function PayForm({ r, options, onDone }) {
  const { money } = useAppSettings();
  const banks = options.bank_accounts.filter((b) => b.active);
  const [method, setMethod] = useState(r.preferred_method || "check");
  const [bankId, setBankId] = useState(banks[0] ? String(banks[0].id) : "");
  const bank = banks.find((b) => String(b.id) === bankId);
  const [checkNo, setCheckNo] = useState(bank?.next_check_no || "");
  const [checkDate, setCheckDate] = useState(today());
  const [reference, setReference] = useState("");
  const [releasedTo, setReleasedTo] = useState(r.payee);
  const [releasedOn, setReleasedOn] = useState(today());
  const [notes, setNotes] = useState("");
  const [files, setFiles] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (method === "check") setCheckNo(bank?.next_check_no || "");
  }, [bankId, method]); // eslint-disable-line react-hooks/exhaustive-deps

  const submit = async (e) => {
    e.preventDefault();
    setError("");
    if (method !== "check" && files.length === 0) {
      setError("Attach the proof of payment.");
      return;
    }
    setBusy(true);
    try {
      await api.post(`/payments/${r.id}/disburse`, {
        method,
        bank_account_id: method === "cash" ? null : Number(bankId),
        check_no: checkNo,
        check_date: checkDate,
        reference,
        released_to: releasedTo,
        released_on: releasedOn,
        notes,
        files,
      });
      onDone();
    } catch (ex) {
      setError(ex.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="pay-box" onSubmit={submit}>
      <h3>Pay this request</h3>
      {Number(r.ewt_amount) > 0 ? (
        <p className="pay-hint">
          Pay <strong>{money(r.net_amount)}</strong> — {money(r.amount)} less {money(r.ewt_amount)} withholding tax ({r.ewt_atc}), which is kept for the BIR.
        </p>
      ) : (
        <p className="pay-hint">Pay <strong>{money(r.amount)}</strong>.</p>
      )}
      <div className="pay-methods" role="radiogroup" aria-label="Pay by">
        {Object.entries(METHOD).map(([k, label]) => (
          <label key={k} className="pay-method" data-on={method === k ? "1" : "0"}>
            <input type="radio" name="method" value={k} checked={method === k} onChange={() => setMethod(k)} />
            {label}
          </label>
        ))}
      </div>
      <div className="grid grid-2">
        {method !== "cash" && (
          <div className="form-row">
            <label>From bank account</label>
            {banks.length ? (
              <select value={bankId} onChange={(e) => setBankId(e.target.value)} required>
                {banks.map((b) => (
                  <option key={b.id} value={b.id}>{b.bank_name} — {b.account_name}{b.account_number ? ` (${b.account_number})` : ""}</option>
                ))}
              </select>
            ) : (
              <p className="pay-hint">No bank account set up — add one under Payments → Settings.</p>
            )}
            {bank?.tracked && <BalanceAfter bank={bank} amount={Number(r.net_amount ?? r.amount)} money={money} />}
          </div>
        )}
        {method === "check" && (
          <>
            <div className="form-row">
              <label>Check no.</label>
              <input value={checkNo} onChange={(e) => setCheckNo(e.target.value.replace(/\D/g, ""))} inputMode="numeric" required />
              {bank?.next_booklet_ref && <small className="pay-hint">Next unused check, from booklet {bank.next_booklet_ref}.</small>}
              {bank?.has_booklets && !bank?.next_booklet_ref && <small className="pay-hint pay-missing">No unused checks left in this account's booklets — record a new booklet.</small>}
            </div>
            <div className="form-row">
              <label>Check date</label>
              <input type="date" value={checkDate} onChange={(e) => setCheckDate(e.target.value)} required />
              {checkDate > today() && (
                <small className="pay-hint pay-pdc-hint">
                  Post-dated check. It will be on Payments → Post-dated checks until it clears, and Finance is e-mailed {options.pdc_remind_days ?? 3} day
                  {(options.pdc_remind_days ?? 3) === 1 ? "" : "s"} before {checkDate} to have the funds ready.
                </small>
              )}
            </div>
          </>
        )}
        {method === "bank_transfer" && (
          <div className="form-row">
            <label>Transfer reference no.</label>
            <input value={reference} onChange={(e) => setReference(e.target.value)} required />
          </div>
        )}
        {method === "cash" && (
          <div className="form-row">
            <label>Voucher / OR no. (optional)</label>
            <input value={reference} onChange={(e) => setReference(e.target.value)} />
          </div>
        )}
        {method !== "check" && (
          <>
            <div className="form-row">
              <label>{method === "cash" ? "Received by" : "Paid to"}</label>
              <input value={releasedTo} onChange={(e) => setReleasedTo(e.target.value)} required />
            </div>
            <div className="form-row">
              <label>Date paid</label>
              <input type="date" value={releasedOn} onChange={(e) => setReleasedOn(e.target.value)} required />
            </div>
          </>
        )}
      </div>
      <div className="form-row">
        <label>Notes</label>
        <input value={notes} onChange={(e) => setNotes(e.target.value)} />
      </div>
      <FilePicker
        files={files}
        setFiles={setFiles}
        label="Proof of payment"
        required={method !== "check"}
        hint={
          method === "check"
            ? "Optional now — required when the check is released (signed voucher or the payee's official receipt)."
            : method === "cash"
              ? "The signed voucher or acknowledgement receipt."
              : "The bank's transfer confirmation or screenshot."
        }
      />
      {error && <div className="error-banner">{error}</div>}
      <div className="modal-actions">
        <button className="btn" disabled={busy || (method !== "cash" && !banks.length)}>
          {busy ? "Saving…" : method === "check" ? "Issue check" : "Record payment"}
        </button>
      </div>
    </form>
  );
}

function ReleaseForm({ d, r, hasProof, onDone }) {
  const [releasedTo, setReleasedTo] = useState(r.payee);
  const [releasedOn, setReleasedOn] = useState(today());
  const [files, setFiles] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (e) => {
    e.preventDefault();
    setError("");
    if (!hasProof && files.length === 0) {
      setError("Attach the proof of payment — the signed voucher or the payee's official receipt.");
      return;
    }
    setBusy(true);
    try {
      await api.put(`/payments/disbursements/${d.id}/release`, { released_to: releasedTo, released_on: releasedOn, files });
      onDone();
    } catch (ex) {
      setError(ex.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="pay-box" onSubmit={submit}>
      <h3>Release check no. {d.check_no}</h3>
      <div className="grid grid-2">
        <div className="form-row">
          <label>Received by</label>
          <input value={releasedTo} onChange={(e) => setReleasedTo(e.target.value)} required />
        </div>
        <div className="form-row">
          <label>Date released</label>
          <input type="date" value={releasedOn} onChange={(e) => setReleasedOn(e.target.value)} required />
        </div>
      </div>
      <FilePicker files={files} setFiles={setFiles} label="Proof of payment" required={!hasProof} hint="The signed voucher, or the payee's official / acknowledgement receipt." />
      {error && <div className="error-banner">{error}</div>}
      <div className="modal-actions">
        <button className="btn" disabled={busy}>{busy ? "Saving…" : "Mark released"}</button>
      </div>
    </form>
  );
}

// The request beside its purchase order and the supplier's invoice: how much
// each is for, what other requests already take from it, and what is left.
function MatchPanel({ r }) {
  const { money } = useAppSettings();
  const { po, invoice } = r.match;
  const amount = Number(r.amount);
  const live = !["cancelled", "rejected"].includes(r.status);
  const rows = [];
  if (po) {
    const left = po.amount - po.requested_elsewhere - (live ? amount : 0);
    rows.push({
      key: "po",
      label: `Purchase order ${po.po_number}`,
      sub: `${po.vendor_name} · ${po.status}`,
      total: po.amount,
      others: po.others,
      elsewhere: po.requested_elsewhere,
      left,
    });
  }
  if (invoice) {
    rows.push({
      key: "inv",
      label: `Supplier's invoice ${invoice.ref}`,
      sub: invoice.date ? `dated ${invoice.date}` : "date not given",
      total: invoice.amount,
      others: invoice.others,
      elsewhere: invoice.requested_elsewhere,
      left: invoice.amount == null ? null : invoice.amount - invoice.requested_elsewhere - (live ? amount : 0),
    });
  }
  const payeeOff = po && po.vendor_name && r.payee.trim().toLowerCase() !== po.vendor_name.trim().toLowerCase();
  return (
    <section className="pay-section">
      <div className="pay-section-head"><h3>Matched to</h3></div>
      <div className="table-wrap">
        <table className="stack-on-phone pay-table pay-match-table">
          <thead>
            <tr><th>Document</th><th className="num">Amount</th><th className="num">Other requests</th><th className="num">This request</th><th className="num">Left</th></tr>
          </thead>
          <tbody>
            {rows.map((x) => (
              <tr key={x.key}>
                <td><strong>{x.label}</strong><div className="pay-sub">{x.sub}</div></td>
                <td className="num">{x.total == null ? "—" : money(x.total)}</td>
                <td className="num">
                  {money(x.elsewhere)}
                  {x.others.length > 0 && <div className="pay-sub">{x.others.map((o) => `${o.reference} (${STATUS[o.status]?.label || o.status})`).join(", ")}</div>}
                </td>
                <td className="num">{money(amount)}</td>
                <td className={`num ${x.left != null && x.left < -0.001 ? "pay-missing" : ""}`}>{x.left == null ? "—" : money(x.left)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {payeeOff && <p className="pay-hint pay-missing">The payee ({r.payee}) is not the PO's supplier ({po.vendor_name}).</p>}
    </section>
  );
}

function RequestDetail({ id, options, onClose, onChanged, onEdit, onOpen, onOpenSupplier, branding }) {
  const { money, formatDateTime } = useAppSettings();
  const [r, setR] = useState(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [voucher, setVoucher] = useState(null);
  const [moreFiles, setMoreFiles] = useState([]);
  const [moreKind, setMoreKind] = useState(null);
  const [wh, setWh] = useState(null); // withholding being set { ewt_atc, ewt_vat, ewt_base }

  const load = useCallback(() => {
    api.get(`/payments/${id}`).then(setR).catch((ex) => setError(ex.message));
  }, [id]);
  useEffect(load, [load]);

  const changed = () => {
    load();
    onChanged();
  };

  const refile = async () => {
    if (!window.confirm(`Cancel ${r.reference} and file a fresh request from the ${r.source === "cash_advance" ? "cash advance" : "expense report"} as it stands now?`)) return;
    setError("");
    setBusy(true);
    try {
      const out = await api.post(`/payments/${r.id}/refile`, {});
      onChanged();
      if (out.refiled) onOpen(out.refiled.id);
      else {
        load();
        setError(out.message);
      }
    } catch (ex) {
      setError(ex.message);
    } finally {
      setBusy(false);
    }
  };

  const act = async (fn) => {
    setError("");
    setBusy(true);
    try {
      await fn();
      setNote("");
      changed();
    } catch (ex) {
      setError(ex.message);
    } finally {
      setBusy(false);
    }
  };

  const decide = (decision) =>
    act(async () => {
      if (decision === "rejected" && note.trim().length < 3) throw new Error("Say what needs fixing before you return it.");
      await api.put(`/payments/${id}/decision`, { decision, note });
    });
  const cancel = () => {
    const reason = window.prompt("Why is this request being cancelled?");
    if (reason === null) return;
    act(() => api.post(`/payments/${id}/cancel`, { reason }));
  };
  const clear = (d) => {
    const on = window.prompt(`Date check no. ${d.check_no} cleared (YYYY-MM-DD)`, today());
    if (on === null) return;
    act(() => api.put(`/payments/disbursements/${d.id}/clear`, { cleared_on: on }));
  };
  const voidIt = (d) => {
    const reason = window.prompt(`Void ${d.method === "check" ? `check no. ${d.check_no}` : d.voucher_no}? Say why (spoiled, lost, stale, wrong amount…). The request goes back to "Ready to pay".`);
    if (reason === null) return;
    act(() => api.put(`/payments/disbursements/${d.id}/void`, { reason }));
  };
  const uploadMore = () =>
    act(async () => {
      await api.post(`/payments/${id}/files`, { kind: moreKind, files: moreFiles });
      setMoreFiles([]);
      setMoreKind(null);
    });

  if (!r) {
    return (
      <div className="modal-backdrop" onClick={onClose}>
        <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
          {error ? <div className="error-banner">{error}</div> : <p>Loading…</p>}
          <div className="modal-actions"><button className="btn btn-secondary" onClick={onClose}>Close</button></div>
        </div>
      </div>
    );
  }

  const support = r.files.filter((f) => f.kind === "support");
  const live = r.disbursements.find((d) => d.status !== "voided");
  const proofOf = (d) => r.files.filter((f) => f.kind === "proof" && f.disbursement_id === d.id);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal modal-wide pay-detail" onClick={(e) => e.stopPropagation()}>
        <div className="pay-detail-head">
          <div>
            <h2>{r.reference}</h2>
            <p className="subtitle">{r.category_label}{r.source === "petty_cash" ? " · from the petty cash fund" : r.source !== "manual" ? " · filed automatically on approval" : ""}</p>
          </div>
          <div className="pay-detail-amount">
            <strong>{money(r.amount)}</strong>
            {Number(r.ewt_amount) > 0 && <small className="pay-sub">net {money(r.net_amount)} after {money(r.ewt_amount)} tax</small>}
            <StatusBadge status={r.status} />
          </div>
        </div>

        <PaymentRoute r={r} />

        {r.can_sign && (
          <div className="pay-box pay-decide">
            <h3>Your approval — {r.current_step_label}</h3>
            <div className="form-row">
              <label>Note (required to return it)</label>
              <textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional when approving" />
            </div>
            <div className="modal-actions">
              <button className="btn btn-danger" disabled={busy} onClick={() => decide("rejected")}>Return for changes</button>
              <button className="btn" disabled={busy} onClick={() => decide("approved")}>Approve</button>
            </div>
          </div>
        )}
        {r.sign_blocked && <p className="pay-hint pay-blocked">{r.sign_blocked}</p>}

        <dl className="pay-facts">
          <div><dt>Payee</dt><dd>{r.payee}{r.payee_supplier_id ? (
            options.me.seesAll ? (
              <small> · <a href={`/payments/suppliers?supplier=${r.payee_supplier_id}`} onClick={(e) => { e.preventDefault(); onOpenSupplier(r.payee_supplier_id); }}>🔗 supplier record</a></small>
            ) : <small> · 🔗 supplier record</small>
          ) : null}{r.payee_tin ? <small> · TIN {r.payee_tin}</small> : null}{r.payee_address ? <small><br />{r.payee_address}</small> : null}</dd></div>
          <div><dt>For</dt><dd>{r.purpose}</dd></div>
          {r.invoice_ref && (
            <div>
              <dt>Supplier's invoice</dt>
              <dd>{r.invoice_ref}{r.invoice_date ? ` · dated ${r.invoice_date}` : ""}{r.invoice_amount != null ? ` · ${money(r.invoice_amount)}` : ""}</dd>
            </div>
          )}
          {r.bill && (
            <div>
              <dt>Supplier bill</dt>
              <dd>
                {r.bill.bill_no} · {money(r.bill.amount)} · {money(r.bill.paid)} paid · {money(r.bill.balance)} owed
                {options.me.seesAll && <small> · <a href={`/payments/bills?bill=${r.bill.id}`}>open the bill</a></small>}
              </dd>
            </div>
          )}
          {r.due_date && <div><dt>Due</dt><dd>{r.due_date}</dd></div>}
          {r.cost_center && <div><dt>Cost center</dt><dd>{r.cost_center}</dd></div>}
          {Number(r.ewt_amount) > 0 && (
            <div>
              <dt>Withholding tax</dt>
              <dd>
                {r.ewt_atc} at {Number(r.ewt_rate)}% on {money(r.ewt_base)}{r.ewt_vat ? " (amount without VAT)" : ""} = {money(r.ewt_amount)} · paid out {money(r.net_amount)}
              </dd>
            </div>
          )}
          {r.preferred_method && <div><dt>Pay by</dt><dd>{METHOD[r.preferred_method]}</dd></div>}
          {r.po_number && <div><dt>Purchase order</dt><dd>{r.po_number}{r.po_vendor ? ` · ${r.po_vendor}` : ""}</dd></div>}
          {r.cash_advance_reference && <div><dt>Cash advance</dt><dd>{r.cash_advance_reference}</dd></div>}
          {r.expense_report_title && <div><dt>Expense report</dt><dd>{r.expense_report_title}</dd></div>}
          {r.petty_cash && (
            <div>
              <dt>Petty cash</dt>
              <dd>
                {r.petty_cash.fund_name} · {{ fund: "opening float", top_up: "top-up", replenish: "replenishment" }[r.petty_cash.kind] || r.petty_cash.kind}
                {(options.me.seesAll || options.petty_cash?.custodian_of > 0) && <small> · <a href={`/payments/petty-cash?fund=${r.petty_cash.fund_id}`}>open the fund</a></small>}
              </dd>
            </div>
          )}
          <div><dt>Filed by</dt><dd>{r.requested_by_name || (r.source !== "manual" ? "The app, on approval" : "—")} · {formatDateTime(r.submitted_at)}</dd></div>
        </dl>

        {r.petty_cash?.vouchers?.length > 0 && (
          <div className="table-wrap">
            <table className="stack-on-phone">
              <thead><tr><th>Voucher</th><th>Paid to</th><th>For</th><th className="num">Amount</th><th>Receipt</th></tr></thead>
              <tbody>
                {r.petty_cash.vouchers.map((v) => (
                  <tr key={v.id}>
                    <td>{v.voucher_no}<div className="pay-sub">{v.voucher_date}</div></td>
                    <td data-label="Paid to">{v.payee}{v.description ? <div className="pay-sub">{v.description}</div> : null}</td>
                    <td data-label="For">{v.category}{v.project ? <div className="pay-sub">📁 {v.project}</div> : null}</td>
                    <td className="num" data-label="Amount">{money(v.amount)}</td>
                    <td data-label="Receipt">
                      {v.has_file
                        ? <button type="button" className="link-button" onClick={() => downloadFile(`/payments/petty-cash/vouchers/${v.id}/file`, v.receipt_ref || v.voucher_no).catch((ex) => setError(ex.message))}>{v.receipt_ref || "view"}</button>
                        : <span className="pay-sub">None — {v.no_receipt_reason}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {r.link_problem && (
          <div className="pay-alert pay-alert-warn">
            <strong>No longer matches its record.</strong> {r.link_problem}. It cannot be approved or paid as it stands
            {r.source === "manual"
              ? " — have the requester fix it (return it to them) or cancel it."
              : r.can_refile
                ? " — file it again from the record as it is now, or cancel it."
                : "; Finance can file it again from the record."}
          </div>
        )}

        {r.budget?.budgeted && (
          <div className={`pay-alert ${r.budget.over ? "pay-alert-warn" : "pay-alert-info"}`}>
            <strong>Budget — {r.budget.name} {r.budget.year}:</strong> {money(r.budget.spent)} of {money(r.budget.budget)} used by other spending; with this request {money(r.budget.after)}
            {r.budget.over ? ` — over by ${money(r.budget.over_by)}.` : ` — ${money(r.budget.budget - r.budget.after)} left.`}
          </div>
        )}

        {r.can_set_withholding && !wh && (
          <p className="pay-hint">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setWh({ ewt_atc: r.ewt_atc || "", ewt_vat: Boolean(r.ewt_vat), ewt_base: "" })}>
              {Number(r.ewt_amount) > 0 ? "Change withholding tax" : "Add withholding tax"}
            </button>{" "}
            Finance sets the tax code before paying; the payment then goes out net of the tax.
          </p>
        )}
        {wh && (
          <div className="pay-box pay-ewt">
            <h3>Withholding tax</h3>
            <div className="grid grid-2">
              <div className="form-row">
                <label>Tax code (ATC)</label>
                <select value={wh.ewt_atc} onChange={(e) => setWh({ ...wh, ewt_atc: e.target.value })}>
                  <option value="">No withholding</option>
                  {(options.ewt_codes || []).map((c) => <option key={c.atc} value={c.atc}>{c.atc} · {c.rate}% · {c.description}</option>)}
                </select>
              </div>
              {wh.ewt_atc && (
                <div className="form-row">
                  <label>Amount subject to tax</label>
                  <DecimalInput value={wh.ewt_base} onChange={(e) => setWh({ ...wh, ewt_base: e.target.value })} placeholder="Worked out from the amount" />
                </div>
              )}
            </div>
            {wh.ewt_atc && (
              <label className="pay-switch">
                <input type="checkbox" checked={wh.ewt_vat} onChange={(e) => setWh({ ...wh, ewt_vat: e.target.checked })} />
                <span><strong>Supplier is VAT-registered</strong><small>Tax on the amount without the 12% VAT.</small></span>
              </label>
            )}
            {(() => {
              const code = (options.ewt_codes || []).find((c) => c.atc === wh.ewt_atc);
              const pv = ewtPreview(Number(r.amount), code, wh.ewt_vat, Number(String(wh.ewt_base).replace(/,/g, "")) || 0, options.vat_rate);
              return pv ? <p className="pay-hint">{money(pv.tax)} withheld · pay out {money(pv.net)}</p> : null;
            })()}
            <div className="modal-actions">
              <button className="btn btn-secondary" onClick={() => setWh(null)}>Cancel</button>
              <button className="btn" disabled={busy} onClick={() => act(async () => { await api.put(`/payments/${r.id}/withholding`, wh); setWh(null); })}>Save</button>
            </div>
          </div>
        )}

        {(r.match?.po || r.match?.invoice) && <MatchPanel r={r} />}

        <section className="pay-section">
          <div className="pay-section-head">
            <h3>Proof of RFP — supporting documents</h3>
            {r.can_add_support && moreKind !== "support" && (
              <button className="btn btn-secondary btn-sm" onClick={() => { setMoreKind("support"); setMoreFiles([]); }}>Add documents</button>
            )}
          </div>
          <SavedFiles
            requestId={r.id}
            files={support}
            canRemove={(f) => ["pending", "rejected"].includes(r.status) && (f.uploaded_by === undefined || true) && r.mine}
            onChanged={changed}
          />
          {r.source !== "manual" && support.length === 0 && (
            <p className="pay-hint">The receipts are on the {r.cash_advance_reference ? "cash advance" : "expense report"} this request came from.</p>
          )}
          {moreKind === "support" && (
            <div className="pay-box">
              <FilePicker files={moreFiles} setFiles={setMoreFiles} label="Supporting documents" required />
              <div className="modal-actions">
                <button className="btn btn-secondary" onClick={() => setMoreKind(null)}>Cancel</button>
                <button className="btn" disabled={busy || !moreFiles.length} onClick={uploadMore}>Upload</button>
              </div>
            </div>
          )}
        </section>

        {(r.disbursements.length > 0 || r.can_pay) && (
          <section className="pay-section">
            <h3>Payment</h3>
            {r.disbursements.map((d) => {
              const proof = proofOf(d);
              const isLive = live && d.id === live.id;
              return (
                <div key={d.id} className="pay-disb" data-status={d.status}>
                  <div className="pay-disb-head">
                    <strong>{d.voucher_no}</strong>
                    <span className={`badge badge-${DISB_STATUS[d.status].badge}`}>{DISB_STATUS[d.status].label}</span>
                    {d.method === "check" && d.check_date > String(d.issued_at).slice(0, 10) && <span className="badge badge-pending">Post-dated</span>}
                    <span className="pay-disb-amt">{money(d.amount)}</span>
                  </div>
                  <p className="pay-disb-line">
                    {METHOD[d.method]}
                    {d.bank_name ? ` · ${d.bank_name} — ${d.account_name}` : ""}
                    {d.method === "check" ? ` · Check no. ${d.check_no}, dated ${d.check_date}` : ""}
                    {d.booklet_ref ? ` · booklet ${d.booklet_ref}` : ""}
                    {d.reference ? ` · Ref. ${d.reference}` : ""}
                  </p>
                  <ul className="pay-disb-trail">
                    <li>Issued by <strong>{d.issued_by_name || "—"}</strong> · {formatDateTime(d.issued_at)}</li>
                    {d.released_on && <li>Released to <strong>{d.released_to}</strong> on {d.released_on}{d.released_by_name ? ` · recorded by ${d.released_by_name}` : ""}</li>}
                    {d.cleared_on && <li>Cleared on {d.cleared_on}{d.cleared_by_name ? ` · recorded by ${d.cleared_by_name}` : ""}</li>}
                    {d.voided_at && <li className="pay-void">Voided by <strong>{d.voided_by_name || "—"}</strong> · {formatDateTime(d.voided_at)} — “{d.void_reason}”</li>}
                    {d.notes && <li>Note: {d.notes}</li>}
                  </ul>
                  <div className="pay-subhead">Proof of payment</div>
                  <SavedFiles requestId={r.id} files={proof} canRemove={() => d.status === "issued" && options.me.pays} onChanged={changed} />
                  <div className="pay-disb-actions">
                    <button className="btn btn-secondary btn-sm" onClick={() => setVoucher(d)}>Print voucher</button>
                    {isLive && r.can_add_proof && moreKind !== "proof" && (
                      <button className="btn btn-secondary btn-sm" onClick={() => { setMoreKind("proof"); setMoreFiles([]); }}>Add proof</button>
                    )}
                    {isLive && r.can_clear && <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => clear(d)}>Mark cleared</button>}
                    {isLive && r.can_void && <button className="btn btn-danger btn-sm" disabled={busy} onClick={() => voidIt(d)}>Void</button>}
                  </div>
                  {isLive && moreKind === "proof" && (
                    <div className="pay-box">
                      <FilePicker files={moreFiles} setFiles={setMoreFiles} label="Proof of payment" required />
                      <div className="modal-actions">
                        <button className="btn btn-secondary" onClick={() => setMoreKind(null)}>Cancel</button>
                        <button className="btn" disabled={busy || !moreFiles.length} onClick={uploadMore}>Upload</button>
                      </div>
                    </div>
                  )}
                  {isLive && r.can_release && <ReleaseForm d={d} r={r} hasProof={proof.length > 0} onDone={changed} />}
                </div>
              );
            })}
            {r.can_pay && <PayForm r={r} options={options} onDone={changed} />}
          </section>
        )}
        {r.status === "approved" && !r.can_pay && options.me.pays && r.mine && (
          <p className="pay-hint pay-blocked">You filed this request or are being paid by it, so someone else in Finance has to pay it out.</p>
        )}

        {error && <div className="error-banner">{error}</div>}
        <div className="modal-actions">
          {r.can_cancel && <button className="btn btn-danger" disabled={busy} onClick={cancel}>Cancel request</button>}
          {r.can_refile && (r.link_problem || ["rejected", "cancelled"].includes(r.status)) && (
            <button className="btn btn-secondary" disabled={busy} onClick={refile}>File again from {r.source === "cash_advance" ? "the cash advance" : "the expense report"}</button>
          )}
          {r.can_edit && <button className="btn btn-secondary" onClick={() => onEdit(r)}>Fix and resend</button>}
          <button className="btn btn-secondary" onClick={onClose}>Close</button>
        </div>
        {voucher && <Voucher r={r} d={voucher} company={branding.company} logo={branding.logo} onClose={() => setVoucher(null)} />}
      </div>
    </div>
  );
}

// ---- Register ------------------------------------------------------------------

function Register({ options, onOpen }) {
  const { money } = useAppSettings();
  const first = today().slice(0, 8) + "01";
  const [f, setF] = useState({ from: first, to: today(), method: "", status: "", bank: "", q: "" });
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [banks, setBanks] = useState([]);
  const qs = useMemo(() => new URLSearchParams(Object.entries(f).filter(([, v]) => v)).toString(), [f]);
  useEffect(() => {
    api.get(`/payments/register?${qs}`).then(setData).catch((ex) => setError(ex.message));
  }, [qs]);
  useEffect(() => {
    api.get("/payments/settings").then((s) => setBanks(s.bank_accounts)).catch(() => {});
  }, []);
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  return (
    <div className="card">
      <CardHead icon="table" title="Payment register" subtitle="Every check, transfer and cash payment — who issued it, who received it, and the proof." >
        <button className="btn btn-secondary btn-sm" onClick={() => downloadFile(`/payments/register.csv?${qs}`, "payment-register.csv").catch((ex) => setError(ex.message))}>
          Export to Excel (CSV)
        </button>
      </CardHead>
      <div className="form-inline pay-filters">
        <div className="form-row"><label>From</label><input type="date" value={f.from} onChange={set("from")} /></div>
        <div className="form-row"><label>To</label><input type="date" value={f.to} onChange={set("to")} /></div>
        <div className="form-row">
          <label>Method</label>
          <select value={f.method} onChange={set("method")}>
            <option value="">All</option>
            {Object.entries(METHOD).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </div>
        <div className="form-row">
          <label>Status</label>
          <select value={f.status} onChange={set("status")}>
            <option value="">All</option>
            {Object.entries(DISB_STATUS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
          </select>
        </div>
        <div className="form-row">
          <label>Bank account</label>
          <select value={f.bank} onChange={set("bank")}>
            <option value="">All</option>
            {banks.map((b) => <option key={b.id} value={b.id}>{b.bank_name} — {b.account_name}</option>)}
          </select>
        </div>
        <div className="form-row"><label>Search</label><input value={f.q} onChange={set("q")} placeholder="Voucher, check no., payee…" /></div>
      </div>
      {error && <div className="error-banner">{error}</div>}
      {data && (
        <>
          <div className="grid grid-4 tiles pay-tiles">
            <StatTile icon="coins" tone="green" value={money(data.totals.paid)} label="Paid out" hint={`${data.totals.count} payment${data.totals.count === 1 ? "" : "s"}`} />
            <StatTile icon="receipt" tone="amber" value={money(data.totals.issued_not_released)} label="Checks issued, not released" />
            <StatTile icon="building" tone="blue" value={money(data.totals.outstanding_checks)} label="Checks not yet cleared" />
            <StatTile icon="alert" tone="red" value={money(data.totals.voided)} label="Voided" />
          </div>
          {data.rows.length === 0 ? (
            <p className="subtitle">No payments in this period.</p>
          ) : (
            <div className="table-wrap">
              <table className="stack-on-phone pay-table">
                <thead>
                  <tr>
                    <th>Voucher</th><th>Date</th><th>Payee</th><th>Method</th><th>Check / ref.</th><th className="num">Amount</th><th>Status</th><th>Proof</th>
                  </tr>
                </thead>
                <tbody>
                  {data.rows.map((d) => (
                    <tr key={d.id} className="pay-row" data-status={d.status} onClick={() => onOpen(d.request_id)}>
                      <td>
                        <strong>{d.voucher_no}</strong>
                        <div className="pay-sub">{d.request_reference}{d.po_number ? ` · ${d.po_number}` : ""}{d.invoice_ref ? ` · Inv. ${d.invoice_ref}` : ""}</div>
                      </td>
                      <td>{d.released_on || d.check_date || d.issued_at.slice(0, 10)}</td>
                      <td>{d.payee}<div className="pay-sub">{d.purpose}</div></td>
                      <td>{METHOD[d.method]}{d.bank_name ? <div className="pay-sub">{d.bank_name}</div> : null}</td>
                      <td>{d.check_no ? `No. ${d.check_no}` : d.reference || "—"}</td>
                      <td className="num">{money(d.amount)}</td>
                      <td><span className={`badge badge-${DISB_STATUS[d.status].badge}`}>{DISB_STATUS[d.status].label}</span>{d.released_to && <div className="pay-sub">to {d.released_to}</div>}</td>
                      <td>{d.proof_count > 0 ? `📎 ${d.proof_count}` : <span className="pay-missing">none</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ---- Settings ------------------------------------------------------------------

const BANK_EMPTY = { bank_name: "", account_name: "", account_number: "", next_check_no: "", active: true, balance_forwarded: "", balance_as_of: "", low_balance_alert: "" };

function Settings({ onChanged, onOpen }) {
  const { money } = useAppSettings();
  const [s, setS] = useState(null);
  const [limit, setLimit] = useState("");
  const [skip, setSkip] = useState(false);
  const [skipFin, setSkipFin] = useState(false);
  const [remind, setRemind] = useState("3");
  const [budgetMode, setBudgetMode] = useState("warn");
  const [bank, setBank] = useState(null);
  const [ledgerId, setLedgerId] = useState(null);
  const [reconId, setReconId] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const load = () =>
    api.get("/payments/settings").then((x) => {
      setS(x);
      setLimit(String(x.admin_threshold));
      setSkip(Boolean(x.skip_manager));
      setSkipFin(Boolean(x.skip_finance));
      setRemind(String(x.pdc_remind_days ?? 3));
      setBudgetMode(x.budget_check || "warn");
    }).catch((ex) => setError(ex.message));
  useEffect(() => {
    load();
  }, []);
  const saveLimit = async (e) => {
    e.preventDefault();
    setError("");
    try {
      await api.put("/payments/settings", { admin_threshold: limit, skip_manager: skip, skip_finance: skipFin, pdc_remind_days: remind, budget_check: budgetMode });
      setNotice("Approval settings saved.");
      load();
      onChanged();
    } catch (ex) {
      setError(ex.message);
    }
  };
  const saveBank = async (e) => {
    e.preventDefault();
    setError("");
    try {
      if (bank.id) await api.put(`/payments/bank-accounts/${bank.id}`, bank);
      else await api.post("/payments/bank-accounts", bank);
      setBank(null);
      load();
      onChanged();
    } catch (ex) {
      setError(ex.message);
    }
  };
  if (!s) return <div className="card">{error ? <div className="error-banner">{error}</div> : "Loading…"}</div>;
  return (
    <>
      <div className="card">
        <CardHead icon="shield" title="Approval route" subtitle="Who signs a request before Finance pays it." />
        <form onSubmit={saveLimit}>
          <label className="pay-switch">
            <input type="checkbox" checked={skip} onChange={(e) => setSkip(e.target.checked)} disabled={!s.can_edit_limit} />
            <span>
              <strong>Bypass manager approval</strong>
              <small>New requests skip the requester's manager and go straight to Finance. Requests made from an approved cash advance or expense report are not affected.</small>
            </span>
          </label>
          {s.can_edit_limit && (
            <label className="pay-switch">
              <input type="checkbox" checked={skipFin} onChange={(e) => setSkipFin(e.target.checked)} />
              <span>
                <strong>Bypass Finance approval</strong>
                <small>
                  New requests skip the Finance signature; Finance still issues the payment. If manager approval is also bypassed (or the requester has no manager), an Admin approves every request, whatever the amount.
                  Requests made from an approved cash advance or expense report are not affected. Only Admins see this switch.
                </small>
              </span>
            </label>
          )}
          <div className="form-inline">
            <div className="form-row">
              <label>Admin also approves from</label>
              <DecimalInput value={limit} onChange={(e) => setLimit(e.target.value)} disabled={!s.can_edit_limit} />
            </div>
            <div className="form-row">
              <label>Post-dated check reminder (days before)</label>
              <input type="number" min="0" max="60" step="1" value={remind} onChange={(e) => setRemind(e.target.value)} disabled={!s.can_edit_limit} />
            </div>
            <div className="form-row">
              <label>Budget check</label>
              <select value={budgetMode} onChange={(e) => setBudgetMode(e.target.value)} disabled={!s.can_edit_limit}>
                <option value="warn">Warn when over the cost centre's budget</option>
                <option value="block">Refuse requests that go over</option>
                <option value="off">Off</option>
              </select>
            </div>
            {s.can_edit_limit && <button className="btn">Save</button>}
          </div>
        </form>
        <p className="pay-hint">
          Now: {routeText(s.skip_manager, s.skip_finance, false)} for requests under {money(s.admin_threshold)};{" "}
          {routeText(s.skip_manager, s.skip_finance, true)} from {money(s.admin_threshold)}.
          {" "}An Admin can act for Finance at every step: approving, issuing checks, recording transfers and cash, release, clear and void.
          {!s.can_edit_limit && " Only an Admin can change this."}
        </p>
        {notice && <p className="success-banner">{notice}</p>}
      </div>
      <div className="card">
        <CardHead icon="building" title="Bank accounts" subtitle="The company accounts checks and transfers are paid from. Set an account's balance forwarded to track its balance; the next check number fills in by itself when a check is issued.">
          {s.can_edit_banks && <button className="btn btn-sm" onClick={() => setBank({ ...BANK_EMPTY })}>Add account</button>}
        </CardHead>
        {s.bank_accounts.length === 0 ? (
          <p className="subtitle">No bank accounts yet.</p>
        ) : (
          <div className="table-wrap">
            <table className="stack-on-phone">
              <thead><tr><th>Account</th><th className="num">Balance</th><th>Status</th><th aria-label="Actions" /></tr></thead>
              <tbody>
                {s.bank_accounts.map((b) => (
                  <tr key={b.id}>
                    <td style={{ minWidth: 200 }}>
                      {b.bank_name} — {b.account_name}
                      <div className="pay-sub">{b.account_number ? `Account no. ${b.account_number}` : "No account no."}{b.next_check_no ? ` · next check ${b.next_check_no}` : ""}</div>
                    </td>
                    <td className="num">
                      {b.tracked ? (
                        <>
                          <span className={b.low ? "pay-missing" : ""}>{money(b.balance)}</span>
                          <div className="pay-sub">forwarded {money(b.balance_forwarded)} on {b.balance_as_of}</div>
                          {b.low_balance_alert != null && <div className="pay-sub">alert below {money(b.low_balance_alert)}</div>}
                          <div className="pay-sub">{b.last_reconciled ? `reconciled to ${b.last_reconciled}` : "never reconciled"}</div>
                        </>
                      ) : (
                        <span className="pay-sub">Not tracked</span>
                      )}
                    </td>
                    <td>
                      <span className={`badge badge-${b.active ? "active" : "cancelled"}`}>{b.active ? "Active" : "Closed"}</span>
                      {b.active && b.low && <span className="badge badge-rejected" style={{ marginLeft: 4 }}>{b.balance < 0 ? "Overdrawn" : "Low"}</span>}
                    </td>
                    <td className="pay-actions-cell">
                      {b.tracked && <button className="btn btn-secondary btn-sm" onClick={() => setLedgerId(b.id)}>Ledger</button>}{" "}
                      {b.tracked && <button className="btn btn-secondary btn-sm" onClick={() => setReconId(b.id)}>Reconcile</button>}{" "}
                      {!b.tracked && b.active && <span className="pay-sub" style={{ whiteSpace: "normal" }}>Enter the balance forwarded (Edit) to start the ledger and reconciliation </span>}
                      {s.can_edit_banks && (
                        <button
                          className="btn btn-secondary btn-sm"
                          onClick={() =>
                            setBank({
                              ...b,
                              account_number: b.account_number || "",
                              next_check_no: b.next_check_no || "",
                              balance_forwarded: b.balance_forwarded ?? "",
                              balance_as_of: b.balance_as_of || "",
                              low_balance_alert: b.low_balance_alert ?? "",
                            })
                          }
                        >
                          Edit
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {error && <div className="error-banner">{error}</div>}
      </div>
      {bank && (
        <div className="modal-backdrop" onClick={() => setBank(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2 style={{ marginTop: 0 }}>{bank.id ? "Edit bank account" : "Add bank account"}</h2>
            <form onSubmit={saveBank}>
              <div className="form-row"><label>Bank</label><input value={bank.bank_name} onChange={(e) => setBank({ ...bank, bank_name: e.target.value })} required placeholder="e.g. BDO" /></div>
              <div className="form-row"><label>Account name</label><input value={bank.account_name} onChange={(e) => setBank({ ...bank, account_name: e.target.value })} required placeholder="e.g. Current account — Operations" /></div>
              <div className="form-row"><label>Account no.</label><input value={bank.account_number} onChange={(e) => setBank({ ...bank, account_number: e.target.value })} /></div>
              <div className="form-row"><label>Next check no.</label><input value={bank.next_check_no} inputMode="numeric" onChange={(e) => setBank({ ...bank, next_check_no: e.target.value.replace(/\D/g, "") })} /></div>
              <div className="grid grid-2">
                <div className="form-row">
                  <label>Balance forwarded</label>
                  <DecimalInput value={bank.balance_forwarded} allowNegative onChange={(e) => setBank({ ...bank, balance_forwarded: e.target.value })} placeholder="e.g. from the bank statement" />
                </div>
                <div className="form-row">
                  <label>As of (start of the day)</label>
                  <input type="date" value={bank.balance_as_of} onChange={(e) => setBank({ ...bank, balance_as_of: e.target.value })} />
                </div>
              </div>
              <p className="pay-hint">
                The amount in the account at the start of that date. From then on, checks and transfers paid from this account and the deposits or charges you record in its ledger move the balance.
                Leave both blank to stop tracking it.
              </p>
              <div className="form-row">
                <label>Low-balance alert — remind when the balance goes below</label>
                <DecimalInput value={bank.low_balance_alert} onChange={(e) => setBank({ ...bank, low_balance_alert: e.target.value })} placeholder="Optional" />
                <small className="pay-hint">Finance and the Admins get an e-mail when it drops below this, and every morning while it stays below.</small>
              </div>
              <div className="form-row">
                <label><input type="checkbox" checked={bank.active} onChange={(e) => setBank({ ...bank, active: e.target.checked })} style={{ width: "auto", marginRight: 6 }} />Active</label>
              </div>
              {error && <div className="error-banner">{error}</div>}
              <div className="modal-actions">
                <button type="button" className="btn btn-secondary" onClick={() => setBank(null)}>Cancel</button>
                <button className="btn">Save</button>
              </div>
            </form>
          </div>
        </div>
      )}
      {reconId && (
        <BankRecon
          accountId={reconId}
          onClose={() => setReconId(null)}
          onChanged={() => {
            load();
            onChanged();
          }}
          onOpen={(rid) => {
            setReconId(null);
            onOpen(rid);
          }}
        />
      )}
      {ledgerId && (
        <BankLedger
          id={ledgerId}
          onClose={() => setLedgerId(null)}
          onChanged={() => {
            load();
            onChanged();
          }}
          onOpen={(rid) => {
            setLedgerId(null);
            onOpen(rid);
          }}
        />
      )}
    </>
  );
}

// ---- Bank ledger -----------------------------------------------------------------
//
// One account from its balance forwarded: money in and out recorded here
// (deposits, interest, bank charges, transfers between accounts) and the checks
// and transfers paid from it in Payments, with the running balance.

const ENTRY_EMPTY = { kind: "deposit", entry_date: "", amount: "", description: "", reference: "" };

function BankLedger({ id, onClose, onChanged, onOpen }) {
  const { money } = useAppSettings();
  const [data, setData] = useState(null);
  const [entry, setEntry] = useState({ ...ENTRY_EMPTY, entry_date: today() });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    api.get(`/payments/bank-accounts/${id}/ledger`).then(setData).catch((ex) => setError(ex.message));
  }, [id]);
  const set = (k) => (e) => setEntry((x) => ({ ...x, [k]: e.target.value }));
  const add = async (e) => {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      setData(await api.post(`/payments/bank-accounts/${id}/entries`, entry));
      setEntry({ ...ENTRY_EMPTY, entry_date: entry.entry_date });
      onChanged();
    } catch (ex) {
      setError(ex.message);
    } finally {
      setBusy(false);
    }
  };
  const voidEntry = async (l) => {
    const reason = window.prompt(`Void "${l.description}"? It stays in the ledger with no effect on the balance. Say why:`);
    if (!reason) return;
    setError("");
    try {
      setData(await api.put(`/payments/bank-entries/${l.id}/void`, { reason }));
      onChanged();
    } catch (ex) {
      setError(ex.message);
    }
  };
  const a = data?.account;
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
        <h2 style={{ marginTop: 0 }}>{a ? `${a.bank_name} — ${a.account_name}` : "Bank ledger"}</h2>
        {!data ? (
          error ? <div className="error-banner">{error}</div> : <p>Loading…</p>
        ) : (
          <>
            <p className="subtitle">{a.account_number ? `Account no. ${a.account_number} · ` : ""}balance forwarded {money(a.balance_forwarded)} at the start of {a.balance_as_of}</p>
            <div className="grid grid-4 tiles pay-tiles">
              <StatTile icon="banknote" tone={a.low ? "red" : "green"} value={money(a.balance)} label="Balance" hint={a.low ? (a.balance < 0 ? "Overdrawn" : "Below the low-balance alert") : a.low_balance_alert != null ? `Alert below ${money(a.low_balance_alert)}` : "No alert set"} />
              <StatTile icon="coins" tone="blue" value={money(a.money_in)} label="Money in" hint="Deposits and other credits" />
              <StatTile icon="wallet" tone="amber" value={money(a.paid_out + a.money_out)} label="Money out" hint={`Payments ${money(a.paid_out)} · other ${money(a.money_out)}`} />
              <StatTile icon="clock" tone="blue" value={money(a.uncleared)} label="Checks not yet cleared" hint="Already taken off the balance" />
            </div>
            {data.can_edit && (
              <form className="pay-box" onSubmit={add}>
                <h3>Record money in or out</h3>
                <p className="pay-hint">For what does not go through a payment request: deposits, interest, bank charges, transfers between the company's accounts.</p>
                <div className="grid grid-2">
                  <div className="form-row">
                    <label>Type</label>
                    <select value={entry.kind} onChange={set("kind")}>
                      <option value="deposit">Money in — deposit, interest, transfer in</option>
                      <option value="withdrawal">Money out — bank charge, debit memo, transfer out</option>
                    </select>
                  </div>
                  <div className="form-row"><label>Date</label><input type="date" value={entry.entry_date} min={a.balance_as_of} onChange={set("entry_date")} required /></div>
                  <div className="form-row"><label>Amount</label><DecimalInput value={entry.amount} onChange={set("amount")} required /></div>
                  <div className="form-row"><label>Reference (deposit slip, memo no.)</label><input value={entry.reference} onChange={set("reference")} maxLength={80} /></div>
                </div>
                <div className="form-row"><label>What is it?</label><input value={entry.description} onChange={set("description")} maxLength={200} required placeholder="e.g. Deposit of collections, Bank service charge" /></div>
                <button className="btn" disabled={busy}>{busy ? "Saving…" : "Add to ledger"}</button>
              </form>
            )}
            {error && <div className="error-banner">{error}</div>}
            <div className="table-wrap">
              <table className="stack-on-phone">
                <thead><tr><th>Date</th><th>Particulars</th><th className="num">In</th><th className="num">Out</th><th className="num">Balance</th><th aria-label="Actions" /></tr></thead>
                <tbody>
                  <tr>
                    <td style={{ whiteSpace: "nowrap" }}>{a.balance_as_of}</td><td><strong>Balance forwarded</strong></td><td className="num" /><td className="num" />
                    <td className="num">{money(a.balance_forwarded)}</td><td />
                  </tr>
                  {data.lines.map((l) => (
                    <tr key={`${l.type}-${l.id}`} className={l.voided ? "pay-voided" : ""}>
                      <td style={{ whiteSpace: "nowrap" }}>{l.date}</td>
                      <td>
                        {l.type === "payment" ? <button type="button" className="link-button" onClick={() => onOpen(l.request_id)}>{l.description}</button> : l.description}
                        {l.voided && <div className="pay-sub">Voided{l.void_reason ? ` — ${l.void_reason}` : ""}</div>}
                        {!l.voided && l.type === "payment" && l.status !== "cleared" && <div className="pay-sub">{l.status === "issued" ? "Issued, not yet released" : l.status === "released" ? "Not yet cleared" : ""}</div>}
                        {l.reference && <div className="pay-sub">{l.reference}</div>}
                        {l.reconciled && <div className="pay-sub">✓ Reconciled with the bank statement</div>}
                        {l.type === "entry" && l.by_name && <div className="pay-sub">by {l.by_name}</div>}
                      </td>
                      <td className="num">{l.amount_in ? money(l.amount_in) : ""}</td>
                      <td className="num">{l.amount_out ? money(l.amount_out) : ""}</td>
                      <td className="num">{l.voided ? "—" : money(l.balance)}</td>
                      <td>{data.can_edit && l.type === "entry" && !l.voided && !l.reconciled && <button className="btn btn-secondary btn-sm" onClick={() => voidEntry(l)}>Void</button>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {data.lines.length === 0 && <p className="pay-hint">Nothing recorded since the balance forwarded yet.</p>}
          </>
        )}
        <div className="modal-actions"><button className="btn btn-secondary" onClick={onClose}>Close</button></div>
      </div>
    </div>
  );
}

// ---- Bank reconciliation -------------------------------------------------------
//
// One bank statement at a time: tick every check, transfer, deposit and charge
// the statement shows. When the ticked items bring the last statement's balance
// to this statement's ending balance (difference zero), it can be finished:
// the ticked items are locked and released checks are marked cleared.

function ReconFigures({ f, money, statementDate }) {
  const row = (label, value, opts = {}) => (
    <tr className={opts.strong ? "pay-recon-total" : ""}>
      <td>{label}</td>
      <td className="num">{value}</td>
    </tr>
  );
  return (
    <div className="table-wrap">
      <table className="pay-recon-table">
        <tbody>
          {row("Balance per bank statement", money(f.statement_balance))}
          {row("Add: deposits in transit (in the book, not yet on the statement)", money(f.deposits_in_transit))}
          {row("Less: outstanding checks and transfers", money(f.outstanding_out))}
          {row("Adjusted bank balance", money(f.adjusted_bank), { strong: true })}
          {row(`Balance per book on ${statementDate}`, money(f.book_balance), { strong: true })}
          {row("Difference", money(f.difference), { strong: true })}
        </tbody>
      </table>
    </div>
  );
}

function ReconLines({ title, lines, money, ticks, onToggle, onAll, disabled, onOpen, side }) {
  const amount = (l) => money(side === "in" ? l.amount_in : l.amount_out);
  const tickable = lines.filter((l) => l.tickable);
  return (
    <div className="pay-recon-block">
      <div className="pay-recon-head">
        <h3>{title}</h3>
        {!disabled && tickable.length > 0 && (
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => onAll(tickable, !tickable.every((l) => ticks.has(l.key)))}>
            {tickable.every((l) => ticks.has(l.key)) ? "Untick all" : "Tick all"}
          </button>
        )}
      </div>
      {lines.length === 0 ? (
        <p className="pay-hint">None.</p>
      ) : (
        <div className="table-wrap">
          <table className="stack-on-phone">
            <thead><tr><th aria-label="On the statement" /><th>Date</th><th>Particulars</th><th className="num">Amount</th></tr></thead>
            <tbody>
              {lines.map((l) => (
                <tr key={l.key} className={ticks.has(l.key) ? "pay-recon-ticked" : ""}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`On the statement: ${l.description}`}
                      checked={ticks.has(l.key)}
                      disabled={disabled || !l.tickable}
                      onChange={() => onToggle(l.key)}
                      style={{ width: "auto" }}
                    />
                  </td>
                  <td style={{ whiteSpace: "nowrap" }}>{l.date}</td>
                  <td>
                    {l.type === "payment" ? <button type="button" className="link-button" onClick={() => onOpen(l.request_id)}>{l.description}</button> : l.description}
                    {l.reference && <div className="pay-sub">{l.reference}</div>}
                    {l.note && <div className="pay-sub pay-missing">{l.note}</div>}
                  </td>
                  <td className="num">{amount(l)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function BankRecon({ accountId, onClose, onChanged, onOpen }) {
  const { money } = useAppSettings();
  const [list, setList] = useState(null);
  const [rec, setRec] = useState(null);
  const [start, setStart] = useState({ statement_date: "", statement_balance: "", notes: "" });
  const [startFiles, setStartFiles] = useState([]);
  const [head, setHead] = useState({ statement_date: "", statement_balance: "" });
  const [extra, setExtra] = useState(null);
  const [csv, setCsv] = useState(null); // { name, text }
  const [imp, setImp] = useState(null); // last import summary, or { error, header, mapping }
  const [mapping, setMapping] = useState(null);
  const [showMatched, setShowMatched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const show = (v) => {
    setRec(v);
    setHead({ statement_date: v.statement_date, statement_balance: String(v.figures.statement_balance) });
  };
  const loadList = async (openDraft = true) => {
    const l = await api.get(`/payments/bank-accounts/${accountId}/reconciliations`);
    setList(l);
    setStart((x) => ({ ...x, statement_date: x.statement_date || l.today }));
    if (openDraft && l.draft_id) show(await api.get(`/payments/bank-reconciliations/${l.draft_id}`));
    return l;
  };
  useEffect(() => {
    loadList().catch((ex) => setError(ex.message));
  }, [accountId]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (fn) => {
    setError("");
    setNotice("");
    setBusy(true);
    try {
      await fn();
    } catch (ex) {
      setError(ex.message);
    } finally {
      setBusy(false);
    }
  };
  const begin = (e) => {
    e.preventDefault();
    run(async () => {
      const v = await api.post(`/payments/bank-accounts/${accountId}/reconciliations`, { ...start, file: startFiles[0] || null });
      show(v);
      setStartFiles([]);
      await loadList(false);
    });
  };
  const ticks = new Set(rec?.lines ? rec.lines.filter((l) => l.ticked).map((l) => l.key) : []);
  const saveTicks = (next) => run(async () => show(await api.put(`/payments/bank-reconciliations/${rec.id}`, { ticks: [...next] })));
  const toggle = (key) => {
    const next = new Set(ticks);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    saveTicks(next);
  };
  const all = (lines, on) => {
    const next = new Set(ticks);
    for (const l of lines) on ? next.add(l.key) : next.delete(l.key);
    saveTicks(next);
  };
  const saveHead = (e) => {
    e.preventDefault();
    run(async () => show(await api.put(`/payments/bank-reconciliations/${rec.id}`, head)));
  };
  const addExtra = (e) => {
    e.preventDefault();
    run(async () => {
      const { row, ...entry } = extra;
      const made = await api.post(`/payments/bank-accounts/${accountId}/entries`, entry);
      const key = `e:${made.entry_id}`;
      const next = new Set(ticks);
      next.add(key);
      show(await api.put(`/payments/bank-reconciliations/${rec.id}`, row == null ? { ticks: [...next] } : { ticks: [...next], import_links: [{ row, key }] }));
      setExtra(null);
      onChanged();
    });
  };
  const pickCsv = (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      setError("The CSV file is over 2 MB.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const next = { name: file.name, text: String(reader.result || "") };
      setCsv(next);
      setMapping(null);
      doImport(next, null);
    };
    reader.readAsText(file);
  };
  const doImport = (file, map) => {
    setError("");
    setNotice("");
    setBusy(true);
    api
      .post(`/payments/bank-reconciliations/${rec.id}/import`, { csv: file.text, name: file.name, mapping: map?.cols || undefined, date_format: map?.date_format || undefined })
      .then((v) => {
        show(v);
        setImp(v.import_summary);
        setMapping({ cols: v.import_summary.mapping, date_format: v.import_summary.date_format });
      })
      .catch((ex) => {
        setImp({ error: ex.message, header: ex.data?.header || null });
        if (ex.data?.header) setMapping({ cols: ex.data.mapping || {}, date_format: map?.date_format || "mdy" });
        setError(ex.message);
      })
      .finally(() => setBusy(false));
  };
  const useBalance = (bal) => run(async () => show(await api.put(`/payments/bank-reconciliations/${rec.id}`, { statement_balance: bal })));
  const finish = () =>
    run(async () => {
      const v = await api.post(`/payments/bank-reconciliations/${rec.id}/complete`, {});
      show(v);
      setNotice(`Reconciled to ${v.statement_date}.${v.checks_cleared ? ` ${v.checks_cleared} check${v.checks_cleared === 1 ? "" : "s"} marked cleared.` : ""}`);
      await loadList(false);
      onChanged();
    });
  const discard = () => {
    if (!window.confirm("Discard this unfinished reconciliation? The ticks are lost; nothing in the ledger changes.")) return;
    run(async () => {
      await api.del(`/payments/bank-reconciliations/${rec.id}`);
      setRec(null);
      await loadList(false);
    });
  };
  const reopen = () => {
    const reason = window.prompt("Reopen this reconciliation? Its items become unreconciled again (checks stay cleared). Say why:");
    if (!reason) return;
    run(async () => {
      show(await api.post(`/payments/bank-reconciliations/${rec.id}/reopen`, { reason }));
      await loadList(false);
      onChanged();
    });
  };
  const openPast = (id) => run(async () => show(await api.get(`/payments/bank-reconciliations/${id}`)));

  const a = list?.account;
  const f = rec?.figures;
  const draft = rec?.status === "draft";
  const canEdit = list?.can_edit;
  const outLines = rec?.lines ? rec.lines.filter((l) => l.amount_out) : [];
  const inLines = rec?.lines ? rec.lines.filter((l) => l.amount_in) : [];

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
        <h2 style={{ marginTop: 0 }}>Bank reconciliation{a ? ` — ${a.bank_name} ${a.account_name}` : ""}</h2>
        {!list ? (
          error ? <div className="error-banner">{error}</div> : <p>Loading…</p>
        ) : !rec ? (
          <>
            <p className="subtitle">
              {list.last_statement_date ? `Reconciled to ${list.last_statement_date}.` : `Not reconciled yet — the first statement starts from the balance forwarded (${money(a.balance_forwarded)} on ${a.balance_as_of}).`}
            </p>
            {canEdit && (
              <form className="pay-box" onSubmit={begin}>
                <h3>Reconcile a statement</h3>
                <div className="grid grid-2">
                  <div className="form-row">
                    <label>Statement date (last day it covers)</label>
                    <input type="date" value={start.statement_date} max={list.today} onChange={(e) => setStart({ ...start, statement_date: e.target.value })} required />
                  </div>
                  <div className="form-row">
                    <label>Ending balance on the statement</label>
                    <DecimalInput value={start.statement_balance} allowNegative onChange={(e) => setStart({ ...start, statement_balance: e.target.value })} required />
                  </div>
                </div>
                <FilePicker files={startFiles} setFiles={(fn) => setStartFiles((prev) => (typeof fn === "function" ? fn(prev) : fn).slice(-1))} label="The bank statement (photo or PDF)" hint="Optional, kept with the reconciliation." />
                <div className="form-row"><label>Notes</label><input value={start.notes} onChange={(e) => setStart({ ...start, notes: e.target.value })} maxLength={500} /></div>
                <button className="btn" disabled={busy}>{busy ? "Starting…" : "Start"}</button>
              </form>
            )}
            {error && <div className="error-banner">{error}</div>}
            <h3 className="pay-subhead">Statements</h3>
            {list.history.length === 0 ? (
              <p className="pay-hint">None reconciled yet.</p>
            ) : (
              <div className="table-wrap">
                <table className="stack-on-phone">
                  <thead><tr><th>Statement date</th><th className="num">Ending balance</th><th>Status</th><th>Reconciled by</th><th aria-label="Open" /></tr></thead>
                  <tbody>
                    {list.history.map((h) => (
                      <tr key={h.id}>
                        <td>{h.statement_date}</td>
                        <td className="num">{money(h.statement_balance)}</td>
                        <td><span className={`badge badge-${h.status === "completed" ? "active" : "pending"}`}>{h.status === "completed" ? "Reconciled" : "In progress"}</span></td>
                        <td>{h.completed_by_name || "—"}{h.completed_at ? <div className="pay-sub">{h.completed_at} UTC</div> : null}</td>
                        <td><button className="btn btn-secondary btn-sm" onClick={() => openPast(h.id)}>Open</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        ) : (
          <>
            <p className="subtitle">
              Statement of {rec.statement_date} ·{" "}
              {draft ? (
                <>starts from {rec.opening_from?.statement_date ? `the ${rec.opening_from.statement_date} statement` : `the balance forwarded on ${rec.opening_from?.balance_as_of}`}: {money(f.opening_balance)}</>
              ) : (
                <>reconciled by {rec.completed_by_name || "—"} on {rec.completed_at} UTC</>
              )}
              {rec.statement_file && (
                <>
                  {" · "}
                  <button type="button" className="link-button" onClick={() => downloadFile(`/payments/bank-reconciliations/${rec.id}/statement`, rec.statement_file.name).catch((ex) => setError(ex.message))}>
                    {rec.statement_file.name}
                  </button>
                </>
              )}
            </p>
            {notice && <p className="success-banner">{notice}</p>}
            <ExactFigures>
            <div className="grid grid-4 tiles pay-tiles pay-recon-tiles">
              <StatTile icon="banknote" tone="blue" value={money(f.statement_balance)} label="Statement balance" hint={`On ${rec.statement_date}`} />
              <StatTile icon="checkCircle" tone="green" value={money(f.cleared_balance)} label="Ticked balance" hint={`In ${money(f.cleared_in)} · out ${money(f.cleared_out)}`} />
              <StatTile icon="wallet" tone="amber" value={money(f.book_balance)} label="Book balance" hint={`On ${rec.statement_date}`} />
              <StatTile icon={f.difference === 0 ? "checkCircle" : "alert"} tone={f.difference === 0 ? "green" : "red"} value={money(f.difference)} label="Difference" hint={f.difference === 0 ? "Balanced" : "Must be zero to finish"} />
            </div>
            </ExactFigures>
            {draft && canEdit && (
              <form className="form-inline" onSubmit={saveHead}>
                <div className="form-row"><label>Statement date</label><input type="date" value={head.statement_date} max={list.today} onChange={(e) => setHead({ ...head, statement_date: e.target.value })} /></div>
                <div className="form-row"><label>Ending balance</label><DecimalInput value={head.statement_balance} allowNegative onChange={(e) => setHead({ ...head, statement_balance: e.target.value })} /></div>
                <button className="btn btn-secondary btn-sm" disabled={busy}>Update</button>
              </form>
            )}
            {error && <div className="error-banner">{error}</div>}
            {draft ? (
              <>
                <p className="pay-hint">Tick every item that appears on the bank statement. Items not ticked stay outstanding and come up again next statement.</p>
                {canEdit && (
                  <div className="pay-box">
                    <h3>Import the bank's CSV statement</h3>
                    <p className="pay-hint">Download the statement as CSV from online banking. Matching lines are ticked for you — by check number, by reference, or by the same amount within a few days.</p>
                    <label className="btn btn-secondary btn-sm pay-file-btn">
                      {busy ? "Reading…" : csv ? "Choose another CSV" : "Choose CSV file"}
                      <input type="file" accept=".csv,text/csv,text/plain" onChange={pickCsv} hidden />
                    </label>
                    {csv && <span className="pay-sub" style={{ marginLeft: 8 }}>{csv.name}</span>}
                    {imp && !imp.error && (
                      <p className="pay-hint">
                        {imp.lines} line{imp.lines === 1 ? "" : "s"} read · <strong>{rec.import?.matched ?? imp.matched} matched</strong> · {rec.import?.unmatched ?? imp.unmatched} not found in the book
                        {imp.after_statement_date ? ` · ${imp.after_statement_date} after the statement date left out` : ""}
                        {imp.skipped ? ` · ${imp.skipped} without a date or amount skipped` : ""}
                      </p>
                    )}
                    {imp?.suggested_balance != null && imp.suggested_balance !== f.statement_balance && (
                      <p className="pay-hint pay-missing">
                        The CSV ends with a balance of {money(imp.suggested_balance)}, not {money(f.statement_balance)}.{" "}
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => useBalance(imp.suggested_balance)} disabled={busy}>Use {money(imp.suggested_balance)}</button>
                      </p>
                    )}
                    {csv && mapping && (imp?.header || imp?.error) && (
                      <details open={!!imp?.error}>
                        <summary className="pay-sub">Columns read from the file</summary>
                        <div className="grid grid-4">
                          {[["date", "Date"], ["description", "Description"], ["debit", "Debit / out"], ["credit", "Credit / in"], ["amount", "Amount (signed)"], ["check_no", "Check no."], ["reference", "Reference"], ["balance", "Balance"]].map(([k, label]) => (
                            <div className="form-row" key={k}>
                              <label>{label}</label>
                              <select value={mapping.cols?.[k] ?? ""} onChange={(e) => setMapping({ ...mapping, cols: { ...mapping.cols, [k]: e.target.value === "" ? undefined : Number(e.target.value) } })}>
                                <option value="">—</option>
                                {(imp?.header || []).map((h, i) => <option key={i} value={i}>{h || `Column ${i + 1}`}</option>)}
                              </select>
                            </div>
                          ))}
                          <div className="form-row">
                            <label>Dates like 01/02/2026 are</label>
                            <select value={mapping.date_format || "mdy"} onChange={(e) => setMapping({ ...mapping, date_format: e.target.value })}>
                              <option value="mdy">Month/day/year</option>
                              <option value="dmy">Day/month/year</option>
                            </select>
                          </div>
                        </div>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => doImport(csv, mapping)} disabled={busy}>Read again with these columns</button>
                      </details>
                    )}
                    {rec.import && rec.import.rows.length > 0 && (
                      <>
                        <h3 className="pay-subhead">On the statement, not ticked in the book ({rec.import.unmatched})</h3>
                        {rec.import.unmatched === 0 ? (
                          <p className="pay-hint">Every statement line is matched.</p>
                        ) : (
                          <div className="table-wrap">
                            <table className="stack-on-phone">
                              <thead><tr><th>Date</th><th>On the statement</th><th className="num">In</th><th className="num">Out</th><th aria-label="Action" /></tr></thead>
                              <tbody>
                                {rec.import.rows.filter((r) => !r.matched).map((r) => (
                                  <tr key={r.i}>
                                    <td style={{ whiteSpace: "nowrap" }}>{r.date}</td>
                                    <td>{r.description || "—"}{(r.reference || r.check_no) && <div className="pay-sub">{[r.check_no && `check ${r.check_no}`, r.reference].filter(Boolean).join(" · ")}</div>}</td>
                                    <td className="num">{r.amount_in ? money(r.amount_in) : ""}</td>
                                    <td className="num">{r.amount_out ? money(r.amount_out) : ""}</td>
                                    <td>
                                      <button
                                        type="button"
                                        className="btn btn-secondary btn-sm"
                                        onClick={() => setExtra({ row: r.i, kind: r.amount_in ? "deposit" : "withdrawal", entry_date: r.date, amount: String(r.amount_in || r.amount_out), description: (r.description || "").slice(0, 200), reference: (r.reference || "").slice(0, 80) })}
                                      >
                                        Add to ledger
                                      </button>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                        <p className="pay-hint">A check or transfer that is in the book but did not match: tick it by hand below. A bank charge or interest: Add to ledger.</p>
                        {rec.import.matched > 0 && (
                          <button type="button" className="link-button" onClick={() => setShowMatched((x) => !x)}>
                            {showMatched ? "Hide" : "Show"} the {rec.import.matched} matched line{rec.import.matched === 1 ? "" : "s"}
                          </button>
                        )}
                        {showMatched && (
                          <ul className="pay-sub">
                            {rec.import.rows.filter((r) => r.matched).map((r) => {
                              const l = rec.lines.find((x) => x.key === r.matched_key);
                              return <li key={r.i}>{r.date} {r.description} {money(r.amount_in || r.amount_out)} → {l ? l.description : r.matched_key} ({r.how})</li>;
                            })}
                          </ul>
                        )}
                      </>
                    )}
                  </div>
                )}
                <ReconLines title="Money out — checks, transfers, charges" side="out" lines={outLines} money={money} ticks={ticks} onToggle={toggle} onAll={all} disabled={!canEdit || busy} onOpen={onOpen} />
                <ReconLines title="Money in — deposits, interest" side="in" lines={inLines} money={money} ticks={ticks} onToggle={toggle} onAll={all} disabled={!canEdit || busy} onOpen={onOpen} />
                {canEdit && !extra && (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setExtra({ kind: "withdrawal", entry_date: rec.statement_date, amount: "", description: "", reference: "" })}>
                    + Item on the statement not in the book (bank charge, interest…)
                  </button>
                )}
                {extra && (
                  <form className="pay-box" onSubmit={addExtra}>
                    <h3>Add to the ledger and tick it</h3>
                    {extra.row != null && <p className="pay-hint">From the imported statement line — check the details, then add.</p>}
                    <div className="grid grid-2">
                      <div className="form-row">
                        <label>Type</label>
                        <select value={extra.kind} onChange={(e) => setExtra({ ...extra, kind: e.target.value })}>
                          <option value="withdrawal">Money out — bank charge, debit memo</option>
                          <option value="deposit">Money in — interest, credit memo</option>
                        </select>
                      </div>
                      <div className="form-row"><label>Date</label><input type="date" value={extra.entry_date} max={rec.statement_date} onChange={(e) => setExtra({ ...extra, entry_date: e.target.value })} required /></div>
                      <div className="form-row"><label>Amount</label><DecimalInput value={extra.amount} onChange={(e) => setExtra({ ...extra, amount: e.target.value })} required /></div>
                      <div className="form-row"><label>Reference</label><input value={extra.reference} onChange={(e) => setExtra({ ...extra, reference: e.target.value })} maxLength={80} /></div>
                    </div>
                    <div className="form-row"><label>What is it?</label><input value={extra.description} onChange={(e) => setExtra({ ...extra, description: e.target.value })} maxLength={200} required placeholder="e.g. Bank service charge, Interest earned" /></div>
                    <div className="modal-actions">
                      <button type="button" className="btn btn-secondary" onClick={() => setExtra(null)}>Cancel</button>
                      <button className="btn" disabled={busy}>Add and tick</button>
                    </div>
                  </form>
                )}
                <h3 className="pay-subhead">Reconciliation</h3>
                <ReconFigures f={f} money={money} statementDate={rec.statement_date} />
              </>
            ) : (
              <>
                <h3 className="pay-subhead">Reconciliation</h3>
                <ReconFigures f={f} money={money} statementDate={rec.statement_date} />
                <ReconLines title="Outstanding at the statement date" side="out" lines={rec.outstanding.filter((l) => l.amount_out).map((l) => ({ ...l, tickable: false }))} money={money} ticks={new Set()} disabled onOpen={onOpen} />
                <ReconLines title="Deposits in transit at the statement date" side="in" lines={rec.outstanding.filter((l) => l.amount_in).map((l) => ({ ...l, tickable: false }))} money={money} ticks={new Set()} disabled onOpen={onOpen} />
                <ReconLines title="Cleared on this statement — money out" side="out" lines={rec.reconciled.filter((l) => l.amount_out)} money={money} ticks={new Set(rec.reconciled.map((l) => l.key))} disabled onOpen={onOpen} />
                <ReconLines title="Cleared on this statement — money in" side="in" lines={rec.reconciled.filter((l) => l.amount_in)} money={money} ticks={new Set(rec.reconciled.map((l) => l.key))} disabled onOpen={onOpen} />
              </>
            )}
          </>
        )}
        <div className="modal-actions">
          {rec && <button type="button" className="btn btn-secondary" onClick={() => { setRec(null); setNotice(""); setError(""); }}>All statements</button>}
          {draft && canEdit && <button type="button" className="btn btn-secondary" onClick={discard} disabled={busy}>Discard</button>}
          {rec && !draft && rec.is_latest && canEdit && <button type="button" className="btn btn-secondary" onClick={reopen} disabled={busy}>Reopen</button>}
          {draft && canEdit && <button type="button" className="btn" onClick={finish} disabled={busy || f.difference !== 0}>Finish reconciliation</button>}
          <button type="button" className="btn btn-secondary" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}

// ---- Voucher tracker -----------------------------------------------------------

function Vouchers({ onOpen }) {
  const { money, formatDateTime } = useAppSettings();
  const [year, setYear] = useState("");
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  useEffect(() => {
    api.get(`/payments/vouchers${year ? `?year=${year}` : ""}`).then(setData).catch((ex) => setError(ex.message));
  }, [year]);
  if (error) return <div className="card"><div className="error-banner">{error}</div></div>;
  if (!data) return <div className="card"><p className="subtitle">Loading…</p></div>;
  const c = data.counts;
  const rows = filter === "voided" ? data.rows.filter((d) => d.status === "voided")
    : filter === "issued" ? data.rows.filter((d) => d.status === "issued")
    : filter === "noproof" ? data.rows.filter((d) => d.status !== "issued" && d.status !== "voided" && d.proof_count === 0)
    : data.rows;
  return (
    <div className="card">
      <CardHead icon="history" title="Voucher tracker" subtitle="Every voucher number in order: who was paid, how, and whether it was released, cleared or voided. A missing number is flagged.">
        <select value={data.year} onChange={(e) => setYear(e.target.value)} aria-label="Year">
          {data.years.map((y) => <option key={y} value={y}>{y}</option>)}
        </select>
      </CardHead>
      <div className="grid grid-4 tiles pay-tiles">
        <StatTile icon="receipt" tone="blue" value={String(c.total)} label="Vouchers" hint={c.first ? `${c.first} – ${c.last}` : "None yet"} />
        <StatTile icon="clock" tone="amber" value={String(c.not_released)} label="Checks not yet released" />
        <StatTile icon="alert" tone="red" value={String(c.voided)} label="Voided" />
        <StatTile icon="file" tone={c.no_proof ? "red" : "green"} value={String(c.no_proof)} label="Paid without proof" />
      </div>
      {data.missing.length > 0 ? (
        <div className="error-banner">
          Missing from the sequence: {data.missing.join(", ")}. Voucher numbers are given out in order and voided ones are kept, so a gap means a record was removed outside the app.
        </div>
      ) : (
        c.total > 0 && <p className="pay-hint pay-ok">✓ No gaps — every number from {c.first} to {c.last} is accounted for. Next voucher: {c.next}.</p>
      )}
      <div className="form-inline pay-filters">
        <div className="form-row">
          <label>Show</label>
          <select value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="">All {c.total}</option>
            <option value="issued">Checks not yet released ({c.not_released})</option>
            <option value="voided">Voided ({c.voided})</option>
            <option value="noproof">Paid without proof ({c.no_proof})</option>
          </select>
        </div>
      </div>
      {rows.length === 0 ? (
        <p className="subtitle">No vouchers{filter ? " match" : ` in ${data.year}`}.</p>
      ) : (
        <div className="table-wrap">
          <table className="stack-on-phone pay-table">
            <thead>
              <tr><th>Voucher</th><th>Issued</th><th>Payee</th><th>Method</th><th>Check / ref.</th><th className="num">Amount</th><th>Status</th><th>Proof</th></tr>
            </thead>
            <tbody>
              {rows.map((d) => (
                <tr key={d.id} className="pay-row" data-status={d.status} onClick={() => onOpen(d.request_id)}>
                  <td><strong>{d.voucher_no}</strong><div className="pay-sub">{d.request_reference}</div></td>
                  <td>{formatDateTime(d.issued_at)}<div className="pay-sub">by {d.issued_by_name || "—"}</div></td>
                  <td>{d.payee}<div className="pay-sub">{d.purpose}</div></td>
                  <td>{METHOD[d.method]}{d.bank_name ? <div className="pay-sub">{d.bank_name}</div> : null}</td>
                  <td>{d.check_no ? `No. ${d.check_no}` : d.reference || "—"}{d.booklet_ref ? <div className="pay-sub">booklet {d.booklet_ref}</div> : null}</td>
                  <td className="num">{money(d.amount)}</td>
                  <td>
                    <span className={`badge badge-${DISB_STATUS[d.status].badge}`}>{DISB_STATUS[d.status].label}</span>
                    {d.released_to && <div className="pay-sub">to {d.released_to}, {d.released_on}</div>}
                    {d.void_reason && <div className="pay-sub">“{d.void_reason}”</div>}
                  </td>
                  <td>{d.proof_count > 0 ? `📎 ${d.proof_count}` : d.status === "issued" || d.status === "voided" ? "—" : <span className="pay-missing">none</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ---- Post-dated checks ----------------------------------------------------------

const PDC_STATE = {
  matured: { label: "Dated — not cleared", badge: "rejected" },
  due_today: { label: "Due today", badge: "rejected" },
  due_soon: { label: "Due soon", badge: "pending" },
  later: { label: "Post-dated", badge: "active" },
};

function daysText(n) {
  if (n === 0) return "today";
  if (n > 0) return `in ${n} day${n === 1 ? "" : "s"}`;
  return `${-n} day${n === -1 ? "" : "s"} ago`;
}

function PostDated({ onOpen }) {
  const { money } = useAppSettings();
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  useEffect(() => {
    api.get("/payments/pdc").then(setData).catch((ex) => setError(ex.message));
  }, []);
  if (error) return <div className="card"><div className="error-banner">{error}</div></div>;
  if (!data) return <div className="card"><p className="subtitle">Loading…</p></div>;
  const c = data.counts;
  const rows = filter === "soon" ? data.rows.filter((d) => d.state === "due_soon" || d.state === "due_today")
    : filter === "matured" ? data.rows.filter((d) => d.state === "matured")
    : filter === "unreleased" ? data.rows.filter((d) => d.status === "issued")
    : data.rows;
  return (
    <div className="card">
      <CardHead
        icon="calendar"
        title="Post-dated checks"
        subtitle={`Checks dated later than the day they were issued, until they clear. Finance and the Admins get an e-mail at 8:00 AM when a check is ${data.remind_days} day${data.remind_days === 1 ? "" : "s"} or less from its date, and while a dated check has not cleared.`}
      />
      <div className="grid grid-4 tiles pay-tiles">
        <StatTile icon="banknote" tone="blue" value={money(c.outstanding_amount)} label="Outstanding" hint={`${c.outstanding} check${c.outstanding === 1 ? "" : "s"}`} />
        <StatTile icon="clock" tone="amber" value={money(c.due_soon_amount)} label={`Due within ${data.remind_days} days`} hint={`${c.due_soon} check${c.due_soon === 1 ? "" : "s"}${c.due_today ? ` · ${c.due_today} today` : ""}`} />
        <StatTile icon="alert" tone="red" value={money(c.matured_amount)} label="Dated, not yet cleared" hint={`${c.matured} check${c.matured === 1 ? "" : "s"}`} />
        <StatTile icon="calendar" tone="green" value={money(c.next_30_amount)} label="Falling due in 30 days" hint="Funds to keep in the bank" />
      </div>
      {c.due_soon > 0 && (
        <div className="pay-alert pay-alert-warn">
          {c.due_soon} post-dated check{c.due_soon === 1 ? "" : "s"} worth {money(c.due_soon_amount)} fall{c.due_soon === 1 ? "s" : ""} due within {data.remind_days} days — make sure the account is funded.
        </div>
      )}
      {c.matured > 0 && (
        <div className="error-banner">
          {c.matured} check{c.matured === 1 ? " is" : "s are"} past {c.matured === 1 ? "its" : "their"} date and not yet cleared — follow up with the bank or the payee, then mark {c.matured === 1 ? "it" : "them"} cleared.
        </div>
      )}
      <div className="form-inline pay-filters">
        <div className="form-row">
          <label>Show</label>
          <select value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="">All {c.outstanding}</option>
            <option value="soon">Due within {data.remind_days} days ({c.due_soon})</option>
            <option value="matured">Dated, not cleared ({c.matured})</option>
            <option value="unreleased">Not yet released to the payee ({data.rows.filter((d) => d.status === "issued").length})</option>
          </select>
        </div>
      </div>
      {rows.length === 0 ? (
        <p className="subtitle">{data.rows.length ? "None match." : "No post-dated checks outstanding."}</p>
      ) : (
        <div className="table-wrap">
          <table className="stack-on-phone pay-table">
            <thead>
              <tr><th>Check date</th><th>Check</th><th>Payee</th><th className="num">Amount</th><th>Issued</th><th>Status</th></tr>
            </thead>
            <tbody>
              {rows.map((d) => (
                <tr key={d.id} className="pay-row" data-pdc={d.state} onClick={() => onOpen(d.request_id)}>
                  <td><strong>{d.check_date}</strong><div className="pay-sub">{daysText(d.days)}</div></td>
                  <td>
                    No. {d.check_no}
                    <div className="pay-sub">{d.bank_name}{d.account_number ? ` (${d.account_number})` : ""}{d.booklet_ref ? ` · ${d.booklet_ref}` : ""}</div>
                  </td>
                  <td>{d.payee}<div className="pay-sub">{d.voucher_no} · {d.request_reference}</div></td>
                  <td className="num">{money(d.amount)}</td>
                  <td>{d.issued_on}<div className="pay-sub">{d.status === "issued" ? "not yet released" : `released to ${d.released_to || "—"}`}</div></td>
                  <td><span className={`badge badge-${PDC_STATE[d.state].badge}`}>{PDC_STATE[d.state].label}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ---- Supplier records ------------------------------------------------------------

const SUPPLIER_EMPTY = {
  name: "", tin: "", address: "", contact_person: "", phone: "", email: "",
  bank_name: "", bank_account_name: "", bank_account_no: "", payment_terms_days: "", status: "active", notes: "",
};

function SupplierForm({ editing, canEdit, onClose, onSaved, onOpenRequest }) {
  const { money, formatDateTime } = useAppSettings();
  const [payments, setPayments] = useState(null);
  useEffect(() => {
    if (editing?.id) api.get(`/payments/suppliers/${editing.id}/requests`).then(setPayments).catch(() => setPayments([]));
  }, [editing?.id]);
  const [f, setF] = useState(() => (editing ? Object.fromEntries(Object.keys(SUPPLIER_EMPTY).map((k) => [k, editing[k] == null ? "" : String(editing[k])])) : SUPPLIER_EMPTY));
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const save = async (e) => {
    e.preventDefault();
    setError("");
    setSaving(true);
    try {
      onSaved(editing ? await api.put(`/payments/suppliers/${editing.id}`, f) : await api.post("/payments/suppliers", f));
    } catch (ex) {
      setError(ex.message);
    } finally {
      setSaving(false);
    }
  };
  const field = (k, label, props = {}) => (
    <div className="form-row">
      <label>{label}</label>
      <input value={f[k]} onChange={set(k)} {...props} />
    </div>
  );
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
        <h2 style={{ marginTop: 0 }}>{editing ? `Supplier — ${editing.name}` : "New supplier record"}</h2>
        {!canEdit && <p className="pay-hint">Finance and Admin keep the supplier records; you can see them here.</p>}
        <form onSubmit={save}>
          <fieldset disabled={!canEdit} className="pay-fieldset">
          <div className="grid grid-2">
            {field("name", "Name *", { required: true })}
            {field("tin", "TIN", { placeholder: "000-000-000-000" })}
            <div className="form-row" style={{ gridColumn: "1 / -1" }}>
              <label>Address</label>
              <input value={f.address} onChange={set("address")} />
            </div>
            {field("contact_person", "Contact person")}
            {field("phone", "Phone")}
            {field("email", "E-mail", { type: "email" })}
            {field("payment_terms_days", "Payment terms (days)", { inputMode: "numeric" })}
            {field("bank_name", "Bank")}
            {field("bank_account_name", "Account name")}
            {field("bank_account_no", "Account no.")}
            <div className="form-row">
              <label>Status</label>
              <select value={f.status} onChange={set("status")}>
                <option value="active">Active</option>
                <option value="inactive">Inactive — hidden from the payee list</option>
              </select>
            </div>
            <div className="form-row" style={{ gridColumn: "1 / -1" }}>
              <label>Notes</label>
              <textarea rows={2} value={f.notes} onChange={set("notes")} />
            </div>
          </div>
          </fieldset>
          {editing?.id && (
            <section className="pay-section">
              <div className="pay-section-head"><h3>Payment requests</h3></div>
              {!payments ? (
                <p className="subtitle">Loading…</p>
              ) : payments.length === 0 ? (
                <p className="subtitle">No payment request is linked to this supplier yet.</p>
              ) : (
                <div className="table-wrap">
                  <table className="stack-on-phone pay-table">
                    <thead>
                      <tr><th>RFP</th><th>For</th><th>PO / invoice</th><th className="num">Amount</th><th>Status</th></tr>
                    </thead>
                    <tbody>
                      {payments.map((p) => (
                        <tr key={p.id} className="pay-row" onClick={() => onOpenRequest(p.id)}>
                          <td data-label="RFP"><strong>{p.reference}</strong><div className="pay-sub">{formatDateTime(p.submitted_at).split(",").slice(0, 2).join(",")}</div></td>
                          <td data-label="For">{p.purpose}</td>
                          <td data-label="PO / invoice">{[p.po_number, p.invoice_ref && `Inv. ${p.invoice_ref}`].filter(Boolean).join(" · ") || "—"}</td>
                          <td data-label="Amount" className="num">{money(p.amount)}</td>
                          <td data-label="Status"><StatusBadge status={p.status} /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}
          {error && <div className="error-banner">{error}</div>}
          <div className="modal-actions">
            <button type="button" className="btn btn-secondary" onClick={onClose}>{canEdit ? "Cancel" : "Close"}</button>
            {canEdit && <button className="btn" disabled={saving}>{saving ? "Saving…" : "Save"}</button>}
          </div>
        </form>
      </div>
    </div>
  );
}

function Suppliers({ canEdit, openSupplierId, onOpenSupplier, onOpenRequest }) {
  const { money, formatDateTime } = useAppSettings();
  const [rows, setRows] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [q, setQ] = useState("");
  const [editing, setEditing] = useState(null); // {} new, or a row
  const [importing, setImporting] = useState(false);
  const load = () => api.get("/payments/suppliers").then(setRows).catch((ex) => setError(ex.message));
  useEffect(() => {
    load();
  }, []);
  // Opened from a payment request's supplier link.
  useEffect(() => {
    if (!openSupplierId || !rows) return;
    const hit = rows.find((x) => String(x.id) === String(openSupplierId));
    if (hit) setEditing(hit);
  }, [openSupplierId, rows]);
  const close = () => {
    setEditing(null);
    if (openSupplierId) onOpenSupplier(null);
  };
  const runImport = async () => {
    if (!window.confirm("Add a supplier record for every supplier named on a purchase order or an expense receipt that has none yet?")) return;
    setImporting(true);
    setError("");
    try {
      const r = await api.post("/payments/suppliers/import", {});
      setNotice(r.added ? `${r.added} supplier record${r.added === 1 ? "" : "s"} added.` : "Every supplier on the POs and receipts already has a record.");
      load();
    } catch (ex) {
      setError(ex.message);
    } finally {
      setImporting(false);
    }
  };
  const shown = (rows || []).filter((x) => !q || `${x.name} ${x.tin || ""} ${x.contact_person || ""}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="card">
      <CardHead icon="building" title="Suppliers" subtitle="Who the company pays. A payment request picks its payee from here; a new supplier typed on a request gets a record by itself.">
        {canEdit && <button className="btn btn-secondary" onClick={runImport} disabled={importing}>{importing ? "Importing…" : "Import from POs & receipts"}</button>}
        {canEdit && <button className="btn" onClick={() => setEditing({})}>Add supplier</button>}
      </CardHead>
      {notice && <p className="success-banner">{notice}</p>}
      {error && <div className="error-banner">{error}</div>}
      <div className="form-inline pay-filters">
        <div className="form-row">
          <label>Search</label>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name, TIN or contact" />
        </div>
      </div>
      {!rows ? (
        <p className="subtitle">Loading…</p>
      ) : shown.length === 0 ? (
        <p className="subtitle">{rows.length ? "None match." : "No supplier records yet. Add one, or import the suppliers already on purchase orders and receipts."}</p>
      ) : (
        <div className="table-wrap">
          <table className="stack-on-phone pay-table">
            <thead>
              <tr><th>Supplier</th><th>TIN</th><th>Contact</th><th>Bank</th><th className="num">Paid</th><th className="num">Open</th><th>Status</th></tr>
            </thead>
            <tbody>
              {shown.map((x) => (
                <tr key={x.id} className="pay-row" onClick={() => setEditing(x)}>
                  <td><strong>{x.name}</strong>{x.address ? <div className="pay-sub">{x.address}</div> : null}</td>
                  <td>{x.tin || "—"}</td>
                  <td>{x.contact_person || "—"}{x.phone || x.email ? <div className="pay-sub">{[x.phone, x.email].filter(Boolean).join(" · ")}</div> : null}</td>
                  <td>{x.bank_name ? `${x.bank_name}${x.bank_account_no ? ` · ${x.bank_account_no}` : ""}` : "—"}</td>
                  <td className="num">{money(x.paid_total)}{x.last_paid_at ? <div className="pay-sub">last {formatDateTime(x.last_paid_at).split(",").slice(0, 2).join(",")}</div> : null}</td>
                  <td className="num">{x.open_total ? money(x.open_total) : "—"}<div className="pay-sub">{x.request_count} request{x.request_count === 1 ? "" : "s"}</div></td>
                  <td><span className={`badge badge-${x.status === "active" ? "approved" : "cancelled"}`}>{x.status === "active" ? "Active" : "Inactive"}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editing && (
        <SupplierForm
          editing={editing.id ? editing : null}
          canEdit={canEdit}
          onOpenRequest={onOpenRequest}
          onClose={close}
          onSaved={(saved) => {
            close();
            setNotice(`Saved ${saved.name}.`);
            load();
          }}
        />
      )}
    </div>
  );
}

// ---- Check booklets ------------------------------------------------------------

const LEAF = {
  available: { label: "Unused", badge: "cancelled" },
  issued: { label: "Issued", badge: "pending" },
  released: { label: "Released", badge: "approved" },
  cleared: { label: "Cleared", badge: "approved" },
  voided: { label: "Voided", badge: "rejected" },
  spoiled: { label: "Spoiled", badge: "rejected" },
};

const BOOKLET_EMPTY = { bank_account_id: "", booklet_ref: "", first_no: "", last_no: "", received_on: "", received_from: "", holder: "Finance safe", notes: "" };

function BookletForm({ banks, onClose, onSaved }) {
  const [f, setF] = useState({ ...BOOKLET_EMPTY, bank_account_id: banks[0] ? String(banks[0].id) : "", received_on: today() });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: k.endsWith("_no") ? e.target.value.replace(/\D/g, "") : e.target.value }));
  const count = /^\d+$/.test(f.first_no) && /^\d+$/.test(f.last_no) && f.first_no.length === f.last_no.length ? Number(f.last_no) - Number(f.first_no) + 1 : null;
  const save = async (e) => {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      onSaved(await api.post("/payments/booklets", f));
    } catch (ex) {
      setError(ex.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2 style={{ marginTop: 0 }}>Record a check booklet</h2>
        <form onSubmit={save}>
          <div className="form-row">
            <label>Bank account</label>
            <select value={f.bank_account_id} onChange={set("bank_account_id")} required>
              {banks.map((b) => <option key={b.id} value={b.id}>{b.bank_name} — {b.account_name}{b.account_number ? ` (${b.account_number})` : ""}</option>)}
            </select>
          </div>
          <div className="form-row">
            <label>Booklet reference / serial no.</label>
            <input value={f.booklet_ref} onChange={set("booklet_ref")} required placeholder="As printed on the booklet cover" />
          </div>
          <div className="grid grid-2">
            <div className="form-row"><label>First check no.</label><input value={f.first_no} onChange={set("first_no")} inputMode="numeric" required /></div>
            <div className="form-row"><label>Last check no.</label><input value={f.last_no} onChange={set("last_no")} inputMode="numeric" required /></div>
          </div>
          {count !== null && count > 0 && <p className="pay-hint">{count} checks.</p>}
          <div className="grid grid-2">
            <div className="form-row"><label>Received on</label><input type="date" value={f.received_on} onChange={set("received_on")} required /></div>
            <div className="form-row"><label>Received from</label><input value={f.received_from} onChange={set("received_from")} placeholder="e.g. BDO Makati branch" /></div>
          </div>
          <div className="form-row">
            <label>Kept by / where</label>
            <input value={f.holder} onChange={set("holder")} required placeholder="A person, or a place such as the Finance safe" />
          </div>
          <div className="form-row"><label>Notes</label><input value={f.notes} onChange={set("notes")} /></div>
          {error && <div className="error-banner">{error}</div>}
          <div className="modal-actions">
            <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
            <button className="btn" disabled={busy}>{busy ? "Saving…" : "Save booklet"}</button>
          </div>
        </form>
      </div>
    </div>
  );
}

function BookletDetail({ id, onClose, onChanged, onOpenRequest }) {
  const { money, formatDateTime } = useAppSettings();
  const [b, setB] = useState(null);
  const [error, setError] = useState("");
  const [move, setMove] = useState(null);
  const [filter, setFilter] = useState("");
  const load = useCallback(() => api.get(`/payments/booklets/${id}`).then(setB).catch((ex) => setError(ex.message)), [id]);
  useEffect(() => {
    load();
  }, [load]);
  const done = () => {
    load();
    onChanged();
  };
  const act = async (fn) => {
    setError("");
    try {
      await fn();
      done();
    } catch (ex) {
      setError(ex.message);
    }
  };
  const spoil = (no) => {
    const reason = window.prompt(`Check no. ${no}: what happened to it? (spoiled, torn, lost…)`);
    if (reason === null) return;
    act(() => api.post(`/payments/booklets/${id}/spoil`, { check_no: no, reason }));
  };
  const cancelBooklet = () => {
    const reason = window.prompt("Cancel this booklet? Its unused checks can no longer be issued. Say why (lost, returned to the bank, account closed…)");
    if (reason === null) return;
    act(() => api.put(`/payments/booklets/${id}`, { status: "cancelled", reason }));
  };
  const saveMove = (e) => {
    e.preventDefault();
    act(async () => {
      await api.post(`/payments/booklets/${id}/move`, move);
      setMove(null);
    });
  };
  if (!b) {
    return (
      <div className="modal-backdrop" onClick={onClose}>
        <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>{error ? <div className="error-banner">{error}</div> : "Loading…"}</div>
      </div>
    );
  }
  const leaves = filter ? b.leaves.filter((l) => l.state === filter) : b.leaves;
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal modal-wide pay-detail" onClick={(e) => e.stopPropagation()}>
        <div className="pay-detail-head">
          <div>
            <h2>Booklet {b.booklet_ref}</h2>
            <p className="subtitle">{b.bank_name} — {b.account_name}{b.account_number ? ` (${b.account_number})` : ""} · checks {b.first_no}–{b.last_no}</p>
          </div>
          <div className="pay-detail-amount">
            <span className={`badge badge-${b.status === "cancelled" ? "cancelled" : b.used_up ? "approved" : "active"}`}>{b.status === "cancelled" ? "Cancelled" : b.used_up ? "Used up" : "In use"}</span>
          </div>
        </div>

        <div className="pay-booklet-now">
          <span className="pay-booklet-pin" aria-hidden="true">📍</span>
          <span>Now with <strong>{b.holder}</strong></span>
          {b.can_edit && b.status === "active" && !move && (
            <button className="btn btn-secondary btn-sm" onClick={() => setMove({ to_holder: "", moved_on: today(), note: "" })}>Hand over / move</button>
          )}
        </div>
        {move && (
          <form className="pay-box" onSubmit={saveMove}>
            <h3>Hand over booklet {b.booklet_ref}</h3>
            <div className="grid grid-2">
              <div className="form-row"><label>To (person or place)</label><input value={move.to_holder} onChange={(e) => setMove({ ...move, to_holder: e.target.value })} required /></div>
              <div className="form-row"><label>Date</label><input type="date" value={move.moved_on} onChange={(e) => setMove({ ...move, moved_on: e.target.value })} required /></div>
            </div>
            <div className="form-row"><label>Note</label><input value={move.note} onChange={(e) => setMove({ ...move, note: e.target.value })} placeholder="e.g. for the site office's payroll checks" /></div>
            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setMove(null)}>Cancel</button>
              <button className="btn">Save</button>
            </div>
          </form>
        )}

        <section className="pay-section">
          <h3>Where it has been</h3>
          <ol className="pay-custody">
            {b.moves.map((m) => (
              <li key={m.id}>
                <span className="pay-custody-date">{m.moved_on}</span>
                <span>
                  {m.from_holder && m.from_holder !== m.to_holder ? <>{m.from_holder} → </> : null}
                  <strong>{m.to_holder}</strong>
                  {m.note ? ` — ${m.note}` : ""}
                  <small> · recorded by {m.recorded_by_name || "—"}, {formatDateTime(m.recorded_at)}</small>
                </span>
              </li>
            ))}
          </ol>
        </section>

        <section className="pay-section">
          <div className="pay-section-head">
            <h3>Every check in the booklet</h3>
            <select value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Show">
              <option value="">All {b.counts.total}</option>
              {Object.entries(LEAF).map(([k, v]) => (b.counts[k] ? <option key={k} value={k}>{v.label} ({b.counts[k]})</option> : null))}
            </select>
          </div>
          <div className="pay-leaf-bar" aria-hidden="true">
            {b.leaves.map((l) => <span key={l.check_no} data-state={l.state} title={`${l.check_no}: ${LEAF[l.state].label}`} />)}
          </div>
          <p className="pay-hint">
            {b.counts.used} of {b.counts.total} used · {b.counts.available} unused
            {b.counts.next_available ? ` · next: ${b.counts.next_available}` : ""}
            {b.counts.voided ? ` · ${b.counts.voided} voided` : ""}
            {b.counts.spoiled ? ` · ${b.counts.spoiled} spoiled` : ""}
          </p>
          <div className="table-wrap">
            <table className="stack-on-phone pay-table">
              <thead><tr><th>Check no.</th><th>Status</th><th>Payee</th><th className="num">Amount</th><th>Date</th><th>Voucher / note</th><th aria-label="Action" /></tr></thead>
              <tbody>
                {leaves.map((l) => (
                  <tr key={l.check_no} data-status={l.state} className={l.request_id ? "pay-row" : undefined} onClick={l.request_id ? () => onOpenRequest(l.request_id) : undefined}>
                    <td><strong>{l.check_no}</strong></td>
                    <td><span className={`badge badge-${LEAF[l.state].badge}`}>{LEAF[l.state].label}</span></td>
                    <td>{l.payee || "—"}{l.released_to ? <div className="pay-sub">received by {l.released_to}</div> : null}</td>
                    <td className="num">{l.amount ? money(l.amount) : "—"}</td>
                    <td>{l.date || "—"}</td>
                    <td>{l.voucher_no ? <>{l.voucher_no}<div className="pay-sub">{l.request_reference}</div></> : null}{l.reason ? <div className="pay-sub">“{l.reason}”</div> : null}</td>
                    <td>{l.state === "available" && b.can_edit && b.status === "active" && <button className="btn btn-secondary btn-sm" onClick={(e) => { e.stopPropagation(); spoil(l.check_no); }}>Spoiled / lost</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
        {error && <div className="error-banner">{error}</div>}
        <div className="modal-actions">
          {b.can_edit && b.status === "active" && <button className="btn btn-danger" onClick={cancelBooklet}>Cancel booklet</button>}
          <button className="btn btn-secondary" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}

function Booklets({ options, onOpenRequest }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const [openId, setOpenId] = useState(null);
  const [banks, setBanks] = useState([]);
  const load = () => api.get("/payments/booklets").then(setRows).catch((ex) => setError(ex.message));
  useEffect(() => {
    load();
    api.get("/payments/settings").then((s) => setBanks(s.bank_accounts.filter((b) => b.active))).catch(() => {});
  }, []);
  return (
    <div className="card">
      <CardHead icon="file" title="Check booklets" subtitle="Each booklet from the bank: its reference, its check numbers, who holds it, and what became of every check.">
        {options.me.pays && banks.length > 0 && <button className="btn btn-sm" onClick={() => setAdding(true)}>Record booklet</button>}
      </CardHead>
      {options.me.pays && banks.length === 0 && <p className="pay-hint">Add the bank account first, under Settings.</p>}
      {error && <div className="error-banner">{error}</div>}
      {!rows ? (
        <p className="subtitle">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="subtitle">No booklets recorded. Once a booklet is recorded for an account, every check from that account must come out of a recorded booklet.</p>
      ) : (
        <div className="table-wrap">
          <table className="stack-on-phone pay-table">
            <thead><tr><th>Booklet</th><th>Bank account</th><th>Checks</th><th>Used</th><th>Next unused</th><th>Now with</th><th>Status</th></tr></thead>
            <tbody>
              {rows.map((b) => (
                <tr key={b.id} className="pay-row" onClick={() => setOpenId(b.id)}>
                  <td><strong>{b.booklet_ref}</strong><div className="pay-sub">received {b.received_on}</div></td>
                  <td>{b.bank_name}<div className="pay-sub">{b.account_name}</div></td>
                  <td>{b.first_no}–{b.last_no}</td>
                  <td>
                    <div className="pay-meter" aria-label={`${b.counts.used} of ${b.counts.total} used`}><span style={{ width: `${(b.counts.used / b.counts.total) * 100}%` }} /></div>
                    <div className="pay-sub">{b.counts.used} of {b.counts.total}{b.counts.voided + b.counts.spoiled ? ` · ${b.counts.voided + b.counts.spoiled} void/spoiled` : ""}</div>
                  </td>
                  <td>{b.counts.next_available || "—"}</td>
                  <td>📍 {b.holder}</td>
                  <td><span className={`badge badge-${b.status === "cancelled" ? "cancelled" : b.used_up ? "approved" : "active"}`}>{b.status === "cancelled" ? "Cancelled" : b.used_up ? "Used up" : "In use"}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {adding && <BookletForm banks={banks} onClose={() => setAdding(false)} onSaved={() => { setAdding(false); load(); }} />}
      {openId && <BookletDetail id={openId} onClose={() => setOpenId(null)} onChanged={load} onOpenRequest={(rid) => { setOpenId(null); onOpenRequest(rid); }} />}
    </div>
  );
}

// ---- Page --------------------------------------------------------------------


// ---- Supplier bills (accounts payable) ---------------------------------------------

const BILL_STATE = {
  open: { label: "Open", cls: "pending" },
  overdue: { label: "Overdue", cls: "rejected" },
  requested: { label: "Payment requested", cls: "approved" },
  part_paid: { label: "Part paid", cls: "issued" },
  paid: { label: "Paid", cls: "paid" },
  cancelled: { label: "Cancelled", cls: "cancelled" },
};

function BillForm({ editing, onClose, onSaved }) {
  const [suppliers, setSuppliers] = useState([]);
  const [pos, setPos] = useState([]);
  const [costCenters, setCostCenters] = useState([]);
  const [b, setB] = useState(() =>
    editing
      ? { supplier_id: String(editing.supplier_id), supplier_name: "", bill_no: editing.bill_no, bill_date: editing.bill_date, due_date: editing.due_date, amount: String(editing.amount), description: editing.description || "", purchase_order_id: editing.purchase_order_id ? String(editing.purchase_order_id) : "", cost_center: editing.cost_center || "" }
      : { supplier_id: "", supplier_name: "", bill_no: "", bill_date: today(), due_date: "", amount: "", description: "", purchase_order_id: "", cost_center: "" }
  );
  const [files, setFiles] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = (k) => (e) => setB((x) => ({ ...x, [k]: e.target.value }));
  useEffect(() => {
    api.get("/payments/suppliers").then((rows) => setSuppliers(rows.filter((x) => (x.status || "active") === "active"))).catch(() => {});
    api.get("/payments/purchase-orders").then(setPos).catch(() => {});
    api.get("/cost-centers/options").then(setCostCenters).catch(() => {});
  }, []);
  const sup = suppliers.find((x) => String(x.id) === b.supplier_id);
  const locked = editing && editing.live_requests > 0;
  const save = async (e) => {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      const body = { ...b, supplier_id: b.supplier_id || null, file: files[0] || undefined };
      const out = editing ? await api.put(`/payments/bills/${editing.id}`, body) : await api.post("/payments/bills", body);
      onSaved(out);
    } catch (ex) {
      setError(ex.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
        <h2 style={{ marginTop: 0 }}>{editing ? `Bill ${editing.bill_no}` : "Record a supplier bill"}</h2>
        {locked && <p className="pay-hint">A payment is already requested for this bill, so its supplier, number and date stay as they are.</p>}
        <form onSubmit={save}>
          <div className="grid grid-2">
            <div className="form-row">
              <label>Supplier<span className="pay-req"> *</span></label>
              <select value={b.supplier_id} onChange={set("supplier_id")} disabled={locked}>
                <option value="">— New supplier (type below) —</option>
                {suppliers.map((x) => <option key={x.id} value={x.id}>{x.name}{x.payment_terms_days != null ? ` · ${x.payment_terms_days} days` : ""}</option>)}
              </select>
            </div>
            {!b.supplier_id && (
              <div className="form-row">
                <label>New supplier's name<span className="pay-req"> *</span></label>
                <input value={b.supplier_name} onChange={set("supplier_name")} placeholder="A supplier record is made for it" />
              </div>
            )}
            <div className="form-row">
              <label>Bill / invoice no.<span className="pay-req"> *</span></label>
              <input value={b.bill_no} onChange={set("bill_no")} required disabled={locked} placeholder="As printed on the bill" />
            </div>
            <div className="form-row">
              <label>Bill date<span className="pay-req"> *</span></label>
              <input type="date" value={b.bill_date} onChange={set("bill_date")} required disabled={locked} />
            </div>
            <div className="form-row">
              <label>Due date</label>
              <input type="date" value={b.due_date} onChange={set("due_date")} />
              {!b.due_date && <small className="pay-hint">Blank: {sup?.payment_terms_days != null ? sup.payment_terms_days : 30} days after the bill date{sup?.payment_terms_days != null ? " (the supplier's terms)" : ""}.</small>}
            </div>
            <div className="form-row">
              <label>Total amount<span className="pay-req"> *</span></label>
              <DecimalInput value={b.amount} onChange={set("amount")} required />
            </div>
            <div className="form-row">
              <label>Purchase order</label>
              <select value={b.purchase_order_id} onChange={set("purchase_order_id")}>
                <option value="">—</option>
                {pos.map((x) => <option key={x.id} value={x.id}>{x.po_number} · {x.vendor_name}</option>)}
              </select>
            </div>
            <div className="form-row">
              <label>Cost center</label>
              <select value={b.cost_center} onChange={set("cost_center")}>
                <option value="">—</option>
                {costCenters.map((c) => <option key={c.id} value={c.name}>{c.name}</option>)}
              </select>
            </div>
          </div>
          <div className="form-row">
            <label>For</label>
            <input value={b.description} onChange={set("description")} placeholder="What the bill is for" />
          </div>
          <FilePicker files={files} setFiles={(f) => setFiles(typeof f === "function" ? f(files).slice(-1) : f.slice(-1))} label={editing?.has_file ? "Replace the bill's scan" : "The bill's scan"} hint="Photo or PDF, up to 3 MB. It is attached to every payment request filed for the bill." />
          {error && <div className="error-banner">{error}</div>}
          <div className="modal-actions">
            <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
            <button className="btn" disabled={busy}>{busy ? "Saving…" : editing ? "Save" : "Record bill"}</button>
          </div>
        </form>
      </div>
    </div>
  );
}

function BillDetail({ id, onClose, onChanged, onOpenRequest, onRequest }) {
  const { money, formatDateTime } = useAppSettings();
  const [b, setB] = useState(null);
  const [edit, setEdit] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(() => api.get(`/payments/bills/${id}`).then(setB).catch((ex) => setError(ex.message)), [id]);
  useEffect(() => {
    load();
  }, [load]);
  const cancel = async () => {
    const reason = window.prompt(`Cancel bill ${b.bill_no}? Say why (entered twice, wrong supplier…).`);
    if (reason === null) return;
    try {
      await api.post(`/payments/bills/${b.id}/cancel`, { reason });
      load();
      onChanged();
    } catch (ex) {
      setError(ex.message);
    }
  };
  if (!b) return <div className="modal-backdrop" onClick={onClose}><div className="modal" onClick={(e) => e.stopPropagation()}>{error ? <div className="error-banner">{error}</div> : "Loading…"}</div></div>;
  if (edit) return <BillForm editing={b} onClose={() => setEdit(false)} onSaved={() => { setEdit(false); load(); onChanged(); }} />;
  const st = BILL_STATE[b.state] || { label: b.state, cls: "pending" };
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal modal-wide pay-detail" onClick={(e) => e.stopPropagation()}>
        <div className="pay-detail-head">
          <div>
            <h2>Bill {b.bill_no}</h2>
            <p className="subtitle">{b.supplier_name}{b.supplier_tin ? ` · TIN ${b.supplier_tin}` : ""}</p>
          </div>
          <div className="pay-detail-amount">
            <strong>{money(b.amount)}</strong>
            <span className={`badge badge-${st.cls}`}>{st.label}</span>
          </div>
        </div>
        <ExactFigures>
          <div className="grid grid-4 tiles pay-tiles pay-recon-tiles">
            <StatTile icon="receipt" tone="blue" value={money(b.amount)} label="Bill" hint={`Dated ${b.bill_date}`} />
            <StatTile icon="clock" tone="amber" value={money(b.requested)} label="Requested" hint="Filed, not yet paid" />
            <StatTile icon="checkCircle" tone="green" value={money(b.paid)} label="Paid" hint={b.last_paid_on ? `Last on ${b.last_paid_on}` : "Nothing yet"} />
            <StatTile icon={b.days_overdue ? "alert" : "wallet"} tone={b.days_overdue ? "red" : "blue"} value={money(b.balance)} label="Owed" hint={b.balance > 0 ? (b.days_overdue ? `${b.days_overdue} days overdue` : `Due ${b.due_date}`) : "Settled"} />
          </div>
        </ExactFigures>
        <dl className="pay-facts">
          <div><dt>Due</dt><dd>{b.due_date}</dd></div>
          {b.description && <div><dt>For</dt><dd>{b.description}</dd></div>}
          {b.po_number && <div><dt>Purchase order</dt><dd>{b.po_number}</dd></div>}
          {b.cost_center && <div><dt>Cost center</dt><dd>{b.cost_center}</dd></div>}
          <div><dt>Recorded by</dt><dd>{b.created_by_name || "—"} · {formatDateTime(b.created_at)}</dd></div>
          {b.has_file && (
            <div><dt>Scan</dt><dd><button type="button" className="link-button" onClick={() => downloadFile(`/payments/bills/${b.id}/file`, b.file_name || "bill").catch((ex) => setError(ex.message))}>{b.file_name || "bill"}</button></dd></div>
          )}
          {b.status === "cancelled" && <div><dt>Cancelled</dt><dd>{b.cancelled_by_name} · {formatDateTime(b.cancelled_at)} — {b.cancel_reason}</dd></div>}
        </dl>
        <section className="pay-section">
          <h3>Payment requests for this bill</h3>
          {b.requests.length === 0 ? (
            <p className="pay-hint">None yet.</p>
          ) : (
            <div className="table-wrap">
              <table className="stack-on-phone">
                <thead><tr><th>RFP</th><th>Status</th><th className="num">Amount</th><th className="num">Tax withheld</th><th className="num">Paid out</th><th>Voucher</th></tr></thead>
                <tbody>
                  {b.requests.map((r) => (
                    <tr key={r.id}>
                      <td><button type="button" className="link-button" onClick={() => onOpenRequest(r.id)}>{r.reference}</button></td>
                      <td><StatusBadge status={r.status} /></td>
                      <td className="num">{money(r.amount)}</td>
                      <td className="num">{r.ewt_amount ? money(r.ewt_amount) : "—"}</td>
                      <td className="num">{r.status === "paid" ? money(r.net_amount) : "—"}</td>
                      <td>{r.voucher_no || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
        {error && <div className="error-banner">{error}</div>}
        <div className="modal-actions">
          {b.can_cancel && <button className="btn btn-danger" onClick={cancel}>Cancel bill</button>}
          {b.can_edit && <button className="btn btn-secondary" onClick={() => setEdit(true)}>Edit</button>}
          <button className="btn btn-secondary" onClick={onClose}>Close</button>
          {b.can_request && <button className="btn" onClick={() => onRequest(b)}>Request payment ({money(b.unrequested)})</button>}
        </div>
      </div>
    </div>
  );
}

function Bills({ openBillId, onOpenBill, onOpenRequest, onRequest, refreshKey, onChanged }) {
  const { money } = useAppSettings();
  const [status, setStatus] = useState("open");
  const [q, setQ] = useState("");
  const [data, setData] = useState(null);
  const [aging, setAging] = useState(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const qs = new URLSearchParams({ status, ...(q ? { q } : {}) }).toString();
    api.get(`/payments/bills?${qs}`).then(setData).catch((ex) => setError(ex.message));
    api.get("/payments/bills/aging").then(setAging).catch(() => {});
  }, [status, q, tick, refreshKey]);
  const changed = () => {
    setTick((n) => n + 1);
    onChanged();
  };
  return (
    <div className="card">
      <CardHead icon="receipt" title="Supplier bills" subtitle="What the company owes. Record each bill as it arrives; pay it through payment requests, whole or in parts." />
      {aging && (
        <ExactFigures>
          <div className="grid grid-4 tiles pay-tiles pay-recon-tiles">
            <StatTile icon="wallet" tone="blue" value={money(aging.totals.total)} label="Owed to suppliers" hint={`${aging.totals.bills} open bill${aging.totals.bills === 1 ? "" : "s"}`} />
            <StatTile icon="alert" tone={aging.overdue.count ? "red" : "green"} value={money(aging.overdue.amount)} label="Overdue" hint={`${aging.overdue.count} bill${aging.overdue.count === 1 ? "" : "s"}${aging.overdue.unrequested ? ` · ${money(aging.overdue.unrequested)} not requested` : ""}`} />
            <StatTile icon="clock" tone="amber" value={money(aging.due_this_week.amount)} label="Due within 7 days" hint={`${aging.due_this_week.count} bill${aging.due_this_week.count === 1 ? "" : "s"}`} />
            <StatTile icon="checkCircle" tone="green" value={money(aging.totals.current)} label="Not yet due" />
          </div>
        </ExactFigures>
      )}
      {aging && aging.suppliers.length > 0 && (
        <details className="pay-aging">
          <summary>Aging by supplier (as of {aging.as_of})</summary>
          <div className="table-wrap">
            <table className="stack-on-phone">
              <thead><tr><th>Supplier</th>{aging.buckets.map((x) => <th key={x.key} className="num">{x.label}</th>)}<th className="num">Total</th></tr></thead>
              <tbody>
                {aging.suppliers.map((s2) => (
                  <tr key={s2.supplier_id}>
                    <td>{s2.name} <span className="pay-sub">({s2.bills})</span></td>
                    {aging.buckets.map((x) => <td key={x.key} className="num" data-label={x.label}>{s2[x.key] ? money(s2[x.key]) : "—"}</td>)}
                    <td className="num" data-label="Total"><strong>{money(s2.total)}</strong></td>
                  </tr>
                ))}
                <tr className="pay-recon-total"><td>Total</td>{aging.buckets.map((x) => <td key={x.key} className="num">{money(aging.totals[x.key])}</td>)}<td className="num">{money(aging.totals.total)}</td></tr>
              </tbody>
            </table>
          </div>
        </details>
      )}
      <div className="form-inline pay-filters">
        <div className="form-row">
          <label>Show</label>
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="open">Owed</option>
            <option value="paid">Paid</option>
            <option value="cancelled">Cancelled</option>
            <option value="all">All</option>
          </select>
        </div>
        <div className="form-row">
          <label>Search</label>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Supplier, bill no., description" />
        </div>
        {data?.can_edit && <button className="btn" onClick={() => setAdding(true)}>+ Record bill</button>}
      </div>
      {error && <div className="error-banner">{error}</div>}
      {data && (data.bills.length === 0 ? (
        <p className="pay-hint">{status === "open" ? "Nothing owed — no open supplier bills." : "No bills here."}</p>
      ) : (
        <div className="table-wrap">
          <table className="stack-on-phone">
            <thead><tr><th>Supplier</th><th>Bill</th><th>Due</th><th className="num">Amount</th><th className="num">Paid</th><th className="num">Owed</th><th>Status</th></tr></thead>
            <tbody>
              {data.bills.map((b) => {
                const st = BILL_STATE[b.state] || { label: b.state, cls: "pending" };
                return (
                  <tr key={b.id} className="pay-row" onClick={() => onOpenBill(b.id)}>
                    <td>{b.supplier_name}</td>
                    <td data-label="Bill">{b.bill_no}<div className="pay-sub">{b.bill_date}</div></td>
                    <td data-label="Due">
                      {b.due_date}
                      {b.balance > 0 && <div className={`pay-sub${b.days_overdue ? " pay-missing" : ""}`}>{b.days_overdue ? `${b.days_overdue} days overdue` : b.days_to_due === 0 ? "due today" : `in ${b.days_to_due} days`}</div>}
                    </td>
                    <td className="num" data-label="Amount">{money(b.amount)}</td>
                    <td className="num" data-label="Paid">{b.paid ? money(b.paid) : "—"}</td>
                    <td className="num" data-label="Owed"><strong>{b.balance ? money(b.balance) : "—"}</strong></td>
                    <td data-label="Status"><span className={`badge badge-${st.cls}`}>{st.label}</span></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ))}
      {adding && <BillForm onClose={() => setAdding(false)} onSaved={(b) => { setAdding(false); changed(); onOpenBill(b.id); }} />}
      {openBillId && (
        <BillDetail
          key={openBillId}
          id={openBillId}
          onClose={() => onOpenBill(null)}
          onChanged={changed}
          onOpenRequest={onOpenRequest}
          onRequest={onRequest}
        />
      )}
    </div>
  );
}

// ---- Withholding tax and 2307 ---------------------------------------------------

function EwtCodes({ onClose }) {
  const [data, setData] = useState(null);
  const [rows, setRows] = useState([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const load = () => api.get("/payments/withholding/codes").then((x) => { setData(x); setRows(x.codes.map((c) => ({ ...c, rate: String(c.rate) }))); }).catch((ex) => setError(ex.message));
  useEffect(() => {
    load();
  }, []);
  const setRow = (i, k, v) => setRows((list) => list.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  const save = async () => {
    setError("");
    try {
      const out = await api.put("/payments/withholding/codes", { codes: rows });
      setData(out);
      setRows(out.codes.map((c) => ({ ...c, rate: String(c.rate) })));
      setNotice("Tax codes saved.");
    } catch (ex) {
      setError(ex.message);
    }
  };
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
        <h2 style={{ marginTop: 0 }}>Tax codes (ATC) and rates</h2>
        <p className="pay-hint">The common expanded-withholding codes are set up. Check them against the BIR's current rates with your accountant; a code switched off stays on payments already made under it.</p>
        {!data ? "Loading…" : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>ATC</th><th>What it is for</th><th className="num">Rate %</th><th>In use</th></tr></thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i}>
                    <td><input value={r.atc} onChange={(e) => setRow(i, "atc", e.target.value.toUpperCase())} disabled={!data.can_edit} style={{ width: 80 }} /></td>
                    <td><input value={r.description} onChange={(e) => setRow(i, "description", e.target.value)} disabled={!data.can_edit} style={{ width: "100%", minWidth: 260 }} /></td>
                    <td className="num"><input value={r.rate} onChange={(e) => setRow(i, "rate", e.target.value)} disabled={!data.can_edit} inputMode="decimal" style={{ width: 70 }} /></td>
                    <td><input type="checkbox" checked={r.active} onChange={(e) => setRow(i, "active", e.target.checked)} disabled={!data.can_edit} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {notice && <p className="success-banner">{notice}</p>}
        {error && <div className="error-banner">{error}</div>}
        <div className="modal-actions">
          {data?.can_edit && <button className="btn btn-secondary" onClick={() => setRows((l) => [...l, { atc: "", description: "", rate: "", active: true }])}>+ Add a code</button>}
          <button className="btn btn-secondary" onClick={onClose}>Close</button>
          {data?.can_edit && <button className="btn" onClick={save}>Save</button>}
        </div>
      </div>
    </div>
  );
}

function Withholding() {
  const { money } = useAppSettings();
  const now = new Date();
  const [year, setYear] = useState(now.getFullYear());
  const [quarter, setQuarter] = useState(Math.floor(now.getMonth() / 3) + 1);
  const [data, setData] = useState(null);
  const [codes, setCodes] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    setData(null);
    api.get(`/payments/withholding?year=${year}&quarter=${quarter}`).then(setData).catch((ex) => setError(ex.message));
  }, [year, quarter]);
  const get2307 = (p) => downloadFile(`/payments/withholding/2307?year=${year}&quarter=${quarter}&payee=${encodeURIComponent(p.key)}`, `2307 ${p.name} Q${quarter} ${year}.pdf`).catch((ex) => setError(ex.message));
  return (
    <div className="card">
      <CardHead icon="percent" title="Withholding tax" subtitle="Tax withheld from supplier payments, per quarter: remit it to the BIR and give each supplier a 2307." />
      <div className="form-inline pay-filters">
        <div className="form-row">
          <label>Year</label>
          <select value={year} onChange={(e) => setYear(Number(e.target.value))}>
            {[0, 1, 2, 3].map((k) => <option key={k} value={now.getFullYear() - k}>{now.getFullYear() - k}</option>)}
          </select>
        </div>
        <div className="form-row">
          <label>Quarter</label>
          <select value={quarter} onChange={(e) => setQuarter(Number(e.target.value))}>
            {[1, 2, 3, 4].map((k) => <option key={k} value={k}>Q{k}</option>)}
          </select>
        </div>
        <button type="button" className="btn btn-secondary" onClick={() => setCodes(true)}>Tax codes</button>
      </div>
      {error && <div className="error-banner">{error}</div>}
      {!data ? <p>Loading…</p> : (
        <>
          <ExactFigures>
            <div className="grid grid-4 tiles pay-tiles pay-recon-tiles">
              <StatTile icon="percent" tone="blue" value={money(data.totals.tax)} label="Tax withheld" hint={`${data.from} to ${data.to}`} />
              <StatTile icon="coins" tone="green" value={money(data.totals.base)} label="Payments subject to tax" />
              <StatTile icon="users" tone="amber" value={String(data.totals.payees)} label="Payees" hint="One 2307 each" />
              <StatTile icon="receipt" tone="blue" value={String(data.totals.payments)} label="Payments" />
            </div>
          </ExactFigures>
          {data.company_tin_missing && <p className="pay-hint pay-missing">The company's TIN is not set — add it under Administration → Branding so it prints on the 2307.</p>}
          {data.payees.length === 0 ? (
            <p className="pay-hint">No tax was withheld from payments made in Q{quarter} {year}.</p>
          ) : (
            <div className="table-wrap">
              <table className="stack-on-phone">
                <thead><tr><th>Payee</th><th>TIN</th><th>Tax codes</th><th className="num">Subject to tax</th><th className="num">Withheld</th><th aria-label="2307" /></tr></thead>
                <tbody>
                  {data.payees.map((p2) => (
                    <tr key={p2.key}>
                      <td>{p2.name}<div className="pay-sub">{p2.payments} payment{p2.payments === 1 ? "" : "s"}</div></td>
                      <td data-label="TIN">{p2.tin || <span className="pay-missing">missing</span>}</td>
                      <td data-label="Tax codes">{p2.codes.map((c) => `${c.atc} ${c.rate}%`).join(", ")}</td>
                      <td className="num" data-label="Subject to tax">{money(p2.base)}</td>
                      <td className="num" data-label="Withheld"><strong>{money(p2.tax)}</strong></td>
                      <td><button type="button" className="btn btn-secondary btn-sm" onClick={() => get2307(p2)}>2307 (PDF)</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="pay-hint">The quarter a payment falls in is the day the money went out. The Payments Excel report has every line on its Withholding Tax sheet, for the 1601-EQ and its QAP.</p>
        </>
      )}
      {codes && <EwtCodes onClose={() => setCodes(false)} />}
    </div>
  );
}

function ListLoader({ path, children, refreshKey }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    api.get(path).then(setRows).catch((ex) => setError(ex.message));
  }, [path, refreshKey]);
  if (error) return <div className="error-banner">{error}</div>;
  if (!rows) return <p className="subtitle">Loading…</p>;
  return children(rows);
}

export default function Payments() {
  const { section = "requests" } = useParams();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const { money } = useAppSettings();
  const [options, setOptions] = useState(null);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [form, setForm] = useState(null); // { editing? }
  const [pageNotice, setPageNotice] = useState("");
  const [branding, setBranding] = useState({ company: "MARCA GROUP", logo: null });
  const [allFilter, setAllFilter] = useState({ status: "", q: "" });
  const openId = params.get("open");

  const loadOptions = useCallback(() => api.get("/payments/options").then(setOptions).catch((ex) => setError(ex.message)), []);
  useEffect(() => {
    loadOptions();
    api.get("/branding").then((b) => setBranding({ company: b.company_name || "MARCA GROUP", logo: b.logo_data || null })).catch(() => {});
  }, [loadOptions]);

  const changed = () => {
    setRefresh((n) => n + 1);
    loadOptions();
  };
  const open = (id) => setParams(id ? { open: String(id) } : {});

  if (error) return <div className="card"><div className="error-banner">{error}</div></div>;
  if (!options) return <div className="card">Loading…</div>;

  const me = options.me;
  const tabs = [
    { key: "requests", label: "My requests" },
    { key: "approvals", label: "Waiting for me", count: options.counts.waiting },
    ...(me.pays ? [{ key: "to-pay", label: "To pay", count: options.counts.to_pay }] : []),
    ...(me.seesAll || options.petty_cash?.custodian_of ? [{ key: "petty-cash", label: "Petty cash", count: options.counts.petty_low }] : []),
    ...(me.seesAll
      ? [
          { key: "all", label: "All requests" },
          { key: "register", label: "Register" },
          { key: "vouchers", label: "Vouchers" },
          { key: "pdc", label: "Post-dated checks", count: options.counts.pdc },
          { key: "bills", label: "Bills", count: options.counts.bills_due },
          { key: "withholding", label: "Withholding tax" },
          { key: "suppliers", label: "Suppliers" },
          { key: "booklets", label: "Check booklets" },
          { key: "settings", label: "Settings" },
        ]
      : []),
  ];
  const active = tabs.some((t) => t.key === section) ? section : "requests";
  const allQs = new URLSearchParams(Object.entries(allFilter).filter(([, v]) => v)).toString();

  return (
    <div className="pay-page">
      <div className="page-header">
        <div>
          <h1>Payments</h1>
          <p className="subtitle">Request for payment → approval → check issuance. Every peso out is tracked, with its documents and proof of payment.</p>
        </div>
        <button className="btn" onClick={() => setForm({})}>+ Request for payment</button>
      </div>
      {pageNotice && <p className="success-banner">{pageNotice}</p>}
      {me.pays && options.counts.low_banks > 0 && active !== "settings" && (
        <div className="warning-banner">
          <strong>
            {options.counts.low_banks} bank account{options.counts.low_banks === 1 ? " is" : "s are"} below the low-balance alert — fund {options.counts.low_banks === 1 ? "it" : "them"} before more checks or transfers go out
          </strong>
          <ul>
            {options.bank_accounts.filter((b) => b.active && b.low).map((b) => (
              <li key={b.id}>
                {b.bank_name} — {b.account_name}: {money(b.balance)}
                {b.balance < 0 ? " (overdrawn)" : b.low_balance_alert != null ? ` (alert below ${money(b.low_balance_alert)})` : ""}
              </li>
            ))}
          </ul>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate("/payments/settings")}>See bank accounts</button>
        </div>
      )}
      <PageTabs tabs={tabs} active={active} label="Payments" onSelect={(k) => navigate(k === "requests" ? "/payments" : `/payments/${k}`)} />

      {active === "requests" && (
        <div className="card">
          <CardHead icon="receipt" title="My requests" subtitle="Requests you filed, and payments made to you." />
          <ListLoader path="/payments/mine" refreshKey={refresh}>
            {(rows) => <RequestTable rows={rows} onOpen={open} empty="No requests yet. Tap “+ Request for payment” to file one." />}
          </ListLoader>
        </div>
      )}
      {active === "approvals" && (
        <div className="card">
          <CardHead icon="inbox" title="Waiting for me" subtitle="Requests at your step of the approval route. Check the documents, then approve or return with a note." />
          <ListLoader path="/payments/inbox" refreshKey={refresh}>
            {(rows) => <RequestTable rows={rows} onOpen={open} showRequester empty="Nothing waiting for you." />}
          </ListLoader>
        </div>
      )}
      {active === "to-pay" && (
        <div className="card">
          <CardHead icon="banknote" title="To pay" subtitle="Approved requests. Issue the check (then release it with the signed voucher or receipt), or record the transfer or cash payment with its proof." />
          <ListLoader path="/payments/to-pay" refreshKey={refresh}>
            {(rows) => (
              <>
                {rows.length > 0 && (
                  <p className="pay-hint">
                    {rows.filter((r) => r.status === "approved").length} to pay ({money(rows.filter((r) => r.status === "approved").reduce((s, r) => s + Number(r.amount), 0))}) ·{" "}
                    {rows.filter((r) => r.status === "issued").length} check(s) issued, waiting to be released
                  </p>
                )}
                <RequestTable rows={rows} onOpen={open} showRequester empty="Nothing to pay." />
              </>
            )}
          </ListLoader>
        </div>
      )}
      {active === "all" && (
        <div className="card">
          <CardHead icon="clipboard" title="All requests" subtitle="Every request for payment, newest first." />
          <div className="form-inline pay-filters">
            <div className="form-row">
              <label>Status</label>
              <select value={allFilter.status} onChange={(e) => setAllFilter((f) => ({ ...f, status: e.target.value }))}>
                <option value="">All</option>
                {Object.entries(STATUS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
              </select>
            </div>
            <div className="form-row">
              <label>Search</label>
              <input value={allFilter.q} onChange={(e) => setAllFilter((f) => ({ ...f, q: e.target.value }))} placeholder="RFP no., payee, invoice…" />
            </div>
          </div>
          <ListLoader path={`/payments/all?${allQs}`} refreshKey={refresh}>
            {(rows) => <RequestTable rows={rows} onOpen={open} showRequester empty="No requests match." />}
          </ListLoader>
        </div>
      )}
      {active === "register" && <Register options={options} onOpen={open} />}
      {active === "vouchers" && <Vouchers onOpen={open} />}
      {active === "pdc" && <PostDated onOpen={open} />}
      {active === "booklets" && <Booklets options={options} onOpenRequest={open} />}
      {active === "bills" && (
        <Bills
          openBillId={params.get("bill")}
          onOpenBill={(bid) => setParams(bid ? { bill: String(bid) } : {})}
          onOpenRequest={(rid) => setParams({ open: String(rid) })}
          onRequest={(b) => {
            setParams({});
            setForm({
              bill: b,
              prefill: {
                category: "supplier",
                supplier_bill_id: String(b.id),
                payee_supplier_id: String(b.supplier_id),
                payee: b.supplier_name,
                amount: String(b.unrequested),
                purpose: `Bill ${b.bill_no}${b.description ? ` — ${b.description}` : ""}`,
                invoice_ref: b.bill_no,
                invoice_date: b.bill_date,
                invoice_amount: String(b.amount),
                due_date: b.due_date,
                cost_center: b.cost_center || "",
                purchase_order_id: b.purchase_order_id ? String(b.purchase_order_id) : "",
              },
            });
          }}
          refreshKey={refresh}
          onChanged={changed}
        />
      )}
      {active === "petty-cash" && (
        <PettyCash
          openFundId={params.get("fund")}
          onOpenFund={(fid) => setParams(fid ? { fund: String(fid) } : {})}
          onOpenRequest={(rid) => setParams({ open: String(rid) })}
          refreshKey={refresh}
          onChanged={changed}
        />
      )}
      {active === "withholding" && <Withholding />}
      {active === "suppliers" && (
        <Suppliers
          canEdit={me.pays}
          openSupplierId={params.get("supplier")}
          onOpenSupplier={(sid) => setParams(sid ? { supplier: String(sid) } : {})}
          onOpenRequest={(rid) => setParams({ open: String(rid) })}
        />
      )}
      {active === "settings" && <Settings onChanged={changed} onOpen={open} />}

      {form && (
        <RequestForm
          options={options}
          editing={form.editing}
          prefill={form.prefill}
          bill={form.bill}
          onClose={() => setForm(null)}
          onSaved={(saved) => {
            setForm(null);
            changed();
            setPageNotice(saved.new_supplier ? `Supplier record created for ${saved.new_supplier.name}.` : "");
            open(saved.id);
          }}
        />
      )}
      {openId && !form && (
        <RequestDetail
          key={openId}
          id={openId}
          options={options}
          branding={branding}
          onClose={() => open(null)}
          onChanged={changed}
          onEdit={(r) => setForm({ editing: r })}
          onOpen={(rid) => open(rid)}
          onOpenSupplier={(sid) => navigate(`/payments/suppliers?supplier=${sid}`)}
        />
      )}
    </div>
  );
}
