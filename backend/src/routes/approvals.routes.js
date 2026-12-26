const express = require("express");
const db = require("../db");
const { requireAuth } = require("../middleware/auth");
const asyncHandler = require("../middleware/asyncHandler");
const { logRequestEvent } = require("../services/auditLog");
const A = require("../services/approvals");
const D = require("../services/delegation");
const P = require("../services/payments");
const { companyName } = require("../services/branding");

// Approvals: one list of everything waiting for you, who approves for you
// while you are away, and (Admin) the overdue-reminder settings.
//
//   GET  /api/approvals/count                    { count, overdue } — the Overview button
//   GET  /api/approvals                          the list, your delegations, settings
//   POST /api/approvals/delegations              set who approves for you (HR/Admin: for anyone)
//   POST /api/approvals/delegations/:id/cancel   end it early
//   PUT  /api/approvals/settings                 reminder settings (Admin)

const router = express.Router();
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const clean = (v, max = 300) => String(v ?? "").trim().replace(/\s+/g, " ").slice(0, max);
const MAX_DAYS = 120;

const DELEGATION_SQL = `
  SELECT d.id, d.employee_id, d.delegate_employee_id, d.starts_on, d.ends_on, d.note, d.created_at, d.cancelled_at,
         p.first_name || ' ' || p.last_name AS employee_name, g.first_name || ' ' || g.last_name AS delegate_name
    FROM approval_delegations d
    JOIN employees p ON p.id = d.employee_id
    JOIN employees g ON g.id = d.delegate_employee_id`;

function stateOf(d, today) {
  if (d.cancelled_at) return "cancelled";
  if (d.ends_on < today) return "ended";
  if (d.starts_on > today) return "upcoming";
  return "active";
}

router.get(
  "/count",
  requireAuth,
  asyncHandler(async (req, res) => {
    const items = await A.waitingFor(req.user);
    const { remind_after_days } = await A.settings();
    // What is inside, for the Overview tile: "2 leave · 3 payment requests".
    const by = new Map();
    for (const x of items) by.set(x.type, { type: x.type, label: x.type_label, n: (by.get(x.type)?.n || 0) + 1 });
    res.json({
      count: items.length,
      overdue: items.filter((x) => x.days >= remind_after_days).length,
      by_type: [...by.values()].sort((p, q) => q.n - p.n),
      ...(await A.approverOf(req.user)),
    });
  })
);

router.get(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    const user = req.user;
    const manages = ["admin", "hr"].includes(user.role);
    const today = await D.today();
    const items = await A.waitingFor(user);
    const settings = await A.settings();
    const mine = user.employee_id
      ? await db.prepare(`${DELEGATION_SQL} WHERE (d.employee_id = ? OR d.delegate_employee_id = ?) AND d.cancelled_at IS NULL AND d.ends_on >= ? ORDER BY d.starts_on`).all(user.employee_id, user.employee_id, today)
      : [];
    const all = manages ? await db.prepare(`${DELEGATION_SQL} WHERE d.cancelled_at IS NULL AND d.ends_on >= ? ORDER BY d.starts_on`).all(today) : [];
    // Who can stand in: active employees who can sign in.
    const people = await db
      .prepare(
        `SELECT e.id, e.first_name || ' ' || e.last_name AS name, e.position FROM employees e
          WHERE e.status = 'active' AND EXISTS (SELECT 1 FROM users u WHERE u.employee_id = e.id)
          ORDER BY e.first_name, e.last_name`
      )
      .all();
    res.json({
      today,
      items,
      overdue: items.filter((x) => x.days >= settings.remind_after_days).length,
      settings,
      me: { employee_id: user.employee_id || null, admin: user.role === "admin", manages },
      away: mine.filter((d) => Number(d.employee_id) === Number(user.employee_id)).map((d) => ({ ...d, state: stateOf(d, today) })),
      covering: mine.filter((d) => Number(d.delegate_employee_id) === Number(user.employee_id)).map((d) => ({ ...d, state: stateOf(d, today) })),
      all: all.map((d) => ({ ...d, state: stateOf(d, today) })),
      people,
    });
  })
);

router.post(
  "/delegations",
  requireAuth,
  asyncHandler(async (req, res) => {
    const user = req.user;
    const b = req.body || {};
    const manages = ["admin", "hr"].includes(user.role);
    const employeeId = b.employee_id && manages ? Number(b.employee_id) : Number(user.employee_id);
    if (!employeeId) return res.status(400).json({ error: "Your login is not linked to an employee record" });
    if (b.employee_id && !manages && Number(b.employee_id) !== Number(user.employee_id)) {
      return res.status(403).json({ error: "Only HR or an Admin sets this up for someone else" });
    }
    const delegateId = Number(b.delegate_employee_id);
    if (!delegateId) return res.status(400).json({ error: "Choose who approves while you are away" });
    if (delegateId === employeeId) return res.status(400).json({ error: "Choose someone else to approve for you" });
    const delegate = await db
      .prepare(
        `SELECT e.id, e.first_name || ' ' || e.last_name AS name, e.status, (SELECT u.email FROM users u WHERE u.employee_id = e.id LIMIT 1) AS login
           FROM employees e WHERE e.id = ?`
      )
      .get(delegateId);
    if (!delegate || delegate.status !== "active") return res.status(400).json({ error: "That person is not an active employee" });
    if (!delegate.login) return res.status(400).json({ error: `${delegate.name} has no login, so cannot approve anything` });
    const principal = await db.prepare("SELECT id, first_name || ' ' || last_name AS name, email FROM employees WHERE id = ?").get(employeeId);
    if (!principal) return res.status(400).json({ error: "Employee not found" });
    const today = await D.today();
    const starts = String(b.starts_on || "");
    const ends = String(b.ends_on || "");
    if (!DATE.test(starts) || !DATE.test(ends)) return res.status(400).json({ error: "Give the first and last day away" });
    if (ends < starts) return res.status(400).json({ error: "The last day is before the first" });
    if (ends < today) return res.status(400).json({ error: "Those dates have already passed" });
    const span = (Date.parse(`${ends}T00:00:00Z`) - Date.parse(`${starts}T00:00:00Z`)) / 86400000 + 1;
    if (span > MAX_DAYS) return res.status(400).json({ error: `Up to ${MAX_DAYS} days at a time` });
    const clash = await db
      .prepare(`${DELEGATION_SQL} WHERE d.employee_id = ? AND d.cancelled_at IS NULL AND d.starts_on <= ? AND d.ends_on >= ?`)
      .get(employeeId, ends, starts);
    if (clash) return res.status(400).json({ error: `${clash.delegate_name} already covers ${clash.starts_on} to ${clash.ends_on} — end that one first` });
    const note = clean(b.note, 200) || null;
    const info = await db
      .prepare("INSERT INTO approval_delegations (employee_id, delegate_employee_id, starts_on, ends_on, note, created_by) VALUES (?, ?, ?, ?, ?, ?)")
      .run(employeeId, delegateId, starts, ends, note, user.id);
    await logRequestEvent(req, "approval_delegation_create", {
      entityType: "approval_delegations",
      entityId: info.lastInsertRowid,
      details: { away: principal.name, delegate: delegate.name, starts_on: starts, ends_on: ends, note, set_by_other: Number(user.employee_id) !== employeeId },
    });
    P.guardedMail({
      to: [delegate.login],
      subject: `You approve for ${principal.name} from ${starts} to ${ends}`,
      text:
        `${principal.name} is away from ${starts} to ${ends}${note ? ` (${note})` : ""}. While they are away you can approve, as their manager, ` +
        `the payment requests and DTRs that wait for them.\n\nThey appear under Approvals → Waiting for me.\n\n${await companyName()}`,
    });
    const row = await db.prepare(`${DELEGATION_SQL} WHERE d.id = ?`).get(info.lastInsertRowid);
    res.status(201).json({ ...row, state: stateOf(row, today) });
  })
);

router.post(
  "/delegations/:id/cancel",
  requireAuth,
  asyncHandler(async (req, res) => {
    const d = await db.prepare(`${DELEGATION_SQL} WHERE d.id = ?`).get(Number(req.params.id));
    if (!d) return res.status(404).json({ error: "Not found" });
    const manages = ["admin", "hr"].includes(req.user.role);
    if (!manages && Number(d.employee_id) !== Number(req.user.employee_id)) {
      return res.status(403).json({ error: "Only the person away, HR or an Admin ends this" });
    }
    if (d.cancelled_at) return res.status(400).json({ error: "Already ended" });
    await db.prepare("UPDATE approval_delegations SET cancelled_by = ?, cancelled_at = ? WHERE id = ? AND cancelled_at IS NULL").run(req.user.id, P.nowUtc(), d.id);
    await logRequestEvent(req, "approval_delegation_cancel", {
      entityType: "approval_delegations",
      entityId: d.id,
      details: { away: d.employee_name, delegate: d.delegate_name, starts_on: d.starts_on, ends_on: d.ends_on },
    });
    res.json({ ok: true });
  })
);

router.put(
  "/settings",
  requireAuth,
  asyncHandler(async (req, res) => {
    if (req.user.role !== "admin") return res.status(403).json({ error: "Only an Admin changes the reminder settings" });
    const b = req.body || {};
    const was = await A.settings();
    const enabled = b.remind_enabled === undefined ? was.remind_enabled : Boolean(b.remind_enabled);
    const after = b.remind_after_days === undefined ? was.remind_after_days : Number(b.remind_after_days);
    const escalate = b.escalate_after_days === undefined ? was.escalate_after_days : Number(b.escalate_after_days);
    if (!Number.isInteger(after) || after < 1 || after > 60) return res.status(400).json({ error: "Remind after 1 to 60 days" });
    if (!Number.isInteger(escalate) || escalate < 1 || escalate > 90) return res.status(400).json({ error: "Tell Admins after 1 to 90 days" });
    if (escalate < after) return res.status(400).json({ error: "Admins are told at or after the approver's own reminder, not before" });
    await db
      .prepare("UPDATE approval_settings SET remind_enabled = ?, remind_after_days = ?, escalate_after_days = ?, updated_by = ?, updated_at = ? WHERE id = 1 RETURNING id")
      .run(enabled, after, escalate, req.user.id, P.nowUtc());
    const now = await A.settings();
    await logRequestEvent(req, "approval_settings_edit", {
      entityType: "approval_settings",
      entityId: 1,
      details: { was: { remind_enabled: was.remind_enabled, remind_after_days: was.remind_after_days, escalate_after_days: was.escalate_after_days }, now: { remind_enabled: now.remind_enabled, remind_after_days: now.remind_after_days, escalate_after_days: now.escalate_after_days } },
    });
    res.json(now);
  })
);

module.exports = router;
