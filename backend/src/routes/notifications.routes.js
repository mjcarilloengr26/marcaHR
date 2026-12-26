const express = require("express");
const db = require("../db");
const { requireAuth } = require("../middleware/auth");
const asyncHandler = require("../middleware/asyncHandler");
const { LABEL } = require("../services/inbox");

// The notification bell. Everyone sees only their own.
//
//   GET  /api/notifications/count       { unread }
//   GET  /api/notifications             ?unread=1&kind=&before=<id>&limit=  → { items, unread, more, kinds }
//   POST /api/notifications/:id/read    mark one read (unread: true marks it unread again)
//   POST /api/notifications/read-all    mark everything read

const router = express.Router();

const unreadOf = async (userId) =>
  Number((await db.prepare("SELECT count(*)::int AS n FROM user_notifications WHERE user_id = ? AND read_at IS NULL").get(userId)).n);

router.get(
  "/count",
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json({ unread: await unreadOf(req.user.id) });
  })
);

router.get(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 100);
    const where = ["user_id = ?"];
    const params = [req.user.id];
    if (req.query.unread === "1") where.push("read_at IS NULL");
    if (req.query.kind && LABEL[req.query.kind]) {
      where.push("kind = ?");
      params.push(req.query.kind);
    }
    if (Number(req.query.before) > 0) {
      where.push("id < ?");
      params.push(Number(req.query.before));
    }
    const rows = await db
      .prepare(`SELECT id, kind, title, body, link, created_at, read_at FROM user_notifications WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`)
      .all(...params, limit + 1);
    const kinds = await db
      .prepare("SELECT kind, count(*)::int AS n, count(*) FILTER (WHERE read_at IS NULL)::int AS unread FROM user_notifications WHERE user_id = ? GROUP BY kind ORDER BY kind")
      .all(req.user.id);
    res.json({
      items: rows.slice(0, limit).map((r) => ({ ...r, kind_label: LABEL[r.kind] || LABEL.general })),
      more: rows.length > limit,
      unread: await unreadOf(req.user.id),
      kinds: kinds.map((k) => ({ ...k, label: LABEL[k.kind] || LABEL.general })),
    });
  })
);

router.post(
  "/read-all",
  requireAuth,
  asyncHandler(async (req, res) => {
    const r = await db
      .prepare("UPDATE user_notifications SET read_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') WHERE user_id = ? AND read_at IS NULL RETURNING id")
      .run(req.user.id);
    res.json({ marked: r.changes || 0, unread: 0 });
  })
);

router.post(
  "/:id/read",
  requireAuth,
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const unread = req.body?.unread === true;
    const r = await db
      .prepare(
        `UPDATE user_notifications SET read_at = ${unread ? "NULL" : "COALESCE(read_at, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))"}
          WHERE id = ? AND user_id = ? RETURNING id`
      )
      .run(id, req.user.id);
    if (!r.changes) return res.status(404).json({ error: "Not found" });
    res.json({ ok: true, unread: await unreadOf(req.user.id) });
  })
);

module.exports = router;
