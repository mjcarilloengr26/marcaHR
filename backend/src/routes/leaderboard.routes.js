const express = require("express");
const db = require("../db");
const { requireAuth, requireRole } = require("../middleware/auth");
const asyncHandler = require("../middleware/asyncHandler");
const { logRequestEvent } = require("../services/auditLog");
const L = require("../services/leaderboard");

// Leaderboard and year-end awards. The scoring is in services/leaderboard.js.
//
// HR and admins: every employee's scores, the suggested winners, the
// settings, the holiday calendar and the award categories; they publish.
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
const validDate = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) ? d : null);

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
      }));
    if (isHr(req)) {
      return res.json({ ...data, awards, years, catalog, categories, rateable, can_manage: true, can_rate: true });
    }
    const mine = me ? data.rows.find((r) => Number(r.employee_id) === me) || null : null;
    // Never another person's manager ratings, except for the manager who gave them.
    if (mine) {
      delete mine.manager_ratings;
      delete mine.manager_comment;
    }
    res.json({
      year,
      years,
      catalog,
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
        criteria: data.settings.criteria,
      },
      awards,
      me: mine,
      ranked_count: data.rows.filter((r) => r.rank !== null).length,
      ranking: data.settings.show_ranking
        ? data.rows
            .filter((r) => r.rank !== null)
            .map((r) => ({ rank: r.rank, employee_id: r.employee_id, name: r.name, position: r.position, department: r.department, overall: r.overall }))
        : null,
      categories: categories.map((c) => ({ ...c, nominees: c.nominees.filter((n) => teamIds.has(Number(n.employee_id))) })),
      rateable,
      can_manage: false,
      can_rate: rateable.length > 0,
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
    await db
      .prepare(
        `INSERT INTO award_settings (year, perf_weight, att_weight, mgr_weight, extra_weight, grace_minutes, show_ranking, criteria, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (year) DO UPDATE SET perf_weight = EXCLUDED.perf_weight, att_weight = EXCLUDED.att_weight,
           mgr_weight = EXCLUDED.mgr_weight, extra_weight = EXCLUDED.extra_weight, grace_minutes = EXCLUDED.grace_minutes,
           show_ranking = EXCLUDED.show_ranking, criteria = EXCLUDED.criteria,
           updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`
      )
      .run(year, w.perf_weight, w.att_weight, w.mgr_weight, w.extra_weight, grace, show, JSON.stringify(criteria), req.user.id, nowUtc());
    await logRequestEvent(req, "leaderboard_settings", {
      entityType: "award_settings",
      details: { year, ...w, grace_minutes: grace, show_ranking: show, criteria: criteria.map((c) => c.label) },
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

// --- holiday calendar --------------------------------------------------------

router.get(
  "/holidays",
  requireAuth,
  asyncHandler(async (req, res) => {
    const year = validYear(req.query.year) || (await thisYear());
    res.json({ year, holidays: await L.holidaysFor(year) });
  })
);

router.post(
  "/holidays",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const b = req.body || {};
    const date = validDate(b.date);
    if (!date) return res.status(400).json({ error: "Choose the date." });
    const name = String(b.name ?? "").trim().slice(0, 120);
    if (!name) return res.status(400).json({ error: "Name the holiday." });
    const kind = b.kind === "special" ? "special" : "regular";
    const dup = await db.prepare("SELECT name FROM holidays WHERE date = ?").get(date);
    if (dup) return res.status(409).json({ error: `${date} is already a holiday: ${dup.name}.` });
    await db.prepare("INSERT INTO holidays (date, name, kind, created_by) VALUES (?, ?, ?, ?)").run(date, name, kind, req.user.id);
    await logRequestEvent(req, "holiday_add", { entityType: "holiday", details: { date, name, kind } });
    res.status(201).json({ holidays: await L.holidaysFor(Number(date.slice(0, 4))) });
  })
);

// The Philippine national holidays for a year, skipping dates already there.
router.post(
  "/holidays/preset",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const year = validYear(req.body?.year);
    if (!year) return res.status(400).json({ error: "Choose the year." });
    // One statement: dates already in the calendar are skipped.
    const list = L.philippineHolidays(year);
    const added = await db
      .prepare(
        `INSERT INTO holidays (date, name, kind, created_by) VALUES ${list.map(() => "(?, ?, ?, ?)").join(", ")}
         ON CONFLICT (date) DO NOTHING RETURNING date`
      )
      .all(...list.flatMap((h) => [h.date, h.name, h.kind, req.user.id]));
    await logRequestEvent(req, "holiday_preset", { entityType: "holiday", details: { year, added: added.length } });
    res.status(201).json({ added: added.length, holidays: await L.holidaysFor(year) });
  })
);

router.delete(
  "/holidays/:id",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const h = await db.prepare("SELECT * FROM holidays WHERE id = ?").get(req.params.id);
    if (!h) return res.status(404).json({ error: "Holiday not found" });
    await db.prepare("DELETE FROM holidays WHERE id = ?").run(h.id);
    await logRequestEvent(req, "holiday_remove", { entityType: "holiday", entityId: h.id, details: { date: h.date, name: h.name } });
    res.json({ holidays: await L.holidaysFor(Number(h.date.slice(0, 4))) });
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
