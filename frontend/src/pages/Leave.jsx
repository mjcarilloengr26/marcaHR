import { useEffect, useState } from "react";
import { api } from "../api/client";
import { useAuth } from "../context/AuthContext";
import { compressImageFile, readFileAsDataUrl } from "../utils/image";
import { useSort } from "../hooks/useSort";
import SortTh from "../components/SortTh";
import DecimalInput from "../components/DecimalInput";
import CardHead from "../components/CardHead";
import PastRecords from "../components/PastRecords";
import { useAppSettings } from "../context/AppSettingsContext";

const emptyForm = { employee_id: "", leave_type_id: "", day_part: "full", start_date: "", end_date: "", reason: "" };

// Half-day leave: 'am' / 'pm' is the morning or afternoon of one date, worth
// 0.5 day. Rows filed before half days existed have no day_part — whole days.
const HALF_LABEL = { am: "Morning", pm: "Afternoon" };
const isHalfDay = (part) => part === "am" || part === "pm";
function leaveDates(r) {
  if (isHalfDay(r.day_part)) return `${r.start_date} · ${HALF_LABEL[r.day_part]} half`;
  return `${r.start_date} → ${r.end_date}`;
}

function AttachmentCell({ name, data }) {
  if (!data) return <span>—</span>;
  return (
    <a href={data} download={name || "attachment"} target="_blank" rel="noreferrer" className="location-link">
      📎 {name || "View"}
    </a>
  );
}

export default function Leave() {
  const { user } = useAuth();
  const isHr = user.role === "admin" || user.role === "hr";
  const currentYear = new Date().getFullYear();
  const { timezone } = useAppSettings();
  const [requests, setRequests] = useState([]);
  const [types, setTypes] = useState([]);
  const [employees, setEmployees] = useState([]);
  const [error, setError] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const [attachment, setAttachment] = useState(null); // { name, type, data }
  const [attaching, setAttaching] = useState(false);
  const [resubmitting, setResubmitting] = useState(null); // the request being resubmitted, or null
  const [reviewNoteDrafts, setReviewNoteDrafts] = useState({}); // { [requestId]: text }
  const [balances, setBalances] = useState([]);
  const [balanceEmployeeId, setBalanceEmployeeId] = useState(isHr ? "" : user.employee_id);
  const [editingBalance, setEditingBalance] = useState(null); // the balance row being edited, or null
  const [balanceAmount, setBalanceAmount] = useState("");
  const [search, setSearch] = useState("");
  // The applicant's own allowances, so the form can say what is left before
  // anything is typed. The server refuses an overdraw either way, but finding
  // that out only after pressing Submit is a poor way to learn you have no
  // sick leave.
  const [applicantBalances, setApplicantBalances] = useState([]);

  const loadRequests = () => api.get("/leave/requests").then(setRequests).catch((err) => setError(err.message));

  // Who the request is being raised for: an employee can only file their own,
  // and HR picks from the dropdown.
  const applicantId = isHr ? form.employee_id : user.employee_id;

  useEffect(() => {
    if (!showForm || !applicantId) {
      setApplicantBalances([]);
      return;
    }
    api
      .get(`/leave/balances/${applicantId}`)
      .then(setApplicantBalances)
      // Silent: the field still works, it just cannot annotate itself, and the
      // server is the thing that actually enforces the limit.
      .catch(() => setApplicantBalances([]));
  }, [showForm, applicantId]);

  // What is genuinely left: allocated, less what has been used, less anything
  // already waiting for a decision. Pending is counted from the requests
  // already on the page — the same rule the server applies, so the number in
  // the dropdown is the number the server will check against.
  const remainingFor = (leaveTypeId) => {
    const row = applicantBalances.find((b) => String(b.leave_type_id) === String(leaveTypeId));
    if (!row) return null;
    const year = new Date().getFullYear();
    const pending = requests
      .filter(
        (r) =>
          String(r.employee_id) === String(applicantId) &&
          String(r.leave_type_id) === String(leaveTypeId) &&
          r.status === "pending" &&
          String(r.start_date).slice(0, 4) === String(year) &&
          (!resubmitting || r.id !== resubmitting.id)
      )
      .reduce((n, r) => n + Number(r.days || 0), 0);
    return Math.round((Number(row.allocated_days) - Number(row.used_days) - pending) * 1000) / 1000;
  };

  // The unpaid type people fall back on when a paid allowance runs out — the
  // one flagged unpaid, which is the same thing payroll deducts for.
  const noPayType = types.find((t) => t.is_unpaid);
  const noPayLeft = noPayType ? remainingFor(noPayType.id) : null;

  const loadBalances = (employeeId) => {
    if (!employeeId) {
      setBalances([]);
      return;
    }
    api.get(`/leave/balances/${employeeId}`).then(setBalances).catch((err) => setError(err.message));
  };

  useEffect(() => {
    loadRequests();
    api.get("/leave/types").then(setTypes).catch(() => {});
    if (isHr) api.get("/employees").then(setEmployees).catch(() => {});
    if (balanceEmployeeId) loadBalances(balanceEmployeeId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openEditBalance = (row) => {
    setEditingBalance(row);
    setBalanceAmount(row.allocated_days);
  };

  const saveBalance = async (e) => {
    e.preventDefault();
    try {
      await api.post("/leave/balances", {
        employee_id: balanceEmployeeId,
        leave_type_id: editingBalance.leave_type_id,
        year: currentYear,
        allocated_days: Number(balanceAmount) || 0,
      });
      setEditingBalance(null);
      loadBalances(balanceEmployeeId);
    } catch (err) {
      setError(err.message);
    }
  };

  const handleFilePick = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setError("");
    setAttaching(true);
    try {
      const data = file.type.startsWith("image/") ? await compressImageFile(file, 1400, 0.8) : await readFileAsDataUrl(file);
      setAttachment({ name: file.name, type: file.type, data });
    } catch (err) {
      setError(err.message);
    } finally {
      setAttaching(false);
    }
  };

  const openRequestForm = () => {
    setResubmitting(null);
    setForm(emptyForm);
    setAttachment(null);
    setShowForm(true);
  };

  const openResubmitForm = (request) => {
    setResubmitting(request);
    setForm({
      employee_id: request.employee_id,
      leave_type_id: request.leave_type_id,
      day_part: isHalfDay(request.day_part) ? request.day_part : "full",
      start_date: request.start_date,
      end_date: request.end_date,
      reason: request.reason || "",
    });
    setAttachment(null);
    setShowForm(true);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError("");
    try {
      const payload = {
        ...form,
        // A half day is one date; the end follows the start.
        end_date: isHalfDay(form.day_part) ? form.start_date : form.end_date,
        attachment_name: attachment?.name,
        attachment_type: attachment?.type,
        attachment_data: attachment?.data,
      };
      if (resubmitting) {
        await api.put(`/leave/requests/${resubmitting.id}/resubmit`, payload);
      } else {
        await api.post("/leave/requests", payload);
      }
      setShowForm(false);
      setResubmitting(null);
      setForm(emptyForm);
      setAttachment(null);
      loadRequests();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  // Approving deducts the days server-side and un-approving gives them back,
  // so the balance table above has to be re-read too — otherwise it keeps
  // showing the pre-approval figure until the page is reloaded, and the header
  // promise that days are "deducted automatically" looks broken.
  const refreshAfterBalanceChange = () => {
    loadRequests();
    if (balanceEmployeeId) loadBalances(balanceEmployeeId);
  };

  const updateStatus = async (id, status) => {
    try {
      await api.put(`/leave/requests/${id}/status`, { status, review_note: reviewNoteDrafts[id] || undefined });
      setReviewNoteDrafts((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      refreshAfterBalanceChange();
    } catch (err) {
      setError(err.message);
    }
  };

  const cancelRequest = async (id) => {
    if (!confirm("Cancel this leave request?")) return;
    try {
      await api.del(`/leave/requests/${id}`);
      refreshAfterBalanceChange();
    } catch (err) {
      setError(err.message);
    }
  };

  // Deleting is an HR/admin tool. An employee withdrawing their own pending
  // request already has "Cancel"; removing a decided request is a records job.
  const canDelete = () => isHr;

  const [selected, setSelected] = useState(() => new Set());
  const [deletingId, setDeletingId] = useState(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);

  const toggleOne = (id) =>
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  // Deleting an approved request hands the days back, so say so rather than
  // letting HR discover it from the balance moving.
  const daysWording = (rows) => {
    const approved = rows.filter((r) => r.status === "approved");
    if (approved.length === 0) return "";
    const total = approved.reduce((sum, r) => sum + Number(r.days || 0), 0);
    return (
      `\n\n${approved.length} of them ${approved.length === 1 ? "is" : "are"} already approved, ` +
      `so ${total} day${total === 1 ? "" : "s"} will be added back to the affected balances.`
    );
  };

  const deleteRequest = async (r) => {
    if (!confirm(`Delete ${r.employee_name}'s ${r.leave_type_name} (${leaveDates(r)})?` + daysWording([r]))) {
      return;
    }
    setDeletingId(r.id);
    setError("");
    try {
      await api.del(`/leave/requests/${r.id}`);
      refreshAfterBalanceChange();
    } catch (err) {
      setError(err.message);
    } finally {
      setDeletingId(null);
    }
  };

  const deleteSelected = async () => {
    const targets = requests.filter((r) => selected.has(r.id) && canDelete());
    if (targets.length === 0) return;
    if (!confirm(`Delete ${targets.length} leave request${targets.length === 1 ? "" : "s"}?` + daysWording(targets))) {
      return;
    }
    setBulkDeleting(true);
    setError("");
    // One at a time rather than in parallel: each delete may adjust a balance,
    // and a partial failure then names exactly which ones survived.
    const failed = [];
    for (const r of targets) {
      try {
        await api.del(`/leave/requests/${r.id}`);
      } catch (err) {
        failed.push(`${r.employee_name} ${r.leave_type_name}: ${err.message}`);
      }
    }
    setBulkDeleting(false);
    setSelected(new Set());
    if (failed.length) {
      setError(`${failed.length} of ${targets.length} could not be deleted — ${failed.join("; ")}`);
    }
    refreshAfterBalanceChange();
  };

  useEffect(() => {
    setSelected((prev) => {
      const live = new Set(requests.map((r) => r.id));
      const next = new Set([...prev].filter((id) => live.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [requests]);

  const filteredRequests = requests.filter((r) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return [r.employee_name, r.leave_type_name, r.reason, r.status].some((v) => (v || "").toLowerCase().includes(q));
  });
  const { sorted, toggleSort, arrow } = useSort(filteredRequests, "created_at", "desc");

  // This month's leave is what people work with; leave that ended before the
  // 1st moves to "Past leave", closed until opened (the same rule as
  // Attendance). A request still pending stays up top however old it is —
  // somebody has yet to decide it.
  const today = new Date().toLocaleDateString("en-CA", { timeZone: timezone || "Asia/Manila" });
  const monthStart = today.slice(0, 8) + "01";
  const monthLabel = new Date(`${monthStart}T00:00:00`).toLocaleDateString("en-US", { month: "long", year: "numeric" });
  const isPast = (r) => r.status !== "pending" && String(r.end_date || r.start_date) < monthStart;
  const currentRequests = sorted.filter((r) => !isPast(r));
  const pastRequests = sorted.filter(isPast);

  // Select-all covers the rows of the table it heads, so it respects the
  // search and never takes rows that aren't on screen.
  const toggleAll = (rows, allSelected) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (allSelected) rows.forEach((r) => next.delete(r.id));
      else rows.forEach((r) => next.add(r.id));
      return next;
    });

  const requestsTable = (rows) => {
    const picked = isHr ? rows.filter((r) => selected.has(r.id)).length : 0;
    const allSelected = isHr && rows.length > 0 && picked === rows.length;
    const someSelected = picked > 0;
    return (
      <div className="table-wrap"><table className="sticky-head stack-on-phone">
        <thead>
          <tr>
            {isHr && (
              <th style={{ width: 32 }}>
                <input
                  type="checkbox"
                  aria-label="Select all requests shown"
                  disabled={rows.length === 0}
                  checked={allSelected}
                  ref={(el) => {
                    if (el) el.indeterminate = someSelected && !allSelected;
                  }}
                  onChange={() => toggleAll(rows, allSelected)}
                />
              </th>
            )}
            {isHr && <SortTh label="Employee" sortKey="employee_name" toggleSort={toggleSort} arrow={arrow} />}
            <SortTh label="Type" sortKey="leave_type_name" toggleSort={toggleSort} arrow={arrow} />
            <SortTh label="Dates" sortKey="start_date" toggleSort={toggleSort} arrow={arrow} />
            <SortTh label="Days" sortKey="days" toggleSort={toggleSort} arrow={arrow} />
            <th>Reason</th>
            <th>Attachment</th>
            <SortTh label="Status" sortKey="status" toggleSort={toggleSort} arrow={arrow} />
            <th>Review note</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className={selected.has(r.id) ? "row-selected" : undefined}>
              {isHr && (
                <td>
                  <input
                    type="checkbox"
                    aria-label={`Select ${r.employee_name} ${r.leave_type_name}`}
                    checked={selected.has(r.id)}
                    onChange={() => toggleOne(r.id)}
                  />
                </td>
              )}
              {isHr && <td>{r.employee_name}</td>}
              <td>{r.leave_type_name}</td>
              <td>{leaveDates(r)}</td>
              <td>{Number(r.days)}</td>
              <td>{r.reason || "—"}</td>
              <td><AttachmentCell name={r.attachment_name} data={r.attachment_data} /></td>
              <td><span className={`badge badge-${r.status}`}>{r.status}</span></td>
              <td>{r.review_note || "—"}</td>
              <td>
                {isHr && r.status === "pending" && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 180 }}>
                    <input
                      type="text"
                      placeholder="Note (e.g. missing document)"
                      value={reviewNoteDrafts[r.id] || ""}
                      onChange={(e) => setReviewNoteDrafts((prev) => ({ ...prev, [r.id]: e.target.value }))}
                    />
                    <div style={{ display: "flex", gap: 6 }}>
                      <button className="btn btn-sm" onClick={() => updateStatus(r.id, "approved")}>Approve</button>
                      <button className="btn btn-sm btn-danger" onClick={() => updateStatus(r.id, "rejected")}>Reject</button>
                    </div>
                  </div>
                )}
                {!isHr && r.status === "pending" && (
                  <button className="btn btn-sm btn-secondary" onClick={() => cancelRequest(r.id)}>Cancel</button>
                )}
                {!isHr && r.status === "rejected" && (
                  <button className="btn btn-sm" onClick={() => openResubmitForm(r)}>Resubmit</button>
                )}
                {isHr && (
                  <button
                    className="btn btn-sm btn-danger"
                    style={{ marginTop: r.status === "pending" ? 6 : 0 }}
                    disabled={deletingId === r.id}
                    onClick={() => deleteRequest(r)}
                  >
                    {deletingId === r.id ? "Deleting…" : "Delete"}
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table></div>
    );
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Leave</h1>
          <p className="subtitle">{isHr ? "Review and manage leave requests" : "Request and track your time off"}</p>
        </div>
        <button className="btn" data-tour="new-leave" onClick={openRequestForm}>
          + Request leave
        </button>
      </div>

      {error && <div className="error-banner">{error}</div>}

      <div className="card">
        <CardHead
          icon="calendarCheck"
          tone="blue"
          title="Leave Balances"
          subtitle={<>Allowed days per year per leave type, {currentYear} — used days are deducted automatically as requests are approved</>}
        >
          {isHr && (
            <div className="form-row">
              <label>Employee</label>
              <select
                value={balanceEmployeeId}
                onChange={(e) => {
                  setBalanceEmployeeId(e.target.value);
                  loadBalances(e.target.value);
                }}
              >
                <option value="">Select employee</option>
                {employees.map((e) => (
                  <option key={e.id} value={e.id}>{e.first_name} {e.last_name}</option>
                ))}
              </select>
            </div>
          )}
        </CardHead>
        {!balanceEmployeeId && <div className="empty-state">Select an employee to view their leave balances.</div>}
        {balanceEmployeeId && balances.length === 0 && <div className="empty-state">No leave balances found.</div>}
        {balanceEmployeeId && balances.length > 0 && (
          <div className="table-wrap"><table className="sticky-head">
            <thead>
              <tr>
                <th>Type</th>
                <th>Allocated</th>
                <th>Used</th>
                <th>Remaining</th>
                {isHr && <th></th>}
              </tr>
            </thead>
            <tbody>
              {balances.map((b) => (
                <tr key={b.leave_type_id}>
                  <td>{b.leave_type_name}</td>
                  <td>{b.allocated_days}</td>
                  <td>{b.used_days}</td>
                  <td>{Math.max(b.allocated_days - b.used_days, 0)}</td>
                  {isHr && (
                    <td>
                      <button type="button" className="btn btn-sm btn-secondary" onClick={() => openEditBalance(b)}>
                        Edit
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </div>

      <div className="card">
        <input
          type="text"
          placeholder="Search by employee, type, reason, status…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>

      {/* Only appears once something is ticked, so a destructive control isn't
          sitting armed on the page during ordinary browsing. */}
      {selected.size > 0 && (
        <div
          className="card"
          style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}
        >
          <strong>{selected.size} selected</strong>
          <button type="button" className="link-btn" disabled={bulkDeleting} onClick={() => setSelected(new Set())}>
            Clear selection
          </button>
          <span style={{ flex: 1 }} />
          <button type="button" className="btn btn-sm btn-danger" onClick={deleteSelected} disabled={bulkDeleting}>
            {bulkDeleting ? "Deleting…" : `Delete ${selected.size} selected`}
          </button>
        </div>
      )}

      <div className="card">
        <h3 style={{ margin: "0 0 8px", fontSize: "calc(14px * var(--font-scale))" }}>
          This month{" "}
          <span className="subtitle" style={{ fontWeight: 400, fontSize: "calc(12px * var(--font-scale))" }}>
            · {monthLabel}, and anything still pending
          </span>
        </h3>
        {currentRequests.length > 0 && requestsTable(currentRequests)}
        {requests.length === 0 && <div className="empty-state">No leave requests found.</div>}
        {requests.length > 0 && sorted.length === 0 && <div className="empty-state">No leave requests match your search.</div>}
        {sorted.length > 0 && currentRequests.length === 0 && (
          <div className="empty-state">No leave this month — earlier leave is under Past leave below.</div>
        )}
      </div>

      <PastRecords title="Past leave" count={pastRequests.length} hint={`Leave that ended before ${monthLabel}, kept for reference.`}>
        {() => requestsTable(pastRequests)}
      </PastRecords>

      {showForm && (
        <div className="modal-backdrop" onClick={() => setShowForm(false)}>
          <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={handleSubmit}>
            <h2>{resubmitting ? "Resubmit leave request" : "Request leave"}</h2>
            {resubmitting?.review_note && (
              <div className="card" style={{ marginBottom: 12, borderColor: "var(--danger)", color: "var(--danger)" }}>
                Rejected: {resubmitting.review_note}
              </div>
            )}
            {isHr && (
              <div className="form-row">
                <label>Employee</label>
                <select
                  value={form.employee_id}
                  onChange={(e) => setForm({ ...form, employee_id: e.target.value })}
                  required
                  disabled={Boolean(resubmitting)}
                >
                  <option value="">Select employee</option>
                  {employees.map((e) => (
                    <option key={e.id} value={e.id}>{e.first_name} {e.last_name}</option>
                  ))}
                </select>
              </div>
            )}
            <div className="form-row">
              <label>Leave type</label>
              <select value={form.leave_type_id} onChange={(e) => setForm({ ...form, leave_type_id: e.target.value })} required>
                <option value="">Select type</option>
                {types.map((t) => {
                  const left = remainingFor(t.id);
                  return (
                    <option key={t.id} value={t.id}>
                      {t.name}
                      {left === null ? "" : left <= 0 ? " — none left" : ` — ${left} day${left === 1 ? "" : "s"} left`}
                    </option>
                  );
                })}
              </select>
              {form.leave_type_id && remainingFor(form.leave_type_id) !== null && (
                <span
                  className="subtitle"
                  style={{
                    fontSize: "calc(12px * var(--font-scale))",
                    color: remainingFor(form.leave_type_id) <= 0 ? "var(--danger)" : undefined,
                  }}
                >
                  {remainingFor(form.leave_type_id) > 0 ? (
                    `${remainingFor(form.leave_type_id)} day${remainingFor(form.leave_type_id) === 1 ? "" : "s"} left, counting anything already awaiting approval.`
                  ) : (
                    <>
                      Nothing left in this allowance for the year.
                      {/* The leave is still needed; the usual answer is to take
                          it unpaid. Offered only when there is actually room
                          there — pointing at a second closed door is worse than
                          pointing at none. */}
                      {noPayType && String(noPayType.id) !== String(form.leave_type_id) && noPayLeft > 0 ? (
                        <>
                          {" "}
                          Take it as{" "}
                          <button
                            type="button"
                            className="link-btn"
                            onClick={() => setForm({ ...form, leave_type_id: String(noPayType.id) })}
                          >
                            {noPayType.name}
                          </button>{" "}
                          instead — {noPayLeft} day{noPayLeft === 1 ? "" : "s"} left there.
                        </>
                      ) : (
                        <>
                          {" "}
                          {noPayType && String(noPayType.id) !== String(form.leave_type_id)
                            ? `${noPayType.name} is used up too, so there is nowhere left to file this.`
                            : "There is nothing left to file this against."}{" "}
                          Contact HR to have your allocation raised — they are notified automatically when a
                          request is refused this way.
                        </>
                      )}
                    </>
                  )}
                </span>
              )}
            </div>
            <div className="form-row">
              <label>Length</label>
              <select value={form.day_part} onChange={(e) => setForm({ ...form, day_part: e.target.value })}>
                <option value="full">Whole day(s)</option>
                <option value="am">Half day — morning</option>
                <option value="pm">Half day — afternoon</option>
              </select>
            </div>
            {isHalfDay(form.day_part) ? (
              <div className="form-row">
                <label>Date</label>
                <input type="date" value={form.start_date} onChange={(e) => setForm({ ...form, start_date: e.target.value })} required />
                <span className="subtitle" style={{ fontSize: "calc(12px * var(--font-scale))" }}>
                  {form.day_part === "am" ? "Off in the morning, at work in the afternoon." : "At work in the morning, off in the afternoon."}{" "}
                  Counts as 0.5 day.
                </span>
              </div>
            ) : (
              <div className="grid grid-2">
                <div className="form-row">
                  <label>Start date</label>
                  <input type="date" value={form.start_date} onChange={(e) => setForm({ ...form, start_date: e.target.value })} required />
                </div>
                <div className="form-row">
                  <label>End date</label>
                  <input type="date" value={form.end_date} onChange={(e) => setForm({ ...form, end_date: e.target.value })} required />
                </div>
              </div>
            )}
            <div className="form-row">
              <label>Reason</label>
              <textarea rows={3} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
            </div>
            <div className="form-row">
              <label>Supporting document {resubmitting ? "(leave blank to keep the one already attached)" : "(optional)"}</label>
              {attachment ? (
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span className="subtitle" style={{ maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    📎 {attachment.name}
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm btn-secondary"
                    // The file has been chosen but not sent anywhere yet, so
                    // dropping it loses the pick silently — and a medical
                    // certificate is not always to hand twice.
                    onClick={() => {
                      if (!confirm(`Remove ${attachment.name}? You will need to choose the file again.`)) return;
                      setAttachment(null);
                    }}
                  >
                    Remove
                  </button>
                </div>
              ) : (
                <>
                  {resubmitting?.attachment_name && (
                    <p className="subtitle" style={{ marginTop: 0 }}>Currently attached: 📎 {resubmitting.attachment_name}</p>
                  )}
                  <input type="file" accept="image/*,.pdf,.doc,.docx" onChange={handleFilePick} disabled={attaching} />
                </>
              )}
              {attaching && <span className="subtitle">Attaching…</span>}
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setShowForm(false)}>Cancel</button>
              <button type="submit" className="btn" disabled={saving || attaching}>
                {saving ? "Submitting…" : resubmitting ? "Resubmit request" : "Submit request"}
              </button>
            </div>
          </form>
        </div>
      )}

      {editingBalance && (
        <div className="modal-backdrop" onClick={() => setEditingBalance(null)}>
          <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={saveBalance}>
            <h2>Edit allocated days — {editingBalance.leave_type_name}</h2>
            <p className="subtitle" style={{ marginTop: -8 }}>{currentYear}</p>
            <div className="form-row">
              <label>Allocated days</label>
              <DecimalInput min="0" value={balanceAmount} onChange={(e) => setBalanceAmount(e.target.value)} autoFocus />
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setEditingBalance(null)}>Cancel</button>
              <button type="submit" className="btn">Save</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
