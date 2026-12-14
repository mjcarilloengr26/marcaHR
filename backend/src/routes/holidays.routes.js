const express = require("express");
const db = require("../db");
const { requireAuth, requireRole } = require("../middleware/auth");
const asyncHandler = require("../middleware/asyncHandler");
const { logRequestEvent } = require("../services/auditLog");
const L = require("../services/leaderboard");

// The company's holiday calendar. Everyone can read it; admin and HR keep it.
// Holidays are not working days: attendance does not expect anyone on them,
// and work on one counts as extended hours on the leaderboard.
const router = express.Router();

function validYear(y) {
  const n = Number(y);
  return Number.isInteger(n) && n >= 2000 && n <= 2100 ? n : null;
}
const validDate = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) ? d : null);

async function thisYear() {
  return Number((await L.todayLocal()).slice(0, 4));
}

router.get(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    const year = validYear(req.query.year) || (await thisYear());
    const now = await thisYear();
    const have = await db.prepare("SELECT DISTINCT substr(date, 1, 4) AS y FROM holidays").all();
    const years = [...new Set([now + 1, now, year, ...have.map((r) => Number(r.y))])].filter(Boolean).sort((x, y) => y - x);
    res.json({ year, years, holidays: await L.holidaysFor(year), can_manage: ["admin", "hr"].includes(req.user.role) });
  })
);

router.post(
  "/",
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
  "/preset",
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
  "/:id",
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

module.exports = router;
