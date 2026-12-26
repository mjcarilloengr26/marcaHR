const express = require("express");
const { COUNTED_SQL } = require("../services/expenseScope");
const db = require("../db");
const { requireAuth, requireRole } = require("../middleware/auth");
const asyncHandler = require("../middleware/asyncHandler");
const { logRequestEvent } = require("../services/auditLog");
const {
  notifyCashAdvanceRequested,
  notifyCashAdvanceReleased,
  notifyCashAdvanceDecision,
} = require("../notifications");
const { resolveCostCenter } = require("../services/costCenterName");
const { outstandingOf } = require("../services/advancePosition");
// Approving or releasing an advance files its payment request for Finance.
const { fromCashAdvance, issuedOnRecord, syncRecord } = require("../services/payments");

const router = express.Router();

const isHr = (req) => ["admin", "hr"].includes(req.user.role);
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Who did it, for the email. Named rather than left anonymous: "released by
// Mark" answers the question the recipient actually has. Falls back to nothing
// rather than guessing, since an admin account need not have an employee row.
async function actorName(req) {
  if (!req.user?.employee_id) return null;
  const row = await db
    .prepare("SELECT first_name, last_name FROM employees WHERE id = ?")
    .get(req.user.employee_id);
  return row ? `${row.first_name} ${row.last_name}`.trim() : null;
}
const nowStamp = () => new Date().toISOString().slice(0, 19).replace("T", " ");

// Liquidated is the sum of every linked report's items, and rejected reports
// are excluded on purpose: a rejected liquidation has not accounted for
// anything, so counting it would show an advance settled that is still out.
//
// The balance is computed here rather than stored. A stored copy is a second
// source of truth that goes wrong the first time somebody edits a line item
// on a report three weeks later.
const SELECT = `
  SELECT a.*,
         (e.first_name || ' ' || e.last_name) AS employee_name,
         d.name AS department_name,
         COALESCE((
           SELECT SUM(i.amount)
           FROM expense_reports r
           JOIN expense_items i ON i.report_id = r.id
           WHERE r.cash_advance_id = a.id AND r.status IN ${COUNTED_SQL}
         ), 0) AS liquidated,
         COALESCE((
           SELECT COUNT(*) FROM expense_reports r WHERE r.cash_advance_id = a.id
         ), 0)::int AS report_count,
         (dv.first_name || ' ' || dv.last_name) AS decided_by_name,
         (sv.first_name || ' ' || sv.last_name) AS settled_by_name,
         pr.id AS payment_request_id, pr.reference AS payment_reference, pr.status AS payment_status,
         (pj.code || ' — ' || pj.name) AS project_name
  FROM cash_advances a
  LEFT JOIN projects pj ON pj.id = a.project_id
  LEFT JOIN LATERAL (
    SELECT id, reference, status FROM payment_requests
     WHERE cash_advance_id = a.id AND source = 'cash_advance' AND status <> 'cancelled'
     ORDER BY id DESC LIMIT 1
  ) pr ON true
  JOIN employees e ON e.id = a.employee_id
  LEFT JOIN departments d ON d.id = e.department_id
  LEFT JOIN employees dv ON dv.id = a.decided_by
  LEFT JOIN employees sv ON sv.id = a.settled_by`;

// outstanding > 0 means the employee still holds company cash.
// outstanding < 0 means they spent more than they were given, and that excess
// is owed back to them as a reimbursement against this same advance rather
// than as a separate claim.
function withBalance(row) {
  if (!row) return null;
  // Both directions. Cash handed back reduces what the employee holds; money
  // paid out to cover an overspend settles what the company owes them. An
  // advance is square when the two sides meet at zero.
  //
  // Imported rather than written out again: this page and the Expenses page
  // were two copies of one sum, and when the reimbursement term was added here
  // the other copy kept reporting a debt the company had already paid.
  const outstanding = outstandingOf({
    amount: row.amount,
    returned: row.returned_amount,
    reimbursed: row.reimbursed_amount,
    liquidated: row.liquidated,
  });
  return {
    ...row,
    reimbursed_amount: money(row.reimbursed_amount || 0),
    liquidated: money(row.liquidated),
    outstanding,
    dueToCompany: outstanding > 0 ? outstanding : 0,
    reimbursementDue: outstanding < 0 ? Math.abs(outstanding) : 0,
    fullyAccounted: outstanding === 0,
  };
}

// CA-2026-0001. The year is the release year, so a reference says when the
// money went out without anyone opening the record.
// Longest first, then highest: as text "CA-2026-9999" sorts after
// "CA-2026-10000", so a plain DESC would hand out 10000 twice in a busy year.
async function nextReference(dateReleased) {
  const year = String(dateReleased).slice(0, 4);
  const row = await db
    .prepare("SELECT reference FROM cash_advances WHERE reference LIKE ? ORDER BY length(reference) DESC, reference DESC LIMIT 1")
    .get(`CA-${year}-%`);
  const last = row ? Number(String(row.reference).split("-")[2]) : 0;
  return `CA-${year}-${String(last + 1).padStart(4, "0")}`;
}

router.get(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    let sql = `${SELECT} WHERE 1=1`;
    const params = [];

    // An employee sees the advances released to them, and nothing else.
    if (!isHr(req)) {
      sql += " AND a.employee_id = ?";
      params.push(req.user.employee_id ?? -1);
    } else if (req.query.employee_id) {
      sql += " AND a.employee_id = ?";
      params.push(req.query.employee_id);
    }
    if (req.query.status) {
      sql += " AND a.status = ?";
      params.push(req.query.status);
    }

    // Open first: those are the ones still holding company money.
    sql += " ORDER BY CASE a.status WHEN 'open' THEN 0 ELSE 1 END, a.date_released DESC, a.id DESC";
    const rows = await db.prepare(sql).all(...params);
    res.json(rows.map(withBalance));
  })
);

// One advance with the reports that have drawn on it, so the running balance
// can be read without hunting through the expenses list.
router.get(
  "/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const row = await db.prepare(`${SELECT} WHERE a.id = ?`).get(req.params.id);
    if (!row) return res.status(404).json({ error: "Cash advance not found" });
    if (!isHr(req) && row.employee_id !== req.user.employee_id) {
      return res.status(403).json({ error: "Insufficient permissions" });
    }
    const reports = await db
      .prepare(
        `SELECT r.id, r.title, r.expense_type, r.status, r.created_at,
                COALESCE((SELECT SUM(amount) FROM expense_items WHERE report_id = r.id), 0) AS total_expenses
         FROM expense_reports r WHERE r.cash_advance_id = ? ORDER BY r.created_at DESC`
      )
      .all(req.params.id);
    res.json({ ...withBalance(row), reports });
  })
);

function readBody(body) {
  const b = body || {};
  const text = (v) => {
    const s = typeof v === "string" ? v.trim() : v == null ? "" : String(v).trim();
    return s === "" ? null : s;
  };
  return {
    employee_id: b.employee_id,
    amount: b.amount === "" || b.amount == null ? NaN : Number(b.amount),
    date_released: text(b.date_released),
    purpose: text(b.purpose),
    cost_center: text(b.cost_center),
    notes: text(b.notes),
    project_id: b.project_id === undefined ? undefined : b.project_id === "" || b.project_id === null ? null : Number(b.project_id),
  };
}

const isSop = (purpose) => String(purpose || "").trim().toLowerCase() === "sop";

// SOP is always for a job, so an SOP advance names its project; the report
// that liquidates it starts on the same project. Other advances may name one.
async function checkProject(projectId, purpose) {
  if (projectId === null || projectId === undefined) {
    return isSop(purpose) ? { error: "SOP is charged to a job — pick the project this advance is for" } : { id: null };
  }
  if (!Number.isInteger(projectId)) return { error: "Pick a project from the list" };
  const p = await db.prepare("SELECT id FROM projects WHERE id = ?").get(projectId);
  return p ? { id: p.id } : { error: "That project does not exist" };
}

// Anyone can ask for an advance; nobody grants their own. An employee's
// request is always for themselves — letting them name a recipient would be a
// way to route company cash to someone else without a decision.
router.post(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    const v = readBody(req.body);
    if (!isHr(req)) v.employee_id = req.user.employee_id;
    if (!v.employee_id) return res.status(400).json({ error: "Choose who the advance is for" });
    if (!Number.isFinite(v.amount) || v.amount <= 0) return res.status(400).json({ error: "Amount must be more than zero" });
    if (!v.date_released || !/^\d{4}-\d{2}-\d{2}$/.test(v.date_released)) {
      return res.status(400).json({ error: "Release date must be YYYY-MM-DD" });
    }
    const employee = await db.prepare("SELECT id FROM employees WHERE id = ?").get(v.employee_id);
    if (!employee) return res.status(400).json({ error: "That employee does not exist" });

    const cc = await resolveCostCenter(v.cost_center);
    if (cc.error) return res.status(400).json({ error: cc.error });
    v.cost_center = cc.name;
    const proj = await checkProject(v.project_id, v.purpose);
    if (proj.error) return res.status(400).json({ error: proj.error });

    // HR raising one is the handover actually happening, so it is open from
    // the start. An employee's goes to pending and waits for a decision — and
    // so does one HR raises for themselves: nobody releases money to
    // themselves, so another HR person or an Admin has to approve it.
    const forSelf = Number(v.employee_id) === Number(req.user.employee_id);
    const status = isHr(req) && !forSelf ? "open" : "pending";
    const reference = await nextReference(v.date_released);
    const info = await db
      .prepare(
        `INSERT INTO cash_advances (reference, employee_id, amount, date_released, purpose, cost_center, notes, created_by, status,
                                    decided_by, decided_at, project_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        reference, v.employee_id, money(v.amount), v.date_released, v.purpose, v.cost_center, v.notes,
        req.user.employee_id || null, status,
        status === "open" ? req.user.employee_id || null : null,
        status === "open" ? nowStamp() : null,
        proj.id
      );

    await logRequestEvent(req, status === "open" ? "release_cash_advance" : "request_cash_advance", {
      entityType: "cash_advance",
      entityId: info.lastInsertRowid,
      details: { reference, employee_id: v.employee_id, amount: money(v.amount), status },
    });
    if (status === "open") await fromCashAdvance(info.lastInsertRowid, req.user.id);
    if (status === "pending") {
      notifyCashAdvanceRequested({
        employee_id: v.employee_id,
        reference,
        amount: money(v.amount),
        purpose: v.purpose,
        date_released: v.date_released,
      });
    } else {
      notifyCashAdvanceReleased({
        employee_id: v.employee_id,
        reference,
        amount: money(v.amount),
        purpose: v.purpose,
        released_by_name: await actorName(req),
      });
    }

    res.status(201).json(withBalance(await db.prepare(`${SELECT} WHERE a.id = ?`).get(info.lastInsertRowid)));
  })
);

// Approve or refuse a request. Approving is the release: the money exists from
// this moment, so the decision and the release are one act rather than two
// steps somebody can forget the second half of.
router.put(
  "/:id/decision",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const { decision, decision_note } = req.body || {};
    if (!["approved", "rejected"].includes(decision)) {
      return res.status(400).json({ error: "decision must be approved or rejected" });
    }
    const existing = await db.prepare("SELECT * FROM cash_advances WHERE id = ?").get(req.params.id);
    if (!existing) return res.status(404).json({ error: "Cash advance not found" });
    if (existing.status !== "pending") {
      return res.status(400).json({ error: `That request is already ${existing.status}` });
    }
    // Nobody decides on their own request, however senior. The whole point of
    // routing it is that a second person looks at it.
    if (existing.employee_id && existing.employee_id === req.user.employee_id) {
      return res.status(403).json({ error: "You cannot decide on your own cash advance request" });
    }

    await db
      .prepare(
        `UPDATE cash_advances SET status = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?`
      )
      .run(
        decision === "approved" ? "open" : "rejected",
        req.user.employee_id || null,
        nowStamp(),
        (decision_note || "").trim() || null,
        req.params.id
      );

    if (decision === "approved") await fromCashAdvance(Number(req.params.id), req.user.id);

    await logRequestEvent(req, "decide_cash_advance", {
      entityType: "cash_advance",
      entityId: Number(req.params.id),
      details: { reference: existing.reference, decision, amount: existing.amount },
    });
    notifyCashAdvanceDecision({
      employee_id: existing.employee_id,
      reference: existing.reference,
      amount: existing.amount,
      decision,
      decision_note: (decision_note || "").trim() || null,
      decided_by_name: await actorName(req),
    });

    res.json(withBalance(await db.prepare(`${SELECT} WHERE a.id = ?`).get(req.params.id)));
  })
);

router.put(
  "/:id",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const existing = await db.prepare(`${SELECT} WHERE a.id = ?`).get(req.params.id);
    if (!existing) return res.status(404).json({ error: "Cash advance not found" });
    const current = withBalance(existing);
    const b = req.body || {};

    const amount = b.amount === undefined ? current.amount : Number(b.amount);
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: "Amount must be more than zero" });

    const returned = b.returned_amount === undefined ? current.returned_amount : Number(b.returned_amount);
    if (!Number.isFinite(returned) || returned < 0) return res.status(400).json({ error: "Returned cash cannot be negative" });

    const reimbursed =
      b.reimbursed_amount === undefined ? Number(current.reimbursed_amount || 0) : Number(b.reimbursed_amount);
    if (!Number.isFinite(reimbursed) || reimbursed < 0) {
      return res.status(400).json({ error: "Reimbursement cannot be negative" });
    }

    // Both sides are checked against the other's new value, so a settlement
    // that moves cash in both directions at once is judged as a whole.
    //
    // Each ceiling also floors at what is already on record. An advance that
    // has overspent is past its own returnable ceiling by definition, and
    // without this an ordinary edit — a note, a cost centre — would be refused
    // on the strength of a figure nobody was touching. You may leave a number
    // where it is or bring it down; you may not push it further out.
    const money0 = (n) => Math.max(money(n), 0);

    // Handing back more than was released is a data-entry slip, not a refund.
    if (money(returned) > money(amount)) {
      return res.status(400).json({ error: `Cannot return more than the ${money(amount)} released` });
    }
    // Returning cash that has already been spent would drive the balance
    // negative and read as a reimbursement the company does not owe.
    const returnable = money0(amount + reimbursed - current.liquidated);
    if (money(returned) > Math.max(returnable, money(current.returned_amount))) {
      return res.status(400).json({
        error: returnable > 0
          ? `Only ${returnable} is unspent on this advance, so that is the most that can be returned`
          : "Everything released on this advance has already been spent, so there is nothing to hand back",
      });
    }

    // What the company has paid out to cover an overspend. Capped at the
    // overspend itself: paying more than the employee is owed is a slip, and
    // would leave the advance reading as though they still held cash.
    const overspend = money0(current.liquidated + returned - amount);
    if (money(reimbursed) > Math.max(overspend, money(current.reimbursed_amount || 0))) {
      return res.status(400).json({
        error:
          overspend > 0
            ? `${overspend} is what this advance overspent, so that is the most that can be paid back`
            : "Nothing is owed back on this advance, so there is nothing to reimburse",
      });
    }

    const status = b.status === undefined ? current.status : b.status;
    if (!["open", "settled", "cancelled"].includes(status)) {
      return res.status(400).json({ error: "status must be open, settled or cancelled" });
    }
    if (status === "cancelled" && current.report_count > 0) {
      return res.status(400).json({ error: "Reports have already drawn on this advance, so it cannot be cancelled" });
    }
    // Money already out on this advance through Payments: its amount and its
    // standing are fixed until that check or transfer is voided.
    if ((status === "cancelled" && current.status !== "cancelled") || money(amount) !== money(current.amount)) {
      const held = await issuedOnRecord({ cashAdvanceId: current.id });
      if (held) return res.status(400).json({ error: held });
    }

    let costCenter = current.cost_center;
    if (b.cost_center !== undefined) {
      const cc = await resolveCostCenter(b.cost_center);
      if (cc.error) return res.status(400).json({ error: cc.error });
      costCenter = cc.name;
    }

    // Who squared it off. Stamped when settlement money actually moves, and
    // when the advance is closed — the two are usually one action, but an
    // advance already at zero is settled without any figure changing, and an
    // instalment is recorded without closing anything. Either way somebody did
    // it, and the record should say who.
    //
    // Ordinary edits — a note, a cost centre — leave the stamp alone, so it
    // keeps naming the person who handled the money rather than the last
    // person to touch the row.
    const moneyMoved =
      money(returned) !== money(current.returned_amount) ||
      money(reimbursed) !== money(current.reimbursed_amount || 0);
    const justClosed = status === "settled" && current.status !== "settled";
    const attributing = moneyMoved || justClosed;
    const settledBy = attributing ? req.user?.employee_id || null : current.settled_by;
    const settledAt = attributing ? nowStamp() : current.settled_at;

    const text = (v, fallback) => (v === undefined ? fallback : (String(v).trim() || null));
    const nextPurpose = text(b.purpose, current.purpose);
    const nextProject = b.project_id === undefined ? current.project_id : b.project_id === "" || b.project_id === null ? null : Number(b.project_id);
    // An SOP advance filed before advances carried a project is left to be
    // settled as it is; giving one a project, or turning one into SOP, follows
    // the rule.
    const legacySop = isSop(current.purpose) && !current.project_id && nextProject === null;
    const proj = legacySop ? { id: null } : await checkProject(nextProject, nextPurpose);
    if (proj.error) return res.status(400).json({ error: proj.error });
    await db
      .prepare(
        `UPDATE cash_advances SET amount = ?, returned_amount = ?, reimbursed_amount = ?, status = ?, purpose = ?, cost_center = ?,
                notes = ?, date_released = ?, settled_by = ?, settled_at = ?, project_id = ?
         WHERE id = ?`
      )
      .run(
        money(amount),
        money(returned),
        money(reimbursed),
        status,
        nextPurpose,
        costCenter,
        text(b.notes, current.notes),
        b.date_released === undefined ? current.date_released : b.date_released,
        settledBy,
        settledAt,
        proj.id,
        req.params.id
      );

    await logRequestEvent(req, "update_cash_advance", {
      entityType: "cash_advance",
      entityId: Number(req.params.id),
      details: {
        reference: current.reference,
        amount: money(amount),
        returned_amount: money(returned),
        previous_returned: current.returned_amount,
        reimbursed_amount: money(reimbursed),
        previous_reimbursed: money(current.reimbursed_amount || 0),
        status,
        settled_by: attributing ? await actorName(req) : undefined,
      },
    });
    // A request still on its route follows the advance: cancelled with it, or
    // filed again at the new amount.
    await syncRecord({ cashAdvanceId: current.id }, req.user.id, `Cash advance ${current.reference} was changed`);
    res.json(withBalance(await db.prepare(`${SELECT} WHERE a.id = ?`).get(req.params.id)));
  })
);

// Take back a cash return that should not have been recorded — typically the
// full advance entered as "handed back" when the employee was in fact going to
// liquidate it with receipts. Reopening alone does not help there: the return
// still squares the balance, so the advance reads "fully accounted" and any
// report filed against it counts as overspend owed to the employee.
//
// Its own action rather than an edit of returned_amount, so the audit trail
// says plainly that a return was undone and what it was. Administrators only,
// like delete and relinking a report: it rewrites a money record.
router.post(
  "/:id/undo-return",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const existing = await db.prepare(`${SELECT} WHERE a.id = ?`).get(req.params.id);
    if (!existing) return res.status(404).json({ error: "Cash advance not found" });
    if (!["open", "settled"].includes(existing.status)) {
      return res.status(400).json({ error: `${existing.reference} is ${existing.status}, so it has no cash return to undo` });
    }
    const previous = money(existing.returned_amount);
    if (previous <= 0) {
      return res.status(400).json({ error: `Nothing has been recorded as handed back on ${existing.reference}` });
    }

    // With the return gone the balance is no longer square, so a settled
    // advance goes back to open. The "settled by" stamp named whoever recorded
    // the return; it is cleared unless a reimbursement is also on record, in
    // which case it may still be the person who paid that out.
    const keepStamp = money(existing.reimbursed_amount || 0) > 0;
    await db
      .prepare(
        `UPDATE cash_advances SET returned_amount = 0, status = 'open', settled_by = ?, settled_at = ? WHERE id = ?`
      )
      .run(keepStamp ? existing.settled_by : null, keepStamp ? existing.settled_at : null, existing.id);

    await logRequestEvent(req, "undo_cash_return", {
      entityType: "cash_advance",
      entityId: existing.id,
      details: {
        reference: existing.reference,
        previous_returned: previous,
        returned_amount: 0,
        previous_status: existing.status,
        status: "open",
      },
    });
    res.json(withBalance(await db.prepare(`${SELECT} WHERE a.id = ?`).get(existing.id)));
  })
);

// Deleting destroys the trail. Restricted to administrators so a removal is
// always attributable to the one role accountable for it — everyone else
// cancels, which leaves the record and its history intact.
router.delete(
  "/:id",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const row = await db.prepare(`${SELECT} WHERE a.id = ?`).get(req.params.id);
    if (!row) return res.status(404).json({ error: "Cash advance not found" });
    // Deleting would orphan the liquidation: the reports would survive with no
    // advance to have drawn on. Cancelling an unused one is the way out.
    if (row.report_count > 0) {
      return res.status(400).json({
        error: `${row.report_count} report${row.report_count === 1 ? " has" : "s have"} drawn on this advance — delete or unlink those first`,
      });
    }
    const held = await issuedOnRecord({ cashAdvanceId: row.id });
    if (held) return res.status(400).json({ error: held });
    // Its request goes with it, cancelled with the reason on record, rather
    // than left behind pointing at nothing.
    await db
      .prepare("UPDATE payment_requests SET status = 'cancelled', cancelled_by = ?, cancelled_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'), cancel_reason = ? WHERE cash_advance_id = ? AND status IN ('pending','approved','rejected')")
      .run(req.user.id, `Cash advance ${row.reference} was deleted`, row.id);
    await db.prepare("DELETE FROM cash_advances WHERE id = ?").run(req.params.id);
    await logRequestEvent(req, "delete_cash_advance", {
      entityType: "cash_advance",
      entityId: Number(req.params.id),
      details: { reference: row.reference, amount: row.amount, employee_id: row.employee_id },
    });
    res.status(204).end();
  })
);

module.exports = router;
