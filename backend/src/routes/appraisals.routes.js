const express = require("express");
const db = require("../db");
const { requireAuth, requireRole } = require("../middleware/auth");
const asyncHandler = require("../middleware/asyncHandler");
const { logRequestEvent } = require("../services/auditLog");
const { companyName } = require("../services/branding");
const { sendMail } = require("../mailer");
const F = require("../services/appraisalForms");
const JD = require("../services/jobDescriptions");

// Performance reviews (annual, mid-year, probationary, special) — a rating sheet on the form for
// their role (services/appraisalForms.js).
//
//   GET    /api/appraisals?year=           list: HR sees everyone; others see their own and the ones they evaluate
//   GET    /api/appraisals/my-rating       this user's latest finished rating, for the Overview dashboard
//   GET    /api/appraisals/employee/:id/ratings  an employee's ratings by year (HR, or the employee)
//   GET    /api/appraisals/people?year=    employees to start one for, with the form their job title matches (HR)
//   POST   /api/appraisals                 start one (HR)
//   POST   /api/appraisals/bulk            start one for every active employee who has none this year (HR; dry_run to preview)
//   GET    /api/appraisals/:id             one appraisal, with what this viewer may see
//   GET    /api/appraisals/:id/export      the same as an Excel sheet in the template's layout
//   PUT    /api/appraisals/:id             change the evaluator, period or form (HR)
//   PUT    /api/appraisals/:id/self        save or send the self-assessment (the employee)
//   PUT    /api/appraisals/:id/skip-self   go straight to the evaluator (HR) — for someone who cannot sign in
//   PUT    /api/appraisals/:id/evaluate    save or send the evaluator's ratings and write-up
//   PUT    /api/appraisals/:id/return      send it back to the employee with a note
//   PUT    /api/appraisals/:id/sign        the employee's acknowledgement and sign-off
//   PUT    /api/appraisals/:id/reopen      back to the evaluator after it was sent (HR)
//   DELETE /api/appraisals/:id             remove it (HR; a completed one only by an admin)
//   GET/POST/PUT/DELETE /api/appraisals/forms[/:id]   the role forms (HR)
//
// The route, as milestones: Started → Self-assessment → Evaluator review →
// Employee sign-off → Completed. status holds where it is: self, evaluator,
// signoff, completed.
//
// The evaluator is the employee's manager by default; HR can choose anyone.
// HR and admins can also evaluate (e.g. when there is no manager), and the
// sign-off stamps whoever actually did. Nobody evaluates themselves.
//
// Who sees what — the same rule the paper form follows in practice:
//   - the employee's self ratings stay private until they send them;
//   - the evaluator's ratings, score and write-up stay hidden from the
//     employee until the evaluator sends them for sign-off.

const router = express.Router();

const TEXT_MAX = 4000;
const NOTE_MAX = 500;

const STATUS_LABEL = {
  self: "Self-assessment",
  evaluator: "Evaluator review",
  signoff: "Employee sign-off",
  completed: "Completed",
};

function nowUtc() {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

// Today in the company's time zone (Asia/Manila), as YYYY-MM-DD, so "overdue"
// flips at local midnight rather than at 8 am.
function todayManila() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function parseJson(text, fallback) {
  try {
    return text ? JSON.parse(text) : fallback;
  } catch {
    return fallback;
  }
}

// Review types. Annual and mid-year happen once a year per person; a
// probationary (regularization) review starts at the hire date and runs six
// months; a special review (project end, promotion…) has its own title.
const EVAL_TYPES = {
  annual: { label: "Annual Review", short: "Annual" },
  midyear: { label: "Mid-year Review", short: "Mid-year" },
  probationary: { label: "Probationary / Regularization Review", short: "Probationary" },
  special: { label: "Special Review", short: "Special" },
};
const PERIODIC = ["annual", "midyear"];
const RECOMMENDATIONS = {
  regularize: "Regularize",
  extend: "Extend probation",
  not_regularize: "Do not regularize",
};
const PROBATION_MONTHS = 6;

function evalTypeOf(v) {
  return Object.prototype.hasOwnProperty.call(EVAL_TYPES, v) ? v : null;
}

// "2026 annual review", "probationary review", "review \"Plant 2 hand-over\"".
function reviewName(type, year, title) {
  if (type === "midyear") return `${year} mid-year review`;
  if (type === "probationary") return "probationary (regularization) review";
  if (type === "special") return title ? `review "${title}"` : "special review";
  return `${year} annual review`;
}

// The last day of a probation that starts on hireDate: six months on, less a day.
function probationEnd(hireDate, months = PROBATION_MONTHS) {
  const [y, m, d] = hireDate.split("-").map(Number);
  const end = new Date(Date.UTC(y, m - 1 + months, d));
  // 31 Aug + 6 months has no 31 Feb: JavaScript rolls into March, so the
  // probation ends on the last day of February instead.
  if (end.getUTCDate() !== d) end.setUTCDate(0);
  else end.setUTCDate(end.getUTCDate() - 1);
  return end.toISOString().slice(0, 10);
}

// The default review period for a type: [start, end], or null when the
// dates have to be given (special, or probation with no hire date on file).
function defaultPeriod(type, year, hireDate) {
  if (type === "annual") return [startFor(`${year}-01-01`, hireDate), `${year}-12-31`];
  if (type === "midyear") return [startFor(`${year}-01-01`, hireDate), `${year}-06-30`];
  if (type === "probationary" && validDate(hireDate)) return [hireDate, probationEnd(hireDate)];
  return null;
}

const NAME_OF = (u, e) =>
  `COALESCE(NULLIF(TRIM(COALESCE(${e}.first_name, '') || ' ' || COALESCE(${e}.last_name, '')), ''), ${u}.email)`;

const COLUMNS = `a.*,
  e.first_name || ' ' || e.last_name AS employee_name, e.email AS employee_email, e.hire_date,
  ev.first_name || ' ' || ev.last_name AS evaluator_name,
  EXISTS (SELECT 1 FROM users xu WHERE xu.employee_id = a.employee_id) AS employee_has_login,
  EXISTS (SELECT 1 FROM users xv WHERE xv.employee_id = a.evaluator_id) AS evaluator_has_login,
  ${NAME_OF("sb", "sbe")} AS started_by_name,
  ${NAME_OF("ss", "sse")} AS self_submitted_by_name,
  ${NAME_OF("eb", "ebe")} AS evaluated_by_name,
  ${NAME_OF("gb", "gbe")} AS signed_by_name,
  ${NAME_OF("rb", "rbe")} AS returned_by_name`;
const FROM = `FROM appraisals a
  JOIN employees e ON e.id = a.employee_id
  LEFT JOIN employees ev ON ev.id = a.evaluator_id
  LEFT JOIN users sb ON sb.id = a.started_by LEFT JOIN employees sbe ON sbe.id = sb.employee_id
  LEFT JOIN users ss ON ss.id = a.self_submitted_by LEFT JOIN employees sse ON sse.id = ss.employee_id
  LEFT JOIN users eb ON eb.id = a.evaluated_by LEFT JOIN employees ebe ON ebe.id = eb.employee_id
  LEFT JOIN users gb ON gb.id = a.signed_by LEFT JOIN employees gbe ON gbe.id = gb.employee_id
  LEFT JOIN users rb ON rb.id = a.returned_by LEFT JOIN employees rbe ON rbe.id = rb.employee_id`;

async function loadRow(id) {
  if (!/^\d+$/.test(String(id))) return null;
  return (await db.prepare(`SELECT ${COLUMNS} ${FROM} WHERE a.id = ?`).get(id)) || null;
}

function viewerOf(req, row) {
  const isHr = ["admin", "hr"].includes(req.user.role);
  const me = Number(req.user.employee_id) || null;
  const isSubject = !!me && me === Number(row.employee_id);
  const isEvaluator = !!me && !!row.evaluator_id && me === Number(row.evaluator_id);
  return {
    isHr,
    isSubject,
    isEvaluator,
    canSee: isHr || isSubject || isEvaluator,
    // HR and admins can evaluate any appraisal but their own.
    canEvaluate: !isSubject && (isEvaluator || isHr),
  };
}

// What this viewer may see of one appraisal, with the form, scores and band.
function present(row, v) {
  const form = parseJson(row.form_snapshot, { sections: [] });
  const sent = row.status !== "self";
  const evaluated = row.status === "signoff" || row.status === "completed";
  const seeSelf = v.isSubject || sent;
  const seeManager = evaluated || (!v.isSubject && (v.isHr || v.isEvaluator));
  const selfRatings = seeSelf ? parseJson(row.self_ratings, {}) : {};
  const managerRatings = seeManager ? parseJson(row.manager_ratings, {}) : {};
  const finalScore = seeManager && row.final_score !== null ? Number(row.final_score) : null;
  const liveScore = seeManager ? F.scoreOf(form, managerRatings) : null;
  const band = F.bandFor(finalScore ?? (row.status === "evaluator" ? liveScore : null));
  const stage = ["self", "evaluator", "signoff", "completed"].indexOf(row.status);
  return {
    id: row.id,
    employee_id: row.employee_id,
    employee_name: row.employee_name,
    employee_has_login: row.employee_has_login,
    year: row.year,
    eval_type: row.eval_type || "annual",
    eval_type_label: (EVAL_TYPES[row.eval_type] || EVAL_TYPES.annual).label,
    eval_type_short: (EVAL_TYPES[row.eval_type] || EVAL_TYPES.annual).short,
    title: row.title || null,
    review_name: reviewName(row.eval_type || "annual", row.year, row.title),
    period_start: row.period_start,
    period_end: row.period_end,
    due_date: row.due_date,
    hire_date: row.hire_date || null,
    // Hired during the year under review: less than a year in the job, so the
    // period was started from the hire date.
    first_year: !!validDate(row.hire_date) && row.hire_date > `${row.year}-01-01` && row.hire_date <= `${row.year}-12-31`,
    overdue: !!row.due_date && row.status !== "completed" && row.due_date < todayManila(),
    job_title: row.job_title,
    department: row.department,
    form_id: row.form_id,
    form_name: form.name,
    form,
    total_weight: F.totalWeight(form),
    form_locked: row.status !== "self" || !!row.self_submitted_at,
    evaluator_id: row.evaluator_id,
    evaluator_name: row.evaluator_name,
    evaluator_has_login: row.evaluator_has_login,
    status: row.status,
    status_label: STATUS_LABEL[row.status],
    stage,
    self_ratings: selfRatings,
    self_notes: seeSelf ? row.self_notes : null,
    self_score: seeSelf ? F.scoreOf(form, selfRatings) : null,
    self_skipped: row.self_skipped,
    // What the employee certified (once sent), and the words they will be asked
    // to certify while the self-assessment is still theirs to send.
    self_certification: sent || v.isSubject ? row.self_certification || null : null,
    certification_text: F.certificationText({ name: row.employee_name, periodStart: row.period_start, periodEnd: row.period_end }),
    manager_ratings: managerRatings,
    achievements: seeManager ? row.achievements : null,
    growth: seeManager ? row.growth : null,
    action_plan: seeManager ? row.action_plan : null,
    // Probationary reviews end with the evaluator's recommendation.
    recommendation: seeManager ? row.recommendation || null : null,
    recommendation_label: seeManager && row.recommendation ? RECOMMENDATIONS[row.recommendation] || null : null,
    recommendation_note: seeManager ? row.recommendation_note || null : null,
    recommendation_options: row.eval_type === "probationary" ? RECOMMENDATIONS : null,
    final_score: finalScore,
    score: finalScore ?? liveScore,
    rating_band: band ? band.label : null,
    band_tone: band ? band.tone : null,
    employee_comment: row.employee_comment,
    returned_note: row.status === "self" ? row.returned_note : null,
    returned_at: row.status === "self" ? row.returned_at : null,
    returned_by_name: row.status === "self" ? row.returned_by_name : null,
    started_at: row.started_at,
    started_by_name: row.started_by_name,
    self_submitted_at: sent ? row.self_submitted_at : null,
    self_submitted_by_name: sent ? row.self_submitted_by_name : null,
    evaluated_at: evaluated ? row.evaluated_at : null,
    evaluated_by_name: evaluated ? row.evaluated_by_name : null,
    signed_at: row.status === "completed" ? row.signed_at : null,
    signed_by_name: row.status === "completed" ? row.signed_by_name : null,
    updated_at: row.updated_at,
    // Whose move it is, from this viewer's side.
    your_turn:
      (row.status === "self" && v.isSubject) ||
      (row.status === "evaluator" && v.canEvaluate && (v.isEvaluator || !row.evaluator_id || !row.evaluator_has_login)) ||
      (row.status === "signoff" && v.isSubject),
    can: {
      self: row.status === "self" && v.isSubject,
      skip_self: row.status === "self" && v.isHr && !v.isSubject,
      evaluate: row.status === "evaluator" && v.canEvaluate,
      sign: row.status === "signoff" && v.isSubject,
      reopen: (row.status === "signoff" || row.status === "completed") && v.isHr && !v.isSubject,
      edit: row.status !== "completed" && v.isHr && !v.isSubject,
      delete: v.isHr && !v.isSubject && (row.status !== "completed" || v.isAdmin),
    },
    viewer: { is_subject: v.isSubject, is_evaluator: v.isEvaluator, is_hr: v.isHr },
  };
}

function cleanText(value, label, max = TEXT_MAX) {
  const s = String(value ?? "").trim();
  if (s.length > max) return { error: `Keep "${label}" under ${max} characters.` };
  return { value: s || null };
}

function validYear(y) {
  const n = Number(y);
  return Number.isInteger(n) && n >= 2000 && n <= 2100 ? n : null;
}

// The review period starts on 1 January, or on the hire date for someone
// hired during the year (less than a year in the job when it ends).
function startFor(periodStart, hireDate) {
  const h = validDate(hireDate);
  return h && h > periodStart ? h : periodStart;
}

function validDate(d) {
  return typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d)) ? d : null;
}

async function activeForms() {
  const rows = await db.prepare("SELECT * FROM appraisal_forms ORDER BY position, id").all();
  return rows.map((r) => ({ ...r, job_titles: parseJson(r.job_titles, []), sections: parseJson(r.sections, []) }));
}

function snapshotOf(form) {
  return JSON.stringify({ name: form.name, subtitle: form.subtitle, sections: F.withRefs(form.sections) });
}

// --- e-mail ----------------------------------------------------------------

async function emailOf(employeeId) {
  if (!employeeId) return null;
  return (await db.prepare("SELECT first_name, email FROM employees WHERE id = ?").get(employeeId)) || null;
}

async function hrEmails() {
  return (await db.prepare("SELECT email FROM users WHERE role IN ('admin','hr')").all()).map((r) => r.email);
}

// Fire-and-forget, like the other notifications: a mail failure must never
// undo the step that was just saved.
function tell(fn) {
  Promise.resolve()
    .then(fn)
    .catch((err) => console.error("Appraisal notification failed:", err.message));
}

function mail(to, subject, lines) {
  if (!to || (Array.isArray(to) && to.length === 0)) return;
  return companyName().then((co) =>
    sendMail({ to, subject, text: `${lines.join("\n\n")}\n\nOpen Performance Review in the ${co} portal.` })
  );
}

// --- forms -----------------------------------------------------------------

router.get(
  "/forms",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const forms = await activeForms();
    const used = await db.prepare("SELECT form_id, COUNT(*)::int AS n FROM appraisals WHERE form_id IS NOT NULL GROUP BY form_id").all();
    const byForm = new Map(used.map((u) => [u.form_id, u.n]));
    res.json({
      forms: forms.map((f) => ({
        id: f.id,
        name: f.name,
        subtitle: f.subtitle,
        job_titles: f.job_titles,
        sections: F.withRefs(f.sections),
        job_description: JD.parseJobDescription(f.job_description),
        total_weight: F.totalWeight(f),
        active: f.active,
        position: f.position,
        used: byForm.get(f.id) || 0,
        updated_at: f.updated_at,
      })),
      bands: F.BANDS,
      scale: F.RATING_SCALE,
    });
  })
);

router.post(
  "/forms",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const { form, error } = F.cleanForm(req.body);
    if (error) return res.status(400).json({ error });
    const jd = JD.cleanJobDescription(req.body?.job_description);
    const exists = await db.prepare("SELECT id FROM appraisal_forms WHERE LOWER(name) = LOWER(?)").get(form.name);
    if (exists) return res.status(409).json({ error: `There is already a form called "${form.name}".` });
    const pos = await db.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS p FROM appraisal_forms").get();
    const info = await db
      .prepare(
        "INSERT INTO appraisal_forms (name, subtitle, job_titles, sections, job_description, position, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(form.name, form.subtitle, JSON.stringify(form.job_titles), JSON.stringify(form.sections), JSON.stringify(jd || {}), pos.p, req.user.id, nowUtc());
    await logRequestEvent(req, "appraisal_form_create", {
      entityType: "appraisal_form",
      entityId: Number(info.lastInsertRowid),
      details: { name: form.name },
    });
    res.status(201).json({ id: Number(info.lastInsertRowid) });
  })
);

router.put(
  "/forms/:id",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const existing = await db.prepare("SELECT * FROM appraisal_forms WHERE id = ?").get(req.params.id);
    if (!existing) return res.status(404).json({ error: "Form not found" });
    // Archive / restore only.
    if (req.body && Object.keys(req.body).length === 1 && typeof req.body.active === "boolean") {
      await db.prepare("UPDATE appraisal_forms SET active = ?, updated_by = ?, updated_at = ? WHERE id = ?").run(req.body.active, req.user.id, nowUtc(), existing.id);
      await logRequestEvent(req, req.body.active ? "appraisal_form_restore" : "appraisal_form_archive", {
        entityType: "appraisal_form",
        entityId: existing.id,
        details: { name: existing.name },
      });
      return res.json({ ok: true });
    }
    const { form, error } = F.cleanForm(req.body);
    if (error) return res.status(400).json({ error });
    const clash = await db.prepare("SELECT id FROM appraisal_forms WHERE LOWER(name) = LOWER(?) AND id <> ?").get(form.name, existing.id);
    if (clash) return res.status(409).json({ error: `There is already a form called "${form.name}".` });
    // Left out of the request = keep the description as it is.
    const jdText =
      req.body?.job_description === undefined ? existing.job_description : JSON.stringify(JD.cleanJobDescription(req.body.job_description) || {});
    await db
      .prepare("UPDATE appraisal_forms SET name = ?, subtitle = ?, job_titles = ?, sections = ?, job_description = ?, updated_by = ?, updated_at = ? WHERE id = ?")
      .run(form.name, form.subtitle, JSON.stringify(form.job_titles), JSON.stringify(form.sections), jdText, req.user.id, nowUtc(), existing.id);
    await logRequestEvent(req, "appraisal_form_update", {
      entityType: "appraisal_form",
      entityId: existing.id,
      details: { name: form.name, was: existing.name },
    });
    res.json({ ok: true });
  })
);

// Appraisals keep their own copy of the form, so deleting one never touches them.
router.delete(
  "/forms/:id",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const existing = await db.prepare("SELECT * FROM appraisal_forms WHERE id = ?").get(req.params.id);
    if (!existing) return res.status(404).json({ error: "Form not found" });
    await db.prepare("DELETE FROM appraisal_forms WHERE id = ?").run(existing.id);
    await logRequestEvent(req, "appraisal_form_delete", {
      entityType: "appraisal_form",
      entityId: existing.id,
      details: { name: existing.name },
    });
    res.status(204).end();
  })
);

// --- lists -----------------------------------------------------------------

router.get(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    const isHr = ["admin", "hr"].includes(req.user.role);
    const me = Number(req.user.employee_id) || null;
    const year = req.query.year ? validYear(req.query.year) : null;
    if (req.query.year && !year) return res.status(400).json({ error: "Invalid year" });
    let sql = `SELECT ${COLUMNS} ${FROM} WHERE 1=1`;
    const params = [];
    if (!isHr) {
      if (!me) return res.json({ rows: [], years: [] });
      sql += " AND (a.employee_id = ? OR a.evaluator_id = ?)";
      params.push(me, me);
    }
    if (year) {
      sql += " AND a.year = ?";
      params.push(year);
    }
    if (req.query.type && evalTypeOf(req.query.type)) {
      sql += " AND a.eval_type = ?";
      params.push(req.query.type);
    }
    sql += " ORDER BY a.year DESC, e.last_name, e.first_name, a.period_start";
    const rows = await db.prepare(sql).all(...params);
    const years = isHr
      ? (await db.prepare("SELECT DISTINCT year FROM appraisals ORDER BY year DESC").all()).map((r) => r.year)
      : [...new Set(rows.map((r) => r.year))];
    const isAdmin = req.user.role === "admin";
    res.json({
      rows: rows.map((r) => {
        const p = present(r, { ...viewerOf(req, r), isAdmin });
        // The list needs no sheet.
        delete p.form;
        delete p.self_ratings;
        delete p.manager_ratings;
        delete p.self_notes;
        delete p.achievements;
        delete p.growth;
        delete p.action_plan;
        delete p.employee_comment;
        delete p.recommendation_note;
        return p;
      }),
      years,
      bands: F.BANDS,
    });
  })
);

// Finished ratings (evaluated: sent for sign-off or signed) for the profile
// and the dashboard. Never one still being written.
async function ratingsFor(employeeId) {
  const rows = await db
    .prepare(
      `SELECT a.id, a.year, a.eval_type, a.title, a.recommendation, a.status, a.final_score, a.job_title, a.form_snapshot, a.evaluated_at, a.signed_at,
              ev.first_name || ' ' || ev.last_name AS evaluator_name, ${NAME_OF("eb", "ebe")} AS evaluated_by_name
         FROM appraisals a
         LEFT JOIN employees ev ON ev.id = a.evaluator_id
         LEFT JOIN users eb ON eb.id = a.evaluated_by LEFT JOIN employees ebe ON ebe.id = eb.employee_id
        WHERE a.employee_id = ? AND a.status IN ('signoff','completed') AND a.final_score IS NOT NULL
        ORDER BY a.evaluated_at DESC NULLS LAST, a.year DESC`
    )
    .all(employeeId);
  return rows.map((r) => {
    const band = F.bandFor(Number(r.final_score));
    return {
      id: r.id,
      year: r.year,
      eval_type: r.eval_type || "annual",
      eval_type_short: (EVAL_TYPES[r.eval_type] || EVAL_TYPES.annual).short,
      title: r.title || null,
      review_name: reviewName(r.eval_type || "annual", r.year, r.title),
      recommendation_label: r.recommendation ? RECOMMENDATIONS[r.recommendation] || null : null,
      status: r.status,
      status_label: STATUS_LABEL[r.status],
      final_score: Number(r.final_score),
      rating_band: band.label,
      band_tone: band.tone,
      form_name: parseJson(r.form_snapshot, {}).name || null,
      job_title: r.job_title,
      evaluated_by_name: r.evaluated_by_name || r.evaluator_name,
      evaluated_at: r.evaluated_at,
      signed_at: r.signed_at,
    };
  });
}

router.get(
  "/my-rating",
  requireAuth,
  asyncHandler(async (req, res) => {
    const me = Number(req.user.employee_id) || null;
    if (!me) return res.json({ latest: null, open: null });
    const ratings = await ratingsFor(me);
    // An appraisal waiting on this person, so the dashboard can point to it.
    const open = await db
      .prepare(
        `SELECT id, year, eval_type, title, status, due_date FROM appraisals
          WHERE (employee_id = ? AND status IN ('self','signoff')) ORDER BY due_date NULLS LAST, year DESC LIMIT 1`
      )
      .get(me);
    const toReview = await db
      .prepare("SELECT COUNT(*)::int AS n FROM appraisals WHERE evaluator_id = ? AND status = 'evaluator' AND employee_id <> ?")
      .get(me, me);
    res.json({
      // The annual rating is the official one; without one, the latest review of any type.
      latest: ratings.find((r) => r.eval_type === "annual") || ratings[0] || null,
      previous: ratings.filter((r) => r.eval_type === "annual")[1] || null,
      recent: ratings.slice(0, 5),
      open: open ? { ...open, review_name: reviewName(open.eval_type, open.year, open.title), status_label: STATUS_LABEL[open.status], overdue: !!open.due_date && open.due_date < todayManila() } : null,
      to_review: toReview.n,
    });
  })
);

router.get(
  "/employee/:id/ratings",
  requireAuth,
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid employee" });
    const isHr = ["admin", "hr"].includes(req.user.role);
    if (!isHr && Number(req.user.employee_id) !== id) return res.status(403).json({ error: "Insufficient permissions" });
    res.json({ ratings: await ratingsFor(id) });
  })
);

// --- job descriptions --------------------------------------------------------

const DUTIES_MAX = 3000;

// The role's description (from the form their job title matches) and the
// duties HR wrote for this one person. HR and admins see anyone; employees
// see their own and those of the people who report to them.
async function jobDescriptionFor(employeeId) {
  const e = await db
    .prepare(
      `SELECT e.id, e.first_name || ' ' || e.last_name AS name, e.position, e.manager_id, e.hire_date, d.name AS department,
              n.duties, n.updated_at AS duties_updated_at, ${NAME_OF("nu", "ne")} AS duties_updated_by_name
         FROM employees e
         LEFT JOIN departments d ON d.id = e.department_id
         LEFT JOIN employee_job_notes n ON n.employee_id = e.id
         LEFT JOIN users nu ON nu.id = n.updated_by
         LEFT JOIN employees ne ON ne.id = nu.employee_id
        WHERE e.id = ?`
    )
    .get(employeeId);
  if (!e) return null;
  const forms = (await activeForms()).filter((f) => f.active);
  const form = F.matchForm(e.position, forms);
  const raw = form ? (await db.prepare("SELECT job_description FROM appraisal_forms WHERE id = ?").get(form.id))?.job_description : null;
  return {
    employee: { id: e.id, name: e.name, position: e.position, department: e.department, hire_date: e.hire_date, manager_id: e.manager_id },
    role: form ? { id: form.id, name: form.name, job_description: JD.parseJobDescription(raw) } : null,
    duties: e.duties || "",
    duties_updated_at: e.duties_updated_at || null,
    duties_updated_by_name: e.duties ? e.duties_updated_by_name : null,
  };
}

router.get(
  "/my-job-description",
  requireAuth,
  asyncHandler(async (req, res) => {
    const me = Number(req.user.employee_id);
    if (!me) return res.json({ job: null });
    res.json({ job: await jobDescriptionFor(me), can_edit: ["admin", "hr"].includes(req.user.role) });
  })
);

router.get(
  "/employee/:id/job-description",
  requireAuth,
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid employee" });
    const job = await jobDescriptionFor(id);
    if (!job) return res.status(404).json({ error: "Employee not found" });
    const isHr = ["admin", "hr"].includes(req.user.role);
    const me = Number(req.user.employee_id) || null;
    if (!isHr && me !== id && Number(job.employee.manager_id) !== me) return res.status(403).json({ error: "Insufficient permissions" });
    res.json({ job, can_edit: isHr });
  })
);

router.put(
  "/employee/:id/job-description",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid employee" });
    const emp = await db.prepare("SELECT id, first_name || ' ' || last_name AS name FROM employees WHERE id = ?").get(id);
    if (!emp) return res.status(404).json({ error: "Employee not found" });
    const duties = String(req.body?.duties ?? "").replace(/\r\n/g, "\n").trim();
    if (duties.length > DUTIES_MAX) return res.status(400).json({ error: `Keep the duties under ${DUTIES_MAX} characters.` });
    await db
      .prepare(
        `INSERT INTO employee_job_notes (employee_id, duties, updated_by, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (employee_id) DO UPDATE SET duties = EXCLUDED.duties, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`
      )
      .run(id, duties || null, req.user.id, nowUtc());
    await logRequestEvent(req, "job_description_update", {
      entityType: "employee",
      entityId: id,
      details: { employee: emp.name, length: duties.length },
    });
    res.json({ job: await jobDescriptionFor(id), can_edit: true });
  })
);

router.get(
  "/people",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const year = validYear(req.query.year) || new Date().getFullYear();
    const type = evalTypeOf(req.query.type) || "annual";
    const forms = (await activeForms()).filter((f) => f.active);
    const people = await db
      .prepare(
        `SELECT e.id, e.first_name || ' ' || e.last_name AS name, e.position, e.status, e.manager_id, e.hire_date,
                m.first_name || ' ' || m.last_name AS manager_name, d.name AS department,
                EXISTS (SELECT 1 FROM users u WHERE u.employee_id = e.id) AS has_login,
                (SELECT a.id FROM appraisals a WHERE a.employee_id = e.id AND a.year = ? AND a.eval_type = ? LIMIT 1) AS appraisal_id
           FROM employees e
           LEFT JOIN employees m ON m.id = e.manager_id
           LEFT JOIN departments d ON d.id = e.department_id
          ORDER BY e.status = 'active' DESC, e.last_name, e.first_name`
      )
      .all(year, type);
    res.json({
      year,
      type,
      types: Object.entries(EVAL_TYPES).map(([key, t]) => ({ key, label: t.label, short: t.short })),
      recommendations: RECOMMENDATIONS,
      probation_months: PROBATION_MONTHS,
      people: people.map((p) => {
        const match = F.matchForm(p.position, forms);
        const period = defaultPeriod(type, year, p.hire_date);
        return {
          ...p,
          // Only annual and mid-year are once a year; the others may repeat.
          appraisal_id: PERIODIC.includes(type) ? p.appraisal_id : null,
          form_id: match ? match.id : null,
          form_name: match ? match.name : null,
          // Suggested review period for this type: from the hire date for someone
          // hired during it, and for a probationary review the six months from hiring.
          period_start: period ? period[0] : null,
          period_end: period ? period[1] : null,
          first_year: PERIODIC.includes(type) && !!period && period[0] !== `${year}-01-01`,
          hired_after: PERIODIC.includes(type) && !!validDate(p.hire_date) && p.hire_date > (period ? period[1] : `${year}-12-31`),
        };
      }),
      forms: forms.map((f) => ({ id: f.id, name: f.name, job_titles: f.job_titles })),
    });
  })
);

// --- start -----------------------------------------------------------------

async function startOne(req, { employee, form, evaluatorId, year, periodStart, periodEnd, dueDate, evalType = "annual", title = null }) {
  const info = await db
    .prepare(
      `INSERT INTO appraisals (employee_id, year, eval_type, title, period_start, period_end, due_date, form_id, form_snapshot, job_title, department,
                               evaluator_id, status, started_by, started_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'self', ?, ?, ?)`
    )
    .run(
      employee.id,
      year,
      evalType,
      title,
      periodStart,
      periodEnd,
      dueDate || null,
      form.id,
      snapshotOf(form),
      employee.position || form.name,
      employee.department || null,
      evaluatorId,
      req.user.id,
      nowUtc(),
      nowUtc()
    );
  const id = Number(info.lastInsertRowid);
  tell(async () => {
    const emp = await emailOf(employee.id);
    if (emp && employee.has_login) {
      const name = reviewName(evalType, year, title);
      await mail(emp.email, `Your ${name} — please rate yourself`, [
        `Hi ${emp.first_name},`,
        `Your ${name} (${form.name}, ${periodStart} to ${periodEnd}) has started. Please give yourself a rating from 1 to 5 on each item and send it to your evaluator.`,
        ...(dueDate ? [`The whole review is due by ${dueDate}.`] : []),
      ]);
    }
  });
  return id;
}

router.post(
  "/",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const b = req.body || {};
    const evalType = b.eval_type === undefined ? "annual" : evalTypeOf(b.eval_type);
    if (!evalType) return res.status(400).json({ error: "Choose the type of review." });
    const title = String(b.title ?? "").trim().slice(0, 120) || null;
    if (evalType === "special" && !title) return res.status(400).json({ error: "Give the special review a title, e.g. \"Plant 2 project hand-over\"." });
    let year = validYear(b.year);
    if (PERIODIC.includes(evalType) && !year) return res.status(400).json({ error: "Choose the year being reviewed." });
    const employee = await db
      .prepare(
        `SELECT e.id, e.first_name || ' ' || e.last_name AS name, e.position, e.manager_id, e.hire_date, d.name AS department,
                EXISTS (SELECT 1 FROM users u WHERE u.employee_id = e.id) AS has_login
           FROM employees e LEFT JOIN departments d ON d.id = e.department_id WHERE e.id = ?`
      )
      .get(b.employee_id);
    if (!employee) return res.status(400).json({ error: "Choose the employee." });
    if (Number(employee.id) === Number(req.user.employee_id)) {
      return res.status(400).json({ error: "You cannot start your own review. Ask another HR person or an admin." });
    }
    const form = (await activeForms()).find((f) => f.id === Number(b.form_id));
    if (!form || !form.active) return res.status(400).json({ error: "Choose the form for this employee's role." });
    let evaluatorId = b.evaluator_id === undefined ? employee.manager_id : b.evaluator_id;
    evaluatorId = evaluatorId ? Number(evaluatorId) : null;
    if (evaluatorId) {
      if (evaluatorId === Number(employee.id)) return res.status(400).json({ error: "The employee cannot be their own evaluator." });
      const ev = await db.prepare("SELECT id FROM employees WHERE id = ?").get(evaluatorId);
      if (!ev) return res.status(400).json({ error: "That evaluator was not found." });
    }
    const period = defaultPeriod(evalType, year || new Date().getFullYear(), employee.hire_date);
    const periodStart = validDate(b.period_start) || (period && period[0]);
    const periodEnd = validDate(b.period_end) || (period && period[1]);
    if (!periodStart || !periodEnd) {
      return res.status(400).json({
        error:
          evalType === "probationary"
            ? `${employee.name} has no hire date on file. Enter the probation period, or add the hire date to their profile.`
            : "Enter the review period (from and to).",
      });
    }
    if (validDate(employee.hire_date) && employee.hire_date > periodEnd) {
      return res.status(400).json({ error: `${employee.name} was hired on ${employee.hire_date}, after this review period.` });
    }
    if (periodEnd < periodStart) return res.status(400).json({ error: "The review period ends before it starts." });
    // Probationary and special reviews belong to the year their period ends.
    if (!PERIODIC.includes(evalType)) year = Number(periodEnd.slice(0, 4));
    if (b.due_date && !validDate(b.due_date)) return res.status(400).json({ error: "The due date is not a valid date." });
    const dueDate = validDate(b.due_date) || null;
    if (PERIODIC.includes(evalType)) {
      const dup = await db.prepare("SELECT id FROM appraisals WHERE employee_id = ? AND year = ? AND eval_type = ?").get(employee.id, year, evalType);
      if (dup) return res.status(409).json({ error: `${employee.name} already has a ${reviewName(evalType, year)}.`, id: dup.id });
    }
    const id = await startOne(req, { employee, form, evaluatorId, year, periodStart, periodEnd, dueDate, evalType, title });
    await logRequestEvent(req, "appraisal_start", {
      entityType: "appraisal",
      entityId: id,
      details: { employee: employee.name, year, eval_type: evalType, title, period: `${periodStart} to ${periodEnd}`, form: form.name, due_date: dueDate },
    });
    res.status(201).json({ id });
  })
);

router.post(
  "/bulk",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const b = req.body || {};
    const year = validYear(b.year);
    if (!year) return res.status(400).json({ error: "Choose the year being reviewed." });
    const evalType = b.eval_type === undefined ? "annual" : evalTypeOf(b.eval_type);
    if (!PERIODIC.includes(evalType)) {
      return res.status(400).json({ error: "Only annual and mid-year reviews are started for everyone. Start probationary and special reviews one by one." });
    }
    const periodStart = validDate(b.period_start) || `${year}-01-01`;
    const periodEnd = validDate(b.period_end) || (evalType === "midyear" ? `${year}-06-30` : `${year}-12-31`);
    if (periodEnd < periodStart) return res.status(400).json({ error: "The review period ends before it starts." });
    if (b.due_date && !validDate(b.due_date)) return res.status(400).json({ error: "The due date is not a valid date." });
    const dueDate = validDate(b.due_date) || null;
    const forms = (await activeForms()).filter((f) => f.active);
    const people = await db
      .prepare(
        `SELECT e.id, e.first_name || ' ' || e.last_name AS name, e.position, e.manager_id, e.hire_date, d.name AS department,
                EXISTS (SELECT 1 FROM users u WHERE u.employee_id = e.id) AS has_login
           FROM employees e LEFT JOIN departments d ON d.id = e.department_id
          WHERE e.status = 'active'
            AND NOT EXISTS (SELECT 1 FROM appraisals a WHERE a.employee_id = e.id AND a.year = ? AND a.eval_type = ?)
          ORDER BY e.last_name, e.first_name`
      )
      .all(year, evalType);
    const plan = [];
    const skipped = [];
    for (const p of people) {
      if (Number(p.id) === Number(req.user.employee_id)) {
        skipped.push({ id: p.id, name: p.name, position: p.position, reason: "Your own — another HR person or an admin starts it" });
        continue;
      }
      if (validDate(p.hire_date) && p.hire_date > periodEnd) {
        skipped.push({ id: p.id, name: p.name, position: p.position, reason: `Hired ${p.hire_date}, after this review period` });
        continue;
      }
      const form = F.matchForm(p.position, forms);
      if (!form) {
        skipped.push({ id: p.id, name: p.name, position: p.position, reason: "No form matches this job title — start it by hand" });
        continue;
      }
      plan.push({ employee: p, form, start: startFor(periodStart, p.hire_date), evaluatorId: p.manager_id && Number(p.manager_id) !== Number(p.id) ? Number(p.manager_id) : null });
    }
    const summary = (x) => ({
      id: x.employee.id,
      name: x.employee.name,
      position: x.employee.position,
      form_name: x.form.name,
      period_start: x.start,
      hire_date: x.employee.hire_date || null,
      first_year: x.start !== periodStart,
    });
    if (b.dry_run) return res.json({ year, eval_type: evalType, will_start: plan.map(summary), skipped });
    // HR may untick people in the preview: only the ticked ones start. Without
    // the list (an older page), everyone in the plan starts, as before.
    let chosen = plan;
    if (Array.isArray(b.employee_ids)) {
      const want = new Set(b.employee_ids.map(Number));
      if (want.size === 0) return res.status(400).json({ error: "Tick at least one employee to start." });
      chosen = plan.filter((x) => want.has(Number(x.employee.id)));
      for (const x of plan) {
        if (!want.has(Number(x.employee.id))) skipped.push({ id: x.employee.id, name: x.employee.name, position: x.employee.position, reason: "Unticked — not started this time" });
      }
    }
    const started = [];
    for (const x of chosen) {
      const id = await startOne(req, { ...x, year, periodStart: x.start, periodEnd, dueDate, evalType });
      started.push({ ...summary(x), appraisal_id: id });
    }
    await logRequestEvent(req, "appraisal_start_bulk", {
      entityType: "appraisal",
      details: { year, eval_type: evalType, due_date: dueDate, started: started.length, skipped: skipped.length },
    });
    res.status(201).json({ year, eval_type: evalType, started, skipped });
  })
);

// --- one appraisal ---------------------------------------------------------

async function loadFor(req, res) {
  const row = await loadRow(req.params.id);
  if (!row) {
    res.status(404).json({ error: "Review not found" });
    return null;
  }
  const v = { ...viewerOf(req, row), isAdmin: req.user.role === "admin" };
  if (!v.canSee) {
    res.status(403).json({ error: "Insufficient permissions" });
    return null;
  }
  return { row, v };
}

router.get(
  "/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const got = await loadFor(req, res);
    if (!got) return;
    res.json({ appraisal: present(got.row, got.v), bands: F.BANDS, scale: F.RATING_SCALE });
  })
);

router.put(
  "/:id",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const got = await loadFor(req, res);
    if (!got) return;
    const { row, v } = got;
    if (v.isSubject) return res.status(403).json({ error: "You cannot change your own review." });
    if (row.status === "completed") return res.status(400).json({ error: "This review is completed. Reopen it first." });
    const b = req.body || {};
    const sets = [];
    const params = [];
    const changed = {};
    if (b.evaluator_id !== undefined) {
      const ev = b.evaluator_id ? Number(b.evaluator_id) : null;
      if (ev && ev === Number(row.employee_id)) return res.status(400).json({ error: "The employee cannot be their own evaluator." });
      if (ev && !(await db.prepare("SELECT id FROM employees WHERE id = ?").get(ev))) {
        return res.status(400).json({ error: "That evaluator was not found." });
      }
      sets.push("evaluator_id = ?");
      params.push(ev);
      changed.evaluator_id = ev;
    }
    const ps = b.period_start !== undefined ? validDate(b.period_start) : row.period_start;
    const pe = b.period_end !== undefined ? validDate(b.period_end) : row.period_end;
    if (b.period_start !== undefined || b.period_end !== undefined) {
      if (!ps || !pe) return res.status(400).json({ error: "Give the review period's start and end dates." });
      if (pe < ps) return res.status(400).json({ error: "The review period ends before it starts." });
      sets.push("period_start = ?", "period_end = ?");
      params.push(ps, pe);
      changed.period = `${ps} – ${pe}`;
    }
    if (b.due_date !== undefined && (b.due_date || null) !== (row.due_date || null)) {
      if (b.due_date && !validDate(b.due_date)) return res.status(400).json({ error: "The due date is not a valid date." });
      sets.push("due_date = ?");
      params.push(validDate(b.due_date) || null);
      changed.due_date = validDate(b.due_date) || "none";
    }
    if (b.form_id !== undefined && Number(b.form_id) !== Number(row.form_id)) {
      // A new form means new criteria, so only before anyone has rated.
      if (row.status !== "self" || row.self_submitted_at) {
        return res.status(400).json({ error: "The form can only be changed before the self-assessment is sent." });
      }
      const form = (await activeForms()).find((f) => f.id === Number(b.form_id) && f.active);
      if (!form) return res.status(400).json({ error: "Choose an active form." });
      sets.push("form_id = ?", "form_snapshot = ?", "self_ratings = '{}'", "manager_ratings = '{}'");
      params.push(form.id, snapshotOf(form));
      changed.form = form.name;
    }
    if (sets.length === 0) return res.json({ appraisal: present(row, v) });
    sets.push("updated_at = ?");
    params.push(nowUtc());
    await db.prepare(`UPDATE appraisals SET ${sets.join(", ")} WHERE id = ?`).run(...params, row.id);
    await logRequestEvent(req, "appraisal_update", {
      entityType: "appraisal",
      entityId: row.id,
      details: { employee: row.employee_name, year: row.year, ...changed },
    });
    res.json({ appraisal: present(await loadRow(row.id), v) });
  })
);

router.put(
  "/:id/self",
  requireAuth,
  asyncHandler(async (req, res) => {
    const got = await loadFor(req, res);
    if (!got) return;
    const { row, v } = got;
    if (!v.isSubject) return res.status(403).json({ error: "Only the employee fills in their self-assessment." });
    if (row.status !== "self") return res.status(400).json({ error: "Your self-assessment has already been sent." });
    const form = parseJson(row.form_snapshot, { sections: [] });
    const { ratings, missing } = F.cleanRatings(req.body?.ratings, form);
    const notes = cleanText(req.body?.self_notes, "Your notes");
    if (notes.error) return res.status(400).json({ error: notes.error });
    const submit = !!req.body?.submit;
    if (submit && missing.length) {
      return res.status(400).json({ error: `Rate every item before sending. Still to rate: ${missing.join(", ")}.`, missing });
    }
    if (submit && req.body?.certify !== true) {
      return res.status(400).json({ error: "Tick the certification at the bottom of the form before sending.", certify: true });
    }
    const certification = F.certificationText({ name: row.employee_name, periodStart: row.period_start, periodEnd: row.period_end });
    if (submit) {
      await db
        .prepare(
          `UPDATE appraisals SET self_ratings = ?, self_notes = ?, self_score = ?, status = 'evaluator',
                  self_submitted_by = ?, self_submitted_at = ?, self_skipped = false, self_certification = ?,
                  returned_note = NULL, returned_at = NULL, returned_by = NULL, updated_at = ?
            WHERE id = ? AND status = 'self'`
        )
        .run(JSON.stringify(ratings), notes.value, F.scoreOf(form, ratings), req.user.id, nowUtc(), certification, nowUtc(), row.id);
      await logRequestEvent(req, "appraisal_self_submit", {
        entityType: "appraisal",
        entityId: row.id,
        details: { year: row.year, certified: true, certification },
      });
      tell(async () => {
        const ev = await emailOf(row.evaluator_id);
        const to = row.evaluator_has_login && ev ? ev.email : await hrEmails();
        await mail(to, `${row.employee_name}'s ${reviewName(row.eval_type, row.year, row.title)} is ready for your review`, [
          `${row.employee_name} has sent their self-assessment for the ${reviewName(row.eval_type, row.year, row.title)}.`,
          "Please add your ratings and the write-up, then send it to them for sign-off.",
        ]);
      });
    } else {
      await db
        .prepare("UPDATE appraisals SET self_ratings = ?, self_notes = ?, updated_at = ? WHERE id = ? AND status = 'self'")
        .run(JSON.stringify(ratings), notes.value, nowUtc(), row.id);
    }
    res.json({ appraisal: present(await loadRow(row.id), v) });
  })
);

router.put(
  "/:id/skip-self",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const got = await loadFor(req, res);
    if (!got) return;
    const { row, v } = got;
    if (v.isSubject) return res.status(403).json({ error: "You cannot skip your own self-assessment." });
    if (row.status !== "self") return res.status(400).json({ error: "The self-assessment is no longer open." });
    await db
      .prepare(
        `UPDATE appraisals SET status = 'evaluator', self_skipped = true, self_submitted_by = ?, self_submitted_at = ?, self_certification = NULL,
                returned_note = NULL, returned_at = NULL, returned_by = NULL, updated_at = ?
          WHERE id = ? AND status = 'self'`
      )
      .run(req.user.id, nowUtc(), nowUtc(), row.id);
    await logRequestEvent(req, "appraisal_self_skip", {
      entityType: "appraisal",
      entityId: row.id,
      details: { employee: row.employee_name, year: row.year },
    });
    res.json({ appraisal: present(await loadRow(row.id), v) });
  })
);

router.put(
  "/:id/evaluate",
  requireAuth,
  asyncHandler(async (req, res) => {
    const got = await loadFor(req, res);
    if (!got) return;
    const { row, v } = got;
    if (!v.canEvaluate) {
      return res.status(403).json({ error: v.isSubject ? "You cannot evaluate your own review." : "Only the evaluator or HR can rate this." });
    }
    if (row.status !== "evaluator") {
      return res.status(400).json({ error: row.status === "self" ? "Waiting for the employee's self-assessment." : "This has already been sent for sign-off." });
    }
    const form = parseJson(row.form_snapshot, { sections: [] });
    const { ratings, missing } = F.cleanRatings(req.body?.ratings, form);
    const texts = {};
    for (const [key, label] of [
      ["achievements", "Key achievements & contributions"],
      ["growth", "Areas for technical & professional growth"],
      ["action_plan", "Action plan & future goals"],
    ]) {
      const t = cleanText(req.body?.[key], label);
      if (t.error) return res.status(400).json({ error: t.error });
      texts[key] = t.value;
    }
    // Probationary: regularize / extend / do not regularize, with an optional note.
    let rec = row.eval_type === "probationary" ? req.body?.recommendation ?? row.recommendation ?? null : null;
    if (rec !== null && rec !== "" && !Object.prototype.hasOwnProperty.call(RECOMMENDATIONS, rec)) {
      return res.status(400).json({ error: "Choose a recommendation from the list." });
    }
    rec = rec || null;
    const recNote = cleanText(row.eval_type === "probationary" ? req.body?.recommendation_note ?? row.recommendation_note : null, "Recommendation note", NOTE_MAX);
    if (recNote.error) return res.status(400).json({ error: recNote.error });
    const submit = !!req.body?.submit;
    if (submit) {
      if (missing.length) {
        return res.status(400).json({ error: `Rate every item before sending. Still to rate: ${missing.join(", ")}.`, missing });
      }
      if (row.eval_type === "probationary" && !rec) {
        return res.status(400).json({ error: "Choose your recommendation: regularize, extend probation, or do not regularize.", recommendation: true });
      }
      if (rec === "extend" && !recNote.value) {
        return res.status(400).json({ error: "Say how long to extend the probation, and why, in the recommendation note.", recommendation: true });
      }
      const blank = [
        ["achievements", "Key achievements & contributions"],
        ["growth", "Areas for growth"],
        ["action_plan", "Action plan & future goals"],
      ].filter(([k]) => !texts[k]);
      if (blank.length) return res.status(400).json({ error: `Fill in ${blank.map(([, l]) => `"${l}"`).join(" and ")} before sending.` });
      const score = F.scoreOf(form, ratings);
      const band = F.bandFor(score);
      await db
        .prepare(
          `UPDATE appraisals SET manager_ratings = ?, achievements = ?, growth = ?, action_plan = ?, recommendation = ?, recommendation_note = ?,
                  final_score = ?, rating_band = ?, status = 'signoff', evaluated_by = ?, evaluated_at = ?, updated_at = ?
            WHERE id = ? AND status = 'evaluator'`
        )
        .run(JSON.stringify(ratings), texts.achievements, texts.growth, texts.action_plan, rec, recNote.value, score, band.label, req.user.id, nowUtc(), nowUtc(), row.id);
      await logRequestEvent(req, "appraisal_evaluate", {
        entityType: "appraisal",
        entityId: row.id,
        details: { employee: row.employee_name, year: row.year, eval_type: row.eval_type, score, band: band.label, recommendation: rec },
      });
      tell(async () => {
        const emp = await emailOf(row.employee_id);
        if (emp && row.employee_has_login) {
          await mail(emp.email, `Your ${reviewName(row.eval_type, row.year, row.title)} is ready for your sign-off`, [
            `Hi ${emp.first_name},`,
            `Your evaluator has finished your ${reviewName(row.eval_type, row.year, row.title)}. Please read it, add a comment if you wish, and sign it off.`,
          ]);
        }
      });
    } else {
      await db
        .prepare(
          "UPDATE appraisals SET manager_ratings = ?, achievements = ?, growth = ?, action_plan = ?, recommendation = ?, recommendation_note = ?, updated_at = ? WHERE id = ? AND status = 'evaluator'"
        )
        .run(JSON.stringify(ratings), texts.achievements, texts.growth, texts.action_plan, rec, recNote.value, nowUtc(), row.id);
    }
    res.json({ appraisal: present(await loadRow(row.id), v) });
  })
);

router.put(
  "/:id/return",
  requireAuth,
  asyncHandler(async (req, res) => {
    const got = await loadFor(req, res);
    if (!got) return;
    const { row, v } = got;
    if (!v.canEvaluate) return res.status(403).json({ error: "Only the evaluator or HR can send it back." });
    if (row.status !== "evaluator") return res.status(400).json({ error: "Only a review under evaluator review can be sent back." });
    const note = String(req.body?.note || "").trim();
    if (!note) return res.status(400).json({ error: "Say what the employee should change." });
    if (note.length > NOTE_MAX) return res.status(400).json({ error: `Keep the note under ${NOTE_MAX} characters.` });
    await db
      .prepare(
        "UPDATE appraisals SET status = 'self', returned_note = ?, returned_at = ?, returned_by = ?, self_skipped = false, self_certification = NULL, updated_at = ? WHERE id = ? AND status = 'evaluator'"
      )
      .run(note, nowUtc(), req.user.id, nowUtc(), row.id);
    await logRequestEvent(req, "appraisal_return", {
      entityType: "appraisal",
      entityId: row.id,
      details: { employee: row.employee_name, year: row.year },
    });
    tell(async () => {
      const emp = await emailOf(row.employee_id);
      if (emp && row.employee_has_login) {
        await mail(emp.email, `Your ${row.year} self-assessment was returned for changes`, [
          `Hi ${emp.first_name},`,
          `Your self-assessment was sent back with this note:\n“${note}”`,
          "Please update it and send it again.",
        ]);
      }
    });
    res.json({ appraisal: present(await loadRow(row.id), v) });
  })
);

router.put(
  "/:id/sign",
  requireAuth,
  asyncHandler(async (req, res) => {
    const got = await loadFor(req, res);
    if (!got) return;
    const { row, v } = got;
    if (!v.isSubject) return res.status(403).json({ error: "Only the employee signs off their review." });
    if (row.status !== "signoff") return res.status(400).json({ error: "This review is not waiting for your sign-off." });
    const comment = cleanText(req.body?.comment, "Your comment", 2000);
    if (comment.error) return res.status(400).json({ error: comment.error });
    await db
      .prepare(
        "UPDATE appraisals SET status = 'completed', employee_comment = ?, signed_by = ?, signed_at = ?, updated_at = ? WHERE id = ? AND status = 'signoff'"
      )
      .run(comment.value, req.user.id, nowUtc(), nowUtc(), row.id);
    await logRequestEvent(req, "appraisal_sign", { entityType: "appraisal", entityId: row.id, details: { year: row.year } });
    tell(async () => {
      const ev = await emailOf(row.evaluator_id);
      const to = [...new Set([...(ev && row.evaluator_has_login ? [ev.email] : []), ...(await hrEmails())])];
      await mail(to, `${row.employee_name} signed off their ${reviewName(row.eval_type, row.year, row.title)}`, [
        `${row.employee_name} has signed off their ${reviewName(row.eval_type, row.year, row.title)}.`,
        comment.value ? `Their comment:\n“${comment.value}”` : "They left no comment.",
      ]);
    });
    res.json({ appraisal: present(await loadRow(row.id), v) });
  })
);

router.put(
  "/:id/reopen",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const got = await loadFor(req, res);
    if (!got) return;
    const { row, v } = got;
    if (v.isSubject) return res.status(403).json({ error: "You cannot reopen your own review." });
    if (row.status !== "signoff" && row.status !== "completed") {
      return res.status(400).json({ error: "Only an evaluated or completed review can be reopened." });
    }
    // The ratings and write-up stay, to be corrected; the score comes off the
    // profile until it is sent again.
    await db
      .prepare(
        `UPDATE appraisals SET status = 'evaluator', final_score = NULL, rating_band = NULL, evaluated_by = NULL, evaluated_at = NULL,
                signed_by = NULL, signed_at = NULL, updated_at = ? WHERE id = ?`
      )
      .run(nowUtc(), row.id);
    await logRequestEvent(req, "appraisal_reopen", {
      entityType: "appraisal",
      entityId: row.id,
      details: { employee: row.employee_name, year: row.year, was: row.status, score: row.final_score },
    });
    res.json({ appraisal: present(await loadRow(row.id), v) });
  })
);

router.delete(
  "/:id",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const got = await loadFor(req, res);
    if (!got) return;
    const { row, v } = got;
    if (v.isSubject) return res.status(403).json({ error: "You cannot delete your own review." });
    if (row.status === "completed" && req.user.role !== "admin") {
      return res.status(403).json({ error: "A completed review can only be deleted by an admin." });
    }
    await db.prepare("DELETE FROM appraisals WHERE id = ?").run(row.id);
    await logRequestEvent(req, "appraisal_delete", {
      entityType: "appraisal",
      entityId: row.id,
      details: { employee: row.employee_name, year: row.year, status: row.status, score: row.final_score },
    });
    res.status(204).end();
  })
);

// --- Excel, in the template's layout ---------------------------------------

router.get(
  "/:id/export",
  requireAuth,
  asyncHandler(async (req, res) => {
    const got = await loadFor(req, res);
    if (!got) return;
    const a = present(got.row, got.v);
    const ExcelJS = require("exceljs");
    const wb = new ExcelJS.Workbook();
    wb.creator = await companyName();
    const sheetName = (a.form_name || "Appraisal").replace(/[\\/?*[\]:]/g, " ").slice(0, 31);
    const ws = wb.addWorksheet(sheetName, { pageSetup: { paperSize: 9, orientation: "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
    ws.columns = [{ width: 12 }, { width: 58 }, { width: 10 }, { width: 14 }, { width: 16 }, { width: 15 }];
    const navy = "FF1F3864";
    const thin = { style: "thin", color: { argb: "FFB4B4B4" } };
    const box = { top: thin, left: thin, bottom: thin, right: thin };
    const fill = (argb) => ({ type: "pattern", pattern: "solid", fgColor: { argb } });
    let r = 1;
    const merged = (text, opts = {}) => {
      ws.mergeCells(r, 1, r, 6);
      const c = ws.getCell(r, 1);
      c.value = text;
      c.font = { bold: true, size: opts.size || 11, color: { argb: opts.color || "FF000000" } };
      c.alignment = { horizontal: opts.align || "left", vertical: "middle", wrapText: true };
      if (opts.fill) c.fill = fill(opts.fill);
      if (opts.height) ws.getRow(r).height = opts.height;
      r++;
    };
    merged(`EMPLOYEE PERFORMANCE EVALUATION - ${String(a.form_name || "").toUpperCase()}`, { size: 14, color: "FFFFFFFF", fill: navy, align: "center", height: 26 });
    merged(a.form.subtitle || "", { align: "center", color: navy });
    r++;
    const head = [
      ["Employee Name:", a.employee_name, "Department:", a.department || ""],
      ["Employee ID:", String(a.employee_id), "Review Period:", `${a.period_start || ""} to ${a.period_end || ""}`],
      ["Job Title:", a.job_title || a.form_name, "Evaluator Name:", a.evaluated_by_name || a.evaluator_name || ""],
      ["Date of Review:", (a.evaluated_at || "").slice(0, 10), "Evaluation Type:", a.title ? `${a.eval_type_label}: ${a.title}` : a.eval_type_label],
      ["Due Date:", a.due_date || "", "Date Hired:", a.hire_date ? `${a.hire_date}${a.first_year ? " (first year)" : ""}` : ""],
    ];
    for (const [l1, v1, l2, v2] of head) {
      ws.getCell(r, 1).value = l1;
      ws.getCell(r, 1).font = { bold: true };
      ws.getCell(r, 2).value = v1;
      ws.getCell(r, 4).value = l2;
      ws.getCell(r, 4).font = { bold: true };
      ws.mergeCells(r, 5, r, 6);
      ws.getCell(r, 5).value = v2;
      r++;
    }
    r++;
    merged("RATING SCALE: 1 = Unsatisfactory | 2 = Needs Improvement | 3 = Meets Expectations | 4 = Exceeds Expectations | 5 = Outstanding", { fill: "FFF2F2F2" });
    r++;
    const hdr = ["Ref ID", "Performance Criteria & Competencies", "Weight", "Self Rating (1-5)", "Manager Rating (1-5)", "Weighted Score"];
    hdr.forEach((h, i) => {
      const c = ws.getCell(r, i + 1);
      c.value = h;
      c.font = { bold: true, color: { argb: "FFFFFFFF" } };
      c.fill = fill(navy);
      c.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
      c.border = box;
    });
    ws.getRow(r).height = 30;
    r++;
    const itemRows = [];
    for (const s of a.form.sections) {
      ws.mergeCells(r, 1, r, 6);
      const c = ws.getCell(r, 1);
      c.value = `SECTION: ${s.title.toUpperCase()}`;
      c.font = { bold: true, color: { argb: navy } };
      c.fill = fill("FFD9E1F2");
      c.border = box;
      r++;
      for (const it of s.items) {
        const self = a.self_ratings[it.ref];
        const mgr = a.manager_ratings[it.ref];
        const row = [it.ref, it.text, it.weight / 100, self ?? null, mgr ?? null];
        row.forEach((val, i) => {
          const cell = ws.getCell(r, i + 1);
          cell.value = val;
          cell.border = box;
          cell.alignment = { vertical: "middle", horizontal: i === 1 ? "left" : "center", wrapText: i === 1 };
        });
        ws.getCell(r, 3).numFmt = "0%";
        ws.getCell(r, 6).value = { formula: `C${r}*E${r}`, result: mgr ? (it.weight / 100) * mgr : 0 };
        ws.getCell(r, 6).numFmt = "0.00";
        ws.getCell(r, 6).border = box;
        ws.getCell(r, 6).alignment = { horizontal: "center", vertical: "middle" };
        itemRows.push(r);
        r++;
      }
    }
    ws.mergeCells(r, 1, r, 2);
    ws.getCell(r, 1).value = "TOTAL WEIGHTED SCORE";
    ws.getCell(r, 1).font = { bold: true };
    ws.getCell(r, 1).alignment = { horizontal: "right" };
    const sum = (col) => itemRows.map((x) => `${col}${x}`).join(",");
    ws.getCell(r, 3).value = { formula: `SUM(${sum("C")})`, result: a.total_weight / 100 };
    ws.getCell(r, 3).numFmt = "0%";
    ws.getCell(r, 6).value = { formula: `SUM(${sum("F")})`, result: a.score ?? 0 };
    ws.getCell(r, 6).numFmt = "0.00";
    for (let i = 1; i <= 6; i++) {
      ws.getCell(r, i).border = box;
      ws.getCell(r, i).fill = fill("FFFFF2CC");
      ws.getCell(r, i).font = { bold: true };
    }
    ws.getCell(r, 4).value = a.rating_band || "";
    ws.mergeCells(r, 4, r, 5);
    ws.getCell(r, 4).alignment = { horizontal: "center" };
    r += 2;
    merged("OVERALL RATING BAND INTERPRETATION", { fill: "FFD9E1F2", color: navy });
    ["Score Band", "Rating Category", "Performance Definition"].forEach((h, i) => {
      const c = ws.getCell(r, i + 1);
      c.value = h;
      c.font = { bold: true };
      c.border = box;
    });
    ws.mergeCells(r, 3, r, 6);
    r++;
    for (const b of F.BANDS) {
      ws.getCell(r, 1).value = b.range.replace("–", "-");
      ws.getCell(r, 2).value = b.long;
      ws.mergeCells(r, 3, r, 6);
      ws.getCell(r, 3).value = b.meaning;
      ws.getCell(r, 3).alignment = { wrapText: true };
      if (a.rating_band === b.label) for (let i = 1; i <= 6; i++) ws.getCell(r, i).fill = fill("FFFFF2CC");
      for (let i = 1; i <= 6; i++) ws.getCell(r, i).border = box;
      r++;
    }
    r++;
    const block = (title, text) => {
      merged(title, { fill: "FFD9E1F2", color: navy });
      ws.mergeCells(r, 1, r + 2, 6);
      const c = ws.getCell(r, 1);
      c.value = text || "";
      c.alignment = { wrapText: true, vertical: "top" };
      c.border = box;
      r += 4;
    };
    block("KEY ACHIEVEMENTS & CONTRIBUTIONS THIS PERIOD", a.achievements);
    block("AREAS FOR TECHNICAL & PROFESSIONAL GROWTH", a.growth);
    block("ACTION PLAN & FUTURE GOALS (NEXT REVIEW PERIOD)", a.action_plan);
    if (a.eval_type === "probationary") {
      block(
        "RECOMMENDATION (PROBATIONARY / REGULARIZATION)",
        a.recommendation_label ? `${a.recommendation_label}${a.recommendation_note ? ` — ${a.recommendation_note}` : ""}` : "Regularize  /  Extend probation  /  Do not regularize"
      );
    }
    if (a.self_notes) block("EMPLOYEE'S OWN NOTES (SELF-ASSESSMENT)", a.self_notes);
    if (a.employee_comment) block("EMPLOYEE'S COMMENT AT SIGN-OFF", a.employee_comment);
    merged("ACKNOWLEDGEMENT & SIGN-OFF", { fill: "FFD9E1F2", color: navy });
    r++;
    ws.mergeCells(r, 1, r, 2);
    ws.getCell(r, 1).value = `Employee Signature: ${a.signed_at ? `${a.signed_by_name} (signed in the portal)` : "_______________________"}`;
    ws.mergeCells(r, 4, r, 6);
    ws.getCell(r, 4).value = `Evaluator Signature: ${a.evaluated_at ? `${a.evaluated_by_name} (signed in the portal)` : "_______________________"}`;
    r++;
    ws.mergeCells(r, 1, r, 2);
    ws.getCell(r, 1).value = `Date: ${a.signed_at ? a.signed_at.slice(0, 10) : "_______________"}`;
    ws.mergeCells(r, 4, r, 6);
    ws.getCell(r, 4).value = `Date: ${a.evaluated_at ? a.evaluated_at.slice(0, 10) : "_______________"}`;

    r += 2;
    merged("EMPLOYEE CERTIFICATION", { fill: "FFD9E1F2", color: navy });
    r++;
    ws.mergeCells(r, 1, r, 6);
    const cert = ws.getCell(r, 1);
    cert.value = a.self_certification
      ? a.self_certification
      : a.self_skipped
        ? "No self-assessment: it was skipped by HR, so the employee made no certification."
        : a.certification_text;
    cert.alignment = { wrapText: true, vertical: "top" };
    ws.getRow(r).height = 62;
    r++;
    ws.mergeCells(r, 1, r, 6);
    ws.getCell(r, 1).value = a.self_certification
      ? `Certified by: ${a.self_submitted_by_name} (in the portal) · ${(a.self_submitted_at || "").slice(0, 10)}`
      : a.self_skipped
        ? ""
        : "Certified by: _______________________   Date: _______________";

    const safe = `${a.employee_name} ${a.year} ${a.eval_type_short} review`.replace(/[^\w .-]+/g, "").trim() || "appraisal";
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${safe}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
  })
);

module.exports = router;
