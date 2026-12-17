const express = require("express");
const db = require("../db");
const { requireAuth, requireRole } = require("../middleware/auth");
const asyncHandler = require("../middleware/asyncHandler");
const { logRequestEvent } = require("../services/auditLog");
const fs = require("fs");
const path = require("path");
const L = require("../services/leaderboard");
const { fillDocx } = require("../services/docxFill");
const { appTimezone } = require("../services/timezone");

// Leaderboard and year-end awards. The scoring is in services/leaderboard.js.
//
// HR and admins: every employee's scores, the suggested winners, the
// settings and the award categories; they publish. The holiday calendar the
// scores rely on lives in holidays.routes.js.
// Managers: rate their own people (manager's assessment) and nominate them
// for award categories. Everyone: the published awards and badges, their own
// scorecard, and — only when HR switches it on for the year — the ranking
// (name, position and overall; no breakdown of anybody else).

const router = express.Router();
const isHr = (req) => ["admin", "hr"].includes(req.user.role);
const nowUtc = () => new Date().toISOString().slice(0, 19).replace("T", " ");

function validYear(y) {
  const n = Number(y);
  return Number.isInteger(n) && n >= 2000 && n <= 2100 ? n : null;
}

async function thisYear() {
  return Number((await L.todayLocal()).slice(0, 4));
}

async function published(year) {
  const rows = await db
    .prepare(
      `SELECT a.id, a.year, a.award_key, a.label, a.employee_id, a.citation, a.published_at,
              e.first_name || ' ' || e.last_name AS name, e.position, d.name AS department
         FROM awards a
         JOIN employees e ON e.id = a.employee_id
         LEFT JOIN departments d ON d.id = e.department_id
        WHERE a.year = ?
        ORDER BY a.id`
    )
    .all(year);
  const order = Object.keys(L.AWARDS);
  const out = [];
  for (const r of rows) {
    const info = await L.awardInfo(r.award_key);
    out.push({ ...r, title: info?.title || r.award_key, icon: info?.icon || "🏅", custom: !!info?.custom });
  }
  const pos = (k) => (order.includes(k) ? order.indexOf(k) : 100);
  return out.sort((a, b) => pos(a.award_key) - pos(b.award_key) || String(a.title).localeCompare(String(b.title)) || String(a.label || "").localeCompare(String(b.label || "")));
}

async function yearsWithData() {
  const rows = await db
    .prepare(
      `SELECT DISTINCT y FROM (
         SELECT CAST(substr(date, 1, 4) AS INTEGER) AS y FROM attendance
         UNION SELECT year FROM appraisals
         UNION SELECT year FROM awards) t
        WHERE y IS NOT NULL ORDER BY y DESC`
    )
    .all();
  return rows.map((r) => r.y);
}

// May this user rate that employee? HR and admins rate anyone but themselves;
// a manager rates the people who report to them.
async function mayRate(req, employeeId) {
  const emp = await db
    .prepare("SELECT id, first_name || ' ' || last_name AS name, manager_id, status FROM employees WHERE id = ?")
    .get(employeeId);
  if (!emp || emp.status !== "active") return { error: "That employee was not found.", status: 404 };
  const me = Number(req.user.employee_id) || null;
  if (me && me === Number(emp.id)) return { error: "You cannot rate yourself.", status: 403 };
  if (isHr(req) || (me && Number(emp.manager_id) === me)) return { emp };
  return { error: "Only their manager or HR can rate this person.", status: 403 };
}

// Not long enough with the company to win an award this year? Returns the
// reason to show, or null when they may win.
async function notEligible(employeeId, year) {
  const emp = await db.prepare("SELECT first_name || ' ' || last_name AS name, hire_date FROM employees WHERE id = ?").get(employeeId);
  const { min_months } = await L.settingsFor(year);
  if (!emp || L.awardEligible(emp.hire_date, year, min_months)) return null;
  const from = L.eligibleFrom(emp.hire_date, min_months);
  return `${emp.name} joined on ${emp.hire_date}, so they will not have ${min_months} months with the company by 31 December ${year}. They can win awards from the ${from.slice(0, 4)} awards (${min_months} months on ${from}).`;
}

function cleanRatings(raw, criteria) {
  const out = {};
  const missing = [];
  for (const c of criteria) {
    const v = Number(raw?.[c.key]);
    if (Number.isInteger(v) && v >= 1 && v <= 5) out[c.key] = v;
    else missing.push(c.label);
  }
  return { ratings: out, missing };
}

// Criteria lists from HR: labels in, { key, label, hint } out.
function cleanCriteria(list) {
  if (!Array.isArray(list)) return { error: "Give the criteria as a list." };
  const out = [];
  const seen = new Set();
  for (const c of list) {
    const label = String(c?.label ?? c ?? "").trim().slice(0, 120);
    if (!label) continue;
    let key = String(c?.key || label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "")).slice(0, 40) || `c${out.length + 1}`;
    while (seen.has(key)) key = `${key}_2`;
    seen.add(key);
    const hint = String(c?.hint ?? "").trim().slice(0, 240);
    out.push(hint ? { key, label, hint } : { key, label });
  }
  if (!out.length) return { error: "Add at least one criterion." };
  if (out.length > 15) return { error: "Keep it to 15 criteria or fewer." };
  return { criteria: out };
}

// --- the page ----------------------------------------------------------------

router.get(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    const now = await thisYear();
    const year = req.query.year ? validYear(req.query.year) : now;
    if (!year) return res.status(400).json({ error: "Invalid year" });
    const data = await L.standings(year);
    const awards = await published(year);
    const years = [...new Set([now, ...(await yearsWithData())])].sort((a, b) => b - a);
    const catalog = Object.entries(L.AWARDS).map(([key, a]) => ({ key, ...a }));
    const categories = await L.categoriesFor(year);
    const me = Number(req.user.employee_id) || null;
    // The people this user rates: everyone for HR, their reports for a manager.
    const team = isHr(req) ? data.rows : data.rows.filter((r) => me && Number(r.manager_id) === me);
    const teamIds = new Set(team.map((r) => Number(r.employee_id)));
    const rateable = team
      .filter((r) => Number(r.employee_id) !== me)
      .map((r) => ({
        employee_id: r.employee_id,
        name: r.name,
        position: r.position,
        department: r.department,
        ratings: r.manager_ratings,
        comment: r.manager_comment,
        rated_by: r.manager_rated_by,
        rated_at: r.manager_rated_at,
        average: r.manager_average,
        award_eligible: r.award_eligible,
        eligible_from: r.eligible_from,
        to_explain: r.to_explain,
        justified: r.justified,
        // Work on holidays and rest days, for the manager's own people.
        holidays_worked: r.holidays_worked,
        sundays_worked: r.sundays_worked,
        saturdays_worked: r.saturdays_worked,
        holiday_hours: r.holiday_hours,
        rest_day_hours: r.rest_day_hours,
      }));
    if (isHr(req)) {
      const cert_date = await certificateDate(year);
      return res.json({ ...data, awards, years, catalog, categories, rateable, cert_date, can_manage: true, can_rate: true });
    }
    const mine = me ? data.rows.find((r) => Number(r.employee_id) === me) || null : null;
    // Never another person's manager ratings, except for the manager who gave them.
    if (mine) {
      delete mine.manager_ratings;
      delete mine.manager_comment;
      delete mine.to_explain;
      delete mine.justified;
    }
    // A manager rates and nominates, so they see the awards and the criteria.
    // Plain staff see their own score and their own awards only — not the
    // award list, other people's awards or the criteria they are judged on.
    const manager = rateable.length > 0;
    res.json({
      year,
      years,
      catalog: manager ? catalog : [],
      basis: data.basis,
      parts: data.parts,
      holidays: data.holidays,
      settings: {
        perf_weight: data.settings.perf_weight,
        att_weight: data.settings.att_weight,
        mgr_weight: data.settings.mgr_weight,
        extra_weight: data.settings.extra_weight,
        grace_minutes: data.settings.grace_minutes,
        show_ranking: data.settings.show_ranking,
        criteria: manager ? data.settings.criteria : [],
      },
      awards: manager ? awards : awards.filter((a) => me && Number(a.employee_id) === me),
      me: mine,
      ranked_count: data.rows.filter((r) => r.rank !== null).length,
      ranking: data.settings.show_ranking
        ? data.rows
            .filter((r) => r.rank !== null)
            .map((r) => ({ rank: r.rank, employee_id: r.employee_id, name: r.name, position: r.position, department: r.department, overall: r.overall }))
        : null,
      categories: manager ? categories.map((c) => ({ ...c, nominees: c.nominees.filter((n) => teamIds.has(Number(n.employee_id))) })) : [],
      rateable,
      can_manage: false,
      can_rate: manager,
    });
  })
);

router.put(
  "/settings",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const b = req.body || {};
    const year = validYear(b.year);
    if (!year) return res.status(400).json({ error: "Choose the year." });
    const current = await L.settingsFor(year);
    const w = {};
    for (const k of ["perf_weight", "att_weight", "mgr_weight", "extra_weight"]) w[k] = b[k] === undefined ? current[k] : Number(b[k]);
    if (!Object.values(w).every((n) => Number.isInteger(n) && n >= 0 && n <= 100) || Object.values(w).reduce((s, n) => s + n, 0) !== 100) {
      return res.status(400).json({ error: "The four weights must be whole numbers that add up to 100." });
    }
    const grace = b.grace_minutes === undefined ? current.grace_minutes : Number(b.grace_minutes);
    if (!Number.isInteger(grace) || grace < 0 || grace > 120) return res.status(400).json({ error: "Grace minutes must be a whole number from 0 to 120." });
    let criteria = current.criteria;
    if (b.criteria !== undefined) {
      const c = cleanCriteria(b.criteria);
      if (c.error) return res.status(400).json({ error: c.error });
      criteria = c.criteria;
    }
    const show = b.show_ranking === undefined ? current.show_ranking : !!b.show_ranking;
    const minMonths = b.min_months === undefined ? current.min_months : Number(b.min_months);
    if (!Number.isInteger(minMonths) || minMonths < 0 || minMonths > 24) {
      return res.status(400).json({ error: "Months with the company must be a whole number from 0 to 24." });
    }
    await db
      .prepare(
        `INSERT INTO award_settings (year, perf_weight, att_weight, mgr_weight, extra_weight, grace_minutes, show_ranking, criteria, min_months, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (year) DO UPDATE SET perf_weight = EXCLUDED.perf_weight, att_weight = EXCLUDED.att_weight,
           mgr_weight = EXCLUDED.mgr_weight, extra_weight = EXCLUDED.extra_weight, grace_minutes = EXCLUDED.grace_minutes,
           show_ranking = EXCLUDED.show_ranking, criteria = EXCLUDED.criteria, min_months = EXCLUDED.min_months,
           updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`
      )
      .run(year, w.perf_weight, w.att_weight, w.mgr_weight, w.extra_weight, grace, show, JSON.stringify(criteria), minMonths, req.user.id, nowUtc());
    await logRequestEvent(req, "leaderboard_settings", {
      entityType: "award_settings",
      details: { year, ...w, grace_minutes: grace, show_ranking: show, min_months: minMonths, criteria: criteria.map((c) => c.label) },
    });
    res.json({ settings: await L.settingsFor(year) });
  })
);

// --- manager's assessment ----------------------------------------------------

router.put(
  "/ratings/:employeeId",
  requireAuth,
  asyncHandler(async (req, res) => {
    const b = req.body || {};
    const year = validYear(b.year);
    if (!year) return res.status(400).json({ error: "Choose the year." });
    const ok = await mayRate(req, req.params.employeeId);
    if (ok.error) return res.status(ok.status).json({ error: ok.error });
    const { criteria } = await L.settingsFor(year);
    const { ratings, missing } = cleanRatings(b.ratings, criteria);
    if (missing.length) return res.status(400).json({ error: `Rate every criterion. Still to rate: ${missing.join(", ")}.`, missing });
    const comment = String(b.comment ?? "").trim();
    if (comment.length > 1000) return res.status(400).json({ error: "Keep the comment under 1000 characters." });
    await db
      .prepare(
        `INSERT INTO award_ratings (year, employee_id, ratings, comment, rated_by, rated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (year, employee_id) DO UPDATE SET ratings = EXCLUDED.ratings, comment = EXCLUDED.comment,
           rated_by = EXCLUDED.rated_by, rated_at = EXCLUDED.rated_at`
      )
      .run(year, ok.emp.id, JSON.stringify(ratings), comment || null, req.user.id, nowUtc());
    const score = L.managerScore(ratings, criteria);
    await logRequestEvent(req, "leaderboard_rating", {
      entityType: "award_rating",
      details: { year, employee: ok.emp.name, average: score?.average, ratings },
    });
    res.json({ average: score?.average ?? null, score: score?.score ?? null });
  })
);

// --- award categories (HR's own awards, each with its own criteria) ----------

router.get(
  "/categories",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    res.json({ categories: await L.categoriesFor(null, { all: true }) });
  })
);

async function categoryBody(req, res, existingId = null) {
  const b = req.body || {};
  const name = String(b.name ?? "").trim().slice(0, 80);
  if (!name) return res.status(400).json({ error: "Name the award." }) && null;
  const builtIn = Object.values(L.AWARDS).some((a) => a.title.toLowerCase() === name.toLowerCase());
  if (builtIn) return res.status(400).json({ error: `"${name}" is a built-in award already.` }) && null;
  const dup = await db.prepare("SELECT id FROM award_categories WHERE lower(name) = lower(?) AND id <> ?").get(name, existingId || 0);
  if (dup) return res.status(409).json({ error: `There is already an award called "${name}".` }) && null;
  const c = cleanCriteria(b.criteria);
  if (c.error) return res.status(400).json({ error: c.error }) && null;
  const icon = String(b.icon ?? "").trim().slice(0, 8) || "🏅";
  const description = String(b.description ?? "").trim().slice(0, 300) || null;
  return { name, icon, description, criteria: c.criteria, active: b.active === undefined ? true : !!b.active };
}

router.post(
  "/categories",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const v = await categoryBody(req, res);
    if (!v) return;
    const pos = (await db.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS p FROM award_categories").get()).p;
    const info = await db
      .prepare("INSERT INTO award_categories (name, icon, description, criteria, active, position, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(v.name, v.icon, v.description, JSON.stringify(v.criteria), v.active, pos, req.user.id, nowUtc());
    await logRequestEvent(req, "award_category_create", {
      entityType: "award_category",
      entityId: Number(info.lastInsertRowid),
      details: { name: v.name, criteria: v.criteria.map((c) => c.label) },
    });
    res.status(201).json({ id: Number(info.lastInsertRowid), categories: await L.categoriesFor(null, { all: true }) });
  })
);

router.put(
  "/categories/:id",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const cat = await db.prepare("SELECT * FROM award_categories WHERE id = ?").get(req.params.id);
    if (!cat) return res.status(404).json({ error: "Award not found" });
    const v = await categoryBody(req, res, cat.id);
    if (!v) return;
    await db
      .prepare("UPDATE award_categories SET name = ?, icon = ?, description = ?, criteria = ?, active = ?, updated_by = ?, updated_at = ? WHERE id = ?")
      .run(v.name, v.icon, v.description, JSON.stringify(v.criteria), v.active, req.user.id, nowUtc(), cat.id);
    await logRequestEvent(req, "award_category_update", {
      entityType: "award_category",
      entityId: cat.id,
      details: { name: v.name, active: v.active, criteria: v.criteria.map((c) => c.label) },
    });
    res.json({ categories: await L.categoriesFor(null, { all: true }) });
  })
);

router.delete(
  "/categories/:id",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const cat = await db.prepare("SELECT * FROM award_categories WHERE id = ?").get(req.params.id);
    if (!cat) return res.status(404).json({ error: "Award not found" });
    const used = await db.prepare("SELECT COUNT(*)::int AS n FROM awards WHERE award_key = ?").get(`custom:${cat.id}`);
    if (used.n) {
      return res.status(409).json({ error: `"${cat.name}" has been awarded ${used.n} time${used.n === 1 ? "" : "s"}. Archive it instead, so those awards keep their name.` });
    }
    await db.prepare("DELETE FROM award_categories WHERE id = ?").run(cat.id);
    await logRequestEvent(req, "award_category_delete", { entityType: "award_category", entityId: cat.id, details: { name: cat.name } });
    res.json({ categories: await L.categoriesFor(null, { all: true }) });
  })
);

// Nominate someone for a category and rate them on its criteria.
router.put(
  "/categories/:id/nominees/:employeeId",
  requireAuth,
  asyncHandler(async (req, res) => {
    const b = req.body || {};
    const year = validYear(b.year);
    if (!year) return res.status(400).json({ error: "Choose the year." });
    const cat = await db.prepare("SELECT * FROM award_categories WHERE id = ? AND active = true").get(req.params.id);
    if (!cat) return res.status(404).json({ error: "Award not found" });
    const ok = await mayRate(req, req.params.employeeId);
    if (ok.error) return res.status(ok.status).json({ error: ok.error });
    const tooNew = await notEligible(ok.emp.id, year);
    if (tooNew) return res.status(400).json({ error: tooNew });
    const criteria = L.safeList(cat.criteria);
    const { ratings, missing } = cleanRatings(b.ratings, criteria);
    if (missing.length) return res.status(400).json({ error: `Rate every criterion. Still to rate: ${missing.join(", ")}.`, missing });
    const comment = String(b.comment ?? "").trim();
    if (comment.length > 1000) return res.status(400).json({ error: "Keep the reason under 1000 characters." });
    await db
      .prepare(
        `INSERT INTO award_category_ratings (year, category_id, employee_id, ratings, comment, rated_by, rated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (year, category_id, employee_id) DO UPDATE SET ratings = EXCLUDED.ratings, comment = EXCLUDED.comment,
           rated_by = EXCLUDED.rated_by, rated_at = EXCLUDED.rated_at`
      )
      .run(year, cat.id, ok.emp.id, JSON.stringify(ratings), comment || null, req.user.id, nowUtc());
    await logRequestEvent(req, "award_nominate", {
      entityType: "award_category",
      entityId: cat.id,
      details: { year, award: cat.name, employee: ok.emp.name, ratings },
    });
    res.json({ ok: true, score: L.managerScore(ratings, criteria) });
  })
);

router.delete(
  "/categories/:id/nominees/:employeeId",
  requireAuth,
  asyncHandler(async (req, res) => {
    const year = validYear(req.query.year);
    if (!year) return res.status(400).json({ error: "Choose the year." });
    const ok = await mayRate(req, req.params.employeeId);
    if (ok.error) return res.status(ok.status).json({ error: ok.error });
    await db.prepare("DELETE FROM award_category_ratings WHERE year = ? AND category_id = ? AND employee_id = ?").run(year, req.params.id, ok.emp.id);
    await logRequestEvent(req, "award_nomination_withdraw", { entityType: "award_category", entityId: Number(req.params.id), details: { year, employee: ok.emp.name } });
    res.json({ ok: true });
  })
);

// --- explaining missed clock-ins and clock-outs ------------------------------
//
// The manager (or HR) explains days the clock did not record: the portal was
// down, or a clock-out was missed because overtime ran past midnight. The
// leaderboard counts the day; the attendance record, DTRs and payroll do not
// change. Several days can share one reason.

const validTime = (t) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(t || "")) ? `${t}:00` : null);

router.put(
  "/justifications/:employeeId",
  requireAuth,
  asyncHandler(async (req, res) => {
    const b = req.body || {};
    const ok = await mayRate(req, req.params.employeeId);
    if (ok.error) return res.status(ok.status).json({ error: ok.error.replace("rate", "explain attendance for") });
    const dates = [...new Set((Array.isArray(b.dates) ? b.dates : [b.date]).filter(Boolean).map(String))];
    if (!dates.length || dates.length > 400 || !dates.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d))) {
      return res.status(400).json({ error: "Choose the day or days to explain." });
    }
    const today = await L.todayLocal();
    if (dates.some((d) => d > today)) return res.status(400).json({ error: "Only days that have passed can be explained." });
    const reason = String(b.reason ?? "").trim();
    if (reason.length < 5) return res.status(400).json({ error: "Say why the clock missed it, e.g. the portal was down." });
    if (reason.length > 500) return res.status(400).json({ error: "Keep the reason under 500 characters." });
    const clockIn = b.clock_in ? validTime(b.clock_in) : null;
    const clockOut = b.clock_out ? validTime(b.clock_out) : null;
    if ((b.clock_in && !clockIn) || (b.clock_out && !clockOut)) return res.status(400).json({ error: "Times are HH:MM, e.g. 08:00 or 01:30." });
    const nextDay = !!b.next_day;
    const raw = await db
      .prepare(`SELECT date, clock_in, clock_out FROM attendance WHERE employee_id = ? AND date IN (${dates.map(() => "?").join(", ")})`)
      .all(ok.emp.id, ...dates);
    const rec = new Map(raw.map((r) => [r.date, r]));
    for (const d of dates) {
      const r = rec.get(d);
      if (r && r.clock_in && r.clock_out) return res.status(400).json({ error: `${d} already has a clock-in and a clock-out — nothing to explain.` });
      const kind = r && r.clock_in ? "clock_out" : "present";
      const inAt = kind === "clock_out" ? null : clockIn;
      if (!nextDay && clockOut && (kind === "clock_out" ? r.clock_in : inAt) && clockOut <= (kind === "clock_out" ? r.clock_in : inAt)) {
        return res.status(400).json({ error: `On ${d} the clock-out is before the clock-in. Tick "after midnight" if they worked past 12:00 AM.` });
      }
      await db
        .prepare(
          `INSERT INTO attendance_justifications (employee_id, date, kind, clock_in, clock_out, next_day, reason, justified_by, justified_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (employee_id, date) DO UPDATE SET kind = EXCLUDED.kind, clock_in = EXCLUDED.clock_in, clock_out = EXCLUDED.clock_out,
             next_day = EXCLUDED.next_day, reason = EXCLUDED.reason, justified_by = EXCLUDED.justified_by, justified_at = EXCLUDED.justified_at`
        )
        .run(ok.emp.id, d, kind, inAt, clockOut, nextDay, reason, req.user.id, nowUtc());
    }
    await logRequestEvent(req, "attendance_justify", {
      entityType: "employee",
      entityId: Number(ok.emp.id),
      details: { employee: ok.emp.name, dates, reason, clock_in: clockIn, clock_out: clockOut, next_day: nextDay },
    });
    res.json({ ok: true, count: dates.length });
  })
);

router.delete(
  "/justifications/:employeeId/:date",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ok = await mayRate(req, req.params.employeeId);
    if (ok.error) return res.status(ok.status).json({ error: ok.error.replace("rate", "explain attendance for") });
    const gone = await db.prepare("DELETE FROM attendance_justifications WHERE employee_id = ? AND date = ?").run(ok.emp.id, req.params.date);
    if (!gone.changes) return res.status(404).json({ error: "Nothing explained on that day." });
    await logRequestEvent(req, "attendance_justify_remove", { entityType: "employee", entityId: Number(ok.emp.id), details: { employee: ok.emp.name, date: req.params.date } });
    res.json({ ok: true });
  })
);

// --- published awards and badges ---------------------------------------------

router.post(
  "/awards",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const b = req.body || {};
    const year = validYear(b.year);
    if (!year) return res.status(400).json({ error: "Choose the year." });
    const award = await L.awardInfo(b.award_key);
    if (!award || award.active === false) return res.status(400).json({ error: "Choose an award." });
    const emp = await db.prepare("SELECT id, first_name || ' ' || last_name AS name FROM employees WHERE id = ?").get(b.employee_id);
    if (!emp) return res.status(400).json({ error: "Choose the winner." });
    const tooNew = await notEligible(emp.id, year);
    if (tooNew) return res.status(400).json({ error: tooNew });
    const label = b.award_key === "department_star" ? String(b.label || "").trim().slice(0, 120) || null : null;
    if (b.award_key === "department_star" && !label) return res.status(400).json({ error: "Name the department." });
    const citation = String(b.citation ?? "").trim();
    if (citation.length > 600) return res.status(400).json({ error: "Keep the citation under 600 characters." });
    const dup = await db
      .prepare("SELECT id FROM awards WHERE year = ? AND award_key = ? AND COALESCE(label, '') = ? AND employee_id = ?")
      .get(year, b.award_key, label || "", emp.id);
    if (dup) return res.status(409).json({ error: `${emp.name} already has this award for ${year}.`, id: dup.id });
    if (!award.many && !b.add_another) {
      const taken = await db.prepare("SELECT id FROM awards WHERE year = ? AND award_key = ?").get(year, b.award_key);
      if (taken) return res.status(409).json({ error: `${award.title} ${year} is already published. Withdraw it first, or publish a joint winner.`, id: taken.id });
    }
    const info = await db
      .prepare("INSERT INTO awards (year, award_key, label, employee_id, citation, published_by) VALUES (?, ?, ?, ?, ?, ?)")
      .run(year, b.award_key, label, emp.id, citation || null, req.user.id);
    await logRequestEvent(req, "award_publish", {
      entityType: "award",
      entityId: Number(info.lastInsertRowid),
      details: { year, award: award.title, label, employee: emp.name, citation: citation || null },
    });
    res.status(201).json({ id: Number(info.lastInsertRowid), awards: await published(year) });
  })
);

// --- certificates (HR and admin only) ----------------------------------------
//
// The Word template (templates/award-certificate.docx) blank, for one-off
// awards, or filled in for a published award. Either way it stays editable in
// Word. Served here rather than from the website's public folder, so only HR
// and admins can get it.

const CERT_TEMPLATE = path.join(__dirname, "..", "..", "templates", "award-certificate.docx");
const DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
// The certificate names the corporation, not the portal's branding name.
const CERT_COMPANY = "MARCA Eastwood Industria Corporation";
// With non-breaking spaces: a citation wraps before the name, never inside it.
const CERT_COMPANY_NB = CERT_COMPANY.replace(/ /g, "\u00A0");
// The President-CEO's thank-you, used when the award has no citation of HR's
// own. Must match the template's placeholder text (and the print version in
// frontend components/AwardCertificate.jsx).
const CEO_MESSAGE = `Thank you for your dedication, your hard work and the excellence you bring to ${CERT_COMPANY}. Your commitment inspires all of us, and we are proud to have you on our team.`;

function ordinal(n) {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

// The score summaries the portal pre-fills as a citation when HR publishes a
// suggested winner (services/leaderboard.js suggest(), and the award
// nominations). Certificates leave these out and print the standard line
// instead; a citation HR wrote in their own words still prints. Keep in step
// with the other copy (frontend components/AwardCertificate.jsx).
const RESULT_TEXT = [
  /^Overall \d/i,
  /^Performance \d/i,
  /^\d+ of \d+ days present/i,
  /^\d+(\.\d+)?% on time/i,
  /^\d+(\.\d+)? extended hours/i,
  /^Manager's assessment [\d.]+ of 5/i,
  /^Hired \d{4}-\d{2}-\d{2}; overall/i,
  /^[^:]{1,80}: overall [\d.]+$/i,
  /^[\d.]+ of 5 on \d+ criteria/i,
];
const isResultText = (s) => RESULT_TEXT.some((re) => re.test(String(s || "").trim()));

// The date on a year's certificates, as YYYY-MM-DD, or null (each certificate
// then uses its award's publish date).
async function certificateDate(year) {
  const row = await db.prepare("SELECT given_on FROM award_certificate_dates WHERE year = ?").get(year);
  return row ? row.given_on : null;
}

const fileSafe = (s) => String(s || "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);

router.put(
  "/certificate-date",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const year = validYear(req.body?.year);
    if (!year) return res.status(400).json({ error: "Invalid year" });
    const raw = req.body?.date;
    const before = await certificateDate(year);
    if (raw === null || raw === "") {
      await db.prepare("DELETE FROM award_certificate_dates WHERE year = ?").run(year);
    } else {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(raw));
      const d = m && new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
      if (!m || !d || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) {
        return res.status(400).json({ error: "Choose a valid date." });
      }
      if (Math.abs(+m[1] - year) > 1) return res.status(400).json({ error: `Choose a date near ${year}.` });
      await db
        .prepare(
          `INSERT INTO award_certificate_dates (year, given_on, updated_by) VALUES (?, ?, ?)
           ON CONFLICT (year) DO UPDATE SET given_on = EXCLUDED.given_on, updated_by = EXCLUDED.updated_by,
             updated_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
           RETURNING year`
        )
        .run(year, String(raw), req.user.id);
    }
    const after = await certificateDate(year);
    await logRequestEvent(req, "award_certificate_date", { entityType: "award_year", entityId: year, details: { year, from: before, to: after } });
    res.json({ cert_date: after });
  })
);

router.get(
  "/certificate-template",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    res.setHeader("Content-Type", DOCX_TYPE);
    res.setHeader("Content-Disposition", 'attachment; filename="MARCA-Award-Certificate-Template.docx"');
    res.send(fs.readFileSync(CERT_TEMPLATE));
  })
);

router.get(
  "/awards/:id/certificate",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const row = await db
      .prepare(
        `SELECT a.*, e.first_name || ' ' || e.last_name AS name FROM awards a JOIN employees e ON e.id = a.employee_id WHERE a.id = ?`
      )
      .get(req.params.id);
    if (!row) return res.status(404).json({ error: "Award not found" });
    const info = await L.awardInfo(row.award_key);
    const title = `${info?.title || row.award_key}${row.label ? ` — ${row.label}` : ""}`;
    // HR's certificate date for the year, else the day the award was published.
    const set = await certificateDate(row.year);
    const tz = set ? "UTC" : await appTimezone();
    const when = set ? new Date(`${set}T12:00:00Z`) : new Date(`${String(row.published_at).replace(" ", "T")}Z`);
    const day = Number(when.toLocaleDateString("en-US", { day: "numeric", timeZone: tz }));
    const monthYear = when.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: tz });
    const buf = await fillDocx(fs.readFileSync(CERT_TEMPLATE), {
      "[Employee Name]": row.name,
      "[Award Title] [Year]": `${title} ${row.year}`,
      [`[${CEO_MESSAGE.split(CERT_COMPANY).join(CERT_COMPANY_NB)}]`]: (
        (isResultText(row.citation) ? "" : String(row.citation || "").trim()) || CEO_MESSAGE
      ).split(CERT_COMPANY).join(CERT_COMPANY_NB),
      "[17th]": ordinal(day),
      "[December 2026]": monthYear,
    });
    const file = `Certificate-${fileSafe(row.name)}-${fileSafe(info?.title || row.award_key)}-${row.year}.docx`;
    await logRequestEvent(req, "award_certificate_export", { entityType: "award", entityId: row.id, details: { employee: row.name, award: title, year: row.year } });
    res.setHeader("Content-Type", DOCX_TYPE);
    res.setHeader("Content-Disposition", `attachment; filename="${file}"`);
    res.send(buf);
  })
);

router.delete(
  "/awards/:id",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const row = await db
      .prepare("SELECT a.*, e.first_name || ' ' || e.last_name AS name FROM awards a JOIN employees e ON e.id = a.employee_id WHERE a.id = ?")
      .get(req.params.id);
    if (!row) return res.status(404).json({ error: "Award not found" });
    const info = await L.awardInfo(row.award_key);
    await db.prepare("DELETE FROM awards WHERE id = ?").run(row.id);
    await logRequestEvent(req, "award_withdraw", {
      entityType: "award",
      entityId: row.id,
      details: { year: row.year, award: info?.title || row.award_key, label: row.label, employee: row.name },
    });
    res.json({ awards: await published(row.year) });
  })
);

// Badges: every award published in the last year, for everyone to see next to
// the winner's name. ?employee_id= narrows it to one person.
router.get(
  "/badges",
  requireAuth,
  asyncHandler(async (req, res) => {
    const since = new Date(Date.now() - L.BADGE_DAYS * 86400000).toISOString().slice(0, 19).replace("T", " ");
    const one = req.query.employee_id ? Number(req.query.employee_id) : null;
    const rows = await db
      .prepare(
        `SELECT a.id, a.year, a.award_key, a.label, a.employee_id, a.citation, a.published_at
           FROM awards a JOIN employees e ON e.id = a.employee_id
          WHERE a.published_at >= ? ${one ? "AND a.employee_id = ?" : ""}
          ORDER BY a.published_at DESC`
      )
      .all(...(one ? [since, one] : [since]));
    const badges = [];
    for (const r of rows) {
      const info = await L.awardInfo(r.award_key);
      const until = new Date(Date.parse(`${r.published_at.replace(" ", "T")}Z`) + L.BADGE_DAYS * 86400000).toISOString().slice(0, 10);
      badges.push({
        id: r.id,
        employee_id: r.employee_id,
        year: r.year,
        title: info?.title || r.award_key,
        icon: info?.icon || "🏅",
        label: r.label,
        citation: r.citation,
        until,
      });
    }
    res.json({ badges });
  })
);

// The standings as a workbook, for the year-end meeting.
router.get(
  "/export",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const year = validYear(req.query.year);
    if (!year) return res.status(400).json({ error: "Invalid year" });
    const data = await L.standings(year);
    const awards = await published(year);
    const ExcelJS = require("exceljs");
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet(`Leaderboard ${year}`);
    ws.columns = [
      { header: "Rank", key: "rank", width: 7 },
      { header: "Employee", key: "name", width: 26 },
      { header: "Position", key: "position", width: 24 },
      { header: "Department", key: "department", width: 18 },
      { header: "Overall", key: "overall", width: 9 },
      { header: `Performance (${data.settings.perf_weight}%)`, key: "performance", width: 13 },
      { header: "Review (1–5)", key: "review_score", width: 11 },
      { header: `Attendance (${data.settings.att_weight}%)`, key: "attendance", width: 13 },
      { header: `Manager (${data.settings.mgr_weight}%)`, key: "manager", width: 12 },
      { header: `Extended hours (${data.settings.extra_weight}%)`, key: "extra", width: 15 },
      { header: "Days due", key: "due", width: 9 },
      { header: "Present", key: "days_present", width: 9 },
      { header: "Leave", key: "days_leave", width: 7 },
      { header: "Absences", key: "absences", width: 9 },
      { header: "Late", key: "lates", width: 7 },
      { header: "On time %", key: "punctuality", width: 10 },
      { header: "Overtime h", key: "overtime_hours", width: 10 },
      { header: "Sundays", key: "sundays_worked", width: 9 },
      { header: "Saturdays", key: "saturdays_worked", width: 10 },
      { header: "Rest-day h", key: "rest_day_hours", width: 10 },
      { header: "Holidays worked", key: "holidays_worked", width: 10 },
      { header: "Holiday h", key: "holiday_hours", width: 10 },
      { header: "Extended h", key: "extra_hours", width: 10 },
      { header: "Missing", key: "missing_text", width: 30 },
    ];
    ws.getRow(1).font = { bold: true };
    for (const r of data.rows) {
      ws.addRow({ ...r, due: r.days_expected - r.days_leave, rank: r.rank ?? "—", missing_text: r.missing.join(", ") });
    }
    ws.addRow([]);
    ws.addRow([
      `Late after ${data.basis.late_after}. Attendance counted ${data.basis.counted_from} to ${data.basis.counted_to} on weekdays the company worked, less ${data.basis.holidays} holiday(s); approved leave excused. Extended hours: overtime ${data.basis.overtime_window} on working days, plus all hours on rest days and holidays.`,
    ]);
    const aw = wb.addWorksheet(`Awards ${year}`);
    aw.columns = [
      { header: "Award", key: "title", width: 28 },
      { header: "Department", key: "label", width: 18 },
      { header: "Winner", key: "name", width: 26 },
      { header: "Position", key: "position", width: 24 },
      { header: "Citation", key: "citation", width: 60 },
      { header: "Published", key: "published_at", width: 20 },
    ];
    aw.getRow(1).font = { bold: true };
    for (const a of awards) aw.addRow(a);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="Leaderboard ${year}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
  })
);

module.exports = router;
