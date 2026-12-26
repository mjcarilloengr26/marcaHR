import { Fragment, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api } from "../api/client";
import SuggestInput from "../components/SuggestInput";
import { useAuth } from "../context/AuthContext";
import { useAppSettings } from "../context/AppSettingsContext";
import { compressImageFile, readFileAsDataUrl } from "../utils/image";
import { useSort } from "../hooks/useSort";
import SortTh from "../components/SortTh";
import ResizableTh, { useColumnWidth } from "../components/ResizableTh";
import DuplicateExpenses from "../components/DuplicateExpenses";
import PhotoBackupCard from "../components/PhotoBackupCard";
import PastRecords from "../components/PastRecords";
import PageTabs from "../components/PageTabs";
import { useClaimedLines } from "../hooks/useClaimedLines";
import DecimalInput from "../components/DecimalInput";

// Where the reimbursement is in Payments (request for payment -> check).
const PAYMENT_STATUS = { pending: "awaiting approval", approved: "ready to pay", rejected: "returned", issued: "check issued", paid: "paid" };

// The vocabularies come from the server (GET /expenses/options), which is also
// what enforces them on write. Holding a second copy here is how the list on
// screen drifts from the list that is actually accepted, so there isn't one.
// What the Balance column says, which depends on how the claim was funded.
//
// Out of pocket: the report itself creates the debt and the company owes it.
//
// Funded by an advance: the cash left the company when the advance was
// released, so this report settles nothing on its own — the position is on the
// advance, and it is the same figure for every report drawing on it. Showing
// "advance minus this report" instead made three of Laiza's claims against one
// 2,000 advance read as 4,102 owed.
// Split into the figure and a note beneath it, the same shape as the Cash
// advance cell alongside — the whole sentence on one line wrapped mid-reference
// and made two columns that carry the same kind of information look unrelated.
// SOP is charged to the job it was spent on, so a report with an SOP line
// needs its project before it can be submitted or approved.
const isSopCategory = (c) => String(c || "").trim().toLowerCase() === "sop";

function balanceParts(report, money) {
  if (!report.advance_reference) {
    if (report.balance > 0) return { amount: money(report.balance), note: "due to company" };
    if (report.balance < 0) return { amount: money(-report.balance), note: "due to employee" };
    return { amount: money(0), note: "settled" };
  }
  const left = Number(report.advance_outstanding) || 0;
  if (left > 0) return { amount: money(left), note: `unspent on ${report.advance_reference}` };
  if (left < 0) return { amount: money(-left), note: `over ${report.advance_reference} — due to employee` };
  return { amount: money(0), note: `${report.advance_reference} fully liquidated` };
}

function BalanceCell({ report, money }) {
  const { amount, note } = balanceParts(report, money);
  return (
    <>
      <span className="col-nowrap">{amount}</span>
      <div className="subtitle" style={{ fontSize: "max(12px, calc(11px * var(--font-scale)))", margin: 0 }}>{note}</div>
    </>
  );
}

// One dialog creates the report and its lines together.
//
// It used to take two: a first modal made an empty draft, then the report had
// to be opened and a second modal filled in line by line. That left a report
// in the database before it had anything on it, which is where the phantom
// drafts came from — and the running total against the advance could not be
// shown while filling it in, because the lines were added after the fact.
const blankLine = () => ({
  key: Math.random().toString(36).slice(2),
  expense_date: new Date().toISOString().slice(0, 10),
  category: "",
  description: "",
  amount: "",
  receipt: null,
  // Receipt metadata: who was paid, where, and their TIN. Optional, but it has
  // to be enterable — a printed receipt is the only evidence behind the claim,
  // and its supplier details are what makes the claim auditable.
  receipt_ref: "",
  no_receipt: false,
  supplier_name: "",
  supplier_address: "",
  supplier_tin: "",
});

// One line of warning where a repeat is being typed. Names the report it was
// already claimed on, because "this looks like a duplicate" with nothing to
// check it against is a dead end for whoever is filling the form in.
function ClaimedAlready({ match, money }) {
  if (!match) return null;
  return (
    <p className="subtitle" style={{ margin: "4px 0 0", fontSize: "calc(12px * var(--font-scale))", color: "var(--warning)" }}>
      Already claimed — {money(match.amount)} on {match.expense_date} is on “{match.title}” (#{match.report_id},{" "}
      {match.status}). File it again only if this really is a second one.
    </p>
  );
}

const EMPTY_FORM = { expense_type: "", cash_advance_amount: "", cost_center: "", notes: "", cash_advance_id: "", project_id: "" };
const EMPTY_ITEM_FORM = {
  expense_date: "",
  category: "",
  description: "",
  amount: "",
  receipt_ref: "",
  supplier_name: "",
  supplier_address: "",
  supplier_tin: "",
};

export default function Expenses() {
  const { user } = useAuth();
  // Expense figures keep two decimals — they're reconciled to the centavo.
  const { moneyPrecise: money } = useAppSettings();
  const isHr = user.role === "admin" || user.role === "hr";
  // Destroying a record is an administrator's act — see the delete routes.
  const isAdmin = user?.role === "admin";
  const navigate = useNavigate();
  const { section } = useParams();
  // Only "settings" exists, and only for admin; any other address goes back
  // to the reports so the address and the page always agree.
  useEffect(() => {
    if (section && !(section === "settings" && isAdmin)) navigate("/expenses", { replace: true });
  }, [section, isAdmin]);
  const [reports, setReports] = useState([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [lines, setLines] = useState([blankLine()]);
  const formHasSop = lines.some((l) => isSopCategory(l.category));
  const setLine = (key, patch) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const addLine = () => setLines((ls) => [...ls, blankLine()]);
  // Never removes the last one: a report with no lines is the empty draft this
  // dialog exists to stop creating.
  //
  // A line still blank goes without a word — a fresh one is created with the
  // date already in it, so the date alone does not count as filled. One with a
  // figure or a description on it is asked about first: the lines stack, each
  // with its own Remove, and re-keying a receipt by hand is the cost of a
  // misclick.
  const dropLine = (key) => {
    const l = lines.find((x) => x.key === key);
    const filled =
      l &&
      (String(l.description || "").trim() ||
        String(l.amount || "").trim() ||
        String(l.category || "").trim() ||
        String(l.supplier_name || "").trim() ||
        l.receipt);
    if (filled) {
      const what = String(l.description || "").trim() || String(l.category || "").trim() || "this line";
      const amount = String(l.amount || "").trim();
      if (!confirm(`Remove "${what}"${amount ? ` — ${amount}` : ""} from the report?`)) return;
    }
    setLines((ls) => (ls.length > 1 ? ls.filter((x) => x.key !== key) : ls));
  };
  // Suppliers already used, with the address and TIN last recorded for each.
  // Picking a known name fills the rest of the line in, which is the point: the
  // live data already held one company under two spellings with its TIN retyped
  // by hand each time.
  const [suppliers, setSuppliers] = useState([]);
  useEffect(() => {
    let alive = true;
    api
      .get("/suggestions/suppliers")
      .then((rows) => { if (alive) setSuppliers(rows || []); })
      // The form works perfectly without them; a failed lookup must never stop
      // somebody entering a receipt by hand.
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  // Fills address and TIN from a known supplier, but only where the field is
  // empty or still holds what a previous auto-fill put there — silently
  // overwriting an address someone had corrected would be worse than not
  // filling it at all.
  // Matched on letters and digits only, so a trailing full stop or a stray
  // space still finds the supplier — "Toyota Shaw Inc" and "Toyota Shaw Inc."
  // were two profiles filling in slightly different versions of one address.
  const foldName = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const knownSupplier = (name) => suppliers.find((sup) => foldName(sup.name) === foldName(name));

  const setLineSupplier = (key, name) => {
    const match = knownSupplier(name);
    setLines((ls) =>
      ls.map((l) => {
        if (l.key !== key) return l;
        const next = { ...l, supplier_name: name };
        if (!match) return next;
        // The most-used address and TIN, filled only where the field is empty
        // or still holds what a previous auto-fill wrote — an address someone
        // corrected by hand is left exactly as it was.
        if (!l.supplier_address.trim() || l.supplier_address === l._filledAddress) {
          next.supplier_address = match.address || "";
        }
        if (!l.supplier_tin.trim() || l.supplier_tin === l._filledTin) {
          next.supplier_tin = match.tin || "";
        }
        next._filledAddress = next.supplier_address;
        next._filledTin = next.supplier_tin;
        return next;
      })
    );
  };

  // Choosing one of a supplier's other addresses brings its own TIN with it.
  // A supplier can genuinely trade from several places — this data has two
  // eateries both called "Karinderya", in Batangas and in Taytay Rizal — so
  // the addresses are offered rather than one being picked silently.
  const setLineAddress = (key, address) => {
    setLines((ls) =>
      ls.map((l) => {
        if (l.key !== key) return l;
        const next = { ...l, supplier_address: address, _filledAddress: address };
        const profile = knownSupplier(l.supplier_name)?.profiles?.find(
          (pf) => (pf.address || "").trim().toLowerCase() === address.trim().toLowerCase()
        );
        if (profile && (!l.supplier_tin.trim() || l.supplier_tin === l._filledTin)) {
          next.supplier_tin = profile.tin || "";
          next._filledTin = next.supplier_tin;
        }
        return next;
      })
    );
  };

  // "No receipt" writes an explicit N/A into the three supplier fields rather
  // than leaving them blank. Blank cannot be told apart from "nobody bothered";
  // N/A says a receipt does not exist for this line, which is a real and common
  // answer — a jeepney fare has no official receipt.
  const setNoReceipt = (key, on) =>
    setLines((ls) =>
      ls.map((l) =>
        l.key !== key
          ? l
          : {
              ...l,
              no_receipt: on,
              supplier_name: on ? "N/A" : l.supplier_name === "N/A" ? "" : l.supplier_name,
              supplier_address: on ? "N/A" : l.supplier_address === "N/A" ? "" : l.supplier_address,
              supplier_tin: on ? "N/A" : l.supplier_tin === "N/A" ? "" : l.supplier_tin,
              receipt_ref: on ? "" : l.receipt_ref,
              receipt: on ? null : l.receipt,
            }
      )
    );

  const attachToLine = async (key, file) => {
    if (!file) return;
    try {
      const data = file.type.startsWith("image/") ? await compressImageFile(file, 1400, 0.8) : await readFileAsDataUrl(file);
      setLine(key, { receipt: { name: file.name, type: file.type, data } });
    } catch (err) {
      setError(err.message);
    }
  };
  const [form, setForm] = useState(EMPTY_FORM);
  // Lines this person has already claimed, so a repeat is caught as it is
  // typed rather than by the duplicate check a fortnight later.
  const claimedMatch = useClaimedLines(user?.employee_id);
  const [saving, setSaving] = useState(false);
  const [openId, setOpenId] = useState(null);
  // Which line ids are under suspicion, when the report was opened from the
  // duplicate check. Opening a report to eight lines with no sign of which two
  // are in question just moves the hunting somewhere else.
  const [flaggedItems, setFlaggedItems] = useState([]);

  // ?report=257&items=12,13 — the duplicate card links here. The link already
  // existed and wrote the parameter; nothing read it, so clicking it reloaded
  // the page and left you to find the report in a list of seventy.
  const [params] = useSearchParams();
  useEffect(() => {
    const id = Number(params.get("report"));
    if (!Number.isInteger(id) || id <= 0) return;
    setOpenId(id);
    setFlaggedItems(
      String(params.get("items") || "")
        .split(",")
        .map(Number)
        .filter((n) => Number.isInteger(n) && n > 0)
    );
  }, [params]);
  const [search, setSearch] = useState("");

  const [options, setOptions] = useState({ types: [], titles: [], categories: [] });
  // Cost centres are a managed list an admin maintains — staff pick from it and
  // cannot invent one, so the same spend cannot arrive under three spellings
  // and slip past whichever budget was meant to catch it.
  const [costCenters, setCostCenters] = useState([]);
  // Which job the money was spent on, where there is one. Optional on purpose:
  // office supplies and general overheads belong to no project, and forcing a
  // choice would only produce a wrong one.
  const [projects, setProjects] = useState([]);
  useEffect(() => {
    api.get("/expenses/options").then(setOptions).catch(() => {});
    api.get("/cost-centers/options").then(setCostCenters).catch(() => {});
    api.get("/projects/options").then(setProjects).catch(() => {});
  }, []);

  const load = () => api.get("/expenses").then(setReports).catch((err) => setError(err.message));

  // Open advances this person can liquidate. An employee gets their own; HR
  // gets everyone's, filtered client-side once a report's owner is known.
  const [openAdvances, setOpenAdvances] = useState([]);
  useEffect(() => {
    api
      .get("/cash-advances?status=open")
      .then(setOpenAdvances)
      .catch(() => {});
  }, []);

  // Deleting from the list is an HR/admin tool. The server would also accept an
  // employee removing their own draft, but employee-facing access is deliberately
  // left as it was — clearing out abandoned reports is an administrative job.
  // Removing a filed report is an administrator's act. Staff still edit and
  // remove lines on their own drafts — that is composing a claim, not erasing
  // one that was filed.
  const canDelete = () => isAdmin;

  const [deletingId, setDeletingId] = useState(null);

  const deleteReport = async (r) => {
    if (
      !confirm(
        `Delete "${r.title}"?

` +
          "Its expense items and any attached receipts go with it. This cannot be undone."
      )
    ) {
      return;
    }
    setDeletingId(r.id);
    setError("");
    try {
      await api.del(`/expenses/${r.id}`);
      if (openId === r.id) setOpenId(null);
      load();
    } catch (err) {
      setError(err.message);
    } finally {
      setDeletingId(null);
    }
  };

  // Ids ticked for bulk removal. Only rows canDelete() allows ever enter this
  // set, so the bulk action can never ask for something the server refuses.
  const [selected, setSelected] = useState(() => new Set());
  const [bulkDeleting, setBulkDeleting] = useState(false);

  const toggleOne = (id) =>
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  const deleteSelected = async () => {
    const targets = reports.filter((r) => selected.has(r.id) && canDelete(r));
    if (targets.length === 0) return;
    if (
      !confirm(
        `Delete ${targets.length} report${targets.length === 1 ? "" : "s"}?

` +
          "Their expense items and any attached receipts go with them. This cannot be undone."
      )
    ) {
      return;
    }
    setBulkDeleting(true);
    setError("");
    // One at a time rather than in parallel: a partial failure then leaves a
    // clear picture of what went, and the list is small enough that the wait
    // is not worth the risk of a burst of concurrent deletes.
    const failed = [];
    for (const r of targets) {
      try {
        await api.del(`/expenses/${r.id}`);
        if (openId === r.id) setOpenId(null);
      } catch (err) {
        failed.push(`${r.title}: ${err.message}`);
      }
    }
    setBulkDeleting(false);
    setSelected(new Set());
    if (failed.length) {
      setError(`${failed.length} of ${targets.length} could not be deleted — ${failed.join("; ")}`);
    }
    load();
  };

  useEffect(() => {
    load();
  }, []);

  // Reports deleted here or elsewhere must not linger as phantom ticks that
  // inflate the selected count.
  useEffect(() => {
    setSelected((prev) => {
      const live = new Set(reports.map((r) => r.id));
      const next = new Set([...prev].filter((id) => live.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [reports]);

  const filteredReports = reports.filter((r) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    // Category is searchable too, so "transport" finds the reports containing
    // transport lines rather than only ones titled that.
    const categories = (r.categories || []).map((c) => c.category).join(" ");
    return [r.employee_name, r.title, r.expense_type, r.cost_center, r.project_code, r.project_name, r.status, categories]
      .some((v) => (v || "").toLowerCase().includes(q));
  });
  const { sorted, toggleSort, arrow } = useSort(filteredReports, "created_at", "desc");

  // Select-all covers what is on screen, not what the search has hidden.
  // Reports still moving, and reports that are done with.
  //
  // Only reimbursed is done with: the money has been paid out and nobody is
  // waiting on anything.
  //
  // Rejected is NOT done with, which this had wrong. A rejection here is not a
  // refusal to pay — it is a report sent back with a note saying what to fix,
  // and the same record goes to draft again through Reopen and is resubmitted.
  // It is the most actionable row on the page, and it was being filed in a
  // collapsed archive where the person who has to fix it would never see it.
  // Owned here, not inside the heading: the table scrolls sideways and is laid
  // out automatically, so a width on the <th> is only a suggestion. The number
  // has to reach the cell contents to bind, which it does through a custom
  // property set on the table.
  const projectCol = useColumnWidth("expenses.project.width", { defaultWidth: 190, min: 110, max: 480 });

  const CLOSED = ["reimbursed"];
  const liveReports = sorted.filter((r) => !CLOSED.includes(r.status));
  const closedReports = sorted.filter((r) => CLOSED.includes(r.status));

  // Bulk actions work on the live list only, so ticking the header never
  // reaches into the archive.
  const selectableVisible = liveReports.filter(canDelete);
  const selectedVisible = selectableVisible.filter((r) => selected.has(r.id));
  const allVisibleSelected = selectableVisible.length > 0 && selectedVisible.length === selectableVisible.length;

  const toggleAllVisible = () =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) selectableVisible.forEach((r) => next.delete(r.id));
      else selectableVisible.forEach((r) => next.add(r.id));
      return next;
    });

  const lineTotal = lines.reduce((n, l) => n + (Number(l.amount) || 0), 0);
  const selectedAdvance = openAdvances.find((a) => String(a.id) === String(form.cash_advance_id)) || null;
  // dueToCompany is what the employee still holds — the advance less everything
  // already liquidated against it — which is the figure the dropdown shows as
  // "left" and the only one this report can be measured against.
  const advanceLeft = selectedAdvance ? Number(selectedAdvance.dueToCompany) || 0 : 0;

  // The other advances this person still holds money on. Overspending one while
  // another sits untouched is the case the server refuses, so the form says so
  // before the Save button is reached rather than after.
  const otherAdvances = selectedAdvance
    ? openAdvances
        .filter((a) => String(a.id) !== String(selectedAdvance.id) && (Number(a.dueToCompany) || 0) > 0)
        // Biggest first, so the two the message names are the two most likely
        // to swallow the whole excess.
        .sort((a, z) => (Number(z.dueToCompany) || 0) - (Number(a.dueToCompany) || 0))
    : [];

  const openForm = () => {
    setForm(EMPTY_FORM);
    setLines([blankLine()]);
    setError("");
    setNotice("");
    setShowForm(true);
  };

  // `submit` decides whether the report is filed straight away or left as a
  // draft. Both finish here: reopening the report afterwards was the second
  // modal coming back through the front door, which is the whole thing this
  // dialog replaced.
  const handleCreate = async (e, submit) => {
    e.preventDefault();
    if (submit && formHasSop && !form.project_id) {
      setError("This report has SOP — pick the project it was for before submitting.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const report = await api.post("/expenses", {
        expense_type: form.expense_type,
        cash_advance_amount: form.cash_advance_amount ? Number(form.cash_advance_amount) : 0,
        cost_center: form.cost_center,
        project_id: form.project_id ? Number(form.project_id) : null,
        notes: form.notes,
        cash_advance_id: form.cash_advance_id ? Number(form.cash_advance_id) : null,
        // The report's title is derived from these categories server-side, so
        // it is not sent — asking for it here is what made the form put the
        // same question twice.
        items: lines.map((l) => ({
          expense_date: l.expense_date,
          category: l.category,
          description: l.description,
          amount: Number(l.amount) || 0,
          receipt_name: l.receipt?.name,
          receipt_type: l.receipt?.type,
          receipt_data: l.receipt?.data,
          receipt_ref: l.receipt_ref,
          supplier_name: l.supplier_name,
          supplier_address: l.supplier_address,
          supplier_tin: l.supplier_tin,
        })),
      });
      if (submit) await api.put(`/expenses/${report.id}/submit`);
      setShowForm(false);
      setForm(EMPTY_FORM);
      setLines([blankLine()]);
      setNotice(
        submit
          ? `Report submitted for approval — ${money(lineTotal)} across ${lines.length} line${lines.length === 1 ? "" : "s"}.`
          : `Draft saved — ${money(lineTotal)} across ${lines.length} line${lines.length === 1 ? "" : "s"}. Open it to submit when ready.`
      );
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  // One set of columns for both lists. The archive drops the tick box — bulk
  // actions work on the live list, and select-all reaching silently into
  // history is exactly the kind of thing this split is for — but keeps the row
  // actions, so a closed report can still be opened and read.
  const reportTable = (rows, withBulk) => (
    // The table is wider than the card it sits in — eleven columns, several of
    // them free text — so it scrolls sideways inside the card rather than
    // running out past its right edge over bare page background. Same wrapper
    // the other wide tables in the app already use.
    <div className="table-scroll">
      <table className="sticky-head" style={{ "--project-col": `${projectCol.width}px` }}>
        <thead>
          <tr>
            {isHr && withBulk && (
              <th style={{ width: 32 }}>
                <input
                  type="checkbox"
                  aria-label="Select all reports shown"
                  disabled={selectableVisible.length === 0}
                  checked={allVisibleSelected}
                  ref={(el) => {
                    // Part-selected reads as a dash, so "select all" is never
                    // mistaken for "everything is already ticked".
                    if (el) el.indeterminate = selectedVisible.length > 0 && !allVisibleSelected;
                  }}
                  onChange={toggleAllVisible}
                />
              </th>
            )}
            {isHr && <SortTh label="Employee" sortKey="employee_name" toggleSort={toggleSort} arrow={arrow} />}
            <SortTh label="Type" sortKey="expense_type" toggleSort={toggleSort} arrow={arrow} style={{ minWidth: 110 }} />
            {/* The Title column is gone. The title is derived from the line
                categories now, so it could only ever restate the Category
                column beside it — which shows the same words and the amounts
                with them, and shows all of them where a report spans several
                rather than "Meals + 2 more". The field itself stays: it
                names the report in notifications, in the search and as the
                heading when a row is opened. */}
            {/* Not sortable: a report has several categories, so there is no
                single value to sort a row by. th-plain keeps it the same
                colour as the sortable headings either way. */}
            <th className="th-plain">Category</th>
            <th className="th-plain" style={{ minWidth: 130 }}>Cost center</th>
            {/* Project titles here are full sentences — "Supply of Scada System
                for the Control and Monitoring of 45MVA Diesel Powerplant BIP-
                Phase 2 & 3" — and at 130px one of them ran to five lines and
                set the height of every other cell in the row. The column is
                given room by default and can be dragged to whatever suits the
                screen it is being read on. */}
            <ResizableTh label="Project" column={projectCol} />
            <SortTh label="Cash advance" sortKey="cash_advance_amount" toggleSort={toggleSort} arrow={arrow} style={{ minWidth: 130 }} />
            <SortTh label="Expenses" sortKey="total_expenses" toggleSort={toggleSort} arrow={arrow} style={{ minWidth: 100 }} />
            <SortTh label="Balance" sortKey="balance" toggleSort={toggleSort} arrow={arrow} style={{ minWidth: 175 }} />
            <SortTh label="Status" sortKey="status" toggleSort={toggleSort} arrow={arrow} />
            <SortTh label="Date created" sortKey="created_at" toggleSort={toggleSort} arrow={arrow} style={{ minWidth: 110 }} />
            <th></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className={selected.has(r.id) ? "row-selected" : undefined}>
              {isHr && withBulk && (
                <td>
                  <input
                    type="checkbox"
                    aria-label={`Select ${r.title}`}
                    checked={selected.has(r.id)}
                    onChange={() => toggleOne(r.id)}
                  />
                </td>
              )}
              {isHr && <td>{r.employee_name}</td>}
              <td>{r.expense_type || "—"}</td>
              {/* What the report was actually spent on, biggest first. A
                  report is 1.7 categories on average and four at most in the
                  live data, so the whole split fits without truncation. */}
              <td>
                {(r.categories || []).length === 0 ? (
                  <span className="subtitle">—</span>
                ) : (
                  <div className="cat-breakdown">
                    {r.categories.map((c) => (
                      <div key={c.category} className="cat-breakdown-row">
                        <span className="cat-breakdown-name" title={`${c.items} item${c.items === 1 ? "" : "s"}`}>
                          {c.category}
                        </span>
                        <span className="cat-breakdown-amount">{money(c.total)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </td>
              <td>{r.cost_center || "—"}</td>
              <td>
                <div style={{ maxWidth: "var(--project-col)" }}>
                {r.project_code ? (
                  <>
                    <Link to="/projects" className="location-link">{r.project_code}</Link>
                    {/* Two lines, then an ellipsis, with the whole title on
                        hover. The code above it is the identifier people act
                        on; the name is there to recognise it by, and two lines
                        is enough to do that. */}
                    <div
                      className="subtitle clamp-2"
                      style={{ fontSize: "calc(12px * var(--font-scale))", margin: 0 }}
                      title={r.project_name || ""}
                    >
                      {r.project_name}
                    </div>
                  </>
                ) : (
                  <span className="subtitle" style={{ margin: 0 }}>Not project work</span>
                )}
                </div>
              </td>
              <td>
                {r.advance_reference ? (
                  <>
                    {money(r.advance_amount)}
                    <div className="subtitle col-nowrap" style={{ fontSize: "max(12px, calc(11px * var(--font-scale)))", margin: 0 }}>from {r.advance_reference}</div>
                  </>
                ) : (
                  money(r.cash_advance_amount)
                )}
              </td>
              <td>{money(r.total_expenses)}</td>
              <td>
                <BalanceCell report={r} money={money} />
              </td>
              <td><span className={`badge badge-${r.status}`}>{r.status}</span></td>
              {/* Stored as UTC "YYYY-MM-DD HH:MM:SS"; only the day is useful
                  in a list this wide, and the full stamp is on hover. */}
              <td title={r.created_at || ""} style={{ whiteSpace: "nowrap" }}>
                {r.created_at ? r.created_at.slice(0, 10) : "—"}
              </td>
              <td>
                <div className="col-actions">
                  <button className="link-btn" onClick={() => setOpenId(r.id)}>
                    Open →
                  </button>
                  {canDelete(r) && (
                    <button
                      className="btn btn-sm btn-danger"
                      disabled={deletingId === r.id}
                      onClick={() => deleteReport(r)}
                    >
                      {deletingId === r.id ? "Deleting…" : "Delete"}
                    </button>
                  )}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  // Admin gets a Settings sub-page (/expenses/settings) for the receipts
  // backup, same as Attendance; everyone else has only the reports.
  const settingsTab = isAdmin && section === "settings";

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Liquidation &amp; Expense Reports</h1>
          <p className="subtitle">{isHr ? "Review cash advance liquidations and expense claims" : "Liquidate cash advances and submit expense claims"}</p>
        </div>
        <button className="btn" data-tour="new-report" onClick={openForm}>
          + New report
        </button>
      </div>

      {isAdmin && (
        <PageTabs
          label="Expenses page sections"
          tabs={[
            { key: "reports", label: "🧾 Expenses" },
            { key: "settings", label: "⚙️ Settings" },
          ]}
          active={settingsTab ? "settings" : "reports"}
          onSelect={(key) => navigate(key === "settings" ? "/expenses/settings" : "/expenses")}
        />
      )}

      {error && <div className="error-banner">{error}</div>}
      {notice && <div className="success-banner">{notice}</div>}

      {settingsTab && <PhotoBackupCard kind="receipts" />}

      {!settingsTab && (
      <>
      <div className="card">
        <input
          type="text"
          placeholder="Search by employee, title, cost center, status…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>

      {/* Only appears once something is ticked, so a destructive control isn't
          sitting armed on the page during ordinary browsing — and only for the
          role that is actually allowed to go through with it. */}
      {isAdmin && selected.size > 0 && (
        <div
          className="card"
          style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}
        >
          <strong>{selected.size} selected</strong>
          <button type="button" className="link-btn" disabled={bulkDeleting} onClick={() => setSelected(new Set())}>
            Clear selection
          </button>
          <span style={{ flex: 1 }} />
          <button
            type="button"
            className="btn btn-sm btn-danger"
            onClick={deleteSelected}
            disabled={bulkDeleting}
          >
            {bulkDeleting ? "Deleting…" : `Delete ${selected.size} selected`}
          </button>
        </div>
      )}

      <div className="card">
        {reportTable(liveReports, true)}
        {reports.length === 0 && <div className="empty-state">No expense reports yet.</div>}
        {reports.length > 0 && sorted.length === 0 && <div className="empty-state">No reports match your search.</div>}
        {reports.length > 0 && sorted.length > 0 && liveReports.length === 0 && (
          <div className="empty-state">
            Nothing in progress — every matching report has been reimbursed. They are listed below.
          </div>
        )}
      </div>

      {/* Above the archive and below the working list: it is a thing to act on,
          not history. HR and admin only — it shows other people's claims side
          by side, which is not something an employee should be able to browse. */}
      {isHr && <DuplicateExpenses onChanged={load} />}


      <PastRecords
        title="Closed reports"
        count={closedReports.length}
        hint="Reimbursed reports. The money has been paid out and nothing here is waiting on anybody."
      >
        {() => reportTable(closedReports, false)}
      </PastRecords>
      </>
      )}

      {showForm && (
        <div className="modal-backdrop" onClick={() => setShowForm(false)}>
          <form className="modal modal-wide" onClick={(e) => e.stopPropagation()} onSubmit={(e) => handleCreate(e, true)}>
            <h2>New liquidation / expense report</h2>
            <div className="form-row">
              <label>Expenses type</label>
              <select
                value={form.expense_type}
                onChange={(e) => setForm({ ...form, expense_type: e.target.value })}
                required
                autoFocus
              >
                <option value="" disabled>Select type</option>
                {options.types.map((opt) => (
                  <option key={opt} value={opt}>{opt}</option>
                ))}
              </select>
            </div>
            {/* Two kinds of claim. Liquidating accounts for money already
                handed over; a reimbursement is out of pocket and needs no
                advance — requiring one would mean nobody could claim back a
                taxi fare without asking for cash first. Either way there is no
                amount to type here: it comes from the advance, or from the
                receipts. */}
            <div className="grid grid-2">
              <div className="form-row">
                <label>Cash advance being liquidated</label>
                <select
                  value={form.cash_advance_id}
                  // Deliberately does not touch the cost centre: one advance can
                  // fund several projects, so carrying its cost centre across
                  // would quietly file work against the wrong one.
                  onChange={(e) => {
                    const adv = openAdvances.find((a) => String(a.id) === e.target.value);
                    setForm({
                      ...form,
                      cash_advance_id: e.target.value,
                      cash_advance_amount: "",
                      // An advance that named its job (SOP always does) brings it along.
                      project_id: form.project_id || (adv?.project_id ? String(adv.project_id) : ""),
                    });
                  }}
                >
                  <option value="">None — reimbursement, paid out of pocket</option>
                  {openAdvances.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.reference} — {a.employee_name}
                      {a.purpose ? ` · ${a.purpose}` : ""} · {money(a.dueToCompany)} left
                    </option>
                  ))}
                </select>
                <div className="subtitle" style={{ fontSize: "calc(12px * var(--font-scale))", marginTop: 4 }}>
                  {openAdvances.length === 0
                    ? "No approved advance available — this will be filed as a reimbursement."
                    : "Leave as None to claim money back rather than account for an advance."}
                </div>
              </div>
              <div className="form-row">
                <label>Cost center</label>
                {/* Mandatory: every cost breakdown on the dashboard groups by
                    cost centre, and a blank becomes an "Unspecified" slice
                    that nobody can act on. Disabled placeholder rather than a
                    "None" option, so the form cannot be submitted without a
                    choice but also never silently picks the first one. */}
                <select
                  value={form.cost_center}
                  onChange={(e) => setForm({ ...form, cost_center: e.target.value })}
                  required
                >
                  <option value="" disabled>Select cost center…</option>
                  {costCenters.map((c) => (
                    <option key={c.id} value={c.name}>
                      {c.name}{c.code ? ` · ${c.code}` : ""}
                    </option>
                  ))}
                </select>
                <div className="subtitle" style={{ fontSize: "calc(12px * var(--font-scale))", marginTop: 4 }}>
                  {costCenters.length === 0
                    ? "No cost centers set up yet — an admin adds them under Administration."
                    : "Required. Set up by an admin — ask for a new one rather than filing under the nearest match."}
                </div>
              </div>
            </div>
            {projects.length > 0 && (
              <div className="form-row">
                <label>{formHasSop ? "Project (required — this report has SOP)" : "Project (optional)"}</label>
                <select
                  value={form.project_id}
                  onChange={(e) => setForm({ ...form, project_id: e.target.value })}
                  required={formHasSop}
                >
                  <option value="">{formHasSop ? "Pick the project the SOP was for…" : "Not project work"}</option>
                  {projects.map((pr) => (
                    <option key={pr.id} value={pr.id}>{pr.code} — {pr.name}</option>
                  ))}
                </select>
                <div className="subtitle" style={{ fontSize: "calc(12px * var(--font-scale))", marginTop: 4 }}>
                  {formHasSop
                    ? "SOP is charged to the job it was spent on, so it counts against that project's profit (and the sales commission on it)."
                    : "Naming the job here is what lets the Projects screen say what it cost. Leave it blank for overheads that belong to no particular job."}
                </div>
              </div>
            )}
            <h2 style={{ fontSize: "calc(15px * var(--font-scale))", marginTop: 18, marginBottom: 2 }}>Expenses</h2>
            <p className="subtitle" style={{ margin: "0 0 10px" }}>
              At least one line. The report's title comes from these categories, so it is never asked for twice.
            </p>

            {lines.map((l, i) => (
              <div key={l.key} className="card" style={{ marginBottom: 10, padding: 14 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                  <strong style={{ fontSize: "calc(13px * var(--font-scale))" }}>Line {i + 1}</strong>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    onClick={() => dropLine(l.key)}
                    disabled={lines.length === 1}
                    title={lines.length === 1 ? "A report needs at least one line" : "Remove this line"}
                  >
                    Remove
                  </button>
                </div>

                <div className="grid grid-4">
                  <div className="form-row">
                    <label>Date</label>
                    <input
                      type="date"
                      value={l.expense_date}
                      onChange={(e) => setLine(l.key, { expense_date: e.target.value })}
                      required
                    />
                  </div>
                  <div className="form-row">
                    <label>Category</label>
                    <select
                      value={l.category}
                      onChange={(e) =>
                        setLine(l.key, {
                          category: e.target.value,
                        })
                      }
                      required
                      autoFocus={i === 0}
                    >
                      <option value="" disabled>Select category…</option>
                      {options.categories.map((opt) => (
                        <option key={opt} value={opt}>{opt}</option>
                      ))}
                    </select>
                    {/* No "say what it was" box. Typing a name here created a
                        new category, and the chart grew a slice per phrase.
                        What it was goes in Description, immediately below. */}
                    {l.category === "Others" && (
                      <p className="subtitle" style={{ margin: "6px 0 0", fontSize: "max(12px, calc(11px * var(--font-scale)))" }}>
                        Say what it was in the description below.
                      </p>
                    )}
                  </div>
                  <div className="form-row">
                    <label>Description</label>
                    <input
                      value={l.description}
                      onChange={(e) => setLine(l.key, { description: e.target.value })}
                      placeholder="What it was for"
                    />
                  </div>
                  <div className="form-row">
                    <label>Amount</label>
                    <DecimalInput
                      value={l.amount}
                      onChange={(e) => setLine(l.key, { amount: e.target.value })}
                      placeholder="0.00"
                      required
                    />
                    {/* Said here, beside the amount that triggers it, rather
                        than as a banner at the top of a form with nine lines on
                        it. A warning, never a block: the same fare on the same
                        day twice is unusual and not impossible. */}
                    <ClaimedAlready match={claimedMatch(l.expense_date, l.amount)} money={money} />
                  </div>
                </div>

                {/* Receipt details sit on the line, in the open. They used to be
                    behind a toggle and were simply never filled in, so the
                    export printed "—" and the admin retyped supplier details
                    off the receipt photos by hand. */}
                <div className="grid grid-4" style={{ marginTop: 4 }}>
                  <div className="form-row">
                    <label>Supplier / company</label>
                    <SuggestInput
                      field="supplier_name"
                      options={suppliers.map((sup) => sup.name)}
                      value={l.supplier_name}
                      onChange={(e) => setLineSupplier(l.key, e.target.value)}
                      placeholder="Who was paid"
                      required
                      disabled={l.no_receipt}
                    />
                  </div>
                  <div className="form-row">
                    <label>Supplier address</label>
                    <SuggestInput
                      field="supplier_address"
                      options={
                        knownSupplier(l.supplier_name)?.profiles?.map((pf) => pf.address).filter(Boolean)
                      }
                      value={l.supplier_address}
                      onChange={(e) => setLineAddress(l.key, e.target.value)}
                      required
                      disabled={l.no_receipt}
                    />
                  </div>
                  <div className="form-row">
                    <label>Supplier TIN</label>
                    <SuggestInput
                      field="supplier_tin"
                      value={l.supplier_tin}
                      onChange={(e) => setLine(l.key, { supplier_tin: e.target.value })}
                      placeholder="000-000-000-000"
                      required
                      disabled={l.no_receipt}
                    />
                  </div>
                  <div className="form-row">
                    <label>Receipt #</label>
                    <input
                      value={l.receipt_ref}
                      onChange={(e) => setLine(l.key, { receipt_ref: e.target.value })}
                      placeholder="As printed"
                      disabled={l.no_receipt}
                    />
                  </div>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 14, marginTop: 8, flexWrap: "wrap" }}>
                  <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "calc(13px * var(--font-scale))", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={l.no_receipt}
                      onChange={(e) => setNoReceipt(l.key, e.target.checked)}
                      style={{ width: "auto" }}
                    />
                    No receipt for this line
                  </label>
                  <input
                    type="file"
                    accept="image/*,application/pdf"
                    style={{ display: "none" }}
                    id={`line-receipt-${l.key}`}
                    onChange={(e) => attachToLine(l.key, e.target.files?.[0])}
                  />
                  <label
                    htmlFor={`line-receipt-${l.key}`}
                    className={`btn btn-sm ${l.receipt ? "" : "btn-secondary"}`}
                    style={{ cursor: l.no_receipt ? "not-allowed" : "pointer", opacity: l.no_receipt ? 0.5 : 1 }}
                    title={l.receipt?.name || "Attach a photo or PDF of the receipt"}
                  >
                    {l.receipt ? `Attached · ${l.receipt.name}` : "Attach receipt"}
                  </label>
                </div>
              </div>
            ))}

            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, marginTop: 4, flexWrap: "wrap" }}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={addLine}>
                + Add line
              </button>
              <div style={{ textAlign: "right" }}>
                <div style={{ fontSize: "calc(20px * var(--font-scale))", fontWeight: 700 }}>{money(lineTotal)}</div>
                {/* The reckoning shown while it is still being typed, which the
                    two-modal flow could not do: the lines did not exist yet.
                    Measured against what is *left* on the advance, not its
                    original amount — other reports may already have drawn on
                    it, and comparing to the gross figure told somebody they
                    were inside an advance that had nothing left in it. */}
                <div
                  className="subtitle"
                  style={{
                    margin: 0,
                    fontSize: "calc(12px * var(--font-scale))",
                    color: selectedAdvance && lineTotal > advanceLeft && otherAdvances.length > 0 ? "var(--danger)" : undefined,
                  }}
                >
                  {lines.length} line{lines.length === 1 ? "" : "s"}
                  {!selectedAdvance
                    ? " · claimed back from the company"
                    : lineTotal <= advanceLeft
                      ? ` · ${money(advanceLeft - lineTotal)} would remain unspent on ${selectedAdvance.reference}`
                      : otherAdvances.length > 0
                        ? // Spending past one advance while holding another has to be
                          // split, or the overspend reads as a debt to the employee at
                          // the same moment the company still has cash out with them.
                          ` · ${money(lineTotal - advanceLeft)} more than is left on ${selectedAdvance.reference}. Split it — claim ${money(advanceLeft)} here and file the rest against ${otherAdvances
                            .slice(0, 2)
                            .map((a) => `${a.reference} (${money(Number(a.dueToCompany) || 0)} left)`)
                            .join(" or ")}${otherAdvances.length > 2 ? `, or ${otherAdvances.length - 2} other advances` : ""}.`
                        : ` · ${money(lineTotal - advanceLeft)} more than is left on ${selectedAdvance.reference}, due back to you`}
                </div>
              </div>
            </div>

            <div className="form-row" style={{ marginTop: 14 }}>
              <label>Notes</label>
              <textarea rows={2} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setShowForm(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={saving}
                onClick={(e) => handleCreate(e, false)}
              >
                {saving ? "Saving…" : "Save as draft"}
              </button>
              <button type="submit" className="btn" disabled={saving}>
                {saving ? "Saving…" : `Submit for approval · ${money(lineTotal)}`}
              </button>
            </div>
          </form>
        </div>
      )}

      {openId && (
        <ReportDetail
          id={openId}
          isHr={isHr}
          flaggedItems={flaggedItems}
          // Passed down rather than fetched again: the item form needs the
          // same category list the report form uses, and it lives here.
          options={options}
          onClose={() => setOpenId(null)}
          onChanged={load}
        />
      )}
    </div>
  );
}

// options defaults rather than being assumed present: this component renders
// in a modal off a parent's state, and reading a list off undefined took the
// whole page blank once already.
function ReportDetail({ id, isHr, flaggedItems = [], options = { types: [], titles: [], categories: [] }, onClose, onChanged }) {
  const { user } = useAuth();
  // Its own hook call — this is a separate component from Expenses above, so
  // it can't see that one's formatter.
  const { moneyPrecise: money } = useAppSettings();
  const [report, setReport] = useState(null);
  // Keyed to whose claim this is, not who is typing: HR files on behalf of
  // staff, and a repeat is a repeat against the owner's own history.
  const claimedMatch = useClaimedLines(report?.employee_id);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [itemForm, setItemForm] = useState(EMPTY_ITEM_FORM);
  // Suppliers already used, each with the address and TIN last recorded for
  // it. Picking a name fills the rest of the row in, which is the whole point:
  // the live data already holds one company under two spellings with the TIN
  // typed out by hand each time.
  const [suppliers, setSuppliers] = useState([]);
  useEffect(() => {
    let alive = true;
    api
      .get("/suggestions/suppliers")
      .then((rows) => { if (alive) setSuppliers(rows || []); })
      // The form is perfectly usable without the profiles; failing to load
      // them must not stop anyone entering a receipt by hand.
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  // What the last auto-fill wrote. Switching supplier replaces its own values,
  // but anything typed by hand is left exactly as it was — silently discarding
  // an address someone corrected would be worse than not filling at all.
  const autoFilled = useRef({ address: "", tin: "" });

  const setSupplierName = (name) => {
    const match = suppliers.find(
      (sup) => (sup.name || "").trim().toLowerCase() === name.trim().toLowerCase()
    );
    setItemForm((prev) => {
      const next = { ...prev, supplier_name: name };
      if (!match) return next;
      if (!prev.supplier_address.trim() || prev.supplier_address === autoFilled.current.address) {
        next.supplier_address = match.address || "";
      }
      if (!prev.supplier_tin.trim() || prev.supplier_tin === autoFilled.current.tin) {
        next.supplier_tin = match.tin || "";
      }
      autoFilled.current = { address: next.supplier_address, tin: next.supplier_tin };
      return next;
    });
  };

  const [receipt, setReceipt] = useState(null); // { name, type, data }
  const [attaching, setAttaching] = useState(false);
  // Item id whose receipt is being fetched, and the ones already fetched.
  const [fetchingReceipt, setFetchingReceipt] = useState(null);
  const receiptCache = useRef({});
  const [reviewNote, setReviewNote] = useState("");

  const load = () =>
    api
      .get(`/expenses/${id}`)
      .then(setReport)
      .catch((err) => setError(err.message));

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const isOwnerEditable = report && report.status === "draft";

  // Admin correction: link a filed report to the advance it was spent from.
  // Reports name their advance only when they are created, so one filed with
  // "None" while its owner held an open advance otherwise stays wrong for good.
  const isAdmin = user?.role === "admin";
  const [linking, setLinking] = useState(false);
  // The project the report is charged to. HR/Admin can change it at any stage
  // (only the project moves, never an amount); the owner while it is a draft.
  const [projectOptions, setProjectOptions] = useState([]);
  const [pickingProject, setPickingProject] = useState(false);
  const [projectDraft, setProjectDraft] = useState("");
  useEffect(() => {
    api.get("/projects/options").then(setProjectOptions).catch(() => {});
  }, []);
  const saveProject = async () => {
    setError("");
    try {
      const value = projectDraft ? Number(projectDraft) : null;
      if (isHr) await api.put(`/expenses/${id}/project`, { project_id: value });
      else await api.put(`/expenses/${id}`, { project_id: value });
      setPickingProject(false);
      await load();
      onChanged();
    } catch (err) {
      setError(err.message);
    }
  };
  const [linkChoice, setLinkChoice] = useState("");
  const [linkAdvances, setLinkAdvances] = useState(null);
  const startLinking = () => {
    setLinkChoice(report.cash_advance_id ? String(report.cash_advance_id) : "");
    setLinking(true);
    setLinkAdvances(null);
    api
      .get(`/cash-advances?status=open&employee_id=${report.employee_id}`)
      .then(setLinkAdvances)
      .catch((err) => {
        setError(err.message);
        setLinkAdvances([]);
      });
  };
  const saveLink = async () => {
    setSaving(true);
    try {
      await api.put(`/expenses/${id}/cash-advance`, { cash_advance_id: linkChoice ? Number(linkChoice) : null });
      // Refreshed before the editor closes, so the dialog never shows the
      // old advance for a moment after saving.
      await load();
      setLinking(false);
      setError("");
      onChanged();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };
  const canEdit = report && (isHr || isOwnerEditable);

  const handleReceiptPick = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setError("");
    setAttaching(true);
    try {
      const data = file.type.startsWith("image/") ? await compressImageFile(file, 1400, 0.8) : await readFileAsDataUrl(file);
      setReceipt({ name: file.name, type: file.type, data });
    } catch (err) {
      setError(err.message);
    } finally {
      setAttaching(false);
    }
  };

  // The report no longer carries receipt bytes, so a receipt is fetched the
  // moment someone asks for it and then kept — reopening the same one in a
  // sitting shouldn't go back to the server.
  const openReceipt = async (item) => {
    setError("");
    let file = receiptCache.current[item.id];
    if (!file) {
      setFetchingReceipt(item.id);
      try {
        file = await api.get(`/expenses/${id}/items/${item.id}/receipt`);
        receiptCache.current[item.id] = file;
      } catch (err) {
        setError(err.message);
        return;
      } finally {
        setFetchingReceipt(null);
      }
    }
    // A data: URL can't be given to window.open in Chrome or Edge — they block
    // top-level navigation to data URLs. A synthesised anchor still works, and
    // keeps the original filename on the saved file.
    const a = document.createElement("a");
    a.href = file.receipt_data;
    a.download = file.receipt_name || "receipt";
    a.rel = "noreferrer";
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  // The one form does both jobs. A separate inline row editor would mean two
  // copies of every field and two places for the category rules to drift.
  const [editingItemId, setEditingItemId] = useState(null);

  const startEditItem = (it) => {
    setError("");
    setEditingItemId(it.id);
    setItemForm({
      expense_date: it.expense_date || "",
      // A stored value that is no longer on the list — one of the free-text
      // categories from before the list was closed — would leave the select
      // blank and silently change on save. It falls to "Others" instead, and
      // saving is what finally retires it.
      category: options.categories.includes(it.category) ? it.category : it.category ? "Others" : "",
      description: it.description || "",
      amount: it.amount == null ? "" : String(it.amount),
      receipt_ref: it.receipt_ref || "",
      supplier_name: it.supplier_name || "",
      supplier_address: it.supplier_address || "",
      supplier_tin: it.supplier_tin || "",
    });
    // Leaving the picker empty keeps whatever is already attached; picking a
    // file replaces it.
    setReceipt(null);
  };

  const cancelEditItem = () => {
    setEditingItemId(null);
    setItemForm(EMPTY_ITEM_FORM);
    setReceipt(null);
  };

  const addItem = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError("");
    try {
      const payload = {
        ...itemForm,
        amount: Number(itemForm.amount),
        receipt_name: receipt?.name,
        receipt_type: receipt?.type,
        receipt_data: receipt?.data,
      };
      if (editingItemId) await api.put(`/expenses/items/${editingItemId}`, payload);
      else await api.post(`/expenses/${id}/items`, payload);
      setEditingItemId(null);
      setItemForm(EMPTY_ITEM_FORM);
      autoFilled.current = { address: "", tin: "" };
      setReceipt(null);
      await load();
      onChanged();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  // Remove sits directly beside Edit on every line, and a line carries its
  // receipt image with it — the one copy of a document that may not exist
  // anywhere else. The amount is named so a misclick on the wrong row is
  // visible in the question itself.
  const removeItem = async (it) => {
    const what = it.description || it.category || "this line";
    const receipt = it.has_receipt || it.receipt_ref ? " Its attached receipt goes with it." : "";
    if (!confirm(`Remove "${what}" — ${money(it.amount)}?${receipt} This cannot be undone.`)) return;
    try {
      await api.del(`/expenses/items/${it.id}`);
      await load();
      onChanged();
    } catch (err) {
      setError(err.message);
    }
  };

  // Owner or HR, and only from rejected — matching what the server allows, so
  // the button is never offered where it would be refused.
  const canReopen = report && report.status === "rejected" && (isHr || report.employee_id === user?.employee_id);
  const [reopening, setReopening] = useState(false);

  const reopenReport = async () => {
    setReopening(true);
    setError("");
    try {
      await api.put(`/expenses/${id}/reopen`, {});
      await load();
      onChanged();
    } catch (err) {
      setError(err.message);
    } finally {
      setReopening(false);
    }
  };

  const submitReport = async () => {
    try {
      await api.put(`/expenses/${id}/submit`, {});
      await load();
      onChanged();
    } catch (err) {
      setError(err.message);
    }
  };

  const setStatus = async (status) => {
    try {
      await api.put(`/expenses/${id}/status`, { status, review_note: reviewNote || undefined });
      await load();
      onChanged();
    } catch (err) {
      setError(err.message);
    }
  };

  const deleteReport = async () => {
    if (!confirm("Delete this report?")) return;
    try {
      await api.del(`/expenses/${id}`);
      onChanged();
      onClose();
    } catch (err) {
      setError(err.message);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" style={{ width: 620 }} onClick={(e) => e.stopPropagation()}>
        {!report ? (
          <div className="page-loading">Loading…</div>
        ) : (
          <>
            <div className="page-header" style={{ marginBottom: 12 }}>
              <div>
                <h2 style={{ marginBottom: 2 }}>{report.title}</h2>
                <p className="subtitle" style={{ margin: 0 }}>
                  {report.employee?.first_name} {report.employee?.last_name}
                </p>
              </div>
              <span className={`badge badge-${report.status}`}>{report.status}</span>
            </div>

            {error && <div className="error-banner">{error}</div>}

            <div className="grid grid-2" style={{ marginBottom: 16 }}>
              <div>
                <strong>Cash advance</strong>
                <div>
                  {report.advance_reference ? (
                    <>
                      {money(report.advance_amount)}
                      <span className="subtitle" style={{ margin: 0, fontSize: "calc(12px * var(--font-scale))" }}> · {report.advance_reference}</span>
                    </>
                  ) : (
                    <>
                      {money(report.cash_advance_amount)}
                      <span className="subtitle" style={{ margin: 0, fontSize: "calc(12px * var(--font-scale))" }}> · not linked to an advance</span>
                    </>
                  )}
                </div>
                {isAdmin && report.status !== "rejected" && !linking && (
                  <button type="button" className="link-button" style={{ fontSize: "calc(13px * var(--font-scale))" }} onClick={startLinking}>
                    {report.advance_reference ? "Change cash advance" : "Link to cash advance"}
                  </button>
                )}
              </div>
              <div><strong>Total expenses</strong><div>{money(report.total_expenses)}</div></div>
              <div><strong>Expenses type</strong><div>{report.expense_type || "—"}</div></div>
              <div><strong>Cost center</strong><div>{report.cost_center || "—"}</div></div>
              {(() => {
                const pj = projectOptions.find((x) => x.id === report.project_id);
                const hasSop = report.items.some((it) => isSopCategory(it.category));
                const canSet = isHr || (report.status === "draft" && report.employee_id === user?.employee_id);
                return (
                  <div>
                    <strong>Project</strong>
                    <div>
                      {report.project_id
                        ? report.project_code ? `${report.project_code} — ${report.project_name}` : pj ? `${pj.code} — ${pj.name}` : `Project #${report.project_id}`
                        : hasSop
                          ? <span className="pay-missing">Needed — this report has SOP</span>
                          : "Not project work"}
                    </div>
                    {canSet && !pickingProject && (
                      <button
                        type="button"
                        className="link-button"
                        style={{ fontSize: "calc(13px * var(--font-scale))" }}
                        onClick={() => { setProjectDraft(report.project_id ? String(report.project_id) : ""); setPickingProject(true); }}
                      >
                        {report.project_id ? "Change project" : "Pick project"}
                      </button>
                    )}
                    {pickingProject && (
                      <div style={{ marginTop: 6 }}>
                        <select value={projectDraft} onChange={(e) => setProjectDraft(e.target.value)}>
                          <option value="">{hasSop ? "Pick the project the SOP was for…" : "Not project work"}</option>
                          {projectOptions.map((x) => <option key={x.id} value={x.id}>{x.code} — {x.name}</option>)}
                        </select>
                        <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setPickingProject(false)}>Cancel</button>
                          <button type="button" className="btn btn-sm" disabled={hasSop && !projectDraft} onClick={saveProject}>Save</button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}
              <div>
                <strong>Balance</strong>
                <div>
                  <BalanceCell report={report} money={money} />
                </div>
              </div>
              {report.notes && <div><strong>Notes</strong><div>{report.notes}</div></div>}
            </div>

            {linking && (
              <div className="card" style={{ marginBottom: 16, padding: 12 }}>
                <div className="form-row" style={{ marginBottom: 8 }}>
                  <label>Cash advance this report liquidates</label>
                  {linkAdvances === null ? (
                    <div className="subtitle" style={{ margin: 0 }}>Loading open advances…</div>
                  ) : (
                    <select value={linkChoice} onChange={(e) => setLinkChoice(e.target.value)} autoFocus>
                      <option value="">None — a reimbursement, paid out of pocket</option>
                      {linkAdvances.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.reference} · released {a.date_released}
                          {a.purpose ? ` · ${a.purpose}` : ""} · {money(a.dueToCompany)} left
                        </option>
                      ))}
                    </select>
                  )}
                  <div className="subtitle" style={{ fontSize: "calc(12px * var(--font-scale))", marginTop: 4 }}>
                    {linkAdvances && linkAdvances.length === 0
                      ? `${report.employee?.first_name || "This employee"} has no open advance to link to.`
                      : `Only ${report.employee?.first_name || "this employee"}'s open advances are listed. The change is recorded in the audit log.`}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setLinking(false)} disabled={saving}>
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={saveLink}
                    disabled={saving || linkAdvances === null || linkChoice === (report.cash_advance_id ? String(report.cash_advance_id) : "")}
                  >
                    {saving ? "Saving…" : "Save"}
                  </button>
                </div>
              </div>
            )}

            {/* Opened from the duplicate check. Says so, because arriving at a
                report with two of its eight lines shaded and no explanation is
                worse than not shading them. */}
            {flaggedItems.length > 0 && (
              <div className="warning-banner" style={{ marginTop: 4 }}>
                <strong>
                  {flaggedItems.length} line{flaggedItems.length === 1 ? "" : "s"} below{" "}
                  {flaggedItems.length === 1 ? "is" : "are"} flagged as possibly already claimed.
                </strong>{" "}
                Marked in the table. Check them against the other report in the pair before approving or paying this
                one — the duplicate card on the expenses list has a link to it.
              </div>
            )}

            {report.review_note && report.status === "rejected" && (
              <div className="error-banner" style={{ marginTop: 4 }}>
                <strong>Sent back:</strong> {report.review_note}
              </div>
            )}
            {report.review_note && report.status !== "rejected" && (
              <div className="subtitle" style={{ margin: "0 0 12px" }}>
                Reviewer's note: {report.review_note}
              </div>
            )}

            <h2>Expense items</h2>
            <div className="table-wrap"><table className="sticky-head" style={{ marginBottom: 12 }}>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Category</th>
                  <th>Description</th>
                  <th>Supplier</th>
                  <th>Receipt</th>
                  <th>Amount</th>
                  {canEdit && <th></th>}
                </tr>
              </thead>
              <tbody>
                {report.items.map((it) => (
                  // A line the duplicate check flagged is marked where the
                  // judgement is actually made, rather than named on one screen
                  // and hunted for on another.
                  <tr key={it.id} className={flaggedItems.includes(it.id) ? "row-flagged" : undefined}>
                    <td>{it.expense_date}</td>
                    <td>{it.category || "—"}</td>
                    {/* Address and TIN are on hover rather than in their own
                        columns — they matter at audit time, not at a glance. */}
                    <td>{it.description || "—"}</td>
                    <td title={[it.supplier_address, it.supplier_tin && `TIN ${it.supplier_tin}`].filter(Boolean).join(" · ")}>
                      {it.supplier_name || "—"}
                      {it.supplier_tin && (
                        <div className="subtitle" style={{ fontSize: "max(12px, calc(11px * var(--font-scale)))" }}>TIN {it.supplier_tin}</div>
                      )}
                    </td>
                    <td>
                      {it.receipt_ref || ""}
                      {it.has_receipt && (
                        <button
                          type="button"
                          // link-btn supplies the button reset; location-link
                          // keeps the size and nowrap the anchor had.
                          className="link-btn location-link"
                          style={{ marginLeft: it.receipt_ref ? 6 : 0 }}
                          disabled={fetchingReceipt === it.id}
                          onClick={() => openReceipt(it)}
                        >
                          📎 {fetchingReceipt === it.id ? "Opening…" : it.receipt_name || "receipt"}
                        </button>
                      )}
                      {!it.receipt_ref && !it.has_receipt && "—"}
                    </td>
                    <td>{money(it.amount)}</td>
                    {canEdit && (
                      <td>
                        <div className="col-actions">
                          <button className="link-btn" onClick={() => startEditItem(it)}>
                            {editingItemId === it.id ? "Editing…" : "Edit"}
                          </button>
                          <button className="link-btn" onClick={() => removeItem(it)}>
                            Remove
                          </button>
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table></div>
            {report.items.length === 0 && <div className="empty-state">No items yet.</div>}

            {canEdit && (
              <form className="form-inline card" onSubmit={addItem} style={{ marginBottom: 16 }}>
                <div className="form-row">
                  <label>Date</label>
                  <input type="date" value={itemForm.expense_date} onChange={(e) => setItemForm({ ...itemForm, expense_date: e.target.value })} required />
                </div>
                <div className="form-row">
                  <label>Category</label>
                  <select
                    value={itemForm.category}
                    onChange={(e) =>
                      setItemForm({
                        ...itemForm,
                        category: e.target.value,
                        // Drop a typed-in value the moment the choice moves
                        // off "Others", so a stale one cannot be submitted.
                      })
                    }
                    required
                  >
                    <option value="" disabled>Select category…</option>
                    {options.categories.map((opt) => (
                      <option key={opt} value={opt}>{opt}</option>
                    ))}
                  </select>
                </div>

                <div className="form-row" style={{ flex: 1 }}>
                  <label>Description</label>
                  <SuggestInput
                    field="expense_description"
                    value={itemForm.description}
                    onChange={(e) => setItemForm({ ...itemForm, description: e.target.value })}
                  />
                </div>
                <div className="form-row">
                  <label>Receipt #</label>
                  <input value={itemForm.receipt_ref} onChange={(e) => setItemForm({ ...itemForm, receipt_ref: e.target.value })} />
                </div>
                <div className="form-row">
                  <label>Supplier / company</label>
                  <SuggestInput
                    field="supplier_name"
                    options={suppliers.map((sup) => sup.name)}
                    value={itemForm.supplier_name}
                    onChange={(e) => setSupplierName(e.target.value)}
                    placeholder="Who was paid"
                  />
                </div>
                <div className="form-row">
                  <label>Supplier address</label>
                  <SuggestInput
                    field="supplier_address"
                    value={itemForm.supplier_address}
                    onChange={(e) => setItemForm({ ...itemForm, supplier_address: e.target.value })}
                  />
                </div>
                <div className="form-row">
                  <label>Supplier TIN</label>
                  <SuggestInput
                    field="supplier_tin"
                    value={itemForm.supplier_tin}
                    onChange={(e) => setItemForm({ ...itemForm, supplier_tin: e.target.value })}
                    placeholder="000-000-000-000"
                  />
                </div>
                <div className="form-row">
                  <label>Amount</label>
                  <DecimalInput value={itemForm.amount} onChange={(e) => setItemForm({ ...itemForm, amount: e.target.value })} required />
                  {/* Against the report owner's history, not the person typing:
                      HR files on behalf of staff, and whose claim it is decides
                      what counts as a repeat. */}
                  <ClaimedAlready match={claimedMatch(itemForm.expense_date, itemForm.amount)} money={money} />
                </div>
                <div className="form-row">
                  <label>Proof of receipt</label>
                  {receipt ? (
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <span className="subtitle" style={{ maxWidth: 140, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        📎 {receipt.name}
                      </span>
                      <button type="button" className="btn btn-sm btn-secondary" onClick={() => setReceipt(null)}>
                        ✕
                      </button>
                    </div>
                  ) : (
                    <input type="file" accept="image/*,.pdf,.doc,.docx" onChange={handleReceiptPick} disabled={attaching} />
                  )}
                </div>
                <button type="submit" className="btn btn-sm" disabled={saving || attaching}>
                  {saving ? (editingItemId ? "Saving…" : "Adding…") : editingItemId ? "Save changes" : "+ Add item"}
                </button>
                {editingItemId && (
                  <button type="button" className="link-btn" onClick={cancelEditItem} style={{ marginLeft: 10 }}>
                    Cancel
                  </button>
                )}
              </form>
            )}

            {isHr && report.status === "submitted" && (
              <div className="form-row">
                <label>Review note (optional)</label>
                <textarea rows={2} value={reviewNote} onChange={(e) => setReviewNote(e.target.value)} />
              </div>
            )}

            <div className="modal-actions" style={{ justifyContent: "space-between" }}>
              <div>
                {isOwnerEditable && (
                  <button className="btn btn-danger btn-sm" onClick={deleteReport}>
                    Delete
                  </button>
                )}
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                {isOwnerEditable && (
                  <button className="btn" onClick={submitReport}>
                    Submit for approval
                  </button>
                )}
                {/* A rejection used to be terminal: the report froze and the
                    only way to claim the money was to type it all again.
                    Reopening returns it to draft, where the existing edit and
                    submit flow already works. */}
                {canReopen && (
                  <button className="btn" disabled={reopening} onClick={reopenReport}>
                    {reopening ? "Reopening…" : "Edit & resubmit"}
                  </button>
                )}
                {isHr && report.status === "submitted" && report.employee_id === user?.employee_id && (
                  <span className="subtitle">Your own report — another HR person or an Admin decides it.</span>
                )}
                {isHr && report.status === "submitted" && report.employee_id !== user?.employee_id && (
                  <>
                    <button className="btn btn-danger" onClick={() => setStatus("rejected")}>
                      Reject
                    </button>
                    <button className="btn" onClick={() => setStatus("approved")}>
                      Approve
                    </button>
                  </>
                )}
                {report.payment_request ? (
                  <Link className="btn btn-secondary" to={`/payments?open=${report.payment_request.id}`}>
                    Payment {report.payment_request.reference} · {PAYMENT_STATUS[report.payment_request.status] || report.payment_request.status}
                  </Link>
                ) : (
                  isHr && report.status === "approved" && report.employee_id !== user?.employee_id && (
                    <button className="btn" onClick={() => setStatus("reimbursed")}>
                      Mark reimbursed
                    </button>
                  )
                )}
                <button className="btn btn-secondary" onClick={onClose}>
                  Close
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
