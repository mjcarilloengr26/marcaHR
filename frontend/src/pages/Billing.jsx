import { useEffect, useState } from "react";
import { api, downloadFile, fetchFileUrl } from "../api/client";
import CustomerPicker from "../components/CustomerPicker";
import InvoiceReceipts from "../components/InvoiceReceipts";
import SuggestInput from "../components/SuggestInput";
import { useAppSettings } from "../context/AppSettingsContext";
import { useAuth } from "../context/AuthContext";
import { useSort } from "../hooks/useSort";
import SortTh from "../components/SortTh";
import DecimalInput from "../components/DecimalInput";
import CardHead from "../components/CardHead";

const emptyForm = { invoice_number: "", order_id: "", customer_name: "", customer_id: "", amount: "", status: "draft", issue_date: "", due_date: "", notes: "", project_id: "" };
// What can be picked by hand. "paid" is not here on purpose: a statement is
// paid when the payments recorded against it cover it, and the server refuses
// it from anywhere else. Picking it from this list is how five statements came
// to claim their full face value as cash, with any tax the customer withheld
// counted as money that reached the bank.
const STATUSES = ["draft", "approved", "sent", "overdue", "cancelled"];

export default function Billing() {
  const { money, currency_code: appCurrency } = useAppSettings();
  const { user } = useAuth();
  // Destroying a record is an administrator's act — see the delete routes.
  const isAdmin = user?.role === "admin";
  const [invoices, setInvoices] = useState([]);
  const [orders, setOrders] = useState([]);
  const [projects, setProjects] = useState([]);
  const [error, setError] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState(emptyForm);
  const [saving, setSaving] = useState(false);
  const [search, setSearch] = useState("");
  const [lines, setLines] = useState(null);
  // Which statement's receipts are open. Its own modal rather than a tab in
  // the Lines dialog: lines are what the customer was charged and receipts are
  // what they settled it with, and editing one while reading the other is how
  // an amount gets "corrected" to match a payment.
  const [receiptsFor, setReceiptsFor] = useState(null);
  // Which order's "billed so far" is being looked into. The total is never
  // edited directly — it is the statements against the order added up, so a
  // wrong total means a wrong statement, and that is what this opens.
  const [breakdownFor, setBreakdownFor] = useState(null);
  const [linesBusy, setLinesBusy] = useState(false);
  const [linesError, setLinesError] = useState("");
  const [notice, setNotice] = useState("");
  const [autoDrafts, setAutoDrafts] = useState([]);
  const [preview, setPreview] = useState(null);
  const [sendFor, setSendFor] = useState(null);
  const [sendBusy, setSendBusy] = useState(false);

  const load = () => {
    api.get("/invoices").then(setInvoices).catch((err) => setError(err.message));
    // Statements the app raised on its own. They have had no human eyes on
    // them yet, so they get their own section rather than being mixed into the
    // list where they would be indistinguishable from a reviewed draft.
    api.get("/invoices/pending-review").then(setAutoDrafts).catch(() => {});
  };

  useEffect(() => {
    load();
    api.get("/orders").then(setOrders).catch(() => {});
    api.get("/projects/options").then(setProjects).catch(() => {});
  }, []);

  const openAdd = () => {
    setEditingId(null);
    setForm(emptyForm);
    setShowForm(true);
  };

  const approve = async (inv) => {
    setError("");
    try {
      await api.post(`/invoices/${inv.id}/approve`);
      load();
    } catch (err) {
      setError(err.message);
    }
  };

  const unapprove = async (inv) => {
    setError("");
    try {
      await api.post(`/invoices/${inv.id}/unapprove`);
      load();
    } catch (err) {
      setError(err.message);
    }
  };

  // Asks the server what would happen before offering the button, so the
  // dialog can say who it is about to email rather than finding out on failure.
  const openSend = async (inv) => {
    setError("");
    setSendFor({ invoice: inv, check: null });
    try {
      setSendFor({ invoice: inv, check: await api.get(`/invoices/${inv.id}/send-check`) });
    } catch (err) {
      setError(err.message);
      setSendFor(null);
    }
  };

  const confirmSend = async () => {
    setSendBusy(true);
    setError("");
    try {
      const sent = await api.post(`/invoices/${sendFor.invoice.id}/send`);
      setSendFor(null);
      setNotice(
        `${sent.invoice_number} ${sent.resent ? "re-sent" : "sent"} to ${sent.sent_to_list.join(", ")}.`
      );
      load();
    } catch (err) {
      setError(err.message);
    } finally {
      setSendBusy(false);
    }
  };

  const openPreview = async (inv) => {
    setError("");
    try {
      const url = await fetchFileUrl(`/invoices/${inv.id}/pdf`, `${inv.invoice_number}.pdf`);
      setPreview({ invoice: inv, url });
    } catch (err) {
      setError(err.message);
    }
  };

  const closePreview = () => {
    if (preview?.url) URL.revokeObjectURL(preview.url);
    setPreview(null);
  };

  const openLines = async (inv) => {
    setLinesError("");
    setLinesBusy(true);
    setLines({ invoice: inv, rows: [] });
    try {
      const full = await api.get(`/invoices/${inv.id}`);
      setLines({ invoice: full, rows: full.items || [] });
    } catch (err) {
      setLinesError(err.message);
    } finally {
      setLinesBusy(false);
    }
  };

  const lineTotal = (r) => (Number(r.quantity) || 0) * (Number(r.unit_price) || 0);

  // Remove sits at the end of every line, one column over from the price
  // field. A line with nothing in it yet goes without asking — there is
  // nothing to lose — but one that has been filled in names itself first,
  // because on a statement of a dozen lines the wrong row is an easy hit and
  // the only way back is to type it again.
  const dropLine = (i) => {
    const r = lines.rows[i] || {};
    const filled = String(r.description || "").trim() || Number(r.unit_price) || Number(r.quantity) > 1;
    if (filled) {
      const what = String(r.description || "").trim() || `line ${i + 1}`;
      if (!confirm(`Remove "${what}" — ${inCurrency(lineTotal(r), lines.invoice.currency)} — from this statement?`)) return;
    }
    setLines({ ...lines, rows: lines.rows.filter((_, j) => j !== i) });
  };

  const inCurrency = (n, currency) =>
    `${currency || "PHP"} ` +
    (Number(n) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const saveLines = async () => {
    setLinesBusy(true);
    setLinesError("");
    try {
      const saved = await api.put(`/invoices/${lines.invoice.id}/items`, {
        vat_rate: lines.invoice.vat_rate,
        vat_treatment: lines.invoice.vat_treatment || "standard",
        currency: lines.invoice.currency,
        items: lines.rows.map((r) => ({
          description: r.description,
          quantity: r.quantity,
          unit: r.unit,
          unit_price: r.unit_price,
        })),
      });
      setLines({ invoice: saved, rows: saved.items || [] });
      load();
    } catch (err) {
      setLinesError(err.message);
    } finally {
      setLinesBusy(false);
    }
  };

  const openEdit = (inv) => {
    setEditingId(inv.id);
    setForm({
      invoice_number: inv.invoice_number,
      order_id: inv.order_id || "",
      project_id: inv.project_id || "",
      customer_name: inv.customer_name,
      customer_id: inv.customer_id ?? "",
      amount: inv.amount,
      status: inv.status,
      issue_date: inv.issue_date || "",
      due_date: inv.due_date || "",
      notes: inv.notes || "",
    });
    setShowForm(true);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError("");
    try {
      const payload = {
        ...form,
        order_id: form.order_id || null,
        project_id: form.project_id || null,
        amount: Number(form.amount) || 0,
      };
      if (editingId) {
        await api.put(`/invoices/${editingId}`, payload);
      } else {
        await api.post("/invoices", payload);
      }
      setShowForm(false);
      load();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  // Pre-fills the invoice form from an order's remaining balance rather than
  // creating the invoice outright, so the amount (and everything else) is
  // editable before it's saved — billing the full remainder isn't always what's
  // wanted (e.g. a further partial payment, a discount, a different due date).
  const openBillOrder = (order) => {
    const priorCount = invoices.filter((inv) => inv.order_id === order.id).length;
    const suggestedNumber = priorCount === 0 ? `INV-${order.order_number}` : `INV-${order.order_number}-${priorCount + 1}`;
    setEditingId(null);
    setForm({
      invoice_number: suggestedNumber,
      order_id: order.id,
      customer_name: order.customer_name,
      amount: order.remaining,
      status: "draft",
      issue_date: "",
      due_date: "",
      notes: "",
    });
    setShowForm(true);
  };

  const quickSetStatus = async (id, status) => {
    try {
      await api.put(`/invoices/${id}`, { status });
      load();
    } catch (err) {
      setError(err.message);
    }
  };

  const handleDelete = async (id) => {
    if (!confirm("Delete this statement?")) return;
    try {
      await api.del(`/invoices/${id}`);
      load();
    } catch (err) {
      setError(err.message);
    }
  };

  // An order can carry more than one invoice (e.g. a partial invoice now, another
  // for the remainder later), so "not yet billed" must compare the order's amount
  // against the sum of its non-cancelled invoices, not just whether any invoice
  // exists — otherwise a partially-billed order (billed for less than its full
  // amount) would vanish from this list entirely, leaving its remaining balance
  // untracked and unbillable.
  //
  // Drafts count toward the total, because they reserve the amount: without
  // that, two drafts could each be raised for the whole order. But a draft has
  // not been sent to anybody, so the total is split in what it shows — on
  // ORD-OPP-66, ₱16.8M of a ₱16.9M "billed so far" was drafts nobody had sent.
  const billedByOrder = invoices.reduce((acc, inv) => {
    if (inv.status === "cancelled" || !inv.order_id) return acc;
    const o = acc[inv.order_id] || (acc[inv.order_id] = { total: 0, drafts: 0 });
    o.total += Number(inv.amount || 0);
    if (inv.status === "draft") o.drafts += Number(inv.amount || 0);
    return acc;
  }, {});
  // A cancelled order is not work waiting to be billed, so it has no place on a
  // list of things to bill. Without this it sat there with a "Bill this order"
  // button beside it for good: the only way off the list was to delete the
  // order, which would have silently unlinked any statement already raised
  // against it.
  const unbilledOrders = orders
    .filter((o) => o.status !== "cancelled")
    .map((o) => {
      const b = billedByOrder[o.id] || { total: 0, drafts: 0 };
      return { ...o, billed: b.total, drafts: b.drafts, remaining: Math.max(o.amount - b.total, 0) };
    })
    .filter((o) => o.remaining > 0);

  // The cap for whatever order is currently selected in the form — mirrors the
  // backend's own check (server-side is what actually enforces the limit; this
  // is just so the field gives immediate feedback instead of a round-trip).
  // Excludes the invoice being edited from "already billed" so editing an
  // invoice's own amount doesn't count it against itself.
  const formOrderRemaining = (() => {
    if (!form.order_id) return null;
    const order = orders.find((o) => o.id === Number(form.order_id));
    if (!order) return null;
    const billedByOthers = invoices
      .filter((inv) => inv.order_id === Number(form.order_id) && inv.status !== "cancelled" && inv.id !== editingId)
      .reduce((sum, inv) => sum + Number(inv.amount || 0), 0);
    return Math.max(order.amount - billedByOthers, 0);
  })();

  const filteredInvoices = invoices.filter((inv) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return [inv.invoice_number, inv.order_number, inv.customer_name, inv.status].some((v) => (v || "").toLowerCase().includes(q));
  });
  const { sorted, toggleSort, arrow } = useSort(filteredInvoices, "issue_date", "desc");

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Billing</h1>
          <p className="subtitle">Statements of account, linked to orders</p>
        </div>
        <button className="btn" onClick={openAdd}>+ Add statement</button>
      </div>

      {error && <div className="error-banner">{error}</div>}
      {notice && (
        <div className="card">
          {notice}{" "}
          <button className="btn btn-sm btn-secondary" onClick={() => setNotice("")}>Dismiss</button>
        </div>
      )}

      {unbilledOrders.length > 0 && (
        <div className="card">
          <CardHead icon="receipt" tone="amber" title="Orders not yet fully billed" />
          <div className="table-wrap"><table className="sticky-head">
            <thead>
              <tr>
                <th>Order #</th>
                <th>Customer</th>
                <th>Order amount</th>
                <th>Billed so far</th>
                <th>Remaining</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {unbilledOrders.map((o) => (
                <tr key={o.id}>
                  <td>{o.order_number}</td>
                  <td>{o.customer_name}</td>
                  <td>{money(o.amount)}</td>
                  <td>
                    {o.billed > 0 ? (
                      <>
                        {money(o.billed)}
                        <button
                          type="button"
                          className="link-button"
                          style={{ marginLeft: 8, fontSize: "calc(12px * var(--font-scale))" }}
                          onClick={() => setBreakdownFor(o)}
                          title="See and correct the statements that make up this figure"
                        >
                          Edit
                        </button>
                        {o.drafts > 0 && (
                          <div className="subtitle" style={{ fontSize: "max(12px, calc(11px * var(--font-scale)))", margin: 0 }}>
                            {o.drafts >= o.billed
                              ? "all in drafts — none sent yet"
                              : `${money(o.billed - o.drafts)} sent · ${money(o.drafts)} in drafts`}
                          </div>
                        )}
                      </>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td>{money(o.remaining)}</td>
                  <td>
                    <button className="btn btn-sm" onClick={() => openBillOrder(o)}>
                      {o.billed > 0 ? `+ Bill remaining ${money(o.remaining)}` : "+ Bill this order"}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
        </div>
      )}


      {autoDrafts.length > 0 && (
        <div className="card">
          <CardHead
            icon="inbox"
            tone="amber"
            title={<>Raised automatically — {autoDrafts.length} awaiting review</>}
            subtitle="The app created these from something that happened: an order delivered, a job completed, a milestone reached, or a recurring schedule falling due. Nothing has been sent. Check the amount and the lines, then approve."
          />
          <div className="table-wrap"><table className="sticky-head">
            <thead>
              <tr>
                <th>Statement #</th>
                <th>Customer</th>
                <th>Amount</th>
                <th>Raised by</th>
                <th>Reference</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {autoDrafts.map((inv) => (
                <tr key={inv.id}>
                  <td>{inv.invoice_number}</td>
                  <td>{inv.customer_name}</td>
                  <td>
                    {Number(inv.amount) > 0 ? (
                      inCurrency(inv.amount, inv.currency)
                    ) : (
                      <span className="badge badge-pending">needs pricing</span>
                    )}
                  </td>
                  <td>{inv.auto_source}</td>
                  <td className="subtitle" style={{ margin: 0 }}>{inv.auto_source_ref || "—"}</td>
                  <td style={{ display: "flex", gap: 6 }}>
                    <button className="btn btn-sm btn-secondary" onClick={() => openLines(inv)}>Lines</button>
                    <button className="btn btn-sm btn-secondary" onClick={() => openPreview(inv)}>PDF</button>
                    <button
                      className="btn btn-sm"
                      disabled={Number(inv.amount) <= 0}
                      title={Number(inv.amount) <= 0 ? "Add an amount before approving" : ""}
                      onClick={() => approve(inv)}
                    >
                      Approve
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
        </div>
      )}
      <div className="card">
        <input
          type="text"
          placeholder="Search by statement #, order #, customer, status…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>

      <div className="card">
        <div className="table-wrap"><table className="sticky-head">
          <thead>
            <tr>
              <SortTh label="Statement #" sortKey="invoice_number" toggleSort={toggleSort} arrow={arrow} />
              <SortTh label="Order" sortKey="order_number" toggleSort={toggleSort} arrow={arrow} />
              <SortTh label="Customer" sortKey="customer_name" toggleSort={toggleSort} arrow={arrow} />
              <SortTh label="Amount" sortKey="amount" toggleSort={toggleSort} arrow={arrow} />
              <SortTh label="Issue date" sortKey="issue_date" toggleSort={toggleSort} arrow={arrow} />
              <SortTh label="Due date" sortKey="due_date" toggleSort={toggleSort} arrow={arrow} />
              <SortTh label="Status" sortKey="status" toggleSort={toggleSort} arrow={arrow} />
              <SortTh label="Raised by" sortKey="created_by_name" toggleSort={toggleSort} arrow={arrow} />
              <SortTh label="Last updated by" sortKey="status_changed_by_name" toggleSort={toggleSort} arrow={arrow} />
              <th></th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((inv) => (
              <tr key={inv.id}>
                <td>{inv.invoice_number}</td>
                <td>{inv.order_number || "—"}</td>
                <td>{inv.customer_name}</td>
                <td>{inv.currency && inv.currency !== "PHP" ? inCurrency(inv.amount, inv.currency) : money(inv.amount)}</td>
                <td>{inv.issue_date}</td>
                <td>{inv.due_date || "—"}</td>
                <td>
                  {/* Paid is shown, not chosen — it follows the payments. To
                      reopen one, remove a payment from Record payment. */}
                  {inv.status === "paid" ? (
                    <span className="badge badge-approved" title="Settled by the payments recorded against it">paid</span>
                  ) : (
                    <select value={inv.status} onChange={(e) => quickSetStatus(inv.id, e.target.value)} style={{ width: "auto" }}>
                      {STATUSES.map((s) => (
                        <option key={s} value={s}>{s}</option>
                      ))}
                    </select>
                  )}
                </td>
                <td>{inv.created_by_name || "—"}</td>
                <td>
                  {inv.status_changed_by_name ? (
                    <>
                      {inv.status_changed_by_name}
                      {inv.status_changed_at && (
                        <div className="subtitle" style={{ fontSize: "calc(12px * var(--font-scale))", margin: 0 }}>
                          {inv.status_changed_at.slice(0, 10)} · {inv.status}
                        </div>
                      )}
                    </>
                  ) : (
                    <span className="subtitle" style={{ margin: 0 }}>—</span>
                  )}
                </td>
                <td style={{ display: "flex", gap: 6 }}>
                  <button className="btn btn-sm btn-secondary" onClick={() => openPreview(inv)}>PDF</button>
                  {inv.status === "draft" && (
                    <button className="btn btn-sm" onClick={() => approve(inv)}>Approve</button>
                  )}
                  {inv.status === "approved" && (
                    <>
                      <button className="btn btn-sm" onClick={() => openSend(inv)}>Send</button>
                      <button className="btn btn-sm btn-secondary" onClick={() => unapprove(inv)}>Unapprove</button>
                    </>
                  )}
                  {["sent", "overdue"].includes(inv.status) && (
                    <button className="btn btn-sm btn-secondary" onClick={() => openSend(inv)}>Resend</button>
                  )}
                  <button className="btn btn-sm btn-secondary" onClick={() => openLines(inv)}>Lines</button>
                  {/* On everything but a cancelled statement, drafts included:
                      money arriving is proof it was billed, so a payment on a
                      draft also moves it to sent. It used to be a secondary
                      button called "Receipts", shown only after sending — and
                      in practice nobody ever pressed it. Statements were marked
                      paid from the dropdown instead. */}
                  {inv.status !== "cancelled" && (
                    <button
                      className={`btn btn-sm ${inv.status === "paid" ? "btn-secondary" : ""}`}
                      onClick={() => setReceiptsFor(inv)}
                    >
                      {inv.status === "paid" ? "Payments" : "Record payment"}
                      {inv.outstanding > 0 && inv.settled > 0 ? ` · ${money(inv.outstanding)} left` : ""}
                    </button>
                  )}
                  <button className="btn btn-sm btn-secondary" onClick={() => openEdit(inv)}>Edit</button>
                  {isAdmin && (
                    <button className="btn btn-sm btn-danger" onClick={() => handleDelete(inv.id)}>Delete</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table></div>
        {invoices.length === 0 && <div className="empty-state">No invoices yet.</div>}
        {invoices.length > 0 && sorted.length === 0 && <div className="empty-state">No invoices match your search.</div>}
      </div>

      {showForm && (
        <div className="modal-backdrop" onClick={() => setShowForm(false)}>
          <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={handleSubmit}>
            <h2>{editingId ? "Edit statement" : "Add statement"}</h2>
            <div className="grid grid-2">
              <div className="form-row">
                <label>Statement number</label>
                <input value={form.invoice_number} onChange={(e) => setForm({ ...form, invoice_number: e.target.value })} required />
              </div>
              <CustomerPicker
                value={form.customer_id}
                onChange={(id) => setForm({ ...form, customer_id: id })}
              />
              <div className="form-row">
                <label>Related order</label>
                <select value={form.order_id} onChange={(e) => setForm({ ...form, order_id: e.target.value })}>
                  <option value="">—</option>
                  {orders.map((o) => (
                    <option key={o.id} value={o.id}>{o.order_number} — {o.customer_name}</option>
                  ))}
                </select>
              </div>
              {projects.length > 0 && (
                <div className="form-row">
                  <label>Project</label>
                  <select value={form.project_id} onChange={(e) => setForm({ ...form, project_id: e.target.value })}>
                    <option value="">Not project work</option>
                    {projects.map((pr) => (
                      <option key={pr.id} value={pr.id}>{pr.code} — {pr.name}</option>
                    ))}
                  </select>
                  <span className="subtitle" style={{ fontSize: "calc(12px * var(--font-scale))" }}>
                    Which job this belongs to. Leave blank for work that belongs to none.
                  </span>
                </div>
              )}
              <div className="form-row">
                <label>Amount{formOrderRemaining !== null && ` (up to ${money(formOrderRemaining)} remaining on this order)`}</label>
                <DecimalInput
                  value={form.amount}
                  max={formOrderRemaining !== null ? formOrderRemaining : undefined}
                  onChange={(e) => setForm({ ...form, amount: e.target.value })}
                />
              </div>
              <div className="form-row">
                <label>Issue date</label>
                <input type="date" value={form.issue_date} onChange={(e) => setForm({ ...form, issue_date: e.target.value })} />
              </div>
              <div className="form-row">
                <label>Due date</label>
                <input type="date" value={form.due_date} onChange={(e) => setForm({ ...form, due_date: e.target.value })} />
              </div>
            </div>
            <div className="form-row">
              <label>Notes</label>
              <textarea rows={2} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setShowForm(false)}>Cancel</button>
              <button type="submit" className="btn" disabled={saving}>{saving ? "Saving…" : editingId ? "Save changes" : "Create statement"}</button>
            </div>
          </form>
        </div>
      )}

      {breakdownFor && (() => {
        const order = breakdownFor;
        const rows = invoices
          .filter((inv) => inv.order_id === order.id)
          .sort((a, b) => String(a.created_at || "").localeCompare(String(b.created_at || "")));
        const live = rows.filter((r) => r.status !== "cancelled");
        const total = live.reduce((n, r) => n + Number(r.amount || 0), 0);
        // Two live statements for the same amount on one order is the shape a
        // double-raised bill takes — ORD-OPP-66 had two drafts of ₱4,791,534.88
        // made two minutes apart. Flagged, never removed on its own: an
        // instalment plan can legitimately bill equal amounts.
        const sameAmount = (r) =>
          r.status !== "cancelled" && live.filter((x) => Number(x.amount) === Number(r.amount)).length > 1;
        const cancelDraft = async (r) => {
          const ok = confirm(
            `Cancel draft ${r.invoice_number} (${money(r.amount)})?\n\n` +
              `It was never sent, so nobody is affected. Its amount goes back to "remaining" on ${order.order_number}.`
          );
          if (ok) await quickSetStatus(r.id, "cancelled");
        };
        return (
          <div className="modal-backdrop" onClick={() => setBreakdownFor(null)}>
            <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
              <h2>Billed so far — {order.order_number}</h2>
              <p className="subtitle" style={{ marginTop: -8 }}>
                {order.customer_name} · This figure is not stored anywhere — it is the statements below added up. To
                correct it, correct the statement that is wrong: cancel a draft that should not exist, or edit its
                amount or lines. Statements already sent are changed from the main list, not from here.
              </p>
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Statement #</th>
                      <th>Status</th>
                      <th>Amount</th>
                      <th>Raised</th>
                      <th>Created</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.id} style={r.status === "cancelled" ? { opacity: 0.5 } : undefined}>
                        <td className="col-nowrap">
                          {r.invoice_number}
                          {sameAmount(r) && (
                            <div className="subtitle" style={{ fontSize: "max(12px, calc(11px * var(--font-scale)))", margin: 0, color: "var(--warning)" }}>
                              same amount as another — possible duplicate
                            </div>
                          )}
                        </td>
                        <td className="col-nowrap">{r.status === "cancelled" ? "cancelled — not counted" : r.status}</td>
                        <td className="col-nowrap">{money(r.amount)}</td>
                        <td className="col-nowrap">{r.auto_source || "by hand"}</td>
                        <td className="col-nowrap">{String(r.created_at || "").slice(0, 10)}</td>
                        <td className="col-nowrap">
                          {r.status === "draft" && (
                            <>
                              <button type="button" className="btn btn-sm btn-secondary" onClick={() => { setBreakdownFor(null); openEdit(r); }}>
                                Edit
                              </button>{" "}
                              <button type="button" className="btn btn-sm btn-secondary" onClick={() => { setBreakdownFor(null); openLines(r); }}>
                                Lines
                              </button>{" "}
                              <button type="button" className="btn btn-sm btn-danger" onClick={() => cancelDraft(r)}>
                                Cancel draft
                              </button>
                            </>
                          )}
                          {!["draft", "cancelled"].includes(r.status) && (
                            <button type="button" className="btn btn-sm btn-secondary" onClick={() => { setBreakdownFor(null); setReceiptsFor(r); }}>
                              Payments
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p style={{ margin: "12px 0 0" }}>
                Order {money(order.amount)} · billed so far <strong>{money(total)}</strong> · remaining{" "}
                <strong>{money(Math.max(order.amount - total, 0))}</strong>
              </p>
              <div className="modal-actions">
                <button type="button" className="btn btn-secondary" onClick={() => setBreakdownFor(null)}>Close</button>
              </div>
            </div>
          </div>
        );
      })()}

      {receiptsFor && (
        <div className="modal-backdrop" onClick={() => setReceiptsFor(null)}>
          <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
            <h2>Payments — {receiptsFor.invoice_number}</h2>
            <p className="subtitle" style={{ marginTop: -8 }}>
              {receiptsFor.customer_name} · what settled this statement. The statement total is not changed by any of
              this — reducing it would make the difference billable again on the order.
            </p>
            <InvoiceReceipts invoice={receiptsFor} onSettled={load} />
            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setReceiptsFor(null)}>Close</button>
            </div>
          </div>
        </div>
      )}

      {lines && (
        <div className="modal-backdrop" onClick={() => setLines(null)}>
          <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
            <h2>Lines — {lines.invoice.invoice_number}</h2>
            <p className="subtitle">{lines.invoice.customer_name}</p>

            {linesError && <div className="error-banner">{linesError}</div>}

            {lines.invoice.status !== "draft" && (
              <div className="card" style={{ marginBottom: 12 }}>
                This statement is <strong>{lines.invoice.status}</strong>, so its lines are fixed. Cancel it and raise a
                new one if the charges need to change.
              </div>
            )}

            {/* Changing the currency relabels the figures; it does not convert
                them. Opportunities and orders are held in pesos on purpose so
                the reporting stays in one currency — which means a statement
                raised from an order arrives carrying peso amounts, and
                switching it to USD would bill nine million dollars where nine
                million pesos was meant.

                The rate shown is the one taken the day this statement was
                raised, stored on it and never refreshed. A live rate would
                make the figure drift daily, so two people opening the same
                statement a week apart would read different numbers off it —
                and the sum a customer was quoted has to stay the sum they were
                quoted. It is a figure to work from, never applied: what a
                customer is charged is a commercial decision, not a mid-market
                rate. */}
            {(lines.invoice.currency || "PHP") !== (appCurrency || "PHP") &&
              (() => {
                const total = lines.rows.length
                  ? lines.rows.reduce((n, r) => n + lineTotal(r), 0)
                  : Number(lines.invoice.amount) || 0;
                const rate = Number(lines.invoice.fx_rate) || 0;
                return (
                  <div className="warning-banner" style={{ marginBottom: 12 }}>
                    <strong>These amounts are still in {appCurrency || "PHP"} — nothing has been converted.</strong>
                    {lines.invoice.order_number
                      ? ` They came across from order ${lines.invoice.order_number}, which is held in ${appCurrency || "PHP"}.`
                      : ""}{" "}
                    Changing the currency relabels the figures, so retype each unit price at its{" "}
                    {lines.invoice.currency} value before approving.
                    {rate > 0 ? (
                      <div style={{ marginTop: 6 }}>
                        At {rate.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}{" "}
                        {appCurrency || "PHP"} to 1 USD — the rate on{" "}
                        {lines.invoice.fx_rate_date || "the day this statement was raised"}, held for this statement —
                        the {money(total)} below comes to about{" "}
                        <strong>
                          USD {(total / rate).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </strong>
                        .
                      </div>
                    ) : (
                      <div style={{ marginTop: 6 }}>
                        No exchange rate was on file the day this statement was raised, so there is no peso equivalent to
                        offer.
                      </div>
                    )}
                  </div>
                );
              })()}

            <div className="table-wrap"><table className="sticky-head">
              <thead>
                <tr>
                  <th style={{ minWidth: 200 }}>Description</th>
                  <th style={{ width: 90 }}>Qty</th>
                  <th style={{ width: 80 }}>Unit</th>
                  <th style={{ width: 130 }}>Unit price</th>
                  <th style={{ width: 120 }}>Amount</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {lines.rows.map((r, i) => (
                  <tr key={i}>
                    <td>
                      <input
                        value={r.description || ""}
                        placeholder="What is being charged for"
                        disabled={lines.invoice.status !== "draft"}
                        onChange={(e) => {
                          const rows = [...lines.rows];
                          rows[i] = { ...rows[i], description: e.target.value };
                          setLines({ ...lines, rows });
                        }}
                      />
                    </td>
                    <td>
                      <DecimalInput
                        value={r.quantity ?? 1}
                        disabled={lines.invoice.status !== "draft"}
                        onChange={(e) => {
                          const rows = [...lines.rows];
                          rows[i] = { ...rows[i], quantity: e.target.value };
                          setLines({ ...lines, rows });
                        }}
                      />
                    </td>
                    <td>
                      <input
                        value={r.unit || ""}
                        placeholder="lot"
                        disabled={lines.invoice.status !== "draft"}
                        onChange={(e) => {
                          const rows = [...lines.rows];
                          rows[i] = { ...rows[i], unit: e.target.value };
                          setLines({ ...lines, rows });
                        }}
                      />
                    </td>
                    <td>
                      <DecimalInput
                        value={r.unit_price ?? 0}
                        disabled={lines.invoice.status !== "draft"}
                        onChange={(e) => {
                          const rows = [...lines.rows];
                          rows[i] = { ...rows[i], unit_price: e.target.value };
                          setLines({ ...lines, rows });
                        }}
                      />
                    </td>
                    <td>{inCurrency(lineTotal(r), lines.invoice.currency)}</td>
                    <td>
                      {lines.invoice.status === "draft" && (
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          onClick={() => dropLine(i)}
                        >
                          Remove
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {(() => {
                  // Amounts are VAT-inclusive, so the gross is what the lines
                  // already come to and VAT is taken back out of it — never
                  // added on top, which would overstate what is owed.
                  const gross =
                    lines.rows.length > 0
                      ? lines.rows.reduce((n, r) => n + lineTotal(r), 0)
                      : Number(lines.invoice.amount) || 0;
                  // Zero-rated and exempt are 0% by definition, so the rate is
                  // derived from the treatment rather than typed beside it and
                  // allowed to contradict it.
                  const treatment = lines.invoice.vat_treatment || "standard";
                  const rate = treatment === "standard" ? Number(lines.invoice.vat_rate ?? 12) : 0;
                  const salesLabel =
                    treatment === "zero_rated"
                      ? "Zero-rated sales"
                      : treatment === "exempt"
                        ? "VAT-exempt sales"
                        : "VATable sales";
                  const vatLabel = treatment === "zero_rated" ? "VAT (zero-rated)" : "VAT (exempt)";
                  const vatable = rate > 0 ? Math.round((gross / (1 + rate / 100)) * 100) / 100 : gross;
                  const vat = Math.round((gross - vatable) * 100) / 100;
                  return (
                    <>
                      <tr>
                        <td colSpan={4} style={{ textAlign: "right" }}>
                          Currency
                          <select
                            value={lines.invoice.currency || "PHP"}
                            disabled={lines.invoice.status !== "draft"}
                            style={{ width: 90, marginLeft: 8 }}
                            onChange={(e) =>
                              setLines({ ...lines, invoice: { ...lines.invoice, currency: e.target.value } })
                            }
                          >
                            <option value="PHP">PHP</option>
                            <option value="USD">USD</option>
                          </select>
                        </td>
                        <td></td>
                        <td></td>
                      </tr>
                      {/* The treatment leads and the rate follows it. A rate
                          box on its own cannot tell zero-rated from exempt —
                          both are 0% and BIR counts them separately — which is
                          how a zero-rated statement came to be headed "VATable
                          sales". */}
                      <tr>
                        <td colSpan={4} style={{ textAlign: "right" }}>VAT treatment</td>
                        <td colSpan={2}>
                          <select
                            value={treatment}
                            disabled={lines.invoice.status !== "draft"}
                            onChange={(e) =>
                              setLines({ ...lines, invoice: { ...lines.invoice, vat_treatment: e.target.value } })
                            }
                          >
                            <option value="standard">Standard — VATable</option>
                            <option value="zero_rated">Zero-rated</option>
                            <option value="exempt">VAT-exempt</option>
                          </select>
                        </td>
                      </tr>
                      <tr>
                        <td colSpan={4} style={{ textAlign: "right" }}>{salesLabel}</td>
                        <td>{inCurrency(vatable, lines.invoice.currency)}</td>
                        <td></td>
                      </tr>
                      <tr>
                        <td colSpan={4} style={{ textAlign: "right" }}>
                          {treatment === "standard" ? (
                            <>
                              VAT
                              <input
                                type="number"
                                min="0"
                                max="100"
                                step="0.01"
                                value={lines.invoice.vat_rate ?? 12}
                                disabled={lines.invoice.status !== "draft"}
                                style={{ width: 70, marginLeft: 8, marginRight: 4 }}
                                onChange={(e) =>
                                  setLines({ ...lines, invoice: { ...lines.invoice, vat_rate: e.target.value } })
                                }
                              />
                              %
                            </>
                          ) : (
                            vatLabel
                          )}
                        </td>
                        <td>{inCurrency(vat, lines.invoice.currency)}</td>
                        <td></td>
                      </tr>
                      <tr>
                        <td colSpan={4} style={{ textAlign: "right" }}><strong>Total amount due</strong></td>
                        <td><strong>{inCurrency(gross, lines.invoice.currency)}</strong></td>
                        <td></td>
                      </tr>
                    </>
                  );
                })()}
              </tbody>
            </table></div>

            {lines.rows.length === 0 && !linesBusy && (
              <div className="empty-state">
                No breakdown yet. This invoice is billed as a single amount of {money(lines.invoice.amount)}.
              </div>
            )}
            {linesBusy && <div className="empty-state">Working…</div>}

            {lines.invoice.status === "draft" && (
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                onClick={() =>
                  setLines({ ...lines, rows: [...lines.rows, { description: "", quantity: 1, unit: "", unit_price: 0 }] })
                }
              >
                + Add line
              </button>
            )}

            <p className="subtitle" style={{ marginTop: 10 }}>
              Prices are VAT-inclusive, so VAT is taken out of the total rather than added on top. Pick the treatment
              rather than a rate: zero-rated and exempt are both 0% and BIR counts them separately, so the statement
              prints which one it was. The PDF prints the{" "}
              {(lines.invoice.currency || "PHP") === "USD" ? "US dollar account and SWIFT code" : "peso account"} to
              match this currency.
            </p>

            <div style={{ marginTop: 14, paddingTop: 12, borderTop: "1px solid var(--border)" }}>
              <strong style={{ fontSize: "calc(12px * var(--font-scale))" }}>References printed under the lines</strong>
              {lines.invoice.order_notes ? (
                <p style={{ whiteSpace: "pre-wrap", marginTop: 6 }}>{lines.invoice.order_notes}</p>
              ) : (
                <p className="subtitle" style={{ marginTop: 6 }}>
                  {lines.invoice.order_number
                    ? `Nothing yet. Add the PO number, quotation number and any other references to the Notes on order ${lines.invoice.order_number} and they will print here.`
                    : "This statement is not linked to an order, so there are no references to print."}
                </p>
              )}
            </div>

            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setLines(null)}>Close</button>
              {lines.invoice.status === "draft" && (
                <button type="button" className="btn" disabled={linesBusy} onClick={saveLines}>
                  {linesBusy ? "Saving…" : "Save lines"}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {preview && (
        <div className="modal-backdrop" onClick={closePreview}>
          <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
            <h2>{preview.invoice.invoice_number}</h2>
            <p className="subtitle">{preview.invoice.customer_name}</p>

            <iframe
              title={`Invoice ${preview.invoice.invoice_number}`}
              src={preview.url}
              style={{ width: "100%", height: "65vh", border: "1px solid var(--border)", borderRadius: 6 }}
            />

            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={closePreview}>Close</button>
              <button
                type="button"
                className="btn"
                onClick={() =>
                  // Goes through downloadFile rather than the preview blob: it
                  // reads the filename off the response so the saved file is
                  // named for the invoice, not a random blob id.
                  downloadFile(`/invoices/${preview.invoice.id}/pdf`, `${preview.invoice.invoice_number}.pdf`).catch((err) =>
                    setError(err.message)
                  )
                }
              >
                Download PDF
              </button>
            </div>
          </div>
        </div>
      )}

      {sendFor && (
        <div className="modal-backdrop" onClick={() => setSendFor(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>Send {sendFor.invoice.invoice_number}</h2>
            {!sendFor.check && <div className="empty-state">Checking…</div>}

            {sendFor.check && !sendFor.check.ready && (
              <>
                <div className="error-banner">{sendFor.check.reason}</div>
                <div className="modal-actions">
                  <button type="button" className="btn btn-secondary" onClick={() => setSendFor(null)}>Close</button>
                </div>
              </>
            )}

            {sendFor.check?.ready && (
              <>
                <p>
                  This will email the Statement of Account as a PDF attachment to{" "}
                  <strong>{sendFor.check.to}</strong>
                  {sendFor.check.cc.length > 0 && (
                    <>
                      , copying <strong>{sendFor.check.cc.join(", ")}</strong>
                    </>
                  )}
                  .
                </p>
                <p className="subtitle">
                  {["sent", "overdue"].includes(sendFor.invoice.status)
                    ? "This has already been sent — this sends another copy."
                    : "Nothing has been emailed to this customer yet."}
                </p>
                <div className="modal-actions">
                  <button type="button" className="btn btn-secondary" onClick={() => setSendFor(null)}>Cancel</button>
                  <button type="button" className="btn" disabled={sendBusy} onClick={confirmSend}>
                    {sendBusy ? "Sending…" : "Send to customer"}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
