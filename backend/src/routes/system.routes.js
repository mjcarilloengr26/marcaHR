const fs = require("fs");
const path = require("path");
const express = require("express");
const { requireAuth, requireRole } = require("../middleware/auth");

const router = express.Router();
const STARTED_AT = new Date(Date.now() - process.uptime() * 1000).toISOString();

// Revision history for the admin "Builds & Revisions" page. revisions.json is
// written by scripts/ship.mjs into each deploy commit; its top entry is that
// commit itself, which cannot name its own code, so it gets the one Render
// says it is running. Admin only: commit notes can mention internal matters.
let cached = null;
function readRevisions() {
  if (cached) return cached;
  try {
    cached = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "revisions.json"), "utf8")).entries || [];
  } catch {
    cached = [];
  }
  return cached;
}

router.get("/revisions", requireAuth, requireRole("admin"), (req, res) => {
  const commit = (process.env.RENDER_GIT_COMMIT || "local").slice(0, 7);
  const entries = readRevisions().map((e, i) => (i === 0 && !e.commit ? { ...e, commit } : e));
  res.json({ server: { commit, startedAt: STARTED_AT }, entries });
});

module.exports = router;
