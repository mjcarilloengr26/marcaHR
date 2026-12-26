const db = require("../db");
const P = require("./payments");
const { logEvent } = require("./auditLog");

// Petty cash fund (imprest). See ensurePettyCash in db.js for the model.
//
//   float         what the fund is meant to hold: funding and top-ups that were
//                 paid, less cash handed back.
//   cash on hand  money received (funding, top-ups and replenishments that were
//                 paid) less vouchers paid out and cash handed back.
//   open          vouchers no replenishment has taken yet.
//   in transit    vouchers on a replenishment whose payment is not paid yet.
//
// cash on hand + open + in transit = float, always: a voucher spends cash, a
// replenishment puts the same amount back.

const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
const LIVE = "('pending','approved','issued','rejected')";

const VOUCHER_STATE_SQL = `
  CASE WHEN v.status = 'voided' THEN 'voided'
       WHEN r.status = 'paid' THEN 'replenished'
       WHEN r.status IN ${LIVE} THEN 'in_replenishment'
       ELSE 'open' END`;

const FUND_SQL = `
  SELECT f.*,
         e.first_name || ' ' || e.last_name AS custodian_name, e.manager_id AS custodian_manager_id, e.email AS custodian_email,
         COALESCE((SELECT SUM(m.amount) FROM petty_cash_movements m JOIN payment_requests r ON r.id = m.payment_request_id
                    WHERE m.fund_id = f.id AND m.kind IN ('fund','top_up') AND r.status = 'paid'), 0) AS funded,
         COALESCE((SELECT SUM(m.amount) FROM petty_cash_movements m JOIN payment_requests r ON r.id = m.payment_request_id
                    WHERE m.fund_id = f.id AND m.kind IN ('fund','top_up') AND r.status IN ${LIVE}), 0) AS funding_pending,
         COALESCE((SELECT SUM(m.amount) FROM petty_cash_movements m JOIN payment_requests r ON r.id = m.payment_request_id
                    WHERE m.fund_id = f.id AND m.kind = 'replenish' AND r.status = 'paid'), 0) AS replenished,
         COALESCE((SELECT SUM(m.amount) FROM petty_cash_movements m WHERE m.fund_id = f.id AND m.kind = 'return'), 0) AS returned,
         COALESCE((SELECT SUM(v.amount) FROM petty_cash_vouchers v WHERE v.fund_id = f.id AND v.status = 'active'), 0) AS spent,
         (SELECT row_to_json(c) FROM (SELECT counted_on, counted_amount, expected_amount FROM petty_cash_counts WHERE fund_id = f.id ORDER BY counted_on DESC, id DESC LIMIT 1) c) AS last_count
  FROM petty_cash_funds f
  JOIN employees e ON e.id = f.custodian_employee_id`;

const VOUCHER_SQL = `
  SELECT v.id, v.fund_id, v.voucher_no, v.voucher_date, v.payee, v.category, v.description, v.amount, v.project_id, v.cost_center,
         v.receipt_ref, v.no_receipt_reason, v.file_name, (v.file_data IS NOT NULL) AS has_file, v.movement_id, v.status,
         v.created_at, v.void_reason, v.voided_at,
         pj.code AS project_code, pj.name AS project_name,
         r.id AS request_id, r.reference AS request_reference, r.status AS request_status,
         ${VOUCHER_STATE_SQL} AS state,
         ${P.NAME_SQL("ce", "cu")} AS created_by_name
  FROM petty_cash_vouchers v
  LEFT JOIN projects pj ON pj.id = v.project_id
  LEFT JOIN petty_cash_movements m ON m.id = v.movement_id
  LEFT JOIN payment_requests r ON r.id = m.payment_request_id
  LEFT JOIN users cu ON cu.id = v.created_by
  LEFT JOIN employees ce ON ce.id = cu.employee_id`;

async function voucherTotals(fundId) {
  const rows = await db
    .prepare(`SELECT ${VOUCHER_STATE_SQL} AS state, COUNT(*)::int AS n, COALESCE(SUM(v.amount), 0) AS amount
                FROM petty_cash_vouchers v
                LEFT JOIN petty_cash_movements m ON m.id = v.movement_id
                LEFT JOIN payment_requests r ON r.id = m.payment_request_id
               WHERE v.fund_id = ? GROUP BY 1`)
    .all(fundId);
  const by = Object.fromEntries(rows.map((x) => [x.state, { count: x.n, amount: money(x.amount) }]));
  const z = { count: 0, amount: 0 };
  return { open: by.open || z, in_replenishment: by.in_replenishment || z, replenished: by.replenished || z, voided: by.voided || z };
}

function shape(f, totals) {
  const float = money(Number(f.funded) - Number(f.returned));
  const cash = money(Number(f.funded) + Number(f.replenished) - Number(f.spent) - Number(f.returned));
  const lowAt = money((float * Number(f.low_alert_percent)) / 100);
  const lastCount = f.last_count ? (typeof f.last_count === "string" ? JSON.parse(f.last_count) : f.last_count) : null;
  return {
    id: f.id,
    name: f.name,
    custodian_employee_id: f.custodian_employee_id,
    custodian_name: f.custodian_name,
    cost_center: f.cost_center,
    low_alert_percent: Number(f.low_alert_percent),
    status: f.status,
    notes: f.notes,
    created_at: f.created_at,
    closed_at: f.closed_at,
    float,
    cash_on_hand: cash,
    funding_pending: money(f.funding_pending),
    funded: float > 0 || Number(f.funded) > 0,
    low_at: lowAt,
    low: f.status === "active" && float > 0 && cash < lowAt,
    open: totals.open,
    in_replenishment: totals.in_replenishment,
    replenished: totals.replenished,
    last_count: lastCount
      ? { counted_on: lastCount.counted_on, counted: money(lastCount.counted_amount), expected: money(lastCount.expected_amount), variance: money(lastCount.counted_amount - lastCount.expected_amount) }
      : null,
  };
}

async function fund(id) {
  const f = await db.prepare(`${FUND_SQL} WHERE f.id = ?`).get(id);
  if (!f) return null;
  return { ...shape(f, await voucherTotals(f.id)), custodian_manager_id: f.custodian_manager_id, custodian_email: f.custodian_email };
}

async function funds({ employeeId = null, all = false, includeClosed = false } = {}) {
  const where = [];
  const args = [];
  if (!all) {
    where.push("f.custodian_employee_id = ?");
    args.push(employeeId || 0);
  }
  if (!includeClosed) where.push("f.status = 'active'");
  const rows = await db.prepare(`${FUND_SQL}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY f.status, f.name`).all(...args);
  const out = [];
  for (const f of rows) out.push(shape(f, await voucherTotals(f.id)));
  return out;
}

async function vouchers(fundId, { state = null } = {}) {
  const rows = await db.prepare(`${VOUCHER_SQL} WHERE v.fund_id = ? ORDER BY v.voucher_date DESC, v.id DESC`).all(fundId);
  return rows.filter((v) => !state || state === "all" || v.state === state).map((v) => ({ ...v, amount: money(v.amount) }));
}

async function movements(fundId) {
  return db
    .prepare(
      `SELECT m.id, m.kind, m.amount, m.movement_date, m.note, m.created_at, m.bank_entry_id,
              r.id AS request_id, r.reference AS request_reference, r.status AS request_status, r.paid_at,
              (SELECT COUNT(*)::int FROM petty_cash_vouchers v WHERE v.movement_id = m.id) AS vouchers,
              ${P.NAME_SQL("ce", "cu")} AS created_by_name
         FROM petty_cash_movements m
         LEFT JOIN payment_requests r ON r.id = m.payment_request_id
         LEFT JOIN users cu ON cu.id = m.created_by
         LEFT JOIN employees ce ON ce.id = cu.employee_id
        WHERE m.fund_id = ? ORDER BY m.id DESC`
    )
    .all(fundId);
}

async function counts(fundId) {
  const rows = await db
    .prepare(
      `SELECT c.*, ${P.NAME_SQL("ce", "cu")} AS counted_by_name FROM petty_cash_counts c
         LEFT JOIN users cu ON cu.id = c.counted_by LEFT JOIN employees ce ON ce.id = cu.employee_id
        WHERE c.fund_id = ? ORDER BY c.counted_on DESC, c.id DESC`
    )
    .all(fundId);
  return rows.map((c) => ({ ...c, counted_amount: money(c.counted_amount), expected_amount: money(c.expected_amount), variance: money(c.counted_amount - c.expected_amount) }));
}

// The payment request that puts money into the float: the opening funding, a
// top-up or a replenishment. Filed like any other request and approved on the
// usual route; the custodian is the payee.
async function fileRequest(f, { kind, amount, purpose, ctx, voucherIds = [] }) {
  const { admin_threshold, skip_manager, skip_finance } = await P.settings();
  // A replenishment is the custodian accounting for spending, so their manager
  // signs first, like any claim. Funding and top-ups are Finance's own
  // decision and go straight to the Finance step.
  const hasManager = kind === "replenish" && Boolean(f.custodian_manager_id) && !skip_manager;
  const route = P.buildRoute({ hasManager, amount, threshold: admin_threshold, preApproved: null, skipFinance: skip_finance });
  return db.transaction(async () => {
    const made = await P.insertRequest(
      {
        category: "petty_cash",
        payee: f.custodian_name,
        payee_employee_id: f.custodian_employee_id,
        purpose,
        amount,
        cost_center: f.cost_center,
        preferred_method: "cash",
        source: "petty_cash",
        requested_by: ctx.userId,
        requester_employee_id: kind === "replenish" ? f.custodian_employee_id : ctx.employeeId,
        route_manager_id: f.custodian_manager_id || null,
      },
      route,
      null
    );
    await db.prepare("UPDATE payment_requests SET petty_cash_fund_id = ? WHERE id = ?").run(f.id, made.id);
    const mv = await db
      .prepare("INSERT INTO petty_cash_movements (fund_id, kind, amount, movement_date, payment_request_id, created_by) VALUES (?, ?, ?, ?, ?, ?)")
      .run(f.id, kind, money(amount), (P.nowUtc()).slice(0, 10), made.id, ctx.userId);
    if (voucherIds.length) {
      await db
        .prepare(`UPDATE petty_cash_vouchers SET movement_id = ? WHERE id IN (${voucherIds.map(() => "?").join(",")})`)
        .run(mv.lastInsertRowid, ...voucherIds);
    }
    return { ...made, movement_id: mv.lastInsertRowid };
  })();
}

// For a payment request's detail page: which fund, what for, and the vouchers.
async function forRequest(requestId) {
  const m = await db
    .prepare(
      `SELECT m.id, m.kind, m.amount, f.id AS fund_id, f.name AS fund_name
         FROM petty_cash_movements m JOIN petty_cash_funds f ON f.id = m.fund_id WHERE m.payment_request_id = ?`
    )
    .get(requestId);
  if (!m) return null;
  const list = await db.prepare(`${VOUCHER_SQL} WHERE v.movement_id = ? ORDER BY v.voucher_date, v.id`).all(m.id);
  return {
    fund_id: m.fund_id,
    fund_name: m.fund_name,
    kind: m.kind,
    vouchers: list.map((v) => ({
      id: v.id,
      voucher_no: v.voucher_no,
      voucher_date: v.voucher_date,
      payee: v.payee,
      category: v.category,
      description: v.description,
      amount: money(v.amount),
      project: v.project_code ? `${v.project_code} — ${v.project_name}` : null,
      has_file: v.has_file,
      no_receipt_reason: v.no_receipt_reason,
      receipt_ref: v.receipt_ref,
    })),
  };
}

// Custodian and Finance/Admin hear when a voucher takes the fund below its
// low-cash line. Only on the crossing, not on every voucher after it.
async function alertIfNowLow(fundId, wasLow) {
  const f = await fund(fundId);
  if (!f || !f.low || wasLow) return false;
  const to = [...new Set([f.custodian_email, ...(await P.financeAndAdminEmails())].filter(Boolean).map((e) => e.toLowerCase()))];
  await db.prepare("UPDATE petty_cash_funds SET low_alerted_at = ? WHERE id = ?").run(P.nowUtc(), fundId);
  if (!to.length) return true;
  P.guardedMail({
    to,
    subject: `Petty cash low: ${f.name} — ${await P.amountText(f.cash_on_hand)} left`,
    text:
      `The petty cash fund "${f.name}" (custodian ${f.custodian_name}) is down to ${await P.amountText(f.cash_on_hand)} of its ${await P.amountText(f.float)} float — ` +
      `below the ${f.low_alert_percent}% alert.\n\n${f.open.count} voucher${f.open.count === 1 ? "" : "s"} (${await P.amountText(f.open.amount)}) can be replenished now: ` +
      `open Payments → Petty cash and choose "Request replenishment".`,
  });
  return true;
}

module.exports = {
  VOUCHER_SQL,
  VOUCHER_STATE_SQL,
  money,
  fund,
  funds,
  vouchers,
  movements,
  counts,
  fileRequest,
  forRequest,
  alertIfNowLow,
  logEvent,
};
