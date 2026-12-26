const db = require("../db");
const P = require("./payments");
const { reviewerOf, canActOnStep } = require("./dtr");
const { appTimezone } = require("./timezone");

// "Waiting for me": every approval across the app that this user can act on
// right now, using each module's own rule for who signs:
//
//   payment requests  the current step, by P.canSign (manager / Finance /
//                     Admin, delegation, never your own, one step per person)
//   DTRs              the current step, by canActOnStep (manager or group)
//   leave, cash advances, expense reports, purchase orders, asset requests
//                     HR or Admin, never your own
//
// "since" is when the item reached the step it waits at, so a request that
// sat with the manager for a week does not look a week overdue to Finance.

const NAME = (e) => `COALESCE(NULLIF(TRIM(COALESCE(${e}.first_name, '') || ' ' || COALESCE(${e}.last_name, '')), ''), '—')`;

const TYPES = {
  payment: { label: "Payment request", link: (x) => `/payments/approvals?open=${x.id}` },
  dtr: { label: "DTR", link: () => "/attendance/dtr" },
  leave: { label: "Leave", link: () => "/leave" },
  cash_advance: { label: "Cash advance", link: () => "/cash-advances" },
  expense_report: { label: "Expense report", link: (x) => `/expenses?report=${x.id}` },
  purchase_order: { label: "Purchase order", link: () => "/purchase-orders" },
  asset_request: { label: "Asset request", link: () => "/assets" },
};

function parseUtc(s) {
  if (!s) return null;
  const t = Date.parse(String(s).replace(" ", "T") + (String(s).length <= 10 ? "T00:00:00Z" : "Z"));
  return Number.isFinite(t) ? t : null;
}

function item(type, row) {
  const since = row.since || null;
  const t = parseUtc(since);
  return {
    key: `${type}:${row.id}`,
    type,
    type_label: TYPES[type].label,
    id: row.id,
    ref: row.ref || null,
    title: row.title,
    who: row.who || null,
    amount: row.amount == null ? null : Number(row.amount),
    step: row.step || null,
    since,
    days: t === null ? 0 : Math.max(0, Math.floor((Date.now() - t) / 86400000)),
    link: TYPES[type].link(row),
  };
}

async function paymentItems(user) {
  const ctx = await P.actorOf(user);
  if (!ctx.admin && !ctx.finance && !(ctx.managerIds || []).length) return [];
  const rows = await db
    .prepare(
      `SELECT r.id, r.reference, r.payee, r.purpose, r.amount, r.status, r.current_step, r.requested_by, r.requester_employee_id,
              r.payee_employee_id, r.route_manager_id, r.submitted_at
         FROM payment_requests r
         JOIN payment_request_steps cs ON cs.request_id = r.id AND cs.step_no = r.current_step
        WHERE r.status = 'pending'
          AND (?::boolean OR (cs.step_key = 'finance' AND ?::boolean) OR (cs.step_key = 'manager' AND r.route_manager_id = ANY(?::int[])))`
    )
    .all(ctx.admin, ctx.finance, ctx.managerIds || []);
  if (!rows.length) return [];
  const steps = await db
    .prepare("SELECT request_id, step_no, step_key, status, decided_by, decided_at FROM payment_request_steps WHERE request_id = ANY(?::int[]) ORDER BY request_id, step_no")
    .all(rows.map((r) => r.id));
  const out = [];
  for (const r of rows) {
    const st = steps.filter((s) => s.request_id === r.id);
    const verdict = await P.canSign(ctx, r, st);
    if (!verdict.ok) continue;
    const before = st.filter((s) => s.step_no < r.current_step && s.decided_at).map((s) => s.decided_at).sort();
    out.push(
      item("payment", {
        id: r.id,
        ref: r.reference,
        title: r.purpose,
        who: r.payee,
        amount: r.amount,
        step: P.STEP_LABEL[verdict.step.step_key],
        since: before.length ? before[before.length - 1] : r.submitted_at,
      })
    );
  }
  return out;
}

async function dtrItems(user) {
  const ctx = await reviewerOf(user);
  if (!ctx.all && !ctx.groups.length && !(ctx.managerIds || []).length) return [];
  const rows = await db
    .prepare(
      `SELECT s.id, s.employee_id, s.submitted_by, s.route_manager_id, s.send_to, s.period_start, s.period_end, s.submitted_at, s.current_step,
              COALESCE(${NAME("e")}, s.worker_name) AS worker,
              cs.step_key, cs.approver_groups,
              (SELECT MAX(p.decided_at) FROM dtr_steps p WHERE p.submission_id = s.id AND p.step_no < s.current_step) AS step_since
         FROM dtr_submissions s
         JOIN dtr_steps cs ON cs.submission_id = s.id AND cs.step_no = s.current_step
         LEFT JOIN employees e ON e.id = s.employee_id
        WHERE s.status = 'pending'
          AND COALESCE(s.employee_id, -1) <> ? AND COALESCE(s.submitted_by, -1) <> ?`
    )
    .all(user.employee_id ?? -1, user.id);
  return rows
    .filter((r) => canActOnStep(ctx, r, { step_key: r.step_key, approver_groups: r.approver_groups }))
    .map((r) =>
      item("dtr", {
        id: r.id,
        title: `DTR ${r.period_start} to ${r.period_end}`,
        who: r.worker,
        step: r.step_key === "manager" ? "Manager" : "HR / Admin / Finance",
        since: r.step_since || r.submitted_at,
      })
    );
}

// HR and Admin queues. Each excludes the approver's own records.
async function roleItems(user) {
  if (!["admin", "hr"].includes(user.role)) return [];
  const me = user.employee_id ?? -1;
  const [leave, advances, reports, pos, assets] = await Promise.all([
    db
      .prepare(
        `SELECT l.id, ${NAME("e")} AS who, lt.name || ' · ' || l.start_date || CASE WHEN l.end_date <> l.start_date THEN ' to ' || l.end_date ELSE '' END AS title,
                l.days, l.created_at AS since
           FROM leave_requests l JOIN employees e ON e.id = l.employee_id JOIN leave_types lt ON lt.id = l.leave_type_id
          WHERE l.status = 'pending' AND l.employee_id <> ?`
      )
      .all(me),
    db
      .prepare(
        `SELECT a.id, a.reference AS ref, ${NAME("e")} AS who, COALESCE(a.purpose, 'Cash advance') AS title, a.amount, a.created_at AS since
           FROM cash_advances a JOIN employees e ON e.id = a.employee_id
          WHERE a.status = 'pending' AND a.employee_id <> ?`
      )
      .all(me),
    db
      .prepare(
        `SELECT r.id, ${NAME("e")} AS who, r.title,
                (SELECT COALESCE(SUM(i.amount), 0) FROM expense_items i WHERE i.report_id = r.id) AS amount,
                COALESCE(r.submitted_at, r.created_at) AS since
           FROM expense_reports r JOIN employees e ON e.id = r.employee_id
          WHERE r.status = 'submitted' AND r.employee_id <> ?`
      )
      .all(me),
    db
      .prepare(
        `SELECT p.id, p.po_number AS ref, p.vendor_name AS who, COALESCE(p.description, p.vendor_name) AS title, p.amount, p.created_at AS since
           FROM purchase_orders p
          WHERE p.status = 'submitted' AND COALESCE(p.requested_by, -1) <> ?`
      )
      .all(me),
    db
      .prepare(
        `SELECT a.id, ${NAME("e")} AS who, a.asset_type || CASE WHEN a.quantity > 1 THEN ' × ' || a.quantity ELSE '' END AS title, a.created_at AS since
           FROM asset_requests a JOIN employees e ON e.id = a.employee_id
          WHERE a.status = 'pending' AND a.employee_id <> ?`
      )
      .all(me),
  ]);
  const step = user.role === "admin" ? "HR / Admin" : "HR";
  return [
    ...leave.map((r) => item("leave", { ...r, title: `${r.title} (${Number(r.days)} day${Number(r.days) === 1 ? "" : "s"})`, step })),
    ...advances.map((r) => item("cash_advance", { ...r, step })),
    ...reports.map((r) => item("expense_report", { ...r, step })),
    ...pos.map((r) => item("purchase_order", { ...r, step })),
    ...assets.map((r) => item("asset_request", { ...r, step })),
  ];
}

// Everything waiting for this user, oldest first.
async function waitingFor(user) {
  const parts = await Promise.all([paymentItems(user), dtrItems(user), roleItems(user)]);
  return parts.flat().sort((a, b) => b.days - a.days || String(a.since).localeCompare(String(b.since)));
}

// Does this person approve anything, and as what? Decides whether the Overview
// shows the Waiting for me button even when nothing is waiting.
async function approverOf(user) {
  const roles = [];
  if (user.role === "admin") roles.push("admin");
  if (user.role === "hr") roles.push("hr");
  if (user.employee_id) {
    const r = await db
      .prepare(
        `SELECT
           EXISTS (SELECT 1 FROM employees e LEFT JOIN departments d ON d.id = e.department_id
                    WHERE e.id = ? AND lower(COALESCE(d.name, '') || ' ' || COALESCE(e.position, '')) LIKE '%finance%') AS finance,
           EXISTS (SELECT 1 FROM employees WHERE manager_id = ? AND status = 'active') AS manager`
      )
      .get(user.employee_id, user.employee_id);
    if (r?.finance) roles.push("finance");
    if (r?.manager) roles.push("manager");
    if ((await require("./delegation").actsFor(user.employee_id)).length) roles.push("stand-in");
  }
  return { approver: roles.length > 0, roles };
}

async function settings() {
  const r = await db.prepare("SELECT remind_enabled, remind_after_days, escalate_after_days, updated_at FROM approval_settings WHERE id = 1").get();
  return {
    remind_enabled: r ? Boolean(r.remind_enabled) : true,
    remind_after_days: r ? Number(r.remind_after_days) : 2,
    escalate_after_days: r ? Number(r.escalate_after_days) : 5,
    updated_at: r?.updated_at || null,
  };
}

async function localDate() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: await appTimezone(), year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

module.exports = { TYPES, waitingFor, approverOf, settings, localDate };
