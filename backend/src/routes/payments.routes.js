const express = require("express");
const db = require("../db");
const { requireAuth } = require("../middleware/auth");
const asyncHandler = require("../middleware/asyncHandler");
const { logRequestEvent } = require("../services/auditLog");
const P = require("../services/payments");
const E = require("../services/ewt");
const AP = require("../services/apBills");
const PC = require("../services/pettyCash");
const D = require("../services/delegation");
const { budgetCheck } = require("../services/costCenterSpend");

// Payments — request for payment (RFP) -> approval route -> check issuance.
// See services/payments.js for the rules.
//
//   GET    /api/payments/options                 what this user can do, the limit, bank accounts, tab counts
//   GET    /api/payments/mine                    requests this user filed or is paid by
//   GET    /api/payments/inbox                   requests waiting for this user's signature
//   GET    /api/payments/to-pay                  approved / check issued, not yet paid (Finance, Admin)
//   GET    /api/payments/all                     every request (Finance, Admin, HR) ?status=&q=&from=&to=
//   GET    /api/payments/register                every disbursement (Finance, Admin, HR) ?from=&to=&method=&status=&bank=&q=
//   GET    /api/payments/register.csv            the same, as a spreadsheet
//   GET    /api/payments/vouchers                voucher numbers of a year in order, with any gap
//   GET    /api/payments/pdc                     post-dated checks not yet cleared, with reminders
//   GET    /api/payments/booklets ...            check booklets: custody trail and every leaf (see below)
//   GET    /api/payments/purchase-orders         approved / received POs to pay against
//   GET    /api/payments/settings                approval limit and bank accounts
//   PUT    /api/payments/settings                change the limit (Admin)
//   POST   /api/payments/bank-accounts           add a bank account (Finance, Admin)
//   PUT    /api/payments/bank-accounts/:id       change one (balance forwarded, low-balance alert)
//   GET    /api/payments/bank-accounts/:id/ledger   balance forwarded, entries and payments, running balance
//   POST   /api/payments/bank-accounts/:id/entries  money in or out not paid through Payments
//   PUT    /api/payments/bank-entries/:id/void      void an entry made in error
//   POST   /api/payments                         file a request (with supporting documents)
//   GET    /api/payments/:id                     one request: route, documents, payments
//   PUT    /api/payments/:id                     fix a returned request and send it again
//   PUT    /api/payments/:id/decision            approve or return the current step
//   PUT    /api/payments/:id/withholding         set or change the withholding tax before it is paid (Finance, Admin)
//   POST   /api/payments/:id/cancel              withdraw / cancel
//   POST   /api/payments/:id/files               add supporting documents or proof of payment
//   GET    /api/payments/:id/files/:fileId       one document
//   DELETE /api/payments/:id/files/:fileId       remove one (before it is paid)
//   POST   /api/payments/:id/disburse            issue a check, or record a transfer / cash payment
//   PUT    /api/payments/disbursements/:id/release   the check was handed over (proof of payment)
//   PUT    /api/payments/disbursements/:id/clear     the check cleared the bank
//   PUT    /api/payments/disbursements/:id/void      void a check or reverse a payment

const router = express.Router();

const NOTE_MAX = 500;
const MAX_FILES = 6;
const MAX_FILE_BYTES = 3 * 1024 * 1024;
const FILE_DATA_URL = /^data:(image\/(?:jpeg|png|webp)|application\/pdf);base64,([A-Za-z0-9+/=]+)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const LIST_COLUMNS = `r.id, r.reference, r.category, r.payee, r.payee_employee_id, r.payee_supplier_id, psu.name AS payee_supplier_name, r.payee_tin, r.payee_address, r.purpose, r.amount,
  r.invoice_ref, r.invoice_date, r.invoice_amount, r.due_date, r.cost_center, r.preferred_method, r.purchase_order_id, r.cash_advance_id, r.expense_report_id,
  r.ewt_atc, r.ewt_rate, r.ewt_vat, r.ewt_base, r.ewt_amount, (r.amount - r.ewt_amount) AS net_amount, r.supplier_bill_id, sb.bill_no AS supplier_bill_no,
  r.source, r.requested_by, r.requester_employee_id, r.route_manager_id, r.status, r.current_step, r.submitted_at,
  r.decided_at, r.decision_note, r.cancelled_at, r.cancel_reason, r.paid_at, r.created_at,
  ${P.NAME_SQL("re", "ru")} AS requested_by_name,
  mgr.first_name || ' ' || mgr.last_name AS manager_name,
  ${P.NAME_SQL("de", "du")} AS decided_by_name,
  ${P.NAME_SQL("ce", "cu")} AS cancelled_by_name,
  po.po_number, po.vendor_name AS po_vendor, po.amount AS po_amount, po.status AS po_status, ca.reference AS cash_advance_reference, er.title AS expense_report_title,
  (SELECT COUNT(*)::int FROM payment_files f WHERE f.request_id = r.id AND f.kind = 'support') AS support_count,
  (SELECT COUNT(*)::int FROM payment_files f WHERE f.request_id = r.id AND f.kind = 'proof') AS proof_count`;
const LIST_FROM = `FROM payment_requests r
  LEFT JOIN users ru ON ru.id = r.requested_by
  LEFT JOIN employees re ON re.id = ru.employee_id
  LEFT JOIN employees mgr ON mgr.id = r.route_manager_id
  LEFT JOIN users du ON du.id = r.decided_by
  LEFT JOIN employees de ON de.id = du.employee_id
  LEFT JOIN users cu ON cu.id = r.cancelled_by
  LEFT JOIN employees ce ON ce.id = cu.employee_id
  LEFT JOIN purchase_orders po ON po.id = r.purchase_order_id
  LEFT JOIN suppliers psu ON psu.id = r.payee_supplier_id
  LEFT JOIN supplier_bills sb ON sb.id = r.supplier_bill_id
  LEFT JOIN cash_advances ca ON ca.id = r.cash_advance_id
  LEFT JOIN expense_reports er ON er.id = r.expense_report_id`;

const DISB_COLUMNS = `d.id, d.request_id, d.voucher_no, d.method, d.amount, d.bank_account_id, d.check_no, d.check_date, d.reference,
  d.status, d.issued_at, d.released_to, d.released_on, d.released_at, d.cleared_on, d.voided_at, d.void_reason, d.notes,
  b.bank_name, b.account_name, b.account_number, d.booklet_id, cbk.booklet_ref,
  ${P.NAME_SQL("ie", "iu")} AS issued_by_name,
  ${P.NAME_SQL("le", "lu")} AS released_by_name,
  ${P.NAME_SQL("ke", "ku")} AS cleared_by_name,
  ${P.NAME_SQL("ve", "vu")} AS voided_by_name`;
const DISB_FROM = `FROM disbursements d
  LEFT JOIN bank_accounts b ON b.id = d.bank_account_id
  LEFT JOIN check_booklets cbk ON cbk.id = d.booklet_id
  LEFT JOIN users iu ON iu.id = d.issued_by LEFT JOIN employees ie ON ie.id = iu.employee_id
  LEFT JOIN users lu ON lu.id = d.released_by LEFT JOIN employees le ON le.id = lu.employee_id
  LEFT JOIN users ku ON ku.id = d.cleared_by LEFT JOIN employees ke ON ke.id = ku.employee_id
  LEFT JOIN users vu ON vu.id = d.voided_by LEFT JOIN employees ve ON ve.id = vu.employee_id`;

const clean = (v, max = 300) => String(v ?? "").trim().replace(/\s+/g, " ").slice(0, max);

// Adds the route (steps with who signed them) and who the current step is
// waiting for to each row.
async function decorate(rows, ctx) {
  if (!rows.length) return rows;
  const steps = await db
    .prepare(
      `SELECT st.request_id, st.step_no, st.step_key, st.status, st.decided_by, st.decided_at, st.note, st.on_behalf_of,
              ${P.NAME_SQL("e", "u")} AS decided_by_name, ob.first_name || ' ' || ob.last_name AS on_behalf_of_name
         FROM payment_request_steps st LEFT JOIN users u ON u.id = st.decided_by LEFT JOIN employees e ON e.id = u.employee_id
         LEFT JOIN employees ob ON ob.id = st.on_behalf_of
        WHERE st.request_id = ANY(?::int[]) ORDER BY st.request_id, st.step_no`
    )
    .all(rows.map((r) => r.id));
  const byReq = new Map();
  for (const st of steps) {
    if (!byReq.has(st.request_id)) byReq.set(st.request_id, []);
    byReq.get(st.request_id).push({ ...st, label: P.STEP_LABEL[st.step_key] });
  }
  return Promise.all(
    rows.map(async (row) => {
      const route = byReq.get(row.id) || [];
      const current = row.status === "pending" ? route.find((st) => st.step_no === row.current_step) || null : null;
      let waiting_on = [];
      if (current) {
        const { strict, loose } = await P.eligibleFor(current, row, route);
        const names = (strict.length ? strict : loose).map((p) => p.name);
        waiting_on = [{ group: current.step_key, label: current.step_key === "manager" && row.manager_name ? "Manager" : P.STEP_LABEL[current.step_key], names }];
      }
      return {
        ...row,
        category_label: P.CATEGORY_LABEL[row.category] || row.category,
        steps: route,
        waiting_on,
        current_step_label: current ? P.STEP_LABEL[current.step_key] : null,
        mine: ctx ? P.isOwner(ctx, row) : undefined,
      };
    })
  );
}

async function loadRow(id, ctx) {
  const row = await db.prepare(`SELECT ${LIST_COLUMNS} ${LIST_FROM} WHERE r.id = ?`).get(id);
  return row ? (await decorate([row], ctx))[0] : null;
}

// The request, if this user may see it: the requester side, the route
// manager, anyone who signed a step, or Finance / Admin / HR.
async function loadVisible(req, id) {
  const ctx = await P.actorOf(req.user);
  const row = await loadRow(Number(id), ctx);
  if (!row) return { status: 404, error: "Payment request not found" };
  const owner = P.isOwner(ctx, row);
  const manager = (ctx.managerIds || []).includes(Number(row.route_manager_id));
  const signed = row.steps.some((st) => Number(st.decided_by) === Number(ctx.userId));
  if (!ctx.seesAll && !owner && !manager && !signed) return { status: 404, error: "Payment request not found" };
  return { row, ctx, owner };
}

// Checks uploaded documents. Returns { files } or { error }.
function checkFiles(list, { required = false, label = "document" } = {}) {
  const raw = Array.isArray(list) ? list : [];
  if (required && raw.length === 0) return { error: `Attach the ${label}` };
  if (raw.length > MAX_FILES) return { error: `Up to ${MAX_FILES} files at a time` };
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const f = raw[i] || {};
    const m = FILE_DATA_URL.exec(String(f.data || ""));
    if (!m) return { error: `File ${i + 1} must be a photo (JPG, PNG, WebP) or a PDF` };
    const bytes = Buffer.byteLength(m[2], "base64");
    if (bytes > MAX_FILE_BYTES) return { error: `${clean(f.name, 80) || `File ${i + 1}`} is ${(bytes / 1024 / 1024).toFixed(1)} MB — keep each file under 3 MB` };
    const ext = m[1] === "application/pdf" ? "pdf" : m[1].split("/")[1].replace("jpeg", "jpg");
    out.push({ name: clean(f.name, 120) || `${label} ${i + 1}.${ext}`, mime: m[1], bytes, data: f.data });
  }
  return { files: out };
}

async function saveFiles(requestId, files, kind, userId, disbursementId = null) {
  for (const f of files) {
    await db
      .prepare("INSERT INTO payment_files (request_id, disbursement_id, kind, name, mime, bytes, data, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(requestId, disbursementId, kind, f.name, f.mime, f.bytes, f.data, userId);
  }
}

// Reads and checks the request fields. Returns { fields } or { error }.
// What is already asked for against a PO, and against a supplier invoice, by
// live requests (not cancelled, not returned) other than this one.
const LIVE = "status NOT IN ('cancelled','rejected')";
async function poUsage(poId, exceptId = 0) {
  return db
    .prepare(
      `SELECT po.id, po.po_number, po.vendor_name, po.amount, po.status,
              (SELECT COALESCE(SUM(r.amount), 0) FROM payment_requests r WHERE r.purchase_order_id = po.id AND r.${LIVE} AND r.id <> ?) AS requested,
              (SELECT COALESCE(SUM(r.amount), 0) FROM payment_requests r WHERE r.purchase_order_id = po.id AND r.status = 'paid' AND r.id <> ?) AS paid
         FROM purchase_orders po WHERE po.id = ?`
    )
    .get(exceptId, exceptId, poId);
}
// The same supplier is the same name or the same supplier record: a record
// renamed since, or a name typed a little differently, is still one supplier.
const SAME_PAYEE = "(lower(btrim(r.payee)) = lower(btrim(?)) OR (?::int IS NOT NULL AND r.payee_supplier_id = ?::int))";
async function invoiceUsage(payee, invoiceRef, exceptId = 0, supplierId = null) {
  return db
    .prepare(
      `SELECT r.id, r.reference, r.amount, r.status, r.invoice_amount FROM payment_requests r
        WHERE ${SAME_PAYEE} AND lower(btrim(r.invoice_ref)) = lower(btrim(?)) AND r.${LIVE} AND r.id <> ?
        ORDER BY r.id`
    )
    .all(payee, supplierId, supplierId, invoiceRef, exceptId);
}

// A supplier or bill payee always ends up on a supplier record: an existing
// record with the same name is linked, and a new name gets a record made from
// what was typed (TIN, address). Called once the request has passed every
// check, so a refused request never leaves a stray record behind.
const SUPPLIER_CATEGORIES = new Set(["supplier", "bill"]);
async function ensureSupplier(fields, req, userId) {
  if (fields.payee_supplier_id || !SUPPLIER_CATEGORIES.has(fields.category)) return null;
  const found = await db.prepare("SELECT id, name FROM suppliers WHERE lower(btrim(name)) = lower(btrim(?))").get(fields.payee);
  if (found) {
    fields.payee_supplier_id = found.id;
    fields.payee = found.name;
    return null;
  }
  const info = await db
    .prepare("INSERT INTO suppliers (name, tin, address, created_by, notes) VALUES (?, ?, ?, ?, 'Created from a payment request') ON CONFLICT DO NOTHING")
    .run(fields.payee, fields.payee_tin || null, fields.payee_address || null, userId);
  const row = info.lastInsertRowid
    ? { id: info.lastInsertRowid }
    : await db.prepare("SELECT id FROM suppliers WHERE lower(btrim(name)) = lower(btrim(?))").get(fields.payee);
  fields.payee_supplier_id = row?.id || null;
  if (info.lastInsertRowid) {
    await logRequestEvent(req, "supplier_create", { entityType: "suppliers", entityId: info.lastInsertRowid, details: { name: fields.payee, from: "payment request" } });
    return { id: info.lastInsertRowid, name: fields.payee };
  }
  return null;
}

async function checkFields(body, ctx, exceptId = 0) {
  const category = String(body.category || "");
  if (!P.CATEGORY_LABEL[category] || category === "cash_advance" || category === "petty_cash") return { error: "Choose what the payment is for" };
  // Filed against a supplier bill: the bill decides the supplier, the invoice
  // number, date and amount; due date, PO and cost centre default to the bill's.
  let bill = null;
  if (body.supplier_bill_id) {
    if (!["supplier", "bill"].includes(category)) return { error: "A supplier bill is paid as a supplier or bill payment" };
    const fb = await AP.forRequest(body.supplier_bill_id, exceptId);
    if (fb.error) return { error: fb.error };
    bill = fb.bill;
    body = {
      ...body,
      payee_supplier_id: bill.supplier_id,
      invoice_ref: bill.bill_no,
      invoice_date: bill.bill_date,
      invoice_amount: String(bill.amount),
      due_date: body.due_date || bill.due_date,
      purchase_order_id: body.purchase_order_id || bill.purchase_order_id || null,
      cost_center: body.cost_center || bill.cost_center || "",
    };
  }
  let payee = clean(body.payee, 160);
  let payeeTin = clean(body.payee_tin, 40);
  let payeeAddress = clean(body.payee_address, 300);
  // Picked from the supplier records: the record's name is the payee, and its
  // TIN and address fill in whatever was left blank.
  const supplierId = body.payee_supplier_id ? Number(body.payee_supplier_id) : null;
  if (supplierId) {
    const sup = await db.prepare("SELECT id, name, tin, address, status FROM suppliers WHERE id = ?").get(supplierId);
    if (!sup) return { error: "That supplier record was not found" };
    payee = sup.name;
    payeeTin = payeeTin || clean(sup.tin, 40);
    payeeAddress = payeeAddress || clean(sup.address, 300);
  }
  if (payee.length < 2) return { error: "Who is being paid? Type the payee's name" };
  const purpose = clean(body.purpose, 600);
  if (purpose.length < 3) return { error: "Say what the payment is for" };
  const amount = P.money(body.amount);
  if (!(amount > 0)) return { error: "Amount must be more than zero" };
  if (amount > 999999999999) return { error: "That amount is too large" };
  const due = String(body.due_date || "").trim();
  if (due && !DATE.test(due)) return { error: "Due date must be a date" };
  const method = String(body.preferred_method || "").trim();
  if (method && !P.METHOD_LABEL[method]) return { error: "Choose check, bank transfer or cash" };
  const invoiceRef = clean(body.invoice_ref, 80);
  // Typed by hand, but the supplier has an open bill with that number: the
  // request is linked to the bill, so the bill shows it as requested.
  if (!bill && invoiceRef && ["supplier", "bill"].includes(category)) {
    const sid = supplierId || (await db.prepare("SELECT id FROM suppliers WHERE lower(btrim(name)) = lower(btrim(?))").get(payee))?.id || null;
    if (sid) {
      const open = await db.prepare("SELECT id FROM supplier_bills WHERE supplier_id = ? AND lower(btrim(bill_no)) = lower(btrim(?)) AND status = 'open'").get(sid, invoiceRef);
      if (open) {
        const fb = await AP.forRequest(open.id, exceptId);
        if (fb.error) return { error: fb.error };
        bill = fb.bill;
        if (!String(body.invoice_amount ?? "").trim()) body = { ...body, invoice_amount: String(bill.amount) };
        if (!String(body.invoice_date ?? "").trim()) body = { ...body, invoice_date: bill.bill_date };
      }
    }
  }
  const invoiceDate = String(body.invoice_date || "").trim();
  if (invoiceDate && !DATE.test(invoiceDate)) return { error: "Invoice date must be a date" };
  let invoiceAmountKnown = null;
  const invoiceAmount = body.invoice_amount === undefined || body.invoice_amount === null || String(body.invoice_amount).trim() === "" ? null : P.money(body.invoice_amount);
  if (invoiceAmount !== null && !(invoiceAmount > 0)) return { error: "Invoice amount must be more than zero" };
  if ((invoiceDate || invoiceAmount !== null) && !invoiceRef) return { error: "Type the invoice number as printed on the supplier's invoice" };
  // Against the supplier's invoice: never more than it, and never paid twice.
  if (invoiceRef) {
    const linkedId = supplierId || (await db.prepare("SELECT id FROM suppliers WHERE lower(btrim(name)) = lower(btrim(?))").get(payee))?.id || null;
    const others = await invoiceUsage(payee, invoiceRef, exceptId, linkedId);
    const before = others.reduce((t, r) => t + Number(r.amount), 0);
    // The invoice amount, once typed on any part (even one since cancelled),
    // holds for every part of the same invoice.
    const known = await db
      .prepare(
        `SELECT invoice_amount FROM payment_requests r
          WHERE ${SAME_PAYEE} AND lower(btrim(r.invoice_ref)) = lower(btrim(?)) AND r.invoice_amount IS NOT NULL AND r.id <> ?
          ORDER BY r.id DESC LIMIT 1`
      )
      .get(payee, linkedId, linkedId, invoiceRef, exceptId);
    const cap = invoiceAmount ?? (known ? Number(known.invoice_amount) : null);
    if (invoiceAmount === null && cap !== null) invoiceAmountKnown = cap;
    if (cap !== null) {
      if (amount > Number(cap) - before + 0.001) {
        return {
          error:
            `Invoice ${invoiceRef} from ${payee} is for ${await P.amountText(cap)}` +
            (others.length ? `, and ${await P.amountText(before)} of it is already on ${others.map((r) => r.reference).join(", ")}` : "") +
            ` — this request can be at most ${await P.amountText(Math.max(0, Number(cap) - before))}`,
        };
      }
    } else if (others.length) {
      return { error: `Invoice ${invoiceRef} from ${payee} is already on ${others.map((r) => r.reference).join(", ")}. Type the invoice amount if this is a part payment of it.` };
    }
  }
  // Against the PO: only an approved or received PO, and not past what is left on it.
  let poId = body.purchase_order_id ? Number(body.purchase_order_id) : null;
  if (poId) {
    const po = await poUsage(poId, exceptId);
    if (!po) return { error: "That purchase order was not found" };
    if (!["approved", "received"].includes(po.status)) return { error: `${po.po_number} is ${po.status} — only an approved or received PO can be paid` };
    const left = Number(po.amount) - Number(po.requested);
    if (amount > left + 0.001) {
      return { error: `${po.po_number} is for ${await P.amountText(po.amount)} and ${await P.amountText(po.requested)} is already requested — this request can be at most ${await P.amountText(Math.max(0, left))}` };
    }
  }
  let payeeEmployeeId = body.payee_employee_id ? Number(body.payee_employee_id) : null;
  if (payeeEmployeeId) {
    const e = await db.prepare("SELECT id FROM employees WHERE id = ?").get(payeeEmployeeId);
    if (!e) payeeEmployeeId = null;
  }
  // A reimbursement typed by hand, to someone on staff: linked to them (so they
  // cannot sign or pay their own), and checked against their expense reports —
  // spending already claimed on a report is paid through that report's own
  // request, and paying it here as well would pay it twice.
  if (category === "reimbursement") {
    if (!payeeEmployeeId) {
      const named = await db
        .prepare("SELECT id FROM employees WHERE lower(btrim(first_name || ' ' || last_name)) = lower(btrim(?)) LIMIT 2")
        .all(payee);
      if (named.length === 1) payeeEmployeeId = named[0].id;
    }
    if (payeeEmployeeId) {
      const claimed = await db
        .prepare(
          `SELECT r.id, r.title, r.status,
                  (SELECT COALESCE(SUM(i.amount), 0) FROM expense_items i WHERE i.report_id = r.id) - COALESCE(r.cash_advance_amount, 0) AS owed
             FROM expense_reports r
            WHERE r.employee_id = ? AND r.cash_advance_id IS NULL AND r.status IN ('submitted','approved','reimbursed')
              AND COALESCE(r.submitted_at, r.created_at) >= to_char(now() - interval '180 days', 'YYYY-MM-DD')`
        )
        .all(payeeEmployeeId);
      const same = claimed.find((r) => Math.abs(Number(r.owed) - amount) < 0.005);
      if (same) {
        const how = same.status === "submitted" ? "is waiting for approval and will be paid through its own request once approved" : same.status === "approved" ? "is approved and already has its own payment request" : "has already been reimbursed";
        return { error: `${payee}'s expense report "${same.title}" comes to ${await P.amountText(same.owed)} and ${how} — this would pay the same spending twice` };
      }
    }
  }
  if (bill) {
    const fb = await AP.forRequest(bill.id, exceptId);
    if (amount > fb.left + 0.001) return { error: `Bill ${bill.bill_no} from ${bill.supplier_name} has ${await P.amountText(fb.left)} left to request — this request can be at most that` };
  }
  const w = await E.checkEwt(body, category, amount);
  if (w.error) return { error: w.error };
  // Against the cost centre's budget for the year.
  const costCenter = clean(body.cost_center, 120) || null;
  const { budget_check } = await P.settings();
  let budget = null;
  if (costCenter && budget_check !== "off") {
    const year = exceptId
      ? Number(String((await db.prepare("SELECT created_at FROM payment_requests WHERE id = ?").get(exceptId))?.created_at || "").slice(0, 4)) || Number((await AP.today()).slice(0, 4))
      : Number((await AP.today()).slice(0, 4));
    budget = await budgetCheck(costCenter, year, amount, exceptId);
    if (budget?.over && budget_check === "block") {
      return { error: `This would take cost centre ${budget.name} to ${await P.amountText(budget.after)} for ${year}, over its budget of ${await P.amountText(budget.budget)} by ${await P.amountText(budget.over_by)}. Ask Finance to raise the budget, or charge another cost centre.` };
    }
  }
  return {
    budget,
    fields: {
      ...w.fields,
      supplier_bill_id: bill ? bill.id : null,
      category,
      payee,
      payee_employee_id: payeeEmployeeId,
      payee_supplier_id: supplierId,
      payee_tin: payeeTin || null,
      payee_address: payeeAddress || null,
      purpose,
      amount,
      invoice_ref: invoiceRef || null,
      invoice_date: invoiceDate || null,
      invoice_amount: invoiceAmount ?? invoiceAmountKnown,
      due_date: due || null,
      cost_center: costCenter,
      preferred_method: method || null,
      purchase_order_id: poId,
    },
  };
}

// The budget line for one request, for the requester and the approvers.
async function budgetOf(row) {
  const { budget_check } = await P.settings();
  if (budget_check === "off" || !row.cost_center || row.source !== "manual") return null;
  const year = Number(String(row.created_at).slice(0, 4));
  const b = await budgetCheck(row.cost_center, year, row.amount, row.id);
  return b ? { ...b, mode: budget_check } : null;
}

router.get(
  "/options",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    const { admin_threshold, skip_manager, skip_finance } = await P.settings();
    const banks = ctx.pays
      ? await db.prepare("SELECT id, bank_name, account_name, account_number, next_check_no, active FROM bank_accounts ORDER BY active DESC, bank_name, account_name").all()
      : [];
    // With booklets recorded, the next check is the lowest unused leaf.
    for (const bk of banks) {
      const leaf = bk.active ? await P.nextLeaf(bk.id) : null;
      if (leaf) {
        bk.next_check_no = leaf.check_no;
        bk.next_booklet_ref = leaf.booklet_ref;
      }
      bk.has_booklets = await P.accountHasBooklets(bk.id);
    }
    const balances = ctx.pays ? await P.bankBalances() : [];
    for (const bk of banks) Object.assign(bk, pickBalance(balances.find((x) => x.id === bk.id)));
    const lowBanks = balances.filter((x) => x.active && x.low).length;
    const waiting = (await inboxRows(ctx)).length;
    const pdcAlerts = ctx.seesAll ? (await P.pdcMonitor()).counts.alerts : 0;
    const toPay = ctx.pays
      ? (await db.prepare("SELECT COUNT(*)::int AS n FROM payment_requests WHERE status IN ('approved','issued')").get()).n
      : 0;
    // Bills overdue or due within the week that nobody has asked to pay yet.
    let billsDue = 0;
    if (ctx.seesAll) {
      const { bills } = await AP.list({ status: "open" });
      billsDue = bills.filter((x) => x.unrequested > 0.005 && x.days_to_due !== null && x.days_to_due <= 7).length;
    }
    // Petty cash: funds this person keeps, and (for Finance/Admin/HR) funds low on cash.
    const myFunds = ctx.employeeId
      ? (await db.prepare("SELECT COUNT(*)::int AS n FROM petty_cash_funds WHERE status = 'active' AND custodian_employee_id = ?").get(ctx.employeeId)).n
      : 0;
    const pettyLow = ctx.seesAll || myFunds ? (await PC.funds({ employeeId: ctx.employeeId, all: ctx.seesAll })).filter((x) => x.low).length : 0;
    const settingsNow = await P.settings();
    let manager = null;
    if (ctx.employeeId && !skip_manager) {
      manager = await db
        .prepare("SELECT m.id, m.first_name || ' ' || m.last_name AS name FROM employees e JOIN employees m ON m.id = e.manager_id WHERE e.id = ?")
        .get(ctx.employeeId);
    }
    res.json({
      me: { admin: ctx.admin, finance: ctx.finance, hr: ctx.hr, seesAll: ctx.seesAll, pays: ctx.pays, employee_id: ctx.employeeId },
      manager: manager || null,
      admin_threshold,
      skip_manager,
      skip_finance,
      categories: Object.entries(P.CATEGORY_LABEL)
        .filter(([k]) => k !== "cash_advance" && k !== "petty_cash")
        .map(([key, label]) => ({ key, label })),
      methods: Object.entries(P.METHOD_LABEL).map(([key, label]) => ({ key, label })),
      bank_accounts: banks,
      pdc_remind_days: settingsNow.pdc_remind_days,
      budget_check: settingsNow.budget_check,
      ewt_codes: await E.codes({ activeOnly: true }),
      ewt_categories: [...E.EWT_CATEGORIES],
      vat_rate: E.VAT_RATE,
      counts: { waiting, to_pay: toPay, pdc: pdcAlerts, low_banks: lowBanks, bills_due: billsDue, petty_low: pettyLow },
      petty_cash: { custodian_of: myFunds },
    });
  })
);

router.get(
  "/mine",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    const rows = await db
      .prepare(
        `SELECT ${LIST_COLUMNS} ${LIST_FROM}
          WHERE r.requested_by = ? OR (?::int IS NOT NULL AND (r.requester_employee_id = ?::int OR r.payee_employee_id = ?::int))
          ORDER BY r.id DESC LIMIT 300`
      )
      .all(ctx.userId, ctx.employeeId, ctx.employeeId, ctx.employeeId);
    res.json(await decorate(rows, ctx));
  })
);

// Pending requests this user could sign now.
async function inboxRows(ctx) {
  if (!ctx.admin && !ctx.finance) {
    if (!ctx.employeeId) return [];
  }
  const rows = await db
    .prepare(
      `SELECT ${LIST_COLUMNS} ${LIST_FROM}
         JOIN payment_request_steps cs ON cs.request_id = r.id AND cs.step_no = r.current_step
        WHERE r.status = 'pending'
          AND (?::boolean OR (cs.step_key = 'finance' AND ?::boolean) OR (cs.step_key = 'manager' AND r.route_manager_id = ANY(?::int[])))
        ORDER BY r.submitted_at`
    )
    .all(ctx.admin, ctx.finance, ctx.managerIds || []);
  const decorated = await decorate(rows, ctx);
  const out = [];
  for (const row of decorated) {
    const verdict = await P.canSign(ctx, row, row.steps);
    if (verdict.ok) out.push(row);
  }
  return out;
}

router.get(
  "/inbox",
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json(await inboxRows(await P.actorOf(req.user)));
  })
);

router.get(
  "/to-pay",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.pays) return res.status(403).json({ error: "Only Finance or an Admin pays out" });
    const rows = await db
      .prepare(`SELECT ${LIST_COLUMNS} ${LIST_FROM} WHERE r.status IN ('approved','issued') ORDER BY COALESCE(r.due_date, '9999'), r.decided_at`)
      .all();
    const out = await decorate(rows, ctx);
    const disb = await liveDisbursements(out.map((r) => r.id));
    res.json(out.map((r) => ({ ...r, disbursement: disb.get(r.id) || null })));
  })
);

async function liveDisbursements(ids) {
  if (!ids.length) return new Map();
  const rows = await db.prepare(`SELECT ${DISB_COLUMNS} ${DISB_FROM} WHERE d.request_id = ANY(?::int[]) AND d.status <> 'voided'`).all(ids);
  return new Map(rows.map((d) => [d.request_id, d]));
}

router.get(
  "/all",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.seesAll) return res.status(403).json({ error: "Only Finance, Admin and HR see every request" });
    const where = ["1=1"];
    const params = [];
    if (req.query.status) {
      where.push("r.status = ?");
      params.push(String(req.query.status));
    }
    if (DATE.test(String(req.query.from || ""))) {
      where.push("r.submitted_at >= ?");
      params.push(String(req.query.from));
    }
    if (DATE.test(String(req.query.to || ""))) {
      where.push("r.submitted_at < (?::date + 1)::text");
      params.push(String(req.query.to));
    }
    if (req.query.q) {
      where.push("(r.reference ILIKE ? OR r.payee ILIKE ? OR r.purpose ILIKE ? OR COALESCE(r.invoice_ref, '') ILIKE ? OR COALESCE(po.po_number, '') ILIKE ?)");
      const q = `%${String(req.query.q).trim()}%`;
      params.push(q, q, q, q, q);
    }
    const rows = await db.prepare(`SELECT ${LIST_COLUMNS} ${LIST_FROM} WHERE ${where.join(" AND ")} ORDER BY r.id DESC LIMIT 500`).all(...params);
    res.json(await decorate(rows, ctx));
  })
);

async function registerRows(query) {
  const where = ["1=1"];
  const params = [];
  if (DATE.test(String(query.from || ""))) {
    where.push("COALESCE(d.released_on, d.check_date, substr(d.issued_at, 1, 10)) >= ?");
    params.push(String(query.from));
  }
  if (DATE.test(String(query.to || ""))) {
    where.push("COALESCE(d.released_on, d.check_date, substr(d.issued_at, 1, 10)) <= ?");
    params.push(String(query.to));
  }
  if (P.METHOD_LABEL[query.method]) {
    where.push("d.method = ?");
    params.push(query.method);
  }
  if (["issued", "released", "cleared", "voided"].includes(query.status)) {
    where.push("d.status = ?");
    params.push(query.status);
  }
  if (Number(query.bank)) {
    where.push("d.bank_account_id = ?");
    params.push(Number(query.bank));
  }
  if (query.q) {
    where.push(
      "(d.voucher_no ILIKE ? OR COALESCE(d.check_no, '') ILIKE ? OR COALESCE(d.reference, '') ILIKE ? OR r.reference ILIKE ? OR r.payee ILIKE ? OR COALESCE(r.invoice_ref, '') ILIKE ? OR EXISTS (SELECT 1 FROM purchase_orders po WHERE po.id = r.purchase_order_id AND po.po_number ILIKE ?))"
    );
    const q = `%${String(query.q).trim()}%`;
    params.push(q, q, q, q, q, q, q);
  }
  return db
    .prepare(
      `SELECT ${DISB_COLUMNS}, r.reference AS request_reference, r.payee, r.purpose, r.category, r.cost_center, r.invoice_ref,
              (SELECT po.po_number FROM purchase_orders po WHERE po.id = r.purchase_order_id) AS po_number,
              (SELECT COUNT(*)::int FROM payment_files f WHERE f.disbursement_id = d.id AND f.kind = 'proof') AS proof_count
         ${DISB_FROM} JOIN payment_requests r ON r.id = d.request_id
        WHERE ${where.join(" AND ")}
        ORDER BY d.id DESC LIMIT 2000`
    )
    .all(...params);
}

router.get(
  "/register",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.seesAll) return res.status(403).json({ error: "Only Finance, Admin and HR see the payment register" });
    const rows = await registerRows(req.query);
    const live = rows.filter((d) => d.status !== "voided");
    const sum = (list) => P.money(list.reduce((s, d) => s + Number(d.amount), 0));
    res.json({
      rows: rows.map((d) => ({ ...d, category_label: P.CATEGORY_LABEL[d.category] || d.category })),
      totals: {
        paid: sum(live.filter((d) => d.status === "released" || d.status === "cleared")),
        outstanding_checks: sum(live.filter((d) => d.status === "issued" || (d.method === "check" && d.status === "released"))),
        issued_not_released: sum(live.filter((d) => d.status === "issued")),
        voided: sum(rows.filter((d) => d.status === "voided")),
        count: live.length,
      },
    });
  })
);

function csvCell(v) {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

router.get(
  "/register.csv",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.seesAll) return res.status(403).json({ error: "Only Finance, Admin and HR see the payment register" });
    const rows = await registerRows(req.query);
    const head = ["Voucher", "RFP", "Payee", "For", "PO no.", "Invoice no.", "Category", "Cost center", "Method", "Bank", "Account", "Check no.", "Check date", "Reference", "Amount", "Status", "Issued by", "Issued at (UTC)", "Released to", "Released on", "Cleared on", "Voided reason"];
    const lines = [head.join(",")];
    for (const d of rows) {
      lines.push(
        [
          d.voucher_no, d.request_reference, d.payee, d.purpose, d.po_number, d.invoice_ref, P.CATEGORY_LABEL[d.category] || d.category, d.cost_center,
          P.METHOD_LABEL[d.method], d.bank_name, d.account_name, d.check_no, d.check_date, d.reference, Number(d.amount).toFixed(2),
          d.status, d.issued_by_name, d.issued_at, d.released_to, d.released_on, d.cleared_on, d.void_reason,
        ].map(csvCell).join(",")
      );
    }
    await logRequestEvent(req, "export_payment_register", { entityType: "disbursements", details: { rows: rows.length, ...req.query } });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="payment-register-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send("\ufeff" + lines.join("\r\n"));
  })
);

// ---- Supplier records ------------------------------------------------------------
//
//   GET  /api/payments/suppliers           everyone: active suppliers for the payee drop-down
//                                          (name, TIN, address). Finance/Admin/HR: every record,
//                                          with bank details and what has been paid to it.
//   POST /api/payments/suppliers           add one (Finance, Admin, HR)
//   PUT  /api/payments/suppliers/:id       change one
//   POST /api/payments/suppliers/import    add the suppliers already named on purchase orders
//                                          and expense receipts that have no record yet

const SUPPLIER_FIELDS = ["name", "tin", "address", "contact_person", "phone", "email", "bank_name", "bank_account_name", "bank_account_no", "notes"];

function readSupplier(body) {
  const x = {};
  for (const k of SUPPLIER_FIELDS) x[k] = clean(body?.[k], k === "notes" || k === "address" ? 600 : 160) || null;
  if (!x.name || x.name.length < 2) return { error: "Type the supplier's name" };
  if (x.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x.email)) return { error: "That e-mail address does not look right" };
  const terms = body?.payment_terms_days;
  x.payment_terms_days = terms === undefined || terms === null || String(terms).trim() === "" ? null : Number(terms);
  if (x.payment_terms_days !== null && (!Number.isInteger(x.payment_terms_days) || x.payment_terms_days < 0 || x.payment_terms_days > 365))
    return { error: "Payment terms must be a whole number of days, 0 to 365" };
  x.status = body?.status === "inactive" ? "inactive" : "active";
  return { fields: x };
}

router.get(
  "/suppliers",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.seesAll) {
      return res.json(await db.prepare("SELECT id, name, tin, address FROM suppliers WHERE status = 'active' ORDER BY lower(name) LIMIT 3000").all());
    }
    const rows = await db
      .prepare(
        `SELECT s.*,
                (SELECT COUNT(*)::int FROM payment_requests r WHERE r.payee_supplier_id = s.id AND r.${LIVE}) AS request_count,
                (SELECT COALESCE(SUM(r.amount), 0) FROM payment_requests r WHERE r.payee_supplier_id = s.id AND r.status = 'paid') AS paid_total,
                (SELECT COALESCE(SUM(r.amount), 0) FROM payment_requests r WHERE r.payee_supplier_id = s.id AND r.status IN ('pending','approved','issued')) AS open_total,
                (SELECT MAX(r.paid_at) FROM payment_requests r WHERE r.payee_supplier_id = s.id AND r.status = 'paid') AS last_paid_at
           FROM suppliers s ORDER BY s.status = 'active' DESC, lower(s.name) LIMIT 3000`
      )
      .all();
    res.json(rows.map((r) => ({ ...r, paid_total: Number(r.paid_total), open_total: Number(r.open_total) })));
  })
);

router.post(
  "/suppliers",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.pays) return res.status(403).json({ error: "Only Finance and Admin add supplier records" });
    const c = readSupplier(req.body);
    if (c.error) return res.status(400).json({ error: c.error });
    const dup = await db.prepare("SELECT id FROM suppliers WHERE lower(btrim(name)) = lower(btrim(?))").get(c.fields.name);
    if (dup) return res.status(400).json({ error: `${c.fields.name} is already a supplier record` });
    const x = c.fields;
    const info = await db
      .prepare(
        `INSERT INTO suppliers (name, tin, address, contact_person, phone, email, bank_name, bank_account_name, bank_account_no, payment_terms_days, status, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(x.name, x.tin, x.address, x.contact_person, x.phone, x.email, x.bank_name, x.bank_account_name, x.bank_account_no, x.payment_terms_days, x.status, x.notes, ctx.userId);
    await logRequestEvent(req, "supplier_create", { entityType: "suppliers", entityId: info.lastInsertRowid, details: { name: x.name } });
    res.status(201).json(await db.prepare("SELECT * FROM suppliers WHERE id = ?").get(info.lastInsertRowid));
  })
);

router.put(
  "/suppliers/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.pays) return res.status(403).json({ error: "Only Finance and Admin change supplier records" });
    const before = await db.prepare("SELECT * FROM suppliers WHERE id = ?").get(Number(req.params.id));
    if (!before) return res.status(404).json({ error: "Supplier record not found" });
    const c = readSupplier(req.body);
    if (c.error) return res.status(400).json({ error: c.error });
    const dup = await db.prepare("SELECT id FROM suppliers WHERE lower(btrim(name)) = lower(btrim(?)) AND id <> ?").get(c.fields.name, before.id);
    if (dup) return res.status(400).json({ error: `${c.fields.name} is already a supplier record` });
    const x = c.fields;
    await db
      .prepare(
        `UPDATE suppliers SET name = ?, tin = ?, address = ?, contact_person = ?, phone = ?, email = ?, bank_name = ?, bank_account_name = ?,
           bank_account_no = ?, payment_terms_days = ?, status = ?, notes = ?, updated_by = ?, updated_at = ? WHERE id = ?`
      )
      .run(x.name, x.tin, x.address, x.contact_person, x.phone, x.email, x.bank_name, x.bank_account_name, x.bank_account_no, x.payment_terms_days, x.status, x.notes, ctx.userId, P.nowUtc(), before.id);
    const changed = {};
    for (const k of [...SUPPLIER_FIELDS, "payment_terms_days", "status"]) if (String(before[k] ?? "") !== String(x[k] ?? "")) changed[k] = { from: before[k], to: x[k] };
    await logRequestEvent(req, "supplier_update", { entityType: "suppliers", entityId: before.id, details: { name: x.name, changed } });
    res.json(await db.prepare("SELECT * FROM suppliers WHERE id = ?").get(before.id));
  })
);

// One click, on purpose rather than at start-up: Finance decides when the
// names already typed on POs and receipts become records. Names are matched
// case-insensitively; the latest TIN and address seen on a receipt are used.
// One supplier's payment requests, newest first: the other half of the link
// from a request to its supplier record.
router.get(
  "/suppliers/:id/requests",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.seesAll) return res.status(403).json({ error: "Only Finance, Admin and HR see a supplier's payments" });
    const rows = await db
      .prepare(
        `SELECT r.id, r.reference, r.amount, r.status, r.purpose, r.invoice_ref, r.submitted_at, r.paid_at, po.po_number
           FROM payment_requests r LEFT JOIN purchase_orders po ON po.id = r.purchase_order_id
          WHERE r.payee_supplier_id = ? ORDER BY r.id DESC LIMIT 200`
      )
      .all(Number(req.params.id));
    res.json(rows);
  })
);

router.post(
  "/suppliers/import",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.pays) return res.status(403).json({ error: "Only Finance and Admin add supplier records" });
    const found = await db
      .prepare(
        `WITH names AS (
           SELECT btrim(vendor_name) AS name, NULL::text AS tin, NULL::text AS address, created_at AS seen FROM purchase_orders WHERE btrim(COALESCE(vendor_name, '')) <> ''
           UNION ALL
           SELECT btrim(supplier_name), NULLIF(btrim(supplier_tin), ''), NULLIF(btrim(supplier_address), ''), COALESCE(expense_date, '') FROM expense_items WHERE btrim(COALESCE(supplier_name, '')) <> ''
         )
         , grouped AS (
           SELECT lower(name) AS key,
                  (array_agg(name ORDER BY seen DESC))[1] AS name,
                  (array_agg(tin ORDER BY seen DESC) FILTER (WHERE tin IS NOT NULL))[1] AS tin,
                  (array_agg(address ORDER BY seen DESC) FILTER (WHERE address IS NOT NULL))[1] AS address
             FROM names GROUP BY lower(name)
         )
         SELECT name, tin, address FROM grouped g
          WHERE NOT EXISTS (SELECT 1 FROM suppliers s WHERE lower(btrim(s.name)) = g.key)
          ORDER BY name`
      )
      .all();
    let added = 0;
    for (const f of found) {
      if (!f.name || f.name.length < 2) continue;
      const info = await db
        .prepare("INSERT INTO suppliers (name, tin, address, created_by, notes) VALUES (?, ?, ?, ?, 'Imported from purchase orders / expense receipts') ON CONFLICT DO NOTHING")
        .run(f.name.slice(0, 160), f.tin ? f.tin.slice(0, 160) : null, f.address ? f.address.slice(0, 600) : null, ctx.userId);
      if (info.changes) added++;
    }
    await logRequestEvent(req, "supplier_import", { entityType: "suppliers", details: { added } });
    res.json({ added });
  })
);

router.get(
  "/purchase-orders",
  requireAuth,
  asyncHandler(async (req, res) => {
    // Finance, Admin and HR pick from every approved or received PO; anyone
    // else only from the POs they raised (the PO module itself is not theirs).
    const ctx = await P.actorOf(req.user);
    const rows = await db
      .prepare(
        `SELECT po.id, po.po_number, po.vendor_name, po.description, po.amount, po.status,
                (SELECT COALESCE(SUM(r.amount), 0) FROM payment_requests r WHERE r.purchase_order_id = po.id AND r.${LIVE}) AS requested,
                (SELECT COALESCE(SUM(r.amount), 0) FROM payment_requests r WHERE r.purchase_order_id = po.id AND r.status = 'paid') AS paid
           FROM purchase_orders po WHERE po.status IN ('approved','received') AND (?::boolean OR po.requested_by = ?) ORDER BY po.id DESC LIMIT 300`
      )
      .all(Boolean(ctx.seesAll), ctx.employeeId || 0);
    res.json(rows);
  })
);

router.get(
  "/settings",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.seesAll) return res.status(403).json({ error: "Only Finance, Admin and HR see payment settings" });
    const s = await P.settings();
    const banks = await db.prepare("SELECT id, bank_name, account_name, account_number, next_check_no, active FROM bank_accounts ORDER BY active DESC, bank_name, account_name").all();
    const balances = await P.bankBalances();
    for (const bk of banks) Object.assign(bk, pickBalance(balances.find((x) => x.id === bk.id)));
    res.json({ ...s, bank_accounts: banks, can_edit_limit: ctx.admin, can_edit_banks: ctx.pays });
  })
);

router.put(
  "/settings",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.admin) return res.status(403).json({ error: "Only an Admin changes the approval settings" });
    const before = await P.settings();
    const limit = req.body?.admin_threshold === undefined ? before.admin_threshold : P.money(req.body.admin_threshold);
    if (!(limit >= 0) || limit > 999999999999) return res.status(400).json({ error: "Type the amount from which Admin must also approve" });
    const skip = req.body?.skip_manager === undefined ? before.skip_manager : Boolean(req.body.skip_manager);
    const skipFin = req.body?.skip_finance === undefined ? before.skip_finance : Boolean(req.body.skip_finance);
    const remind = req.body?.pdc_remind_days === undefined || req.body.pdc_remind_days === "" ? before.pdc_remind_days : Number(req.body.pdc_remind_days);
    if (!Number.isInteger(remind) || remind < 0 || remind > 60) return res.status(400).json({ error: "Reminder days must be a whole number from 0 to 60" });
    const budgetMode = req.body?.budget_check === undefined ? before.budget_check : String(req.body.budget_check);
    if (!["off", "warn", "block"].includes(budgetMode)) return res.status(400).json({ error: "The budget check is off, warn or block" });
    await db
      .prepare("UPDATE payment_settings SET admin_threshold = ?, skip_manager = ?, skip_finance = ?, pdc_remind_days = ?, budget_check = ?, updated_by = ?, updated_at = ? WHERE id = 1")
      .run(limit, skip, skipFin, remind, budgetMode, ctx.userId, P.nowUtc());
    await logRequestEvent(req, "payment_settings", {
      entityType: "payment_settings",
      entityId: 1,
      details: {
        admin_threshold: { from: before.admin_threshold, to: limit },
        skip_manager: { from: before.skip_manager, to: skip },
        skip_finance: { from: before.skip_finance, to: skipFin },
        pdc_remind_days: { from: before.pdc_remind_days, to: remind },
        budget_check: { from: before.budget_check, to: budgetMode },
      },
    });
    res.json(await P.settings());
  })
);

function checkBank(body) {
  const bank_name = clean(body.bank_name, 80);
  const account_name = clean(body.account_name, 120);
  if (bank_name.length < 2) return { error: "Type the bank's name" };
  if (account_name.length < 2) return { error: "Type the account name" };
  const next = clean(body.next_check_no, 20);
  if (next && !/^\d+$/.test(next)) return { error: "The next check number must be digits only" };
  // Balance forwarded and its date go together; the alert level is optional.
  const blank = (v) => v === undefined || v === null || String(v).trim() === "";
  let forwarded = null;
  let asOf = null;
  if (!blank(body.balance_forwarded) || !blank(body.balance_as_of)) {
    forwarded = P.money(String(body.balance_forwarded ?? "").replace(/,/g, ""));
    if (blank(body.balance_forwarded) || !Number.isFinite(forwarded) || Math.abs(forwarded) > 999999999999) return { error: "Type the balance forwarded (the amount in the account on that date)" };
    asOf = String(body.balance_as_of || "").trim();
    if (!DATE.test(asOf)) return { error: "Choose the date of the balance forwarded" };
  }
  let alert = null;
  if (!blank(body.low_balance_alert)) {
    alert = P.money(String(body.low_balance_alert).replace(/,/g, ""));
    if (!(alert >= 0) || alert > 999999999999) return { error: "The low-balance alert must be zero or more" };
  }
  return {
    bank: {
      bank_name, account_name, account_number: clean(body.account_number, 40) || null, next_check_no: next || null, active: body.active !== false,
      balance_forwarded: forwarded, balance_as_of: asOf, low_balance_alert: alert,
    },
  };
}

// The balance fields the bank account lists carry.
function pickBalance(b) {
  if (!b) return { tracked: false, balance: null, low: false };
  const { balance_forwarded, balance_as_of, low_balance_alert, tracked, money_in, money_out, paid_out, uncleared, balance, low, last_reconciled } = b;
  return { balance_forwarded, balance_as_of, low_balance_alert, tracked, money_in, money_out, paid_out, uncleared, balance, low, last_reconciled };
}

router.post(
  "/bank-accounts",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.pays) return res.status(403).json({ error: "Only Finance or an Admin manages bank accounts" });
    const c = checkBank(req.body || {});
    if (c.error) return res.status(400).json({ error: c.error });
    const info = await db
      .prepare(
        `INSERT INTO bank_accounts (bank_name, account_name, account_number, next_check_no, active, balance_forwarded, balance_as_of, low_balance_alert, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(c.bank.bank_name, c.bank.account_name, c.bank.account_number, c.bank.next_check_no, c.bank.active, c.bank.balance_forwarded, c.bank.balance_as_of, c.bank.low_balance_alert, ctx.userId);
    await logRequestEvent(req, "bank_account_add", {
      entityType: "bank_accounts",
      entityId: info.lastInsertRowid,
      details: { bank_name: c.bank.bank_name, account_name: c.bank.account_name, balance_forwarded: c.bank.balance_forwarded, balance_as_of: c.bank.balance_as_of, low_balance_alert: c.bank.low_balance_alert },
    });
    res.status(201).json(await db.prepare("SELECT * FROM bank_accounts WHERE id = ?").get(info.lastInsertRowid));
  })
);

router.put(
  "/bank-accounts/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.pays) return res.status(403).json({ error: "Only Finance or an Admin manages bank accounts" });
    const existing = await db.prepare("SELECT * FROM bank_accounts WHERE id = ?").get(req.params.id);
    if (!existing) return res.status(404).json({ error: "Bank account not found" });
    const c = checkBank({ ...existing, ...req.body });
    if (c.error) return res.status(400).json({ error: c.error });
    const before = await P.bankBalance(existing.id);
    // Once a statement is reconciled, the starting point is fixed.
    const amt = (v) => (v == null ? null : P.money(v));
    const moved = amt(c.bank.balance_forwarded) !== amt(before.balance_forwarded) || (c.bank.balance_as_of || null) !== (before.balance_as_of || null);
    if (moved && before.tracked) {
      const done = await db.prepare("SELECT statement_date FROM bank_reconciliations WHERE bank_account_id = ? AND status = 'completed' ORDER BY statement_date DESC LIMIT 1").get(existing.id);
      if (done) return res.status(400).json({ error: `The balance forwarded cannot change: statements are reconciled up to ${done.statement_date}. Reopen them first.` });
    }
    await db
      .prepare(
        `UPDATE bank_accounts SET bank_name = ?, account_name = ?, account_number = ?, next_check_no = ?, active = ?,
           balance_forwarded = ?, balance_as_of = ?, low_balance_alert = ? WHERE id = ?`
      )
      .run(c.bank.bank_name, c.bank.account_name, c.bank.account_number, c.bank.next_check_no, c.bank.active, c.bank.balance_forwarded, c.bank.balance_as_of, c.bank.low_balance_alert, existing.id);
    P.alertIfNowLow(existing.id, before).catch(() => {});
    await logRequestEvent(req, "bank_account_edit", { entityType: "bank_accounts", entityId: existing.id, details: { before: existing, after: c.bank } });
    res.json(await db.prepare("SELECT * FROM bank_accounts WHERE id = ?").get(existing.id));
  })
);

// ---- Bank ledger ----------------------------------------------------------------
//
//   GET  /api/payments/bank-accounts/:id/ledger   the balance forwarded, every entry and
//                                                 payment since, with the running balance
//   POST /api/payments/bank-accounts/:id/entries  money in or out not paid through Payments
//                                                 (deposit, interest, bank charge, transfer)
//   PUT  /api/payments/bank-entries/:id/void      cancel an entry made in error (kept, with why)

router.get(
  "/bank-accounts/:id/ledger",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.seesAll) return res.status(403).json({ error: "Only Finance, Admin and HR see bank balances" });
    const ledger = await P.bankLedger(req.params.id);
    if (!ledger.account) return res.status(404).json({ error: "Bank account not found" });
    res.json({ ...ledger, can_edit: ctx.pays });
  })
);

router.post(
  "/bank-accounts/:id/entries",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.pays) return res.status(403).json({ error: "Only Finance or an Admin records bank entries" });
    const acct = await P.bankBalance(req.params.id);
    if (!acct) return res.status(404).json({ error: "Bank account not found" });
    if (!acct.tracked) return res.status(400).json({ error: "Set this account's balance forwarded first (Edit the account)" });
    const b = req.body || {};
    const kind = String(b.kind || "");
    if (kind !== "deposit" && kind !== "withdrawal") return res.status(400).json({ error: "Choose money in or money out" });
    const amount = P.money(String(b.amount ?? "").replace(/,/g, ""));
    if (!(amount > 0) || amount > 999999999999) return res.status(400).json({ error: "Type the amount" });
    const date = String(b.entry_date || "").trim();
    if (!DATE.test(date)) return res.status(400).json({ error: "Choose the date" });
    if (date < acct.balance_as_of) {
      return res.status(400).json({ error: `That date is before the balance forwarded (${acct.balance_as_of}), so it is already in that balance` });
    }
    const description = clean(b.description, 200);
    if (description.length < 3) return res.status(400).json({ error: "Say what it is (deposit of collections, bank charge, transfer from…)" });
    const reference = clean(b.reference, 80) || null;
    const info = await db
      .prepare("INSERT INTO bank_entries (bank_account_id, entry_date, kind, amount, description, reference, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(acct.id, date, kind, amount, description, reference, ctx.userId);
    await logRequestEvent(req, "bank_entry_add", { entityType: "bank_entries", entityId: info.lastInsertRowid, details: { bank_account_id: acct.id, kind, amount, entry_date: date, description, reference } });
    if (kind === "withdrawal") P.alertIfNowLow(acct.id, acct).catch(() => {});
    res.status(201).json({ ...(await P.bankLedger(acct.id)), can_edit: true, entry_id: info.lastInsertRowid });
  })
);

router.put(
  "/bank-entries/:id/void",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.pays) return res.status(403).json({ error: "Only Finance or an Admin voids bank entries" });
    const e = await db.prepare("SELECT * FROM bank_entries WHERE id = ?").get(req.params.id);
    if (!e) return res.status(404).json({ error: "Entry not found" });
    if (e.status === "voided") return res.status(400).json({ error: "This entry is already voided" });
    if (e.recon_id) return res.status(400).json({ error: "This entry is on a reconciled bank statement — reopen that reconciliation first" });
    const reason = clean(req.body?.reason, NOTE_MAX);
    if (reason.length < 3) return res.status(400).json({ error: "Say why the entry is voided" });
    const before = await P.bankBalance(e.bank_account_id);
    await db.prepare("UPDATE bank_entries SET status = 'voided', voided_by = ?, voided_at = ?, void_reason = ? WHERE id = ? AND status = 'active'").run(ctx.userId, P.nowUtc(), reason, e.id);
    await logRequestEvent(req, "bank_entry_void", { entityType: "bank_entries", entityId: e.id, details: { bank_account_id: e.bank_account_id, kind: e.kind, amount: Number(e.amount), entry_date: e.entry_date, reason } });
    if (e.kind === "deposit") P.alertIfNowLow(e.bank_account_id, before).catch(() => {});
    res.json({ ...(await P.bankLedger(e.bank_account_id)), can_edit: true });
  })
);

// ---- Voucher tracker -----------------------------------------------------------
//
//   GET /api/payments/vouchers?year=2026   every voucher number of the year in
//   order, with its fate, and any number missing from the sequence. Numbers are
//   handed out one after another and a voided voucher keeps its number, so a
//   gap means a record was removed outside the app.

router.get(
  "/vouchers",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.seesAll) return res.status(403).json({ error: "Only Finance, Admin and HR see the voucher tracker" });
    const years = (await db.prepare("SELECT DISTINCT split_part(voucher_no, '-', 2) AS y FROM disbursements ORDER BY 1 DESC").all()).map((r) => r.y);
    const year = /^\d{4}$/.test(String(req.query.year || "")) ? String(req.query.year) : years[0] || new Date().toISOString().slice(0, 4);
    const rows = await db
      .prepare(
        `SELECT ${DISB_COLUMNS}, r.reference AS request_reference, r.payee, r.purpose,
                split_part(d.voucher_no, '-', 3)::int AS seq,
                (SELECT COUNT(*)::int FROM payment_files f WHERE f.disbursement_id = d.id AND f.kind = 'proof') AS proof_count
           ${DISB_FROM} JOIN payment_requests r ON r.id = d.request_id
          WHERE d.voucher_no LIKE ?
          ORDER BY split_part(d.voucher_no, '-', 3)::int`
      )
      .all(`CV-${year}-%`);
    const have = new Set(rows.map((d) => d.seq));
    const last = rows.length ? rows[rows.length - 1].seq : 0;
    const missing = [];
    for (let n = 1; n <= last; n++) if (!have.has(n)) missing.push(`CV-${year}-${String(n).padStart(4, "0")}`);
    const live = rows.filter((d) => d.status !== "voided");
    res.json({
      year,
      years: years.includes(year) ? years : [year, ...years],
      rows,
      missing,
      counts: {
        total: rows.length,
        voided: rows.length - live.length,
        not_released: live.filter((d) => d.status === "issued").length,
        no_proof: live.filter((d) => d.status !== "issued" && d.proof_count === 0).length,
        first: rows[0]?.voucher_no || null,
        last: rows[rows.length - 1]?.voucher_no || null,
        next: `CV-${year}-${String(last + 1).padStart(4, "0")}`,
      },
    });
  })
);

// ---- Post-dated checks ----------------------------------------------------------
//
//   GET /api/payments/pdc   checks dated later than the day they were issued,
//   not yet cleared or voided, with days to go (or days since their date).

router.get(
  "/pdc",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.seesAll) return res.status(403).json({ error: "Only Finance, Admin and HR see post-dated checks" });
    res.json(await P.pdcMonitor());
  })
);

// ---- Check booklets ---------------------------------------------------------
//
//   GET  /api/payments/booklets              every booklet with its leaf counts and holder ?bank=
//   POST /api/payments/booklets              record a booklet received from the bank (Finance, Admin)
//   GET  /api/payments/booklets/:id          one booklet: custody trail and every leaf's fate
//   PUT  /api/payments/booklets/:id          change its notes, or cancel it
//   POST /api/payments/booklets/:id/move     hand it to someone / somewhere else
//   POST /api/payments/booklets/:id/spoil    record a blank leaf as spoiled / lost

const BOOKLET_SELECT = `SELECT cb.*, b.bank_name, b.account_name, b.account_number, ${P.NAME_SQL("e", "u")} AS created_by_name
  FROM check_booklets cb JOIN bank_accounts b ON b.id = cb.bank_account_id
  LEFT JOIN users u ON u.id = cb.created_by LEFT JOIN employees e ON e.id = u.employee_id`;

async function bookletWithCounts(b) {
  const counts = P.leafCounts(await P.leavesOf(b));
  return { ...b, counts, used_up: counts.available === 0 };
}

router.get(
  "/booklets",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.seesAll) return res.status(403).json({ error: "Only Finance, Admin and HR see the check booklets" });
    const bank = Number(req.query.bank) || null;
    const rows = await db
      .prepare(`${BOOKLET_SELECT} WHERE (?::int IS NULL OR cb.bank_account_id = ?::int) ORDER BY cb.status, cb.received_on DESC, cb.id DESC`)
      .all(bank, bank);
    res.json(await Promise.all(rows.map(bookletWithCounts)));
  })
);

router.post(
  "/booklets",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.pays) return res.status(403).json({ error: "Only Finance or an Admin records check booklets" });
    const b = req.body || {};
    const bankId = Number(b.bank_account_id);
    const bank = bankId ? await db.prepare("SELECT id FROM bank_accounts WHERE id = ?").get(bankId) : null;
    if (!bank) return res.status(400).json({ error: "Choose the bank account the booklet is for" });
    const ref = clean(b.booklet_ref, 60);
    if (ref.length < 1) return res.status(400).json({ error: "Type the booklet's reference / serial number" });
    const first = clean(b.first_no, 20);
    const last = clean(b.last_no, 20);
    if (!/^\d{3,20}$/.test(first) || !/^\d{3,20}$/.test(last)) return res.status(400).json({ error: "Type the first and last check numbers (digits)" });
    if (first.length !== last.length) return res.status(400).json({ error: "The first and last check numbers must have the same number of digits" });
    if (BigInt(last) < BigInt(first)) return res.status(400).json({ error: "The last check number must be after the first" });
    if (BigInt(last) - BigInt(first) + 1n > BigInt(P.MAX_LEAVES)) return res.status(400).json({ error: `A booklet can have at most ${P.MAX_LEAVES} checks` });
    const receivedOn = String(b.received_on || "").trim();
    if (!DATE.test(receivedOn)) return res.status(400).json({ error: "Choose the date it was received" });
    const holder = clean(b.holder, 120);
    if (holder.length < 2) return res.status(400).json({ error: "Who holds it, or where is it kept? (e.g. Finance safe, or a name)" });
    const overlap = await db
      .prepare(
        `SELECT booklet_ref FROM check_booklets WHERE bank_account_id = ? AND status = 'active'
          AND first_no::numeric <= ?::numeric AND last_no::numeric >= ?::numeric LIMIT 1`
      )
      .get(bankId, last, first);
    if (overlap) return res.status(400).json({ error: `Those check numbers overlap booklet ${overlap.booklet_ref} on this account` });
    let id;
    try {
      id = await db.transaction(async () => {
        const info = await db
          .prepare(
            `INSERT INTO check_booklets (bank_account_id, booklet_ref, first_no, last_no, received_on, received_from, holder, notes, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(bankId, ref, first, last, receivedOn, clean(b.received_from, 120) || null, holder, clean(b.notes, NOTE_MAX) || null, ctx.userId);
        await db
          .prepare("INSERT INTO check_booklet_moves (booklet_id, moved_on, from_holder, to_holder, note, recorded_by) VALUES (?, ?, ?, ?, ?, ?)")
          .run(info.lastInsertRowid, receivedOn, clean(b.received_from, 120) || "Bank", holder, "Received", ctx.userId);
        return info.lastInsertRowid;
      })();
    } catch (err) {
      if (err.code === "23505") return res.status(400).json({ error: `Booklet ${ref} is already recorded on this account` });
      throw err;
    }
    await logRequestEvent(req, "check_booklet_add", { entityType: "check_booklets", entityId: id, details: { bank_account_id: bankId, booklet_ref: ref, first_no: first, last_no: last, holder } });
    res.status(201).json(await bookletWithCounts(await db.prepare(`${BOOKLET_SELECT} WHERE cb.id = ?`).get(id)));
  })
);

router.get(
  "/booklets/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.seesAll) return res.status(403).json({ error: "Only Finance, Admin and HR see the check booklets" });
    const b = await db.prepare(`${BOOKLET_SELECT} WHERE cb.id = ?`).get(req.params.id);
    if (!b) return res.status(404).json({ error: "Booklet not found" });
    const leaves = await P.leavesOf(b);
    const moves = await db
      .prepare(
        `SELECT m.*, ${P.NAME_SQL("e", "u")} AS recorded_by_name FROM check_booklet_moves m
           LEFT JOIN users u ON u.id = m.recorded_by LEFT JOIN employees e ON e.id = u.employee_id
          WHERE m.booklet_id = ? ORDER BY m.moved_on, m.id`
      )
      .all(b.id);
    const counts = P.leafCounts(leaves);
    res.json({ ...b, counts, used_up: counts.available === 0, leaves, moves, can_edit: ctx.pays });
  })
);

router.put(
  "/booklets/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.pays) return res.status(403).json({ error: "Only Finance or an Admin changes check booklets" });
    const b = await db.prepare("SELECT * FROM check_booklets WHERE id = ?").get(req.params.id);
    if (!b) return res.status(404).json({ error: "Booklet not found" });
    const status = req.body?.status === "cancelled" ? "cancelled" : req.body?.status === "active" ? "active" : b.status;
    const notes = req.body?.notes === undefined ? b.notes : clean(req.body.notes, NOTE_MAX) || null;
    if (status === "cancelled" && b.status !== "cancelled" && clean(req.body?.reason, NOTE_MAX).length < 3) {
      return res.status(400).json({ error: "Say why the booklet is cancelled (lost, returned to the bank, account closed…)" });
    }
    await db.prepare("UPDATE check_booklets SET status = ?, notes = ? WHERE id = ?").run(status, notes, b.id);
    if (status !== b.status) {
      await db
        .prepare("INSERT INTO check_booklet_moves (booklet_id, moved_on, from_holder, to_holder, note, recorded_by) VALUES (?, ?, ?, ?, ?, ?)")
        .run(b.id, P.nowUtc().slice(0, 10), b.holder, b.holder, status === "cancelled" ? `Cancelled — ${clean(req.body?.reason, NOTE_MAX)}` : "Put back in use", ctx.userId);
    }
    await logRequestEvent(req, "check_booklet_edit", { entityType: "check_booklets", entityId: b.id, details: { booklet_ref: b.booklet_ref, status: { from: b.status, to: status }, reason: clean(req.body?.reason, NOTE_MAX) || null } });
    res.json({ ok: true });
  })
);

router.post(
  "/booklets/:id/move",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.pays) return res.status(403).json({ error: "Only Finance or an Admin records where a booklet goes" });
    const b = await db.prepare("SELECT * FROM check_booklets WHERE id = ?").get(req.params.id);
    if (!b) return res.status(404).json({ error: "Booklet not found" });
    const to = clean(req.body?.to_holder, 120);
    if (to.length < 2) return res.status(400).json({ error: "Who is it handed to, or where is it kept now?" });
    const on = String(req.body?.moved_on || "").trim();
    if (!DATE.test(on)) return res.status(400).json({ error: "Choose the date it moved" });
    const note = clean(req.body?.note, NOTE_MAX) || null;
    await db.transaction(async () => {
      await db.prepare("INSERT INTO check_booklet_moves (booklet_id, moved_on, from_holder, to_holder, note, recorded_by) VALUES (?, ?, ?, ?, ?, ?)").run(b.id, on, b.holder, to, note, ctx.userId);
      await db.prepare("UPDATE check_booklets SET holder = ? WHERE id = ?").run(to, b.id);
    })();
    await logRequestEvent(req, "check_booklet_move", { entityType: "check_booklets", entityId: b.id, details: { booklet_ref: b.booklet_ref, from: b.holder, to, moved_on: on, note } });
    res.json({ ok: true });
  })
);

router.post(
  "/booklets/:id/spoil",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.pays) return res.status(403).json({ error: "Only Finance or an Admin records spoiled checks" });
    const b = await db.prepare("SELECT * FROM check_booklets WHERE id = ?").get(req.params.id);
    if (!b) return res.status(404).json({ error: "Booklet not found" });
    const no = clean(req.body?.check_no, 20);
    if (!/^\d+$/.test(no) || BigInt(no) < BigInt(b.first_no) || BigInt(no) > BigInt(b.last_no)) {
      return res.status(400).json({ error: `Check no. must be between ${b.first_no} and ${b.last_no}` });
    }
    const leaf = (await P.leavesOf(b)).find((l) => Number(l.check_no) === Number(no));
    if (leaf.state !== "available") {
      return res.status(400).json({ error: leaf.state === "spoiled" ? "Already recorded as spoiled" : `Check no. ${leaf.check_no} was issued on ${leaf.voucher_no} — void the payment instead` });
    }
    const reason = clean(req.body?.reason, NOTE_MAX);
    if (reason.length < 3) return res.status(400).json({ error: "Say what happened to it (spoiled, torn, lost…)" });
    await db.prepare("INSERT INTO check_spoiled_leaves (booklet_id, check_no, reason, recorded_by) VALUES (?, ?, ?, ?)").run(b.id, leaf.check_no, reason, ctx.userId);
    await logRequestEvent(req, "check_leaf_spoiled", { entityType: "check_booklets", entityId: b.id, details: { booklet_ref: b.booklet_ref, check_no: leaf.check_no, reason } });
    res.status(201).json({ ok: true });
  })
);

// ---- Filing --------------------------------------------------------------

router.post(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    const body = req.body || {};
    if (body.category === "cash_advance") return res.status(400).json({ error: "Cash advances are requested under Cash Advances; approving one files its payment here" });
    const c = await checkFields(body, ctx);
    if (c.error) return res.status(400).json({ error: c.error });
    let billFile = null;
    if (c.fields.supplier_bill_id) {
      const bf = await db.prepare("SELECT bill_no, file_name, file_mime, file_data FROM supplier_bills WHERE id = ?").get(c.fields.supplier_bill_id);
      if (bf?.file_data) billFile = { name: bf.file_name || `Bill ${bf.bill_no}`, mime: bf.file_mime, bytes: Buffer.byteLength(String(bf.file_data).split(",")[1] || "", "base64"), data: bf.file_data };
    }
    const f = checkFiles(body.files, { required: !billFile, label: "supporting document (invoice, billing or quotation)" });
    if (f.error) return res.status(400).json({ error: f.error });
    if (billFile) f.files.unshift(billFile);

    const { admin_threshold, skip_manager, skip_finance } = await P.settings();
    let manager = null;
    if (ctx.employeeId && !skip_manager) {
      manager = await db.prepare("SELECT m.id FROM employees e JOIN employees m ON m.id = e.manager_id WHERE e.id = ?").get(ctx.employeeId);
    }
    const route = P.buildRoute({ hasManager: Boolean(manager), amount: c.fields.amount, threshold: admin_threshold, skipFinance: skip_finance });
    const newSupplier = await ensureSupplier(c.fields, req, ctx.userId);
    const made = await db.transaction(async () => {
      const m = await P.insertRequest(
        { ...c.fields, source: "manual", requested_by: ctx.userId, requester_employee_id: ctx.employeeId, route_manager_id: manager?.id || null },
        route
      );
      await saveFiles(m.id, f.files, "support", ctx.userId);
      return m;
    })();
    await logRequestEvent(req, "payment_request_file", {
      entityType: "payment_requests",
      entityId: made.id,
      details: {
        reference: made.reference, payee: c.fields.payee, amount: c.fields.amount, category: c.fields.category, route: route.map((s) => s.step_key), documents: f.files.length,
        ...(c.fields.supplier_bill_id ? { supplier_bill_id: c.fields.supplier_bill_id } : {}),
        ...(c.fields.ewt_amount ? { ewt: { atc: c.fields.ewt_atc, rate: c.fields.ewt_rate, base: c.fields.ewt_base, tax: c.fields.ewt_amount } } : {}),
        ...(c.budget?.over ? { over_budget: { cost_center: c.budget.name, budget: c.budget.budget, after: c.budget.after } } : {}),
      },
    });
    P.emailStepPeople(made.id).catch(() => {});
    res.status(201).json({ ...(await loadRow(made.id, ctx)), new_supplier: newSupplier, budget: c.budget });
  })
);

router.get(
  "/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const found = await loadVisible(req, req.params.id);
    if (found.error) return res.status(found.status).json({ error: found.error });
    const { row, ctx, owner } = found;
    const files = await db
      .prepare(
        `SELECT f.id, f.kind, f.name, f.mime, f.bytes, f.disbursement_id, f.created_at, f.uploaded_by, ${P.NAME_SQL("e", "u")} AS uploaded_by_name
           FROM payment_files f LEFT JOIN users u ON u.id = f.uploaded_by LEFT JOIN employees e ON e.id = u.employee_id
          WHERE f.request_id = ? ORDER BY f.id`
      )
      .all(row.id);
    const disbursements = await db.prepare(`SELECT ${DISB_COLUMNS} ${DISB_FROM} WHERE d.request_id = ? ORDER BY d.id`).all(row.id);
    const verdict = row.status === "pending" ? await P.canSign(ctx, row, row.steps) : { ok: false };
    const live = disbursements.find((d) => d.status !== "voided") || null;
    // The match: this request beside its PO and its supplier invoice, and
    // whatever else has been asked for against either.
    const po = row.purchase_order_id ? await poUsage(row.purchase_order_id, row.id) : null;
    const others = row.invoice_ref ? await invoiceUsage(row.payee, row.invoice_ref, row.id, row.payee_supplier_id || null) : [];
    const poOthers = row.purchase_order_id
      ? await db.prepare(`SELECT id, reference, amount, status FROM payment_requests WHERE purchase_order_id = ? AND ${LIVE} AND id <> ? ORDER BY id`).all(row.purchase_order_id, row.id)
      : [];
    res.json({
      ...row,
      files,
      disbursements,
      match: {
        po: po && { ...po, amount: Number(po.amount), requested_elsewhere: Number(po.requested), paid_elsewhere: Number(po.paid), others: poOthers },
        invoice: row.invoice_ref
          ? { ref: row.invoice_ref, date: row.invoice_date, amount: row.invoice_amount == null ? null : Number(row.invoice_amount), others, requested_elsewhere: others.reduce((t, r) => t + Number(r.amount), 0) }
          : null,
      },
      link_problem: await P.linkProblem(row),
      budget: await budgetOf(row),
      bill: row.supplier_bill_id ? await AP.one(row.supplier_bill_id) : null,
      petty_cash: row.source === "petty_cash" ? await PC.forRequest(row.id) : null,
      // The manager is away: who can sign for them today.
      manager_cover: row.status === "pending" && row.steps.find((st) => st.step_no === row.current_step)?.step_key === "manager"
        ? (await D.delegatesOf(row.route_manager_id)).map((c) => ({ name: c.name, ends_on: c.ends_on }))
        : [],
      can_set_withholding: ctx.pays && ["pending", "approved"].includes(row.status) && E.EWT_CATEGORIES.has(row.category),
      can_refile: ctx.pays && !["manual", "petty_cash"].includes(row.source) && ["pending", "approved", "rejected", "cancelled"].includes(row.status),
      can_sign: verdict.ok,
      sign_blocked: row.status === "pending" && !verdict.ok && !owner && (ctx.seesAll || (ctx.managerIds || []).includes(Number(row.route_manager_id))) ? verdict.reason : null,
      can_edit: owner && row.status === "rejected" && row.source === "manual",
      can_cancel:
        (owner && ["pending", "rejected"].includes(row.status)) || (ctx.pays && ["pending", "approved", "rejected"].includes(row.status)),
      can_pay: ctx.pays && !owner && row.status === "approved",
      can_release: ctx.pays && !owner && live?.status === "issued",
      can_clear: ctx.pays && live?.method === "check" && live?.status === "released",
      can_void: ctx.pays && live && ["issued", "released"].includes(live.status),
      can_add_support: (owner && ["pending", "rejected"].includes(row.status)) || (ctx.pays && !["cancelled"].includes(row.status)),
      can_add_proof: ctx.pays && Boolean(live),
    });
  })
);

router.put(
  "/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const found = await loadVisible(req, req.params.id);
    if (found.error) return res.status(found.status).json({ error: found.error });
    const { row, ctx, owner } = found;
    if (!owner) return res.status(403).json({ error: "Only whoever filed it can change and resend it" });
    if (row.status !== "rejected") return res.status(400).json({ error: "Only a returned request can be changed and sent again" });
    if (row.source !== "manual") return res.status(400).json({ error: "This request was made from another record — cancel it and fix that record instead" });
    const c = await checkFields({ ...req.body, category: req.body?.category || row.category }, ctx, row.id);
    if (c.error) return res.status(400).json({ error: c.error });
    const f = checkFiles(req.body?.files, { label: "supporting document" });
    if (f.error) return res.status(400).json({ error: f.error });
    const haveSupport = row.support_count + f.files.length;
    if (haveSupport === 0) return res.status(400).json({ error: "Attach the supporting document (invoice, billing or quotation)" });
    await ensureSupplier(c.fields, req, ctx.userId);

    const { admin_threshold, skip_manager, skip_finance } = await P.settings();
    let manager = null;
    if (ctx.employeeId && !skip_manager) {
      manager = await db.prepare("SELECT m.id FROM employees e JOIN employees m ON m.id = e.manager_id WHERE e.id = ?").get(ctx.employeeId);
    }
    const route = P.buildRoute({ hasManager: Boolean(manager), amount: c.fields.amount, threshold: admin_threshold, skipFinance: skip_finance });
    await db.transaction(async () => {
      const x = c.fields;
      await db
        .prepare(
          `UPDATE payment_requests SET category = ?, payee = ?, payee_employee_id = ?, payee_supplier_id = ?, payee_tin = ?, payee_address = ?, purpose = ?, amount = ?,
             invoice_ref = ?, invoice_date = ?, invoice_amount = ?, due_date = ?, cost_center = ?, preferred_method = ?, purchase_order_id = ?, route_manager_id = ?,
             ewt_atc = ?, ewt_rate = ?, ewt_vat = ?, ewt_base = ?, ewt_amount = ?, supplier_bill_id = ?,
             status = 'pending', current_step = 1, submitted_at = ?, decided_by = NULL, decided_at = NULL, decision_note = NULL
           WHERE id = ? AND status = 'rejected'`
        )
        .run(
          x.category, x.payee, x.payee_employee_id, x.payee_supplier_id, x.payee_tin, x.payee_address, x.purpose, x.amount, x.invoice_ref, x.invoice_date, x.invoice_amount, x.due_date,
          x.cost_center, x.preferred_method, x.purchase_order_id, manager?.id || null,
          x.ewt_atc, x.ewt_rate, x.ewt_vat, x.ewt_base, x.ewt_amount || 0, x.supplier_bill_id,
          P.nowUtc(), row.id
        );
      await P.writeSteps(row.id, route);
      await saveFiles(row.id, f.files, "support", ctx.userId);
    })();
    await logRequestEvent(req, "payment_request_resend", {
      entityType: "payment_requests",
      entityId: row.id,
      details: { reference: row.reference, before: { payee: row.payee, amount: row.amount, purpose: row.purpose }, after: { payee: c.fields.payee, amount: c.fields.amount, purpose: c.fields.purpose } },
    });
    P.emailStepPeople(row.id).catch(() => {});
    res.json(await loadRow(row.id, ctx));
  })
);

router.put(
  "/:id/decision",
  requireAuth,
  asyncHandler(async (req, res) => {
    const decision = req.body?.decision;
    if (!["approved", "rejected"].includes(decision)) return res.status(400).json({ error: "decision must be approved or rejected" });
    const note = String(req.body?.note || "").trim();
    if (note.length > NOTE_MAX) return res.status(400).json({ error: `Keep the note under ${NOTE_MAX} characters` });
    if (decision === "rejected" && note.length < 3) return res.status(400).json({ error: "Say what needs fixing, so the requester knows" });

    const found = await loadVisible(req, req.params.id);
    if (found.error) return res.status(found.status).json({ error: found.error });
    const { row, ctx } = found;
    const verdict = await P.canSign(ctx, row, row.steps);
    if (!verdict.ok) return res.status(403).json({ error: verdict.reason });
    if (decision === "approved") {
      const problem = await P.linkProblem(row);
      if (problem) return res.status(409).json({ error: `${problem}. Return it, or have Finance refresh it from its record.` });
    }
    const step = verdict.step;
    const next = row.steps.find((st) => st.step_no === step.step_no + 1) || null;
    const finished = decision === "rejected" || !next;
    const at = P.nowUtc();
    const ok = await db.transaction(async () => {
      const moved = await db
        .prepare(
          `UPDATE payment_requests SET status = ?, current_step = ?,
             decided_by = CASE WHEN ?::boolean THEN ?::int ELSE decided_by END,
             decided_at = CASE WHEN ?::boolean THEN ? ELSE decided_at END,
             decision_note = CASE WHEN ?::boolean THEN ? ELSE decision_note END
           WHERE id = ? AND status = 'pending' AND current_step = ?`
        )
        .run(
          finished ? decision : "pending",
          decision === "approved" && next ? next.step_no : step.step_no,
          finished, ctx.userId, finished, at, finished, note || null,
          row.id, step.step_no
        );
      if (moved.changes === 0) return false;
      await db
        .prepare("UPDATE payment_request_steps SET status = ?, decided_by = ?, decided_at = ?, note = ?, on_behalf_of = ? WHERE request_id = ? AND step_no = ?")
        .run(decision, ctx.userId, at, note || null,
          step.step_key === "manager" ? D.onBehalfOf({ routeManagerId: row.route_manager_id, signerEmployeeId: ctx.employeeId, actsForIds: ctx.actsFor }) : null,
          row.id, step.step_no);
      if (decision === "approved" && next) {
        await db.prepare("UPDATE payment_request_steps SET status = 'pending' WHERE request_id = ? AND step_no = ?").run(row.id, next.step_no);
      }
      return true;
    })();
    if (!ok) return res.status(409).json({ error: "This request has just been decided by someone else" });

    await logRequestEvent(req, "payment_request_decision", {
      entityType: "payment_requests",
      entityId: row.id,
      details: { reference: row.reference, amount: row.amount, step: step.step_key, decision, note: note || null, outcome: finished ? decision : `moved to ${next.step_key}` },
    });

    const label = P.STEP_LABEL[step.step_key];
    if (decision === "rejected") {
      P.emailRequester(
        row.id,
        (r) => `Payment request ${r.reference} was returned for changes`,
        async (r) =>
          `Payment request ${r.reference} (${r.payee}, ${await P.amountText(r.amount)}) was returned by ${label}.\n\nWhat to fix: ${note}\n\n` +
          (r.source === "manual" ? "Fix it under Payments → My requests and send it again; the approval route starts over." : "Fix the record it came from, or speak to Finance.")
      ).catch(() => {});
    } else if (next) {
      P.emailStepPeople(row.id).catch(() => {});
    } else {
      P.emailFinanceToPay(row.id).catch(() => {});
      P.emailRequester(
        row.id,
        (r) => `Payment request ${r.reference} is approved`,
        async (r) => `Payment request ${r.reference} (${r.payee}, ${await P.amountText(r.amount)}) is fully approved and is with Finance for payment.` + (note ? `\n\nNote: ${note}` : "")
      ).catch(() => {});
    }
    res.json(await loadRow(row.id, ctx));
  })
);

router.put(
  "/:id/withholding",
  requireAuth,
  asyncHandler(async (req, res) => {
    const found = await loadVisible(req, req.params.id);
    if (found.error) return res.status(found.status).json({ error: found.error });
    const { row, ctx } = found;
    if (!ctx.pays) return res.status(403).json({ error: "Only Finance or an Admin sets the withholding tax" });
    if (!["pending", "approved"].includes(row.status)) return res.status(400).json({ error: `This request is ${row.status} — the withholding tax can only change before it is paid` });
    const w = await E.checkEwt(req.body || {}, row.category, Number(row.amount));
    if (w.error) return res.status(400).json({ error: w.error });
    const x = w.fields;
    const r = await db
      .prepare("UPDATE payment_requests SET ewt_atc = ?, ewt_rate = ?, ewt_vat = ?, ewt_base = ?, ewt_amount = ? WHERE id = ? AND status IN ('pending','approved')")
      .run(x.ewt_atc, x.ewt_rate, x.ewt_vat, x.ewt_base, x.ewt_amount, row.id);
    if (!r.changes) return res.status(409).json({ error: "This request has just changed — reload it" });
    await logRequestEvent(req, "payment_withholding", {
      entityType: "payment_requests",
      entityId: row.id,
      details: {
        reference: row.reference,
        before: { atc: row.ewt_atc, rate: row.ewt_rate == null ? null : Number(row.ewt_rate), base: row.ewt_base == null ? null : Number(row.ewt_base), tax: Number(row.ewt_amount) },
        after: { atc: x.ewt_atc, rate: x.ewt_rate, base: x.ewt_base, tax: x.ewt_amount },
        net: P.money(Number(row.amount) - x.ewt_amount),
      },
    });
    res.json(await loadRow(row.id, ctx));
  })
);

router.post(
  "/:id/cancel",
  requireAuth,
  asyncHandler(async (req, res) => {
    const found = await loadVisible(req, req.params.id);
    if (found.error) return res.status(found.status).json({ error: found.error });
    const { row, ctx, owner } = found;
    const reason = clean(req.body?.reason, NOTE_MAX);
    const allowed = (owner && ["pending", "rejected"].includes(row.status)) || (ctx.pays && ["pending", "approved", "rejected"].includes(row.status));
    if (!allowed) {
      return res.status(400).json({
        error: ["issued", "paid"].includes(row.status) ? "A payment has been issued — void it first" : `This request is ${row.status} and cannot be cancelled by you`,
      });
    }
    if (reason.length < 3) return res.status(400).json({ error: "Say why it is being cancelled" });
    const r = await db
      .prepare("UPDATE payment_requests SET status = 'cancelled', cancelled_by = ?, cancelled_at = ?, cancel_reason = ? WHERE id = ? AND status = ?")
      .run(ctx.userId, P.nowUtc(), reason, row.id, row.status);
    if (r.changes === 0) return res.status(409).json({ error: "This request has just changed — reload it" });
    await logRequestEvent(req, "payment_request_cancel", { entityType: "payment_requests", entityId: row.id, details: { reference: row.reference, was: row.status, reason } });
    if (!owner) {
      P.emailRequester(row.id, (x) => `Payment request ${x.reference} was cancelled`, async (x) => `Payment request ${x.reference} (${x.payee}, ${await P.amountText(x.amount)}) was cancelled.\n\nReason: ${reason}`).catch(() => {});
    }
    res.json(await loadRow(row.id, ctx));
  })
);

// Refresh a request made from a cash advance or expense report: cancels it and
// files a fresh one from the record as it stands now. Used when the record has
// changed under it, or to file again after a return (an automatic request
// cannot be edited, and nothing else would ever file it again).
router.post(
  "/:id/refile",
  requireAuth,
  asyncHandler(async (req, res) => {
    const found = await loadVisible(req, req.params.id);
    if (found.error) return res.status(found.status).json({ error: found.error });
    const { row, ctx } = found;
    if (!ctx.pays) return res.status(403).json({ error: "Only Finance or an Admin files a request again" });
    if (row.source === "manual") return res.status(400).json({ error: "Only a request made from a cash advance or expense report is filed again from it" });
    if (row.source === "petty_cash") return res.status(400).json({ error: "Cancel it, then ask again from Payments → Petty cash: its vouchers are freed when it is cancelled" });
    if (["issued", "paid"].includes(row.status)) return res.status(400).json({ error: "A payment has been issued on it — void it first" });
    if (row.status === "cancelled") {
      const col = row.source === "cash_advance" ? "cash_advance_id" : "expense_report_id";
      const id = row[col];
      const live = id ? await db.prepare(`SELECT reference FROM payment_requests WHERE ${col} = ? AND status <> 'cancelled' AND id <> ?`).get(id, row.id) : null;
      if (live) return res.status(400).json({ error: `${live.reference} is already filed for the same record` });
    }
    const problem = await P.linkProblem(row);
    const out = await P.refileRequest(row, ctx.userId, `Filed again from its record${problem ? `: ${problem}` : ""}`);
    if (out.error) return res.status(400).json({ error: out.error });
    await logRequestEvent(req, "payment_request_refile", { entityType: "payment_requests", entityId: row.id, details: { reference: row.reference, problem, refiled: out.refiled } });
    if (!out.refiled) {
      return res.json({ ok: true, refiled: null, message: `${problem ? `${problem}. ` : ""}Nothing is owed on the record now, so no new request was filed.` });
    }
    const fresh = await db.prepare("SELECT id, reference FROM payment_requests WHERE id = ?").get(out.refiled);
    res.json({ ok: true, refiled: fresh });
  })
);

router.post(
  "/:id/files",
  requireAuth,
  asyncHandler(async (req, res) => {
    const found = await loadVisible(req, req.params.id);
    if (found.error) return res.status(found.status).json({ error: found.error });
    const { row, ctx, owner } = found;
    const kind = req.body?.kind === "proof" ? "proof" : "support";
    let disbursementId = null;
    if (kind === "proof") {
      if (!ctx.pays) return res.status(403).json({ error: "Only Finance or an Admin adds proof of payment" });
      const live = await db.prepare("SELECT id FROM disbursements WHERE request_id = ? AND status <> 'voided'").get(row.id);
      if (!live) return res.status(400).json({ error: "Record the payment first, then attach its proof" });
      disbursementId = live.id;
    } else {
      const ok = (owner && ["pending", "rejected"].includes(row.status)) || (ctx.pays && row.status !== "cancelled");
      if (!ok) return res.status(403).json({ error: "Documents can no longer be added to this request" });
    }
    const f = checkFiles(req.body?.files, { required: true, label: kind === "proof" ? "proof of payment" : "supporting document" });
    if (f.error) return res.status(400).json({ error: f.error });
    await saveFiles(row.id, f.files, kind, ctx.userId, disbursementId);
    await logRequestEvent(req, "payment_file_add", { entityType: "payment_requests", entityId: row.id, details: { reference: row.reference, kind, files: f.files.map((x) => x.name) } });
    res.status(201).json({ ok: true });
  })
);

router.get(
  "/:id/files/:fileId",
  requireAuth,
  asyncHandler(async (req, res) => {
    const found = await loadVisible(req, req.params.id);
    if (found.error) return res.status(found.status).json({ error: found.error });
    const f = await db.prepare("SELECT id, name, mime, data FROM payment_files WHERE id = ? AND request_id = ?").get(req.params.fileId, found.row.id);
    if (!f) return res.status(404).json({ error: "File not found" });
    res.json(f);
  })
);

router.delete(
  "/:id/files/:fileId",
  requireAuth,
  asyncHandler(async (req, res) => {
    const found = await loadVisible(req, req.params.id);
    if (found.error) return res.status(found.status).json({ error: found.error });
    const { row, ctx } = found;
    const f = await db.prepare("SELECT id, kind, name, uploaded_by, disbursement_id FROM payment_files WHERE id = ? AND request_id = ?").get(req.params.fileId, row.id);
    if (!f) return res.status(404).json({ error: "File not found" });
    // Once paid, the papers are the record: nothing comes off.
    if (["paid", "cancelled"].includes(row.status)) return res.status(400).json({ error: `The request is ${row.status} — its documents are kept as the record` });
    if (f.kind === "proof") {
      const d = await db.prepare("SELECT status FROM disbursements WHERE id = ?").get(f.disbursement_id);
      if (d && d.status !== "issued") return res.status(400).json({ error: "Proof of a released payment is kept as the record" });
    }
    if (Number(f.uploaded_by) !== Number(ctx.userId) && !ctx.admin) return res.status(403).json({ error: "Only whoever uploaded it can remove it" });
    if (f.kind === "support" && row.status !== "rejected" && row.status !== "pending") return res.status(400).json({ error: "Supporting documents stay once the request is approved" });
    // Once someone has signed on the strength of them, they stay: a signature
    // must still point at the papers it approved. A return unlocks them.
    if (f.kind === "support" && row.status === "pending" && (row.steps || []).some((st) => st.status === "approved" && st.decided_by)) {
      return res.status(400).json({ error: "Someone has already signed on these documents — add a corrected one instead, or have it returned" });
    }
    await db.prepare("DELETE FROM payment_files WHERE id = ?").run(f.id);
    await logRequestEvent(req, "payment_file_remove", { entityType: "payment_requests", entityId: row.id, details: { reference: row.reference, kind: f.kind, name: f.name } });
    res.json({ ok: true });
  })
);

// ---- Paying ---------------------------------------------------------------

// "000123" -> "000124", keeping the width.
function bumpCheckNo(no) {
  if (!/^\d+$/.test(String(no || ""))) return null;
  const next = String(BigInt(no) + 1n);
  return next.padStart(String(no).length, "0");
}

async function markPaid(requestId, at, req) {
  await db.prepare("UPDATE payment_requests SET status = 'paid', paid_at = ? WHERE id = ?").run(at, requestId);
  const r = await db.prepare("SELECT reference, expense_report_id, source FROM payment_requests WHERE id = ?").get(requestId);
  if (r?.expense_report_id && r.source === "expense_report") {
    const done = await db.prepare("UPDATE expense_reports SET status = 'reimbursed' WHERE id = ? AND status = 'approved'").run(r.expense_report_id);
    // The report changed because of the payment: say so on the report's trail.
    if (done.changes && req) {
      await logRequestEvent(req, "expense_report_reimbursed", { entityType: "expense_report", entityId: r.expense_report_id, details: { by_payment: r.reference } });
    }
  }
}

async function emailPaid(requestId, d) {
  P.emailRequester(
    requestId,
    (r) => `Paid: ${r.reference} — ${r.payee}`,
    async (r) =>
      `Payment request ${r.reference} (${r.payee}, ${await P.amountText(d.amount)}) has been paid by ${P.METHOD_LABEL[d.method].toLowerCase()}` +
      (d.method === "check" ? ` — check no. ${d.check_no}` : d.reference ? ` — reference ${d.reference}` : "") +
      (d.released_to ? `, received by ${d.released_to}` : "") +
      ` on ${d.released_on}.\n\nVoucher: ${d.voucher_no}`
  ).catch(() => {});
}

router.post(
  "/:id/disburse",
  requireAuth,
  asyncHandler(async (req, res) => {
    const found = await loadVisible(req, req.params.id);
    if (found.error) return res.status(found.status).json({ error: found.error });
    const { row, ctx, owner } = found;
    if (!ctx.pays) return res.status(403).json({ error: "Only Finance or an Admin pays out" });
    if (owner) return res.status(403).json({ error: "You cannot pay out a request you filed or are being paid by — someone else in Finance has to" });
    if (row.status !== "approved") return res.status(400).json({ error: row.status === "pending" ? "It is still on its approval route" : `This request is ${row.status}` });
    {
      const problem = await P.linkProblem(row);
      if (problem) return res.status(409).json({ error: `${problem}, so it cannot be paid as it stands. Refresh it from its record or cancel it.` });
    }

    const b = req.body || {};
    const method = String(b.method || "");
    if (!P.METHOD_LABEL[method]) return res.status(400).json({ error: "Choose check, bank transfer or cash" });
    // What goes out: the amount less any tax withheld (kept for the BIR).
    const payAmount = E.netOf(row);
    const notes = clean(b.notes, NOTE_MAX) || null;
    let bankId = null;
    let checkNo = null;
    let checkDate = null;
    let reference = null;
    let booklet = null;
    if (method === "check" || method === "bank_transfer") {
      bankId = Number(b.bank_account_id);
      const bank = bankId ? await db.prepare("SELECT id, active, next_check_no FROM bank_accounts WHERE id = ?").get(bankId) : null;
      if (!bank) return res.status(400).json({ error: "Choose the bank account it is paid from" });
      if (!bank.active) return res.status(400).json({ error: "That bank account is closed" });
    }
    if (method === "check") {
      checkNo = clean(b.check_no, 20);
      if (!/^\d{3,20}$/.test(checkNo)) return res.status(400).json({ error: "Type the check number (digits)" });
      checkDate = String(b.check_date || "").trim();
      if (!DATE.test(checkDate)) return res.status(400).json({ error: "Choose the check date" });
      const used = await db.prepare("SELECT voucher_no, status FROM disbursements WHERE bank_account_id = ? AND method = 'check' AND check_no::numeric = ?::numeric").get(bankId, checkNo);
      if (used) return res.status(400).json({ error: `Check no. ${checkNo} on this account was already used (${used.voucher_no}${used.status === "voided" ? ", voided" : ""})` });
      // Once an account's booklets are recorded, every check must come out of one.
      if (await P.accountHasBooklets(bankId)) {
        booklet = await P.bookletFor(bankId, checkNo);
        if (!booklet) return res.status(400).json({ error: `Check no. ${checkNo} is not in any recorded booklet for this account — record the booklet under Payments → Check booklets` });
        checkNo = checkNo.padStart(String(booklet.first_no).length, "0");
        const spoiled = await db.prepare("SELECT reason FROM check_spoiled_leaves WHERE booklet_id = ? AND check_no = ?").get(booklet.id, checkNo);
        if (spoiled) return res.status(400).json({ error: `Check no. ${checkNo} was recorded as spoiled (${spoiled.reason})` });
      }
    } else {
      reference = clean(b.reference, 80) || null;
      if (method === "bank_transfer" && !reference) return res.status(400).json({ error: "Type the transfer reference number" });
    }
    // A transfer or cash payment is paid the moment it is recorded, so it
    // needs who received it, when, and the proof now. A check is issued
    // first and released later.
    let releasedTo = null;
    let releasedOn = null;
    let proof = { files: [] };
    if (method !== "check") {
      releasedTo = clean(b.released_to, 120);
      if (method === "cash" && releasedTo.length < 2) return res.status(400).json({ error: "Who received the cash?" });
      releasedTo = releasedTo || row.payee;
      releasedOn = String(b.released_on || "").trim();
      if (!DATE.test(releasedOn)) return res.status(400).json({ error: "Choose the date it was paid" });
      proof = checkFiles(b.files, { required: true, label: method === "cash" ? "proof of payment (signed voucher or acknowledgement receipt)" : "proof of payment (transfer confirmation)" });
      if (proof.error) return res.status(400).json({ error: proof.error });
    } else if (Array.isArray(b.files) && b.files.length) {
      proof = checkFiles(b.files, { label: "proof of payment" });
      if (proof.error) return res.status(400).json({ error: proof.error });
    }

    const at = P.nowUtc();
    const bankBefore = bankId ? await P.bankBalance(bankId) : null;
    let made;
    try {
      made = await db.transaction(async () => {
        const voucher = await P.nextNumber("disbursements", "voucher_no", "CV");
        const info = await db
          .prepare(
            `INSERT INTO disbursements (request_id, voucher_no, method, amount, bank_account_id, check_no, check_date, reference, status,
               issued_by, issued_at, released_to, released_on, released_by, released_at, notes, booklet_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            row.id, voucher, method, payAmount, bankId, checkNo, checkDate, reference, method === "check" ? "issued" : "released",
            ctx.userId, at, releasedTo, releasedOn, method === "check" ? null : ctx.userId, method === "check" ? null : at, notes, booklet?.id || null
          );
        const moved = await db.prepare("UPDATE payment_requests SET status = ? WHERE id = ? AND status = 'approved'").run(method === "check" ? "issued" : "paid", row.id);
        if (moved.changes === 0) throw Object.assign(new Error("changed"), { conflict: true });
        if (method !== "check") await markPaid(row.id, at, req);
        if (method === "check") {
          const bank = await db.prepare("SELECT next_check_no FROM bank_accounts WHERE id = ?").get(bankId);
          if (!bank.next_check_no || bank.next_check_no === checkNo || (/^\d+$/.test(bank.next_check_no) && BigInt(checkNo) >= BigInt(bank.next_check_no))) {
            await db.prepare("UPDATE bank_accounts SET next_check_no = ? WHERE id = ?").run(bumpCheckNo(checkNo), bankId);
          }
        }
        await saveFiles(row.id, proof.files, "proof", ctx.userId, info.lastInsertRowid);
        return { id: info.lastInsertRowid, voucher };
      })();
    } catch (err) {
      if (err.conflict) return res.status(409).json({ error: "This request has just changed — reload it" });
      if (err.code === "23505") return res.status(409).json({ error: "That check number or payment was just recorded by someone else — reload" });
      throw err;
    }
    await logRequestEvent(req, "payment_disburse", {
      entityType: "disbursements",
      entityId: made.id,
      details: { reference: row.reference, voucher_no: made.voucher, method, amount: payAmount, ...(Number(row.ewt_amount) ? { gross: Number(row.amount), ewt: Number(row.ewt_amount), atc: row.ewt_atc } : {}), bank_account_id: bankId, check_no: checkNo, check_date: checkDate, transfer_ref: reference, released_to: releasedTo, released_on: releasedOn, proof: proof.files.length },
    });
    if (bankId) P.alertIfNowLow(bankId, bankBefore).catch(() => {});
    if (method !== "check") {
      emailPaid(row.id, { amount: payAmount, method, reference, released_to: releasedTo, released_on: releasedOn, voucher_no: made.voucher });
    } else {
      P.emailRequester(
        row.id,
        (r) => `Check prepared: ${r.reference} — ${r.payee}`,
        async (r) => `A check has been prepared for payment request ${r.reference}: check no. ${checkNo} dated ${checkDate}, ${await P.amountText(r.amount)}, payable to ${r.payee}.\n\nVoucher: ${made.voucher}. Finance will record when it is released.`
      ).catch(() => {});
    }
    res.status(201).json(await loadRow(row.id, ctx));
  })
);

async function loadDisbursement(req) {
  const d = await db.prepare("SELECT * FROM disbursements WHERE id = ?").get(req.params.id);
  if (!d) return { status: 404, error: "Payment not found" };
  const found = await loadVisible(req, d.request_id);
  if (found.error) return found;
  if (!found.ctx.pays) return { status: 403, error: "Only Finance or an Admin records payments" };
  return { ...found, d };
}

router.put(
  "/disbursements/:id/release",
  requireAuth,
  asyncHandler(async (req, res) => {
    const found = await loadDisbursement(req);
    if (found.error) return res.status(found.status).json({ error: found.error });
    const { d, row, ctx, owner } = found;
    if (owner) return res.status(403).json({ error: "You cannot release a payment you filed or are being paid by" });
    if (d.status !== "issued") return res.status(400).json({ error: `This check is already ${d.status}` });
    const releasedTo = clean(req.body?.released_to, 120);
    if (releasedTo.length < 2) return res.status(400).json({ error: "Who received the check?" });
    const releasedOn = String(req.body?.released_on || "").trim();
    if (!DATE.test(releasedOn)) return res.status(400).json({ error: "Choose the date it was released" });
    const have = (await db.prepare("SELECT COUNT(*)::int AS n FROM payment_files WHERE disbursement_id = ? AND kind = 'proof'").get(d.id)).n;
    const proof = checkFiles(req.body?.files, { required: have === 0, label: "proof of payment (signed voucher or official receipt)" });
    if (proof.error) return res.status(400).json({ error: proof.error });
    const at = P.nowUtc();
    const ok = await db.transaction(async () => {
      const r = await db
        .prepare("UPDATE disbursements SET status = 'released', released_to = ?, released_on = ?, released_by = ?, released_at = ? WHERE id = ? AND status = 'issued'")
        .run(releasedTo, releasedOn, ctx.userId, at, d.id);
      if (r.changes === 0) return false;
      await markPaid(row.id, at, req);
      await saveFiles(row.id, proof.files, "proof", ctx.userId, d.id);
      return true;
    })();
    if (!ok) return res.status(409).json({ error: "This check has just changed — reload it" });
    await logRequestEvent(req, "payment_release", { entityType: "disbursements", entityId: d.id, details: { reference: row.reference, voucher_no: d.voucher_no, check_no: d.check_no, released_to: releasedTo, released_on: releasedOn, proof: proof.files.length } });
    emailPaid(row.id, { ...d, released_to: releasedTo, released_on: releasedOn });
    res.json(await loadRow(row.id, ctx));
  })
);

router.put(
  "/disbursements/:id/clear",
  requireAuth,
  asyncHandler(async (req, res) => {
    const found = await loadDisbursement(req);
    if (found.error) return res.status(found.status).json({ error: found.error });
    const { d, row, ctx } = found;
    if (d.method !== "check" || d.status !== "released") return res.status(400).json({ error: "Only a released check can be marked cleared" });
    const clearedOn = String(req.body?.cleared_on || "").trim();
    if (!DATE.test(clearedOn)) return res.status(400).json({ error: "Choose the date it cleared" });
    const r = await db.prepare("UPDATE disbursements SET status = 'cleared', cleared_on = ?, cleared_by = ? WHERE id = ? AND status = 'released'").run(clearedOn, ctx.userId, d.id);
    if (r.changes === 0) return res.status(409).json({ error: "This check has just changed — reload it" });
    await logRequestEvent(req, "payment_clear", { entityType: "disbursements", entityId: d.id, details: { reference: row.reference, voucher_no: d.voucher_no, check_no: d.check_no, cleared_on: clearedOn } });
    res.json(await loadRow(row.id, ctx));
  })
);

router.put(
  "/disbursements/:id/void",
  requireAuth,
  asyncHandler(async (req, res) => {
    const found = await loadDisbursement(req);
    if (found.error) return res.status(found.status).json({ error: found.error });
    const { d, row, ctx } = found;
    if (!["issued", "released"].includes(d.status)) return res.status(400).json({ error: d.status === "cleared" ? "A cleared check has left the bank and cannot be voided" : "Already voided" });
    if (d.recon_id) return res.status(400).json({ error: "This payment is on a reconciled bank statement — reopen that reconciliation first" });
    const reason = clean(req.body?.reason, NOTE_MAX);
    if (reason.length < 3) return res.status(400).json({ error: "Say why it is voided (spoiled, lost, stale, wrong amount…)" });
    const ok = await db.transaction(async () => {
      const r = await db.prepare("UPDATE disbursements SET status = 'voided', voided_by = ?, voided_at = ?, void_reason = ? WHERE id = ? AND status = ?").run(ctx.userId, P.nowUtc(), reason, d.id, d.status);
      if (r.changes === 0) return false;
      // Back to approved, ready to be paid again.
      await db.prepare("UPDATE payment_requests SET status = 'approved', paid_at = NULL WHERE id = ? AND status IN ('issued','paid')").run(row.id);
      if (row.expense_report_id && row.source === "expense_report") {
        const back = await db.prepare("UPDATE expense_reports SET status = 'approved' WHERE id = ? AND status = 'reimbursed'").run(row.expense_report_id);
        if (back.changes) {
          await logRequestEvent(req, "expense_report_unreimbursed", { entityType: "expense_report", entityId: row.expense_report_id, details: { by_void_of: d.voucher_no, reference: row.reference } });
        }
      }
      return true;
    })();
    if (!ok) return res.status(409).json({ error: "This payment has just changed — reload it" });
    await logRequestEvent(req, "payment_void", { entityType: "disbursements", entityId: d.id, details: { reference: row.reference, voucher_no: d.voucher_no, method: d.method, check_no: d.check_no, was: d.status, amount: d.amount, reason } });
    res.json(await loadRow(row.id, ctx));
  })
);

module.exports = router;
