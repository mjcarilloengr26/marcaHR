import { useEffect, useState } from "react";
import { api } from "../api/client";
import SuggestInput from "../components/SuggestInput";
import { useAppSettings } from "../context/AppSettingsContext";
import { useAuth } from "../context/AuthContext";
import { useSort } from "../hooks/useSort";
import SortTh from "../components/SortTh";
import DecimalInput from "../components/DecimalInput";
import { Link } from "react-router-dom";

const emptyForm = { po_number: "", vendor_name: "", quote_reference: "", description: "", amount: "", order_date: "", expected_delivery_date: "", notes: "", work_order_id: "", project_id: "" };
const STATUSES = ["draft", "submitted", "approved", "received", "cancelled"];

export default function PurchaseOrders() {
  const { money } = useAppSettings();
  const { user } = useAuth();
  // Destroying a record is an administrator's act — see the delete routes.
  const isAdmin = user?.role === "admin";
  const [pos, setPos] = useState([]);
  const [error, setError] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState(emptyForm);
  const [saving, setSaving] = useState(false);
  const [search, setSearch] = useState("");

  // Work orders to attribute a purchase to. Only ones still running are worth
  // offering for a new PO, but a PO already attached to a finished job must
  // keep showing it, so completed ones are merged back in below.
  const [workOrders, setWorkOrders] = useState([]);
  const [projects, setProjects] = useState([]);

  const load = () => api.get("/purchase-orders").then(setPos).catch((err) => setError(err.message));

  useEffect(() => {
    api.get("/work-orders").then(setWorkOrders).catch(() => {});
    api.get("/projects/options").then(setProjects).catch(() => {});
    load();
  }, []);

  const openAdd = () => {
    setEditingId(null);
    setForm(emptyForm);
    setShowForm(true);
  };

  const openEdit = (po) => {
    setEditingId(po.id);
    setForm({
      po_number: po.po_number,
      quote_reference: po.quote_reference || "",
      vendor_name: po.vendor_name,
      description: po.description || "",
      amount: po.amount,
      order_date: po.order_date || "",
      expected_delivery_date: po.expected_delivery_date || "",
      notes: po.notes || "",
      work_order_id: po.work_order_id || "",
      project_id: po.project_id || "",
    });
    setShowForm(true);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError("");
    try {
      const payload = { ...form, amount: Number(form.amount) || 0 };
      if (editingId) {
        await api.put(`/purchase-orders/${editingId}`, payload);
      } else {
        await api.post("/purchase-orders", payload);
      }
      setShowForm(false);
      load();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const setStatus = async (id, status) => {
    try {
      await api.put(`/purchase-orders/${id}/status`, { status });
      load();
    } catch (err) {
      setError(err.message);
    }
  };

  const handleDelete = async (id) => {
    if (!confirm("Delete this purchase order?")) return;
    try {
      await api.del(`/purchase-orders/${id}`);
      load();
    } catch (err) {
      setError(err.message);
    }
  };

  const filteredPos = pos.filter((po) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return [po.po_number, po.vendor_name, po.quote_reference, po.status].some((v) => (v || "").toLowerCase().includes(q));
  });
  const { sorted, toggleSort, arrow } = useSort(filteredPos, "order_date", "desc");

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Purchase Orders</h1>
          <p className="subtitle">Procurement — orders placed with vendors</p>
        </div>
        <button className="btn" onClick={openAdd}>+ Add purchase order</button>
      </div>

      {error && <div className="error-banner">{error}</div>}

      <div className="card">
        <input
          type="text"
          placeholder="Search by PO #, vendor, status…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>

      <div className="card">
        <div className="table-wrap"><table className="sticky-head">
          <thead>
            <tr>
              <SortTh label="PO #" sortKey="po_number" toggleSort={toggleSort} arrow={arrow} />
              <SortTh label="Vendor" sortKey="vendor_name" toggleSort={toggleSort} arrow={arrow} />
              <SortTh label="Quote ref." sortKey="quote_reference" toggleSort={toggleSort} arrow={arrow} />
              <SortTh label="Amount" sortKey="amount" toggleSort={toggleSort} arrow={arrow} />
              <SortTh label="Work order" sortKey="work_order_number" toggleSort={toggleSort} arrow={arrow} />
              <SortTh label="Project" sortKey="project_code" toggleSort={toggleSort} arrow={arrow} />
              <SortTh label="Order date" sortKey="order_date" toggleSort={toggleSort} arrow={arrow} />
              <SortTh label="Expected delivery" sortKey="expected_delivery_date" toggleSort={toggleSort} arrow={arrow} />
              <SortTh label="Status" sortKey="status" toggleSort={toggleSort} arrow={arrow} />
              <SortTh label="Raised by" sortKey="requested_by_name" toggleSort={toggleSort} arrow={arrow} />
              <SortTh label="Approved by" sortKey="approved_by_name" toggleSort={toggleSort} arrow={arrow} />
              <th></th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((po) => (
              <tr key={po.id}>
                <td>{po.po_number}</td>
                <td>{po.vendor_name}</td>
                <td>{po.quote_reference || <span className="subtitle" style={{ margin: 0 }}>—</span>}</td>
                <td>{money(po.amount)}</td>
                <td>
                  {po.work_order_number ? (
                    <>
                      <Link to="/work-orders" className="location-link">{po.work_order_number}</Link>
                      <div className="subtitle" style={{ fontSize: "calc(12px * var(--font-scale))", margin: 0 }}>
                        {po.work_order_title}
                      </div>
                    </>
                  ) : (
                    <span className="subtitle" style={{ margin: 0 }}>Not linked</span>
                  )}
                </td>
                <td>
                  {po.project_code ? (
                    <>
                      <Link to="/projects" className="location-link">{po.project_code}</Link>
                      <div className="subtitle" style={{ fontSize: "calc(12px * var(--font-scale))", margin: 0 }}>{po.project_name}</div>
                    </>
                  ) : (
                    <span className="subtitle" style={{ margin: 0 }}>Not linked</span>
                  )}
                </td>
                <td>{po.order_date}</td>
                <td>{po.expected_delivery_date || "—"}</td>
                <td><span className={`badge badge-${po.status}`}>{po.status}</span></td>
                <td>{po.requested_by_name || "—"}</td>
                <td>
                  {po.approved_by_name ? (
                    <>
                      {po.approved_by_name}
                      {po.approved_at && (
                        <div className="subtitle" style={{ fontSize: "calc(12px * var(--font-scale))", margin: 0 }}>
                          {po.approved_at.slice(0, 10)}
                        </div>
                      )}
                    </>
                  ) : (
                    <span className="subtitle" style={{ margin: 0 }}>Not approved</span>
                  )}
                </td>
                <td style={{ display: "flex", gap: 6 }}>
                  {po.status === "draft" && (
                    <button className="btn btn-sm" onClick={() => setStatus(po.id, "submitted")}>Submit</button>
                  )}
                  {po.status === "submitted" && (
                    <button className="btn btn-sm" onClick={() => setStatus(po.id, "approved")}>Approve</button>
                  )}
                  {po.status === "approved" && (
                    <button className="btn btn-sm" onClick={() => setStatus(po.id, "received")}>Mark received</button>
                  )}
                  {po.status === "draft" && (
                    <button className="btn btn-sm btn-secondary" onClick={() => openEdit(po)}>Edit</button>
                  )}
                  {isAdmin && (
                    <button className="btn btn-sm btn-danger" onClick={() => handleDelete(po.id)}>Delete</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table></div>
        {pos.length === 0 && <div className="empty-state">No purchase orders yet.</div>}
        {pos.length > 0 && sorted.length === 0 && <div className="empty-state">No purchase orders match your search.</div>}
      </div>

      {showForm && (
        <div className="modal-backdrop" onClick={() => setShowForm(false)}>
          <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={handleSubmit}>
            <h2>{editingId ? "Edit purchase order" : "Add purchase order"}</h2>
            <div className="grid grid-2">
              <div className="form-row">
                <label>PO number</label>
                <input value={form.po_number} onChange={(e) => setForm({ ...form, po_number: e.target.value })} required />
              </div>
              <div className="form-row">
                <label>Vendor</label>
                <SuggestInput field="vendor_name" value={form.vendor_name} onChange={(e) => setForm({ ...form, vendor_name: e.target.value })} required />
              </div>
              <div className="form-row">
                <label>Vendor quote ref.</label>
                <input
                  value={form.quote_reference}
                  placeholder="As printed on their quotation"
                  onChange={(e) => setForm({ ...form, quote_reference: e.target.value })}
                />
              </div>
              <div className="form-row">
                <label>Amount</label>
                <DecimalInput value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} />
              </div>
              <div className="form-row">
                <label>Order date</label>
                <input type="date" value={form.order_date} onChange={(e) => setForm({ ...form, order_date: e.target.value })} />
              </div>
              <div className="form-row">
                <label>Expected delivery</label>
                <input type="date" value={form.expected_delivery_date} onChange={(e) => setForm({ ...form, expected_delivery_date: e.target.value })} />
              </div>
            </div>
            <div className="form-row">
              <label>Description</label>
              <textarea rows={2} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </div>
            <div className="form-row">
              <label>Work order</label>
              <select
                value={form.work_order_id}
                onChange={(e) => setForm({ ...form, work_order_id: e.target.value })}
              >
                <option value="">Not linked — general purchase</option>
                {workOrders.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.work_order_number} — {w.title} ({w.customer_name})
                  </option>
                ))}
              </select>
              <span className="subtitle" style={{ fontSize: "calc(12px * var(--font-scale))" }}>
                Ties this spend to the job that caused it. Leave unlinked for overheads.
              </span>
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
              <label>Notes</label>
              <textarea rows={2} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setShowForm(false)}>Cancel</button>
              <button type="submit" className="btn" disabled={saving}>{saving ? "Saving…" : editingId ? "Save changes" : "Create purchase order"}</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
