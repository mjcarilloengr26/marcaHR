const express = require("express");
const D = require("../services/delegation");
const db = require("../db");
const { requireAuth, requireRole } = require("../middleware/auth");
const asyncHandler = require("../middleware/asyncHandler");
const { logRequestEvent } = require("../services/auditLog");
const { companyName } = require("../services/branding");
const { sendMail } = require("../mailer");
const {
  GROUPS,
  MAX_PAGES,
  KEEP_MIN,
  KEEP_MAX,
  periodFromStart,
  periodLabel,
  periodChoices,
  managerOf,
  managerById,
  reviewerOf,
  reviewLabels,
  canReview,
  buildRoute,
  canActOnStep,
  recipientEmails,
  recipientsFor,
  groupList,
  allGroupMembers,
  checkPages,
  cleanupSettings,
  validKeepMonths,
  previewDtrCleanup,
  runDtrCleanup,
} = require("../services/dtr");

// DTR uploads — see services/dtr.js for the rules.
//
//   GET    /api/dtr/options             cut-offs to choose from, who can receive it, what this user reviews
//   GET    /api/dtr/people              employees a DTR can be sent for ("For others")
//   GET    /api/dtr/mine                DTRs that are this user's or that they sent for others, with their route:
//                                       { rows, hasMore }, 60 at a time (?before_period=&before_id= for the next)
//   POST   /api/dtr                     send (or replace) a DTR for one cut-off
//   GET    /api/dtr/inbox               DTRs this user can see as an approver
//   GET    /api/dtr/settings            clean-up settings (admin, HR read-only)
//   GET    /api/dtr/settings/preview    what a clean-up with given settings would delete (admin)
//   PUT    /api/dtr/settings            change them (admin)
//   GET    /api/dtr/:id                 one DTR with its pages and route (owner or someone on the route)
//   PUT    /api/dtr/:id/decision        approve or reject the current step
//   DELETE /api/dtr/:id                 withdraw it (owner, until it is approved; or admin)
//
// A DTR is "for me", or "for others": another employee, or someone not in
// the system such as subcontractor labor (by name and company). Whoever
// sends it for someone else can see it, replace it and withdraw it like
// their own; neither they nor the person it is for can approve it.
//
// The approval route: send_to is any of manager, admin, hr, finance (all by
// default). The manager approves first; then any one of the Admin/HR/Finance
// people it was sent to gives the final approval. One row per step in
// dtr_steps, so the page can draw the route as milestones with who decided
// each step and when. Whoever is at the current step is e-mailed the pages
// when it reaches them.
//
// Each step follows the rules of leave, expense reports and cash advances:
// only the current step can be decided; the decision can carry a note;
// nobody decides on their own DTR; a rejection at any step ends the route
// and the employee is e-mailed the outcome. A rejected DTR is fixed by
// sending it again for the same cut-off, which starts the route over. An
// approved one is final — it can be neither replaced nor withdrawn.

const router = express.Router();

const NOTE_MAX = 500;
// Rows per batch of the Sent DTRs list.
const MINE_PAGE = 60;

const LIST_COLUMNS = `s.id, s.employee_id, s.worker_name, s.worker_company, s.route_manager_id, s.submitted_by,
  s.period_start, s.period_end, s.send_to, s.note, s.pages, s.bytes,
  s.original_bytes, s.status, s.current_step, s.submitted_at, s.decided_at, s.decision_note, s.images_deleted_at,
  COALESCE(e.first_name || ' ' || e.last_name, s.worker_name) AS employee_name, (s.employee_id IS NULL) AS is_outside,
  CASE WHEN s.employee_id IS NULL THEN COALESCE('Subcontractor — ' || NULLIF(s.worker_company, ''), 'Not in the system')
       ELSE d.name END AS department_name,
  mgr.first_name || ' ' || mgr.last_name AS manager_name,
  COALESCE(NULLIF(TRIM(COALESCE(se.first_name, '') || ' ' || COALESCE(se.last_name, '')), ''), su.email) AS submitted_by_name,
  su.employee_id AS submitted_by_employee_id,
  COALESCE(NULLIF(TRIM(COALESCE(de.first_name, '') || ' ' || COALESCE(de.last_name, '')), ''), du.email) AS decided_by_name`;
const LIST_FROM = `FROM dtr_submissions s
  LEFT JOIN employees e ON e.id = s.employee_id
  LEFT JOIN employees mgr ON mgr.id = s.route_manager_id
  LEFT JOIN users su ON su.id = s.submitted_by
  LEFT JOIN employees se ON se.id = su.employee_id
  LEFT JOIN departments d ON d.id = e.department_id
  LEFT JOIN users du ON du.id = s.decided_by
  LEFT JOIN employees de ON de.id = du.employee_id`;

function nowUtc() {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

function stepLabel(step, row) {
  if (step.step_key === "manager") return row.manager_name ? `Manager — ${row.manager_name}` : "Manager";
  return groupList(step.approver_groups);
}

// Who a step is waiting for: [{ group, label, names }] — the manager by
// name, or the people in each group ticked for the final approval.
async function waitingOn(step, row, members) {
  if (!step) return [];
  if (step.step_key === "manager") {
    return [{ group: "manager", label: "Manager", names: row.manager_name ? [row.manager_name] : [] }];
  }
  const out = [];
  for (const g of Object.keys(GROUPS).filter((k) => (step.approver_groups || []).includes(k))) {
    // Not the person it is for, nor whoever sent it: they cannot approve it.
    const names = ((await members())[g] || [])
      .filter((m) => Number(m.id) !== Number(row.submitted_by) && !(row.employee_id && m.name === row.employee_name))
      .map((m) => m.name);
    out.push({ group: g, label: GROUPS[g] || g, names });
  }
  return out;
}

// Adds period/send-to labels and the approval route to each row.
async function decorate(rows) {
  if (rows.length === 0) return rows;
  // HR/Finance/Admin people, fetched once and only if a row is waiting on them.
  let membersPromise = null;
  const members = () => (membersPromise ||= allGroupMembers());
  if (rows.some((r) => r.status === "pending")) members().catch(() => {});
  const steps = await db
    .prepare(
      `SELECT st.submission_id, st.step_no, st.step_key, st.approver_groups, st.status, st.decided_at, st.note,
              COALESCE(NULLIF(TRIM(COALESCE(de.first_name, '') || ' ' || COALESCE(de.last_name, '')), ''), du.email) AS decided_by_name,
              ob.first_name || ' ' || ob.last_name AS on_behalf_of_name
         FROM dtr_steps st
         LEFT JOIN users du ON du.id = st.decided_by
         LEFT JOIN employees de ON de.id = du.employee_id
         LEFT JOIN employees ob ON ob.id = st.on_behalf_of
        WHERE st.submission_id = ANY(?::int[])
        ORDER BY st.submission_id, st.step_no`
    )
    .all(rows.map((r) => r.id));
  const bySub = new Map();
  for (const st of steps) {
    if (!bySub.has(st.submission_id)) bySub.set(st.submission_id, []);
    bySub.get(st.submission_id).push(st);
  }
  return Promise.all(rows.map(async (row) => {
    const route = (bySub.get(row.id) || []).map((st) => ({ ...st, label: stepLabel(st, row) }));
    const current = route.find((st) => st.step_no === row.current_step) || null;
    return {
      waiting_on: row.status === "pending" ? await waitingOn(current, row, members) : [],
      ...row,
      submitted_by_self: !row.is_outside && Number(row.submitted_by_employee_id) === Number(row.employee_id),
      period_label: periodLabel({ start: row.period_start, end: row.period_end }),
      send_to_label: groupList(row.send_to || []),
      steps: route,
      current_step_label: row.status === "pending" && current ? current.label : null,
    };
  }));
}

async function loadRow(id) {
  const row = await db.prepare(`SELECT ${LIST_COLUMNS} ${LIST_FROM} WHERE s.id = ?`).get(id);
  return row ? (await decorate([row]))[0] : null;
}

async function loadVisible(req, id) {
  const row = await loadRow(id);
  if (!row) return { status: 404, error: "DTR not found" };
  const ctx = await reviewerOf(req.user);
  // "Owner": the person it is for, or whoever sent it for them.
  const isSubject = Boolean(req.user.employee_id) && Number(req.user.employee_id) === Number(row.employee_id);
  const isOwner = isSubject || Number(row.submitted_by) === Number(req.user.id);
  const isReviewer = canReview(ctx, row);
  if (!isOwner && !isReviewer) return { status: 404, error: "DTR not found" };
  const step = row.steps.find((st) => st.step_no === row.current_step) || null;
  const canAct = !isOwner && row.status === "pending" && canActOnStep(ctx, row, step);
  return { row, ctx, isOwner, isReviewer, step, canAct };
}

// Who the DTR is for. Returns { employeeId, workerName, workerCompany,
// routeManagerId, name } or { error }.
async function checkSubject(req) {
  const kind = req.body?.for || "me";
  if (kind === "me") {
    if (!req.user.employee_id) return { error: "Your login is not linked to an employee record — choose For others" };
    const m = await managerOf(req.user.employee_id);
    const emp = await db.prepare("SELECT first_name, last_name FROM employees WHERE id = ?").get(req.user.employee_id);
    return { employeeId: req.user.employee_id, routeManagerId: m?.id || null, name: emp ? `${emp.first_name} ${emp.last_name}` : "You" };
  }
  if (kind === "employee") {
    const id = Number(req.body?.employee_id);
    if (!Number.isInteger(id) || id <= 0) return { error: "Choose the employee the DTR is for" };
    if (id === Number(req.user.employee_id)) return { error: "That is you — choose For me" };
    const emp = await db.prepare("SELECT id, first_name, last_name, manager_id, status FROM employees WHERE id = ?").get(id);
    if (!emp || emp.status !== "active") return { error: "Choose an active employee from the list" };
    return { employeeId: emp.id, routeManagerId: emp.manager_id || null, name: `${emp.first_name} ${emp.last_name}` };
  }
  if (kind === "outside") {
    const workerName = String(req.body?.worker_name || "").trim().replace(/\s+/g, " ");
    const workerCompany = String(req.body?.worker_company || "").trim().replace(/\s+/g, " ");
    if (workerName.length < 2) return { error: "Type the worker's full name" };
    if (workerName.length > 120 || workerCompany.length > 120) return { error: "Keep the name and company under 120 characters" };
    // An outside worker has no manager here: the person who uploads their
    // DTR answers for them, so it is that person's manager who approves.
    const m = await managerOf(req.user.employee_id);
    return { employeeId: null, workerName, workerCompany: workerCompany || null, routeManagerId: m?.id || null, name: workerName };
  }
  return { error: "Choose For me or For others" };
}

// Checks the list of who to send to. Returns { list } in a fixed order, or { error }.
function checkSendTo(value, manager, uploaderEmployeeId) {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  const list = Object.keys(GROUPS).filter((g) => raw.includes(g));
  if (list.length === 0 || raw.length !== list.length) {
    return { error: "Choose who approves it: your manager, Admin, HR and/or Finance" };
  }
  if (list.includes("manager") && !manager) {
    return { error: "No manager is set for them — untick Manager, or ask HR to set one" };
  }
  if (list.includes("manager") && uploaderEmployeeId && Number(manager.id) === Number(uploaderEmployeeId)) {
    return { error: "You are their manager, and you cannot approve a DTR you sent — untick Manager" };
  }
  return { list };
}

function pageAttachments(pages, period, employeeName) {
  const safeName = employeeName.replace(/[\\/:*?"<>|]+/g, " ").trim();
  return pages.map((p, i) => {
    const m = /^data:image\/(\w+);base64,/.exec(p.data);
    const ext = m && m[1] !== "jpeg" ? m[1] : "jpg";
    return {
      filename: `DTR ${period.start} to ${period.end} - ${safeName} - page ${i + 1}.${ext}`,
      content: Buffer.from(p.data.slice(p.data.indexOf(",") + 1), "base64"),
    };
  });
}

// Sends the DTR to whoever is at this step, pages attached, so they can
// read it without opening the app.
async function emailStep({ row, step, pages, replaced }) {
  try {
    const to = await recipientsFor(step.approver_groups, row.route_manager_id);
    if (to.length === 0) return;
    const period = { start: row.period_start, end: row.period_end };
    const label = periodLabel(period);
    const company = await companyName();
    const first = row.employee_name.split(" ")[0];
    const after = step.step_no > 1 ? row.steps.filter((st) => st.step_no < step.step_no && st.status === "approved") : [];
    const before = after.length
      ? ` It has been approved by ${after.map((st) => st.decided_by_name || st.label).join(" and ")} and now needs ${step.step_key === "final" ? "the final" : "your"} approval.`
      : "";
    const next = row.steps.find((st) => st.step_no === step.step_no + 1);
    await sendMail({
      to,
      subject: `${replaced ? "Updated DTR" : "DTR"} ${label} — ${row.employee_name} — needs approval`,
      text:
        (!row.submitted_by_self && row.submitted_by_name
          ? `${row.submitted_by_name} ${replaced ? "sent a new version of" : "sent"} the DTR of ${row.employee_name}${row.is_outside ? ` (${row.department_name})` : ""} for ${label}.${before}`
          : `${row.employee_name} ${replaced ? "sent a new version of" : "sent"} their DTR for ${label}.${before}`) +
        ` ${pages.length} page${pages.length === 1 ? "" : "s"} attached.` +
        (row.note ? `\n\nNote from ${row.submitted_by_self ? first : row.submitted_by_name || first}: ${row.note}` : "") +
        `\n\nApproval route: ${row.steps.map((st) => st.label).join(" → ")}.` +
        (next ? ` Once approved here it goes to ${next.label}.` : "") +
        `\n\nOpen Attendance → DTR submissions in ${company} to approve or reject it (DTR #${row.id}).`,
      attachments: pageAttachments(pages, period, row.employee_name),
    });
  } catch (err) {
    console.error("DTR e-mail failed:", err.message);
  }
}

// Tells the person the DTR is for, and whoever sent it for them, how it went.
// `text(isSubject)` words it for each.
async function emailEmployee(row, subject, text) {
  try {
    const people = [];
    if (row.employee_id) {
      const emp = await db
        .prepare(
          `SELECT e.first_name, COALESCE(u.email, e.email) AS email FROM employees e
             LEFT JOIN users u ON u.employee_id = e.id WHERE e.id = ? LIMIT 1`
        )
        .get(row.employee_id);
      if (emp?.email) people.push({ first: emp.first_name, email: emp.email, isSubject: true });
    }
    if (row.submitted_by) {
      const up = await db
        .prepare(
          `SELECT COALESCE(e.first_name, split_part(u.email, '@', 1)) AS first_name, u.email FROM users u
             LEFT JOIN employees e ON e.id = u.employee_id WHERE u.id = ?`
        )
        .get(row.submitted_by);
      if (up?.email && !people.some((x) => x.email.toLowerCase() === up.email.toLowerCase())) {
        people.push({ first: up.first_name, email: up.email, isSubject: false });
      }
    }
    for (const person of people) {
      const t = typeof text === "function" ? text(person.isSubject) : text;
      const subj = typeof subject === "function" ? subject(person.isSubject) : subject;
      await sendMail({ to: person.email, subject: subj, text: `Hi ${person.first},\n\n${t}` });
    }
  } catch (err) {
    console.error("DTR e-mail to employee failed:", err.message);
  }
}

router.get(
  "/options",
  requireAuth,
  asyncHandler(async (req, res) => {
    const [choices, manager, members, ctx, cleanup] = await Promise.all([
      periodChoices(),
      managerOf(req.user.employee_id),
      allGroupMembers(),
      reviewerOf(req.user),
      cleanupSettings(),
    ]);
    const groups = [];
    for (const [key, label] of Object.entries(GROUPS)) {
      if (key === "manager") {
        // The manager depends on who the DTR is for; this is the sender's
        // own (For me, and outside workers). /people gives each employee's.
        groups.push({
          key,
          label,
          recipients: manager?.email ? 1 : 0,
          manager: manager ? { id: manager.id, name: manager.name, hasLogin: Boolean(manager.has_login) } : null,
        });
      } else {
        const people = members[key] || [];
        groups.push({ key, label, recipients: people.filter((m) => m.email).length, names: people.filter((m) => Number(m.id) !== Number(req.user.id)).map((m) => m.name) });
      }
    }
    res.json({
      ...choices,
      groups,
      canSubmit: true,
      canSubmitForMe: Boolean(req.user.employee_id),
      myEmployeeId: req.user.employee_id || null,
      reviewGroups: reviewLabels(ctx),
      maxPages: MAX_PAGES,
      cleanup: { enabled: cleanup.enabled, keepMonths: cleanup.keepMonths },
    });
  })
);

// For "For others": who a DTR can be sent for, and who their manager is,
// so the form can show the route. Names and departments only.
router.get(
  "/people",
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await db
      .prepare(
        `SELECT e.id, e.first_name || ' ' || e.last_name AS name, d.name AS department_name,
                m.id AS manager_id, m.first_name || ' ' || m.last_name AS manager_name, (mu.id IS NOT NULL) AS manager_has_login
           FROM employees e
           LEFT JOIN departments d ON d.id = e.department_id
           LEFT JOIN employees m ON m.id = e.manager_id
           LEFT JOIN users mu ON mu.employee_id = m.id
          WHERE e.status = 'active' AND e.id <> COALESCE(?::int, -1)
          ORDER BY e.first_name, e.last_name`
      )
      .all(req.user.employee_id || null);
    res.json(rows);
  })
);

router.get(
  "/mine",
  requireAuth,
  asyncHandler(async (req, res) => {
    // Newest cut-off first, MINE_PAGE at a time. "Show more" passes the last
    // row it has (before_period + before_id) to get the next batch.
    const params = [req.user.employee_id || null, req.user.id];
    let after = "";
    if (req.query.before_period !== undefined || req.query.before_id !== undefined) {
      const id = Number(req.query.before_id);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(req.query.before_period || "")) || !Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: "before_period and before_id go together" });
      }
      after = " AND (s.period_start, s.id) < (?, ?)";
      params.push(req.query.before_period, id);
    }
    const rows = await db
      .prepare(
        `SELECT ${LIST_COLUMNS} ${LIST_FROM} WHERE (s.employee_id = COALESCE(?::int, -1) OR s.submitted_by = ?)${after}
          ORDER BY s.period_start DESC, s.id DESC LIMIT ${MINE_PAGE + 1}`
      )
      .all(...params);
    const more = rows.length > MINE_PAGE;
    const page = (await decorate(rows.slice(0, MINE_PAGE))).map((r) => ({ ...r, mine: Number(r.employee_id) === Number(req.user.employee_id) }));
    res.json({ rows: page, hasMore: more });
  })
);

router.post(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    const subject = await checkSubject(req);
    if (subject.error) return res.status(400).json({ error: subject.error });

    const period = periodFromStart(req.body?.period_start);
    const choices = await periodChoices();
    if (!period || !choices.periods.some((p) => p.start === period.start)) {
      return res.status(400).json({ error: "Choose one of the cut-offs listed" });
    }
    const manager = await managerById(subject.routeManagerId);
    const sendTo = checkSendTo(req.body?.send_to, manager, req.user.employee_id);
    if (sendTo.error) return res.status(400).json({ error: sendTo.error });
    const note = String(req.body?.note || "").trim();
    if (note.length > NOTE_MAX) return res.status(400).json({ error: `Keep the note under ${NOTE_MAX} characters` });
    const checked = checkPages(req.body?.pages);
    if (checked.error) return res.status(400).json({ error: checked.error });
    const pages = checked.pages;
    const bytes = pages.reduce((a, p) => a + p.bytes, 0);
    const original = Number(req.body?.original_bytes);
    const originalBytes = Number.isFinite(original) && original > 0 ? Math.round(original) : null;
    const route = buildRoute(sendTo.list);
    const whose = subject.employeeId === req.user.employee_id ? "Your DTR" : `The DTR of ${subject.name}`;

    // One DTR per employee per cut-off — whoever sends it; for an outside
    // worker, one per name per cut-off for each person who sends them.
    const findExisting = () =>
      subject.employeeId
        ? db.prepare("SELECT id, status FROM dtr_submissions WHERE employee_id = ? AND period_start = ? FOR UPDATE").get(subject.employeeId, period.start)
        : db
            .prepare(
              `SELECT id, status FROM dtr_submissions
                WHERE employee_id IS NULL AND submitted_by = ? AND lower(worker_name) = lower(?) AND period_start = ? FOR UPDATE`
            )
            .get(req.user.id, subject.workerName, period.start);

    let existing = null;
    let saved;
    try {
      saved = await db.transaction(async () => {
        existing = await findExisting();
        if (existing?.status === "approved") return null;
        let id;
        if (existing) {
          await db
            .prepare(
              `UPDATE dtr_submissions SET
                 period_end = ?, send_to = ?::text[], note = ?, pages = ?, bytes = ?, original_bytes = ?,
                 submitted_by = ?, route_manager_id = ?, worker_company = ?,
                 submitted_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
                 status = 'pending', current_step = 1, decided_by = NULL, decided_at = NULL, decision_note = NULL,
                 images_deleted_at = NULL
               WHERE id = ?`
            )
            .run(period.end, sendTo.list, note || null, pages.length, bytes, originalBytes, req.user.id, subject.routeManagerId,
              subject.workerCompany || null, existing.id);
          id = existing.id;
        } else {
          const row = await db
            .prepare(
              `INSERT INTO dtr_submissions (employee_id, worker_name, worker_company, route_manager_id, period_start, period_end,
                 send_to, note, pages, bytes, original_bytes, submitted_by, current_step)
               VALUES (?, ?, ?, ?, ?, ?, ?::text[], ?, ?, ?, ?, ?, 1) RETURNING id`
            )
            .get(subject.employeeId, subject.workerName || null, subject.workerCompany || null, subject.routeManagerId,
              period.start, period.end, sendTo.list, note || null, pages.length, bytes, originalBytes, req.user.id);
          id = row.id;
        }
        await db.prepare("DELETE FROM dtr_pages WHERE submission_id = ?").run(id);
        for (let i = 0; i < pages.length; i++) {
          await db
            .prepare("INSERT INTO dtr_pages (submission_id, page_no, image_data, bytes) VALUES (?, ?, ?, ?)")
            .run(id, i + 1, pages[i].data, pages[i].bytes);
        }
        // A new version starts the route over.
        await db.prepare("DELETE FROM dtr_steps WHERE submission_id = ?").run(id);
        for (const st of route) {
          await db
            .prepare("INSERT INTO dtr_steps (submission_id, step_no, step_key, approver_groups, status) VALUES (?, ?, ?, ?::text[], ?)")
            .run(id, st.step_no, st.step_key, st.approver_groups, st.step_no === 1 ? "pending" : "waiting");
        }
        return { id };
      })();
    } catch (err) {
      // Two sends for the same person and cut-off at the same moment.
      if (err.code === "23505") return res.status(409).json({ error: "Someone sent this DTR at the same moment — refresh and try again" });
      throw err;
    }
    if (!saved) {
      return res.status(409).json({ error: `${whose} for ${periodLabel(period)} is already approved — ask whoever approved it if something on it needs correcting` });
    }

    const replaced = Boolean(existing);
    await logRequestEvent(req, replaced ? "dtr_replaced" : "dtr_submitted", {
      entityType: "dtr_submissions",
      entityId: saved.id,
      details: {
        for: req.body?.for || "me",
        employee_id: subject.employeeId,
        ...(subject.workerName ? { worker_name: subject.workerName, worker_company: subject.workerCompany } : {}),
        period_start: period.start,
        send_to: sendTo.list,
        route: route.map((st) => st.step_key),
        route_manager_id: sendTo.list.includes("manager") ? subject.routeManagerId : null,
        pages: pages.length,
        bytes,
        original_bytes: originalBytes,
        ...(replaced ? { previous_status: existing.status } : {}),
      },
    });

    const row = await loadRow(saved.id);
    const first = row.steps[0];
    const recipients = (await recipientsFor(first.approver_groups, row.route_manager_id)).length;
    // Not awaited: a slow mail server must not hold up the phone. The DTR is
    // already saved and in the approvers' list either way.
    emailStep({ row, step: first, pages, replaced });
    res.status(replaced ? 200 : 201).json({ ...row, replaced, recipients, first_step_label: first.label });
  })
);

// Which DTRs a reviewer sees, and which of those wait on them now. Shared by
// the inbox and the waiting count, so the badge and the list always agree.
// Everything for an admin; otherwise DTRs whose route includes a group this
// user is in, or "Manager" where they are the route's manager. Never their
// own, nor ones they sent for someone else — those are under My DTR, and they
// cannot approve them. "Actionable" = waiting at a step this user can act on
// (an admin can act at any step).
const INBOX_FROM = `FROM dtr_submissions s
  LEFT JOIN dtr_steps cs ON cs.submission_id = s.id AND cs.step_no = s.current_step`;
const INBOX_VISIBLE = `(?::boolean OR s.send_to && ?::text[] OR ('manager' = ANY(s.send_to) AND s.route_manager_id = ANY(?::int[])))
  AND COALESCE(s.employee_id, -1) <> ? AND COALESCE(s.submitted_by, -1) <> ?`;
const INBOX_ACTIONABLE = `s.status = 'pending' AND (?::boolean OR (cs.step_key = 'manager' AND s.route_manager_id = ANY(?::int[]))
  OR (cs.step_key = 'final' AND cs.approver_groups && ?::text[]))`;
const visibleParams = (ctx, user) => [ctx.all, ctx.groups, ctx.managerIds || [], ctx.employeeId ?? -1, user.id];
const actionableParams = (ctx) => [ctx.all, ctx.managerIds || [], ctx.groups];

async function waitingCount(ctx, user) {
  const r = await db
    .prepare(`SELECT COUNT(*)::int AS n ${INBOX_FROM} WHERE ${INBOX_VISIBLE} AND ${INBOX_ACTIONABLE}`)
    .get(...visibleParams(ctx, user), ...actionableParams(ctx));
  return r.n;
}

// For the DTRs tab badge: how many wait on this user. 0 for anyone who
// approves nothing, rather than an error, so every page can ask.
router.get(
  "/waiting",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await reviewerOf(req.user);
    if (reviewLabels(ctx).length === 0) return res.json({ waiting: 0 });
    res.json({ waiting: await waitingCount(ctx, req.user) });
  })
);

router.get(
  "/inbox",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await reviewerOf(req.user);
    const labels = reviewLabels(ctx);
    if (labels.length === 0) return res.status(403).json({ error: "DTRs are approved by the employee's manager, Admin, HR or Finance" });
    const base = INBOX_FROM;
    const actionable = INBOX_ACTIONABLE;
    const params = visibleParams(ctx, req.user);
    let where = INBOX_VISIBLE;
    const view = req.query.status || "mine";
    if (view === "mine") {
      where += ` AND ${actionable}`;
      params.push(...actionableParams(ctx));
    } else if (["pending", "approved", "rejected"].includes(view)) {
      where += " AND s.status = ?";
      params.push(view);
    }
    if (req.query.period_start) {
      if (!periodFromStart(req.query.period_start)) return res.status(400).json({ error: "Unknown cut-off" });
      where += " AND s.period_start = ?";
      params.push(req.query.period_start);
    }
    const order = "(s.status = 'pending') DESC, s.period_start DESC, s.submitted_at DESC, s.id DESC";
    const [rows, waiting] = await Promise.all([
      db
        .prepare(
          `SELECT ${LIST_COLUMNS} ${LIST_FROM}
            WHERE s.id IN (SELECT s.id ${base} WHERE ${where} ORDER BY ${order} LIMIT 300)
            ORDER BY ${order}`
        )
        .all(...params),
      waitingCount(ctx, req.user),
    ]);
    const decorated = await decorate(rows);
    res.json({
      groups: labels,
      waiting,
      rows: decorated.map((r) => {
        const step = r.steps.find((st) => st.step_no === r.current_step);
        return { ...r, canAct: r.status === "pending" && canActOnStep(ctx, r, step) };
      }),
    });
  })
);

router.get(
  "/settings",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const s = await cleanupSettings();
    res.json({ ...s, keepMin: KEEP_MIN, keepMax: KEEP_MAX, preview: await previewDtrCleanup(s.keepMonths, s.requireBackup) });
  })
);

router.get(
  "/settings/preview",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const months = validKeepMonths(req.query.months);
    if (!months) return res.status(400).json({ error: `Months must be a whole number from ${KEEP_MIN} to ${KEEP_MAX}` });
    res.json(await previewDtrCleanup(months, req.query.require_backup === "1" || req.query.require_backup === "true"));
  })
);

router.put(
  "/settings",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const enabled = req.body?.enabled;
    if (typeof enabled !== "boolean") return res.status(400).json({ error: "enabled must be true or false" });
    const months = validKeepMonths(req.body?.keep_months);
    if (!months) return res.status(400).json({ error: `Months must be a whole number from ${KEEP_MIN} to ${KEEP_MAX}` });
    const requireBackup = req.body?.require_backup;
    if (typeof requireBackup !== "boolean") return res.status(400).json({ error: "require_backup must be true or false" });

    const before = await cleanupSettings();
    await db
      .prepare(
        "UPDATE attendance_settings SET dtr_cleanup_enabled = ?, dtr_keep_months = ?, dtr_require_backup = ?, updated_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') WHERE id = 1"
      )
      .run(enabled ? 1 : 0, months, requireBackup ? 1 : 0);
    await logRequestEvent(req, "dtr_cleanup_settings", {
      entityType: "attendance_settings",
      entityId: 1,
      details: {
        previous: { enabled: before.enabled, keep_months: before.keepMonths, require_backup: before.requireBackup },
        enabled,
        keep_months: months,
        require_backup: requireBackup,
      },
    });
    const result = enabled ? await runDtrCleanup({ trigger: "settings" }) : { skipped: true };
    res.json({ enabled, keepMonths: months, requireBackup, result });
  })
);

router.get(
  "/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const found = await loadVisible(req, req.params.id);
    if (found.error) return res.status(found.status).json({ error: found.error });
    const pages = await db
      .prepare("SELECT page_no, image_data, bytes FROM dtr_pages WHERE submission_id = ? ORDER BY page_no")
      .all(found.row.id);
    res.json({
      ...found.row,
      canDecide: found.canAct,
      page_images: pages.map((p) => ({ page_no: p.page_no, bytes: p.bytes, data: p.image_data })),
    });
  })
);

router.put(
  "/:id/decision",
  requireAuth,
  asyncHandler(async (req, res) => {
    const { decision } = req.body || {};
    if (!["approved", "rejected"].includes(decision)) {
      return res.status(400).json({ error: "decision must be approved or rejected" });
    }
    const note = String(req.body?.decision_note || "").trim();
    if (note.length > NOTE_MAX) return res.status(400).json({ error: `Keep the note under ${NOTE_MAX} characters` });

    const found = await loadVisible(req, req.params.id);
    if (found.error) return res.status(found.status).json({ error: found.error });
    // Nobody decides on their own DTR, however senior — the same rule as a
    // cash advance. The point of sending it is that someone else checks it.
    if (found.isOwner) {
      return res.status(403).json({
        error: Number(found.row.employee_id) === Number(req.user.employee_id)
          ? "You cannot approve or reject your own DTR"
          : "You sent this DTR, so someone else has to approve or reject it",
      });
    }
    if (found.row.status !== "pending") return res.status(400).json({ error: `That DTR is already ${found.row.status}` });
    if (!found.canAct) {
      return res.status(403).json({ error: `This DTR is waiting for ${found.step?.label || "another approver"} — it reaches you after that` });
    }

    const step = found.step;
    const next = found.row.steps.find((st) => st.step_no === step.step_no + 1) || null;
    const at = nowUtc();
    const finished = decision === "rejected" || !next;
    const ok = await db.transaction(async () => {
      const moved = await db
        .prepare(
          `UPDATE dtr_submissions SET
             status = ?, current_step = ?,
             decided_by = CASE WHEN ?::boolean THEN ?::int ELSE decided_by END,
             decided_at = CASE WHEN ?::boolean THEN ? ELSE decided_at END,
             decision_note = CASE WHEN ?::boolean THEN ? ELSE decision_note END
           WHERE id = ? AND status = 'pending' AND current_step = ?`
        )
        .run(
          finished ? decision : "pending",
          decision === "approved" && next ? next.step_no : step.step_no,
          finished, req.user.id,
          finished, at,
          finished, note || null,
          found.row.id,
          step.step_no
        );
      if (moved.changes === 0) return false;
      await db
        .prepare("UPDATE dtr_steps SET status = ?, decided_by = ?, decided_at = ?, note = ?, on_behalf_of = ? WHERE submission_id = ? AND step_no = ?")
        .run(decision, req.user.id, at, note || null,
          step.step_key === "manager" ? D.onBehalfOf({ routeManagerId: found.row.route_manager_id, signerEmployeeId: req.user.employee_id, actsForIds: found.ctx?.actsFor || (await D.actsFor(req.user.employee_id)) }) : null,
          found.row.id, step.step_no);
      if (decision === "approved" && next) {
        await db.prepare("UPDATE dtr_steps SET status = 'pending' WHERE submission_id = ? AND step_no = ?").run(found.row.id, next.step_no);
      }
      return true;
    })();
    if (!ok) return res.status(400).json({ error: "That DTR has just been decided by someone else" });

    await logRequestEvent(req, "dtr_decision", {
      entityType: "dtr_submissions",
      entityId: found.row.id,
      details: {
        employee_id: found.row.employee_id,
        period_start: found.row.period_start,
        step: step.step_key,
        step_no: step.step_no,
        decision,
        decision_note: note || null,
        outcome: finished ? decision : `moved to ${next.step_key}`,
      },
    });

    const row = await loadRow(found.row.id);
    const label = row.period_label;
    const by = row.steps.find((st) => st.step_no === step.step_no)?.decided_by_name || "your approver";
    const whose = (isSubject) => (isSubject ? "Your DTR" : `The DTR of ${row.employee_name}`);
    if (decision === "rejected") {
      emailEmployee(
        row,
        (me) => `${whose(me)} for ${label} was rejected`,
        (me) =>
          `${whose(me)} for ${label} was rejected by ${by} (${step.label}).` +
          (note ? `\n\nNote: ${note}` : "") +
          `\n\nFix what is noted and send it again for the same cut-off under Attendance → My DTR. It starts the approval route again.`
      );
    } else if (next) {
      // On to the next step: send it to them, and let the employee know.
      const pages = await db
        .prepare("SELECT image_data AS data FROM dtr_pages WHERE submission_id = ? AND image_data IS NOT NULL ORDER BY page_no")
        .all(row.id);
      emailStep({ row, step: row.steps.find((st) => st.step_no === next.step_no), pages, replaced: false });
      emailEmployee(
        row,
        (me) => `${whose(me)} for ${label} was approved by ${by} — now with ${next.label}`,
        (me) =>
          `${whose(me)} for ${label} was approved by ${by} (${step.label}).` +
          (note ? `\n\nNote: ${note}` : "") +
          `\n\nIt has gone on to ${next.label} for the final approval.`
      );
    } else {
      emailEmployee(
        row,
        (me) => `${whose(me)} for ${label} was approved`,
        (me) =>
          `${whose(me)} for ${label} was approved by ${by}${row.steps.length > 1 ? " — the last step of its route" : ""}. Nothing more to do.` +
          (note ? `\n\nNote: ${note}` : "")
      );
    }
    res.json(row);
  })
);

router.delete(
  "/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const found = await loadVisible(req, req.params.id);
    if (found.error) return res.status(found.status).json({ error: found.error });
    const isAdmin = req.user.role === "admin";
    if (!isAdmin) {
      if (!found.isOwner) return res.status(403).json({ error: "Only the person it is for, or who sent it, can withdraw a DTR" });
      if (found.row.status === "approved") {
        return res.status(409).json({ error: "This DTR is approved, so it can no longer be withdrawn" });
      }
    }
    await db.prepare("DELETE FROM dtr_submissions WHERE id = ?").run(found.row.id);
    await logRequestEvent(req, "dtr_withdrawn", {
      entityType: "dtr_submissions",
      entityId: found.row.id,
      details: {
        employee_id: found.row.employee_id,
        worker_name: found.row.worker_name,
        period_start: found.row.period_start,
        send_to: found.row.send_to,
        status: found.row.status,
        by_admin: isAdmin && !found.isOwner,
      },
    });
    res.json({ ok: true });
  })
);

module.exports = router;
