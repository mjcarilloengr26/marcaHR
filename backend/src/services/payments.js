const db = require("../db");
const { companyName } = require("./branding");
const { sendMail } = require("../mailer");
const { appTimezone } = require("./timezone");
const { logEvent } = require("./auditLog");
const D = require("./delegation");

// Payments: request for payment (RFP) -> approval route -> disbursement.
//
// The route, one step per row in payment_request_steps:
//   manager  the requester's manager (employees.manager_id), fixed on the
//            request when it is filed (route_manager_id). Left out when the
//            requester has no manager. For a request made automatically from
//            an approved cash advance or expense report, this step is already
//            signed off by whoever approved that record.
//   finance  anyone in Finance — a Finance department or "finance" in the
//            position, the same test DTRs and Reports use, since Finance is a
//            department here and not a role. Admins can act for Finance.
//   admin    an Admin, only when the amount is at or above the limit in
//            payment_settings (PHP 50,000 by default, editable).
//
// Controls:
//   - Nobody approves their own request: not who filed it, not the employee
//     it is for, not the payee employee.
//   - One person signs one step. Someone who approved an earlier step cannot
//     approve a later one, unless nobody else is able to (a one-admin office).
//   - A rejection ends the route; the requester fixes it and sends it again,
//     which starts the route over.
//   - Only Finance or an Admin pays out, never the requester.
//   - Releasing a payment needs proof of payment (signed voucher or receipt,
//     deposit slip, transfer screenshot).
//   - A check number is used once per bank account, even when the check is
//     voided, so the check register has no gaps.

const STEP_LABEL = { manager: "Manager", finance: "Finance", admin: "Admin" };
const CATEGORY_LABEL = {
  supplier: "Supplier / purchase",
  bill: "Bill (utilities, rent, services)",
  cash_advance: "Cash advance",
  reimbursement: "Reimbursement",
  payroll: "Payroll",
  government: "Government (tax, SSS, PhilHealth, Pag-IBIG)",
  other: "Other",
  petty_cash: "Petty cash fund",
};
const METHOD_LABEL = { check: "Check", bank_transfer: "Bank transfer", cash: "Cash" };

const NAME_SQL = (e, u) =>
  `COALESCE(NULLIF(TRIM(COALESCE(${e}.first_name, '') || ' ' || COALESCE(${e}.last_name, '')), ''), ${u}.email)`;
const FINANCE_SQL = (e, d) => `lower(COALESCE(${d}.name, '') || ' ' || COALESCE(${e}.position, '')) LIKE '%finance%'`;

function nowUtc() {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

// skip_manager: an Admin can switch the manager step off, so a request goes
// straight to Finance. Requests made from an approved cash advance or expense
// report keep their pre-signed manager step either way — it waits on nobody
// and records who approved the record behind it.
async function settings() {
  const row = await db.prepare("SELECT admin_threshold, skip_manager, skip_finance, pdc_remind_days, budget_check FROM payment_settings WHERE id = 1").get();
  return {
    admin_threshold: row ? Number(row.admin_threshold) : 50000,
    skip_manager: Boolean(row?.skip_manager),
    skip_finance: Boolean(row?.skip_finance),
    pdc_remind_days: row?.pdc_remind_days == null ? 3 : Number(row.pdc_remind_days),
    budget_check: ["off", "warn", "block"].includes(row?.budget_check) ? row.budget_check : "warn",
  };
}

// Who this user is, for the payment rules.
async function actorOf(user) {
  const ctx = { userId: user.id, role: user.role, employeeId: user.employee_id || null, admin: user.role === "admin", hr: user.role === "hr", finance: false };
  if (user.employee_id) {
    const r = await db
      .prepare(
        `SELECT ${FINANCE_SQL("e", "d")} AS finance FROM employees e LEFT JOIN departments d ON d.id = e.department_id WHERE e.id = ?`
      )
      .get(user.employee_id);
    ctx.finance = Boolean(r?.finance);
  }
  // The manager steps this user may sign: their own, and those of anyone
  // they stand in for today (approval delegation).
  ctx.actsFor = await D.actsFor(ctx.employeeId);
  ctx.managerIds = ctx.employeeId ? [Number(ctx.employeeId), ...ctx.actsFor] : [];
  // Finance and Admin run payments; HR follows every peso too (read only).
  ctx.seesAll = ctx.admin || ctx.finance || ctx.hr;
  ctx.pays = ctx.admin || ctx.finance;
  return ctx;
}

// Is this user on the requesting side of the request?
function isOwner(ctx, row) {
  return (
    Number(row.requested_by) === Number(ctx.userId) ||
    (ctx.employeeId != null && (Number(row.requester_employee_id) === Number(ctx.employeeId) || Number(row.payee_employee_id) === Number(ctx.employeeId)))
  );
}

// Who may act at a step, by role alone (before the owner and one-step rules).
function fitsStep(ctx, row, step) {
  if (!step) return false;
  if (ctx.admin) return true;
  if (step.step_key === "manager") return (ctx.managerIds || []).includes(Number(row.route_manager_id));
  if (step.step_key === "finance") return ctx.finance;
  return false;
}

// Everyone who could sign a step: [{ id (user id), name, email }].
async function stepPeople(step, row) {
  const name = NAME_SQL("e", "u");
  let people;
  if (step.step_key === "manager") {
    people = await db
      .prepare(`SELECT u.id, ${name} AS name, COALESCE(u.email, e.email) AS email FROM employees e LEFT JOIN users u ON u.employee_id = e.id WHERE e.id = ?`)
      .all(row.route_manager_id || 0);
    // Whoever stands in for the manager today can sign too, and is told.
    for (const d of await D.delegatesOf(row.route_manager_id)) {
      if (d.user_id && !people.some((p) => Number(p.id) === Number(d.user_id))) people.push({ id: d.user_id, name: `${d.name} (for the manager)`, email: d.email });
    }
  } else if (step.step_key === "finance") {
    // Finance staff and every Admin: an Admin can do all Finance does in
    // payments and disbursements, so they are told when Finance is needed —
    // and a company with nobody in Finance still has someone notified.
    people = await db
      .prepare(
        `SELECT DISTINCT u.id, ${name} AS name, u.email FROM users u LEFT JOIN employees e ON e.id = u.employee_id
           LEFT JOIN departments d ON d.id = e.department_id
          WHERE u.role = 'admin' OR (e.id IS NOT NULL AND ${FINANCE_SQL("e", "d")}) ORDER BY name`
      )
      .all();
  } else {
    people = await db.prepare(`SELECT u.id, ${name} AS name, u.email FROM users u LEFT JOIN employees e ON e.id = u.employee_id WHERE u.role = 'admin' ORDER BY name`).all();
  }
  return people;
}

// People who could sign this step and are allowed to: not the requester side,
// and not someone who signed an earlier step.
async function eligibleFor(step, row, steps) {
  const earlier = new Set(steps.filter((st) => st.step_no < step.step_no && st.decided_by).map((st) => Number(st.decided_by)));
  const ownerIds = new Set([Number(row.requested_by)]);
  const ownerEmployees = new Set([row.requester_employee_id, row.payee_employee_id].filter(Boolean).map(Number));
  const people = await stepPeople(step, row);
  const empOf = new Map(
    (await db.prepare("SELECT id, employee_id FROM users WHERE id = ANY(?::int[])").all(people.map((p) => p.id).filter(Boolean))).map((u) => [u.id, u.employee_id])
  );
  const notOwner = (p) => p.id && !ownerIds.has(Number(p.id)) && !ownerEmployees.has(Number(empOf.get(p.id)));
  return {
    strict: people.filter((p) => notOwner(p) && !earlier.has(Number(p.id))),
    loose: people.filter(notOwner),
  };
}

// Can this user sign the current step? Returns { ok } or { ok:false, reason }.
async function canSign(ctx, row, steps) {
  const step = steps.find((st) => st.step_no === row.current_step) || null;
  if (row.status !== "pending" || !step) return { ok: false, reason: `This request is ${row.status}` };
  if (isOwner(ctx, row)) return { ok: false, reason: "You cannot approve a payment you asked for or are being paid" };
  if (!fitsStep(ctx, row, step)) {
    const now = STEP_LABEL[step.step_key];
    const signed = steps.find((st) => st.step_no < step.step_no && Number(st.decided_by) === Number(ctx.userId));
    if (signed) return { ok: false, reason: `You signed the ${STEP_LABEL[signed.step_key]} step. It is now with ${now}.` };
    if (steps.some((st) => st.step_no > step.step_no && fitsStep(ctx, row, st))) return { ok: false, reason: `This request is waiting for ${now} — it reaches you after that` };
    return { ok: false, reason: `This request is waiting for ${now}` };
  }
  const signedEarlier = steps.some((st) => st.step_no < step.step_no && Number(st.decided_by) === Number(ctx.userId));
  if (signedEarlier) {
    // Allowed only when nobody else could sign this step.
    const { strict } = await eligibleFor(step, row, steps);
    const others = strict.filter((p) => Number(p.id) !== Number(ctx.userId));
    // Admins can act at every step, so count them for manager/finance too.
    let adminOthers = [];
    if (step.step_key !== "admin") {
      adminOthers = (await stepPeople({ step_key: "admin" }, row)).filter(
        (p) => Number(p.id) !== Number(ctx.userId) && Number(p.id) !== Number(row.requested_by) && !steps.some((st) => Number(st.decided_by) === Number(p.id))
      );
    }
    if (others.length || adminOthers.length) {
      return { ok: false, reason: "You already signed an earlier step of this request — someone else has to sign this one" };
    }
  }
  return { ok: true, step };
}

// The steps for a new request. preApproved: { by, at, note } signs the
// manager step (requests made from an approved cash advance / expense report).
// skipFinance (the Admin's "bypass Finance approval" setting) leaves the
// Finance signature out; Finance still pays it. A request is never left with
// nobody to sign: with no manager and no Finance step, an Admin approves it
// whatever the amount.
function buildRoute({ hasManager, amount, threshold, preApproved, skipFinance = false }) {
  const keys = [];
  if (hasManager || preApproved) keys.push("manager");
  if (!skipFinance) keys.push("finance");
  if (money(amount) >= money(threshold)) keys.push("admin");
  const toSign = keys.filter((k) => !(k === "manager" && preApproved));
  if (toSign.length === 0) keys.push("admin");
  return keys.map((k, i) => ({ step_no: i + 1, step_key: k }));
}

// RFP-2026-0001 / CV-2026-0001. Longest first, then highest, so 10000 sorts
// after 9999.
async function nextNumber(table, column, prefix) {
  // The company's year, not UTC's: from 00:00 to 07:59 on 1 January in Manila
  // UTC is still on the old year.
  const year = localDate(new Date(), await appTimezone()).slice(0, 4);
  const row = await db
    .prepare(`SELECT ${column} AS ref FROM ${table} WHERE ${column} LIKE ? ORDER BY length(${column}) DESC, ${column} DESC LIMIT 1`)
    .get(`${prefix}-${year}-%`);
  const last = row ? Number(String(row.ref).split("-")[2]) || 0 : 0;
  return `${prefix}-${year}-${String(last + 1).padStart(4, "0")}`;
}

// Writes a request and its route; returns its id. Runs inside the caller's
// transaction when there is one.
async function insertRequest(fields, route, preApproved) {
  const reference = await nextNumber("payment_requests", "reference", "RFP");
  const firstOpen = route.find((st) => !(preApproved && st.step_key === "manager"));
  const info = await db
    .prepare(
      `INSERT INTO payment_requests (reference, category, payee, payee_employee_id, payee_supplier_id, payee_tin, payee_address, purpose, amount,
         invoice_ref, invoice_date, invoice_amount, due_date, cost_center, preferred_method, purchase_order_id, cash_advance_id, expense_report_id, source,
         requested_by, requester_employee_id, route_manager_id, status, current_step, submitted_at,
         ewt_atc, ewt_rate, ewt_vat, ewt_base, ewt_amount, supplier_bill_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      reference, fields.category, fields.payee, fields.payee_employee_id || null, fields.payee_supplier_id || null, fields.payee_tin || null, fields.payee_address || null,
      fields.purpose, money(fields.amount), fields.invoice_ref || null, fields.invoice_date || null,
      fields.invoice_amount == null ? null : money(fields.invoice_amount), fields.due_date || null, fields.cost_center || null,
      fields.preferred_method || null, fields.purchase_order_id || null, fields.cash_advance_id || null, fields.expense_report_id || null,
      fields.source || "manual", fields.requested_by || null, fields.requester_employee_id || null, fields.route_manager_id || null,
      firstOpen.step_no, nowUtc(),
      fields.ewt_atc || null, fields.ewt_rate == null ? null : Number(fields.ewt_rate), Boolean(fields.ewt_vat),
      fields.ewt_base == null ? null : money(fields.ewt_base), money(fields.ewt_amount || 0), fields.supplier_bill_id || null
    );
  const id = info.lastInsertRowid;
  await writeSteps(id, route, preApproved);
  return { id, reference };
}

async function writeSteps(requestId, route, preApproved) {
  await db.prepare("DELETE FROM payment_request_steps WHERE request_id = ?").run(requestId);
  let opened = false;
  for (const st of route) {
    if (preApproved && st.step_key === "manager") {
      await db
        .prepare("INSERT INTO payment_request_steps (request_id, step_no, step_key, status, decided_by, decided_at, note) VALUES (?, ?, ?, 'approved', ?, ?, ?)")
        .run(requestId, st.step_no, st.step_key, preApproved.by || null, preApproved.at || nowUtc(), preApproved.note || null);
      continue;
    }
    await db
      .prepare("INSERT INTO payment_request_steps (request_id, step_no, step_key, status) VALUES (?, ?, ?, ?)")
      .run(requestId, st.step_no, st.step_key, opened ? "waiting" : "pending");
    opened = true;
  }
}

// ---- Requests made from other records ----------------------------------
//
// Approving a cash advance or an expense report used to be the end of it:
// the money went out with no record of how. Now it files the payment request
// for Finance, with the manager step already signed by whoever approved the
// record. Failures are logged, never thrown: the approval itself must stand.

// Requests the app files by itself (from a cash advance or expense report) go
// in the audit log like any other, under the person whose approval caused it.
async function logAutoFile(requestId, approverUserId, details) {
  const u = approverUserId ? await db.prepare("SELECT email FROM users WHERE id = ?").get(approverUserId) : null;
  const r = await db.prepare("SELECT reference, amount FROM payment_requests WHERE id = ?").get(requestId);
  await logEvent({
    userId: approverUserId || null,
    userEmail: u?.email || "system",
    action: "payment_request_auto_file",
    entityType: "payment_requests",
    entityId: requestId,
    details: { reference: r?.reference, amount: r ? Number(r.amount) : null, ...details },
  });
}

async function approverIsPayee(userId, employeeId) {
  if (!userId) return false;
  const u = await db.prepare("SELECT employee_id FROM users WHERE id = ?").get(userId);
  return Boolean(u?.employee_id) && Number(u.employee_id) === Number(employeeId);
}

// ---- Keeping a request true to what it pays for ------------------------------
//
// A request made from a cash advance or an expense report, or filed against a
// PO, must still match it when it is approved and when it is paid: the record
// may have been cancelled, deleted, re-amounted or relinked since. Returns a
// sentence saying what no longer matches, or null.
async function linkProblem(row) {
  if (!row || ["paid", "cancelled"].includes(row.status)) return null;
  if (row.source === "cash_advance") {
    if (!row.cash_advance_id) return "The cash advance it pays was deleted";
    const a = await db.prepare("SELECT reference, amount, status FROM cash_advances WHERE id = ?").get(row.cash_advance_id);
    if (!a) return "The cash advance it pays was deleted";
    if (a.status === "cancelled") return `Cash advance ${a.reference} was cancelled`;
    if (money(a.amount) !== money(row.amount)) return `Cash advance ${a.reference} is now for ${await amountText(a.amount)}`;
  }
  if (row.source === "expense_report") {
    if (!row.expense_report_id) return "The expense report it reimburses was deleted";
    const { report, amount } = await reimbursableOf(row.expense_report_id);
    if (!report) return "The expense report it reimburses was deleted";
    if (report.cash_advance_id) return `Expense report "${report.title}" is now settled through a cash advance`;
    if (!["approved", "reimbursed"].includes(report.status)) return `Expense report "${report.title}" is ${report.status} now, not approved`;
    if (money(amount) !== money(row.amount)) return `Expense report "${report.title}" now comes to ${await amountText(amount)}`;
  }
  if (row.purchase_order_id) {
    const po = await db
      .prepare(
        `SELECT po.po_number, po.amount, po.status,
                (SELECT COALESCE(SUM(r.amount), 0) FROM payment_requests r
                  WHERE r.purchase_order_id = po.id AND r.status NOT IN ('cancelled','rejected') AND r.id <> ?) AS others
           FROM purchase_orders po WHERE po.id = ?`
      )
      .get(row.id, row.purchase_order_id);
    if (!po) return "Its purchase order was deleted";
    if (!["approved", "received"].includes(po.status)) return `${po.po_number} is ${po.status} now`;
    if (money(Number(po.others) + Number(row.amount)) > money(po.amount)) {
      return `${po.po_number} is for ${await amountText(po.amount)} and other requests already take ${await amountText(po.others)}`;
    }
  }
  return null;
}

// Cancels a request that no longer matches its record and, where the record
// still calls for a payment, files a fresh one from it. Returns { cancelled, refiled }.
async function refileRequest(row, userId, reason) {
  if (["issued", "paid"].includes(row.status)) return { error: "A payment has been issued on it — void it first" };
  if (row.status !== "cancelled") {
    const done = await db
      .prepare("UPDATE payment_requests SET status = 'cancelled', cancelled_by = ?, cancelled_at = ?, cancel_reason = ? WHERE id = ? AND status = ?")
      .run(userId, nowUtc(), reason, row.id, row.status);
    if (done.changes) {
      await logEvent({ userId, userEmail: userId ? null : "system", action: "payment_request_cancel", entityType: "payment_requests", entityId: row.id, details: { reference: row.reference, was: row.status, reason, by: "app" } });
    }
  }
  // The fresh request carries the original approval of the advance or report
  // (whoever signed its manager step), not the person refreshing it — or, if
  // nobody had, the manager signs it as usual.
  const mgr = await db
    .prepare("SELECT decided_by FROM payment_request_steps WHERE request_id = ? AND step_key = 'manager' AND status = 'approved'")
    .get(row.id);
  const approver = mgr?.decided_by || null;
  let refiled = null;
  if (row.source === "cash_advance" && row.cash_advance_id) refiled = await fromCashAdvance(row.cash_advance_id, approver);
  if (row.source === "expense_report" && row.expense_report_id) refiled = await fromExpenseReport(row.expense_report_id, approver);
  return { cancelled: row.id, refiled };
}

// Where a cash advance or expense report has a payment issued or paid on it,
// the record may not be cancelled, deleted, re-amounted or relinked: the check
// has to be voided first, or the books would show money out for nothing.
async function issuedOnRecord({ cashAdvanceId, expenseReportId }) {
  const col = cashAdvanceId ? "cash_advance_id" : "expense_report_id";
  const id = cashAdvanceId || expenseReportId;
  if (!id) return null;
  const r = await db.prepare(`SELECT reference, status FROM payment_requests WHERE ${col} = ? AND status IN ('issued','paid') ORDER BY id DESC LIMIT 1`).get(id);
  return r ? `Payment request ${r.reference} has a payment ${r.status === "paid" ? "paid" : "issued"} on this — void it in Payments first` : null;
}

// After a cash advance or expense report changes, any request still waiting on
// it that no longer matches is cancelled and, where the record still calls for
// a payment, filed again from it. Returns the references touched.
async function syncRecord({ cashAdvanceId, expenseReportId }, userId, why) {
  const col = cashAdvanceId ? "cash_advance_id" : "expense_report_id";
  const id = cashAdvanceId || expenseReportId;
  if (!id) return [];
  const rows = await db.prepare(`SELECT * FROM payment_requests WHERE ${col} = ? AND status IN ('pending','approved','rejected')`).all(id);
  const done = [];
  for (const row of rows) {
    const problem = await linkProblem(row);
    if (!problem) continue;
    const out = await refileRequest(row, userId, `${why || "Its record changed"}: ${problem}`);
    done.push({ cancelled: row.reference, refiled: out.refiled || null });
  }
  return done;
}

async function fromCashAdvance(advanceId, approverUserId) {
  try {
    const a = await db
      .prepare(
        `SELECT a.id, a.reference, a.employee_id, a.amount, a.purpose, a.cost_center, a.status,
                e.first_name || ' ' || e.last_name AS employee_name, e.manager_id
           FROM cash_advances a JOIN employees e ON e.id = a.employee_id WHERE a.id = ?`
      )
      .get(advanceId);
    if (!a || a.status !== "open") return null;
    const existing = await db
      .prepare("SELECT id FROM payment_requests WHERE cash_advance_id = ? AND source = 'cash_advance' AND status <> 'cancelled'")
      .get(a.id);
    if (existing) return existing.id;
    const { admin_threshold } = await settings();
    const at = nowUtc();
    // The approver's approval stands as the manager step — unless they approved
    // their own advance, in which case the manager still has to sign.
    const self = !approverUserId || (await approverIsPayee(approverUserId, a.employee_id));
    const route = buildRoute({ hasManager: true, amount: a.amount, threshold: admin_threshold, preApproved: !self });
    const made = await db.transaction(() =>
      insertRequest(
        {
          category: "cash_advance",
          payee: a.employee_name,
          payee_employee_id: a.employee_id,
          purpose: `Cash advance ${a.reference}${a.purpose ? ` — ${a.purpose}` : ""}`,
          amount: a.amount,
          cost_center: a.cost_center,
          cash_advance_id: a.id,
          source: "cash_advance",
          // Filed by the system, not by the approver: the approver signed the
          // manager step, which keeps them off the later steps without making
          // them the "requester" (an only Admin who approved a large advance
          // would otherwise never be able to sign the Admin step).
          requested_by: null,
          requester_employee_id: a.employee_id,
          route_manager_id: a.manager_id,
        },
        route,
        self ? null : { by: approverUserId, at, note: `Approved on cash advance ${a.reference}` }
      )
    )();
    await logAutoFile(made.id, approverUserId, { source: "cash_advance", cash_advance: a.reference, manager_signed: !self });
    emailStepPeople(made.id).catch(() => {});
    return made.id;
  } catch (err) {
    console.error("Payment request from cash advance failed:", err);
    return null;
  }
}

// What the company owes back on an expense report: the spending above any
// money given in advance on the report itself. A report against a tracked
// cash advance settles through that advance, so it files nothing here.
async function reimbursableOf(reportId) {
  const r = await db
    .prepare(
      `SELECT r.id, r.title, r.employee_id, r.cash_advance_id, r.cash_advance_amount, r.cost_center, r.status,
              e.first_name || ' ' || e.last_name AS employee_name, e.manager_id,
              (SELECT COALESCE(SUM(amount), 0) FROM expense_items WHERE report_id = r.id) AS total
         FROM expense_reports r JOIN employees e ON e.id = r.employee_id WHERE r.id = ?`
    )
    .get(reportId);
  if (!r) return { report: null, amount: 0 };
  if (r.cash_advance_id) return { report: r, amount: 0 };
  return { report: r, amount: money(Number(r.total) - Number(r.cash_advance_amount || 0)) };
}

async function fromExpenseReport(reportId, approverUserId) {
  try {
    const { report: r, amount } = await reimbursableOf(reportId);
    if (!r || r.status !== "approved" || amount <= 0) return null;
    const existing = await db
      .prepare("SELECT id FROM payment_requests WHERE expense_report_id = ? AND source = 'expense_report' AND status <> 'cancelled'")
      .get(r.id);
    if (existing) return existing.id;
    const { admin_threshold } = await settings();
    const self = !approverUserId || (await approverIsPayee(approverUserId, r.employee_id));
    const route = buildRoute({ hasManager: true, amount, threshold: admin_threshold, preApproved: !self });
    const made = await db.transaction(() =>
      insertRequest(
        {
          category: "reimbursement",
          payee: r.employee_name,
          payee_employee_id: r.employee_id,
          purpose: `Reimbursement — expense report: ${r.title}`,
          amount,
          cost_center: r.cost_center,
          expense_report_id: r.id,
          source: "expense_report",
          requested_by: null,
          requester_employee_id: r.employee_id,
          route_manager_id: r.manager_id,
        },
        route,
        self ? null : { by: approverUserId, at: nowUtc(), note: `Approved on expense report "${r.title}"` }
      )
    )();
    await logAutoFile(made.id, approverUserId, { source: "expense_report", expense_report_id: r.id, expense_report: r.title, manager_signed: !self });
    emailStepPeople(made.id).catch(() => {});
    return made.id;
  } catch (err) {
    console.error("Payment request from expense report failed:", err);
    return null;
  }
}

// The live payment request of an expense report, if any — the Expenses page
// may not mark a report reimbursed by hand while Finance is paying it.
async function liveRequestForReport(reportId) {
  return db
    .prepare("SELECT id, reference, status FROM payment_requests WHERE expense_report_id = ? AND status <> 'cancelled' ORDER BY id DESC LIMIT 1")
    .get(reportId);
}

// ---- E-mail -------------------------------------------------------------

async function currencyCode() {
  const r = await db.prepare("SELECT currency_code FROM app_settings WHERE id = 1").get();
  return r?.currency_code || "PHP";
}

async function amountText(n) {
  return `${await currencyCode()} ${money(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

async function requestBrief(id) {
  return db
    .prepare(
      `SELECT r.*, ${NAME_SQL("re", "ru")} AS requested_by_name, ru.email AS requester_email, pe.email AS payee_email
         FROM payment_requests r
         LEFT JOIN users ru ON ru.id = r.requested_by
         LEFT JOIN employees re ON re.id = ru.employee_id
         LEFT JOIN employees pe ON pe.id = r.payee_employee_id
        WHERE r.id = ?`
    )
    .get(id);
}

function guardedMail(args) {
  try {
    const p = sendMail(args);
    if (p && typeof p.catch === "function") p.catch((err) => console.error("Payment e-mail failed:", err));
  } catch (err) {
    console.error("Payment e-mail failed:", err);
  }
}

// Tells whoever can sign the current step that a request is waiting for them.
async function emailStepPeople(requestId) {
  const r = await requestBrief(requestId);
  if (!r || r.status !== "pending") return;
  const steps = await db.prepare("SELECT * FROM payment_request_steps WHERE request_id = ? ORDER BY step_no").all(requestId);
  const step = steps.find((st) => st.step_no === r.current_step);
  if (!step) return;
  const { strict, loose } = await eligibleFor(step, r, steps);
  const to = [...new Set((strict.length ? strict : loose).map((p) => p.email).filter(Boolean).map((e) => e.toLowerCase()))];
  if (!to.length) return;
  const company = await companyName();
  guardedMail({
    to,
    subject: `Payment request ${r.reference} needs your approval (${STEP_LABEL[step.step_key]}) — ${await amountText(r.amount)}`,
    text:
      `${r.requested_by_name || "Someone"} filed a request for payment that is waiting for ${STEP_LABEL[step.step_key]}.\n\n` +
      `Reference: ${r.reference}\nPayee: ${r.payee}\nAmount: ${await amountText(r.amount)}\nFor: ${r.purpose}\n` +
      (r.due_date ? `Due: ${r.due_date}\n` : "") +
      `\nOpen Payments → Waiting for me in ${company} to approve or return it.`,
  });
}

async function emailRequester(requestId, subject, body) {
  const r = await requestBrief(requestId);
  if (!r) return;
  const to = [...new Set([r.requester_email, r.payee_email].filter(Boolean).map((e) => e.toLowerCase()))];
  if (!to.length) return;
  guardedMail({ to, subject: subject(r), text: `${await body(r)}\n\n${await companyName()}` });
}

// Tells Finance a request is approved and ready to pay.
async function emailFinanceToPay(requestId) {
  const r = await requestBrief(requestId);
  if (!r) return;
  const people = await stepPeople({ step_key: "finance" }, r);
  const to = [...new Set(people.map((p) => p.email).filter(Boolean).map((e) => e.toLowerCase()))];
  if (!to.length) return;
  guardedMail({
    to,
    subject: `Ready to pay: ${r.reference} — ${r.payee}, ${await amountText(r.amount)}`,
    text:
      `Payment request ${r.reference} has been approved and is ready to pay.\n\n` +
      `Payee: ${r.payee}\nAmount: ${await amountText(r.amount)}\nFor: ${r.purpose}\n` +
      (r.preferred_method ? `Preferred: ${METHOD_LABEL[r.preferred_method]}\n` : "") +
      (r.due_date ? `Due: ${r.due_date}\n` : "") +
      `\nIssue the check or record the transfer under Payments → To pay in ${await companyName()}.`,
  });
}

// ---- Check booklets ---------------------------------------------------------

const MAX_LEAVES = 1000;

// The booklet a check number belongs to on this account (not cancelled), or
// null. Numbers compare as numbers, so 000099 < 000100.
async function bookletFor(bankId, checkNo) {
  return db
    .prepare(
      `SELECT * FROM check_booklets
        WHERE bank_account_id = ? AND status = 'active'
          AND ?::numeric BETWEEN first_no::numeric AND last_no::numeric
        ORDER BY id LIMIT 1`
    )
    .get(bankId, checkNo);
}

async function accountHasBooklets(bankId) {
  return Boolean(await db.prepare("SELECT 1 AS x FROM check_booklets WHERE bank_account_id = ? LIMIT 1").get(bankId));
}

function leafNumbers(b) {
  const width = String(b.first_no).length;
  const out = [];
  for (let n = BigInt(b.first_no); n <= BigInt(b.last_no) && out.length < MAX_LEAVES; n++) out.push(String(n).padStart(width, "0"));
  return out;
}

// Every leaf of a booklet and what became of it:
// [{ check_no, state, voucher_no, payee, amount, date, request_id, request_reference, released_to, reason }]
// state: available | issued | released | cleared | voided | spoiled.
async function leavesOf(b) {
  const used = await db
    .prepare(
      `SELECT d.check_no, d.status, d.voucher_no, d.amount, d.check_date, d.released_to, d.released_on, d.cleared_on, d.void_reason,
              r.id AS request_id, r.reference AS request_reference, r.payee
         FROM disbursements d JOIN payment_requests r ON r.id = d.request_id
        WHERE d.method = 'check' AND d.bank_account_id = ?
          AND d.check_no::numeric BETWEEN ?::numeric AND ?::numeric
        ORDER BY d.id`
    )
    .all(b.bank_account_id, b.first_no, b.last_no);
  const spoiled = await db
    .prepare(
      `SELECT s.check_no, s.reason, s.recorded_at, ${NAME_SQL("e", "u")} AS recorded_by_name
         FROM check_spoiled_leaves s LEFT JOIN users u ON u.id = s.recorded_by LEFT JOIN employees e ON e.id = u.employee_id
        WHERE s.booklet_id = ?`
    )
    .all(b.id);
  const byNo = new Map();
  for (const d of used) byNo.set(Number(d.check_no), d);
  const spoil = new Map(spoiled.map((x) => [Number(x.check_no), x]));
  return leafNumbers(b).map((no) => {
    const d = byNo.get(Number(no));
    if (d) {
      return {
        check_no: no, state: d.status, voucher_no: d.voucher_no, payee: d.payee, amount: Number(d.amount),
        date: d.cleared_on || d.released_on || d.check_date, check_date: d.check_date, released_to: d.released_to,
        request_id: d.request_id, request_reference: d.request_reference, reason: d.void_reason || null,
      };
    }
    const sp = spoil.get(Number(no));
    if (sp) return { check_no: no, state: "spoiled", reason: sp.reason, date: sp.recorded_at.slice(0, 10), recorded_by_name: sp.recorded_by_name };
    return { check_no: no, state: "available" };
  });
}

function leafCounts(leaves) {
  const c = { total: leaves.length, available: 0, issued: 0, released: 0, cleared: 0, voided: 0, spoiled: 0 };
  for (const l of leaves) c[l.state] = (c[l.state] || 0) + 1;
  c.used = c.total - c.available;
  c.next_available = leaves.find((l) => l.state === "available")?.check_no || null;
  return c;
}

// The lowest unused leaf on the account, oldest booklet first; null when
// the account has no booklets recorded.
async function nextLeaf(bankId) {
  const books = await db.prepare("SELECT * FROM check_booklets WHERE bank_account_id = ? AND status = 'active' ORDER BY received_on, id").all(bankId);
  for (const b of books) {
    const next = leafCounts(await leavesOf(b)).next_available;
    if (next) return { check_no: next, booklet_id: b.id, booklet_ref: b.booklet_ref };
  }
  return null;
}

// ---- Post-dated checks ------------------------------------------------------
//
// A check is post-dated when its date is later than the day it was issued. It
// stays on the monitor until it clears or is voided: Finance must have the
// funds in the account by its date, and a matured check that has not cleared
// needs following up with the bank or the payee.

const DAY_MS = 86400000;

function localDate(when, tz) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(when);
}

function daysBetween(fromYmd, toYmd) {
  return Math.round((Date.parse(`${toYmd}T00:00:00Z`) - Date.parse(`${fromYmd}T00:00:00Z`)) / DAY_MS);
}

async function pdcMonitor() {
  const tz = await appTimezone();
  const today = localDate(new Date(), tz);
  const { pdc_remind_days: remindDays } = await settings();
  const all = await db
    .prepare(
      `SELECT d.id, d.request_id, d.voucher_no, d.amount, d.check_no, d.check_date, d.status, d.issued_at, d.released_to, d.released_on,
              b.bank_name, b.account_name, b.account_number, cbk.booklet_ref, r.reference AS request_reference, r.payee, r.purpose
         FROM disbursements d
         JOIN payment_requests r ON r.id = d.request_id
         LEFT JOIN bank_accounts b ON b.id = d.bank_account_id
         LEFT JOIN check_booklets cbk ON cbk.id = d.booklet_id
        WHERE d.method = 'check' AND d.status IN ('issued', 'released') AND d.check_date IS NOT NULL
        ORDER BY d.check_date, d.id`
    )
    .all();
  const rows = [];
  for (const d of all) {
    const issuedOn = localDate(new Date(`${String(d.issued_at).replace(" ", "T")}Z`), tz);
    if (!(d.check_date > issuedOn)) continue;
    const days = daysBetween(today, d.check_date);
    const state = days < 0 ? "matured" : days === 0 ? "due_today" : days <= remindDays ? "due_soon" : "later";
    rows.push({ ...d, amount: Number(d.amount), issued_on: issuedOn, days, state });
  }
  const sum = (list) => Math.round(list.reduce((t, d) => t + d.amount, 0) * 100) / 100;
  const pick = (...states) => rows.filter((d) => states.includes(d.state));
  const in30 = rows.filter((d) => d.days >= 0 && d.days <= 30);
  return {
    today,
    remind_days: remindDays,
    rows,
    counts: {
      outstanding: rows.length,
      outstanding_amount: sum(rows),
      due_soon: pick("due_soon", "due_today").length,
      due_soon_amount: sum(pick("due_soon", "due_today")),
      due_today: pick("due_today").length,
      matured: pick("matured").length,
      matured_amount: sum(pick("matured")),
      next_30_amount: sum(in30),
      alerts: pick("due_soon", "due_today", "matured").length,
    },
  };
}

// The daily reminder: post-dated checks falling due within the reminder window
// (today included) and matured ones that have not cleared. Goes to Finance and
// the Admins. Returns how many checks it listed.
async function emailPdcReminder(monitor) {
  const due = monitor.rows.filter((d) => d.state === "due_soon" || d.state === "due_today");
  const matured = monitor.rows.filter((d) => d.state === "matured");
  if (!due.length && !matured.length) return 0;
  const people = [...(await stepPeople({ step_key: "finance" }, {})), ...(await stepPeople({ step_key: "admin" }, {}))];
  const to = [...new Set(people.map((p) => p.email).filter(Boolean).map((e) => e.toLowerCase()))];
  if (!to.length) return 0;
  const line = async (d) =>
    `  • ${d.check_date} — check no. ${d.check_no}, ${d.bank_name || ""} ${d.account_number ? `(${d.account_number})` : ""} — ${await amountText(d.amount)} to ${d.payee} [${d.voucher_no}]` +
    (d.status === "issued" ? " — not yet released" : "");
  const parts = [];
  if (due.length) {
    parts.push(`Falling due within ${monitor.remind_days} day${monitor.remind_days === 1 ? "" : "s"} — make sure the account is funded:`);
    for (const d of due) parts.push((await line(d)) + (d.days === 0 ? " — TODAY" : ` — in ${d.days} day${d.days === 1 ? "" : "s"}`));
    parts.push(`Total: ${await amountText(monitor.counts.due_soon_amount)}`, "");
  }
  if (matured.length) {
    parts.push("Already dated and not yet cleared — follow up with the bank or the payee:");
    for (const d of matured) parts.push((await line(d)) + ` — ${-d.days} day${d.days === -1 ? "" : "s"} ago`);
    parts.push("");
  }
  const company = await companyName();
  guardedMail({
    to,
    subject: `Post-dated checks: ${due.length ? `${due.length} due soon` : ""}${due.length && matured.length ? ", " : ""}${matured.length ? `${matured.length} not yet cleared` : ""}`,
    text: `${parts.join("\n")}\nSee Payments → Post-dated checks in ${company}.\n\n${company}`,
  });
  return due.length + matured.length;
}

// ---- Bank balances ---------------------------------------------------------------
//
// An account is tracked once Finance sets its balance forwarded: the balance at
// the start of balance_as_of. From that date on:
//   balance = forwarded + money in − money out (bank_entries)
//             − checks and transfers paid from it (disbursements, not voided)
// A disbursement is dated as in the Payments register: released, else the
// check's date, else the day it was issued. Checks count the moment they are
// issued (the book balance), so post-dated checks already written are covered;
// "uncleared" is the part of that the bank has not paid out yet.

const PAY_DATE_SQL = "COALESCE(d.released_on, d.check_date, substr(d.issued_at, 1, 10))";

async function bankBalances({ id = null } = {}) {
  const rows = await db
    .prepare(
      `SELECT b.id, b.bank_name, b.account_name, b.account_number, b.active, b.balance_forwarded, b.balance_as_of, b.low_balance_alert,
              COALESCE((SELECT SUM(e.amount) FROM bank_entries e WHERE e.bank_account_id = b.id AND e.status = 'active' AND e.kind = 'deposit' AND e.entry_date >= b.balance_as_of), 0) AS money_in,
              COALESCE((SELECT SUM(e.amount) FROM bank_entries e WHERE e.bank_account_id = b.id AND e.status = 'active' AND e.kind = 'withdrawal' AND e.entry_date >= b.balance_as_of), 0) AS money_out,
              COALESCE((SELECT SUM(d.amount) FROM disbursements d WHERE d.bank_account_id = b.id AND d.method IN ('check','bank_transfer') AND d.status <> 'voided' AND ${PAY_DATE_SQL} >= b.balance_as_of), 0) AS paid_out,
              COALESCE((SELECT SUM(d.amount) FROM disbursements d WHERE d.bank_account_id = b.id AND d.method = 'check' AND d.status IN ('issued','released') AND ${PAY_DATE_SQL} >= b.balance_as_of), 0) AS uncleared,
              (SELECT MAX(rc.statement_date) FROM bank_reconciliations rc WHERE rc.bank_account_id = b.id AND rc.status = 'completed') AS last_reconciled
         FROM bank_accounts b
        WHERE (?::int IS NULL OR b.id = ?::int)
        ORDER BY b.active DESC, b.bank_name, b.account_name`
    )
    .all(id, id);
  return rows.map((b) => {
    const tracked = b.balance_forwarded != null && !!b.balance_as_of;
    const out = { ...b, tracked, balance_forwarded: b.balance_forwarded == null ? null : money(b.balance_forwarded), low_balance_alert: b.low_balance_alert == null ? null : money(b.low_balance_alert) };
    if (!tracked) return { ...out, money_in: 0, money_out: 0, paid_out: 0, uncleared: 0, balance: null, low: false };
    const balance = money(Number(b.balance_forwarded) + Number(b.money_in) - Number(b.money_out) - Number(b.paid_out));
    const low = balance < 0 || (out.low_balance_alert != null && balance < out.low_balance_alert);
    return { ...out, money_in: money(b.money_in), money_out: money(b.money_out), paid_out: money(b.paid_out), uncleared: money(b.uncleared), balance, low };
  });
}

async function bankBalance(id) {
  return (await bankBalances({ id: Number(id) }))[0] || null;
}

// The account's ledger since its balance forwarded, oldest first, each line
// with the running balance after it. Voided entries and payments are listed
// with no effect, so the trail stays complete.
async function bankLedger(id) {
  const acct = await bankBalance(id);
  if (!acct || !acct.tracked) return { account: acct, lines: [] };
  const entries = await db
    .prepare(
      `SELECT e.id, e.entry_date AS date, e.kind, e.amount, e.description, e.reference, e.status, e.void_reason, e.created_at, e.recon_id,
              ${NAME_SQL("ce", "cu")} AS by_name
         FROM bank_entries e
         LEFT JOIN users cu ON cu.id = e.created_by
         LEFT JOIN employees ce ON ce.id = cu.employee_id
        WHERE e.bank_account_id = ? AND e.entry_date >= ?`
    )
    .all(acct.id, acct.balance_as_of);
  const pays = await db
    .prepare(
      `SELECT d.id, d.request_id, ${PAY_DATE_SQL} AS date, d.method, d.amount, d.voucher_no, d.check_no, d.check_date, d.reference, d.status, d.issued_at AS created_at, d.recon_id,
              r.reference AS request_reference, r.payee
         FROM disbursements d JOIN payment_requests r ON r.id = d.request_id
        WHERE d.bank_account_id = ? AND d.method IN ('check','bank_transfer') AND ${PAY_DATE_SQL} >= ?`
    )
    .all(acct.id, acct.balance_as_of);
  const lines = [
    ...entries.map((e) => ({
      type: "entry", id: e.id, date: e.date, created_at: e.created_at, voided: e.status === "voided", void_reason: e.void_reason,
      description: e.description, reference: e.reference, by_name: e.by_name, kind: e.kind, reconciled: !!e.recon_id,
      amount_in: e.kind === "deposit" ? money(e.amount) : 0, amount_out: e.kind === "withdrawal" ? money(e.amount) : 0,
    })),
    ...pays.map((d) => ({
      type: "payment", id: d.id, request_id: d.request_id, date: d.date, created_at: d.created_at, voided: d.status === "voided", status: d.status, reconciled: !!d.recon_id,
      description: `${d.method === "check" ? `Check no. ${d.check_no}` : "Bank transfer"} — ${d.payee}`,
      reference: [d.voucher_no, d.request_reference, d.reference].filter(Boolean).join(" · "),
      amount_in: 0, amount_out: money(d.amount),
    })),
  ].sort((a, b) => (a.date === b.date ? String(a.created_at).localeCompare(String(b.created_at)) : a.date < b.date ? -1 : 1));
  let running = acct.balance_forwarded;
  for (const l of lines) {
    if (!l.voided) running = money(running + l.amount_in - l.amount_out);
    l.balance = running;
  }
  return { account: acct, lines };
}

async function financeAndAdminEmails() {
  const people = [...(await stepPeople({ step_key: "finance" }, {})), ...(await stepPeople({ step_key: "admin" }, {}))];
  return [...new Set(people.map((p) => p.email).filter(Boolean).map((e) => e.toLowerCase()))];
}

async function lowLine(b) {
  return (
    `  • ${b.bank_name} — ${b.account_name}${b.account_number ? ` (${b.account_number})` : ""}: ${await amountText(b.balance)}` +
    (b.balance < 0 ? " — OVERDRAWN" : ` — alert below ${await amountText(b.low_balance_alert)}`) +
    (b.uncleared ? ` (checks not yet cleared: ${await amountText(b.uncleared)})` : "")
  );
}

// The daily reminder: every active account below its low-balance alert (or
// overdrawn). Goes to Finance and the Admins. Returns how many it listed.
async function emailLowBalanceReminder() {
  const low = (await bankBalances()).filter((b) => b.active && b.tracked && b.low);
  if (!low.length) return 0;
  const to = await financeAndAdminEmails();
  if (!to.length) return 0;
  const company = await companyName();
  const lines = [];
  for (const b of low) lines.push(await lowLine(b));
  guardedMail({
    to,
    subject: `Low bank balance: ${low.length} account${low.length === 1 ? "" : "s"} to fund`,
    text: `These bank accounts are below their low-balance alert — fund them before more checks or transfers go out:\n\n${lines.join("\n")}\n\nThe balance counts every check already issued, post-dated ones included.\nSee Payments → Settings → Bank accounts in ${company}.\n\n${company}`,
  });
  return low.length;
}

// Right away, when a payment or entry takes an account from at or above its
// alert to below it, so Finance does not wait for the next morning.
async function alertIfNowLow(bankId, before) {
  if (!bankId || !before || !before.tracked || before.low) return false;
  const after = await bankBalance(bankId);
  if (!after || !after.low) return false;
  const to = await financeAndAdminEmails();
  if (!to.length) return false;
  const company = await companyName();
  guardedMail({
    to,
    subject: `Low bank balance: ${after.bank_name} — ${after.account_name}`,
    text: `This account has just gone below its low-balance alert:\n\n${await lowLine(after)}\n\nFund it before more checks or transfers go out.\nSee Payments → Settings → Bank accounts in ${company}.\n\n${company}`,
  });
  return true;
}

module.exports = {
  financeAndAdminEmails,
  guardedMail,
  bankBalances,
  bankBalance,
  bankLedger,
  emailLowBalanceReminder,
  alertIfNowLow,
  PAY_DATE_SQL,
  linkProblem,
  issuedOnRecord,
  syncRecord,
  refileRequest,
  localDate,
  pdcMonitor,
  emailPdcReminder,
  MAX_LEAVES,
  bookletFor,
  accountHasBooklets,
  leavesOf,
  leafCounts,
  nextLeaf,
  STEP_LABEL,
  CATEGORY_LABEL,
  METHOD_LABEL,
  NAME_SQL,
  nowUtc,
  money,
  settings,
  actorOf,
  isOwner,
  fitsStep,
  eligibleFor,
  canSign,
  buildRoute,
  nextNumber,
  insertRequest,
  writeSteps,
  fromCashAdvance,
  fromExpenseReport,
  liveRequestForReport,
  amountText,
  emailStepPeople,
  emailRequester,
  emailFinanceToPay,
};
