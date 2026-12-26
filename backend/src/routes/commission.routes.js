const express = require("express");
const db = require("../db");
const { requireAuth, requireRole } = require("../middleware/auth");
const asyncHandler = require("../middleware/asyncHandler");
const { logRequestEvent } = require("../services/auditLog");
const C = require("../services/commission");

// Sales commission. The summary, the rates and the switches are an Admin's;
// a salesperson sees only their own earned commission (GET /mine).
const router = express.Router();

const range = (q) => C.periodRange({ year: q.year || new Date().getFullYear(), month: q.month, quarter: q.quarter });

router.get(
  "/mine",
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!req.user.employee_id) return res.json({ lines: [], total: 0, collected: 0 });
    const r = range(req.query);
    if (r.error) return res.status(400).json({ error: r.error });
    res.json(await C.mine(req.user.employee_id, r.from, r.to));
  })
);

router.get(
  "/summary",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const r = range(req.query);
    if (r.error) return res.status(400).json({ error: r.error });
    res.json(await C.summary(r.from, r.to));
  })
);

router.get(
  "/settings",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    res.json(await C.settings());
  })
);

router.put(
  "/settings",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const b = req.body || {};
    const was = await C.settings();
    const checked = C.checkTiers(b.tiers);
    if (checked.error) return res.status(400).json({ error: checked.error });
    const excludeVat = b.exclude_vat === undefined ? was.exclude_vat : Boolean(b.exclude_vat);
    const countWithholding = b.count_withholding === undefined ? was.count_withholding : Boolean(b.count_withholding);
    await db
      .prepare(
        `UPDATE commission_settings SET tiers = ?::jsonb, exclude_vat = ?, count_withholding = ?, updated_by = ?,
                updated_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
         WHERE id = 1 RETURNING id`
      )
      .get(JSON.stringify(checked.tiers), excludeVat, countWithholding, req.user.id);
    await logRequestEvent(req, "commission_settings_edit", {
      entityType: "commission_settings",
      entityId: 1,
      details: {
        was: { tiers: was.tiers, exclude_vat: was.exclude_vat, count_withholding: was.count_withholding },
        now: { tiers: checked.tiers, exclude_vat: excludeVat, count_withholding: countWithholding },
      },
    });
    res.json(await C.settings());
  })
);

module.exports = router;
