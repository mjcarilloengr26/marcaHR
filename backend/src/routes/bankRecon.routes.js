const express = require("express");
const db = require("../db");
const { requireAuth } = require("../middleware/auth");
const { logRequestEvent } = require("../services/auditLog");
const P = require("../services/payments");
const R = require("../services/bankRecon");
const { appTimezone } = require("../services/timezone");
const CSV = require("../services/bankCsv");

// Bank reconciliation, mounted under /api/payments:
//
//   GET    /bank-accounts/:id/reconciliations     the account's statements, newest first, and its open draft
//   POST   /bank-accounts/:id/reconciliations     start one: statement date, ending balance, the statement file
//   GET    /bank-reconciliations/:id              one: figures, items to tick (draft) or as finished
//   PUT    /bank-reconciliations/:id              save a draft: ticks, statement date/balance, notes, file
//   POST   /bank-reconciliations/:id/complete     finish it (only when the difference is zero)
//   DELETE /bank-reconciliations/:id              discard a draft
//   POST   /bank-reconciliations/:id/reopen       reopen the latest finished one, with why
//   GET    /bank-reconciliations/:id/statement    the statement file
//   POST   /bank-reconciliations/:id/import       the bank's CSV export: read it, match its lines, tick the matches
//
// Finance, Admin and HR see them; Finance and Admins do them.

const router = express.Router();
const asyncHandler = require("../middleware/asyncHandler");
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const FILE_DATA_URL = /^data:(image\/(?:jpeg|png|webp)|application\/pdf);base64,([A-Za-z0-9+/=]+)$/;
const MAX_FILE_BYTES = 3 * 1024 * 1024;
const clean = (v, max) => String(v ?? "").trim().slice(0, max);

function checkFile(file) {
  if (!file) return { file: null };
  const m = FILE_DATA_URL.exec(String(file.data || ""));
  if (!m) return { error: "The statement must be a photo (JPG, PNG, WebP) or a PDF" };
  const bytes = Math.floor((m[2].length * 3) / 4);
  if (bytes > MAX_FILE_BYTES) return { error: "The statement file is over 3 MB" };
  return { file: { name: clean(file.name, 120) || "statement", mime: m[1], data: file.data } };
}

async function todayLocal() {
  return P.localDate(new Date(), await appTimezone());
}

// The statement date: on or after the balance forwarded, after the last
// finished statement, and not in the future.
async function checkDate(acct, date, recId = null) {
  if (!DATE.test(date)) return "Choose the statement date";
  if (date < acct.balance_as_of) return `The statement date cannot be before the balance forwarded (${acct.balance_as_of})`;
  if (date > (await todayLocal())) return "The statement date cannot be in the future";
  const last = await R.lastCompleted(acct.id, { before: recId });
  if (last && date <= last.statement_date) return `The last reconciled statement is dated ${last.statement_date}; this one must be after it`;
  return null;
}

function checkBalance(v) {
  if (v === undefined || v === null || String(v).trim() === "") return { error: "Type the statement's ending balance" };
  const n = P.money(String(v).replace(/,/g, ""));
  if (!Number.isFinite(n) || Math.abs(n) > 999999999999) return { error: "Type the statement's ending balance" };
  return { value: n };
}

async function gate(req, res, { edit = false } = {}) {
  const ctx = await P.actorOf(req.user);
  if (!ctx.seesAll) {
    res.status(403).json({ error: "Only Finance, Admin and HR see bank reconciliations" });
    return null;
  }
  if (edit && !ctx.pays) {
    res.status(403).json({ error: "Only Finance or an Admin reconciles bank accounts" });
    return null;
  }
  return ctx;
}

router.get(
  "/bank-accounts/:id/reconciliations",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await gate(req, res);
    if (!ctx) return;
    const acct = await P.bankBalance(req.params.id);
    if (!acct) return res.status(404).json({ error: "Bank account not found" });
    const rows = await db
      .prepare(
        `SELECT r.id, r.statement_date, r.statement_balance, r.status, r.deposits_in_transit, r.outstanding_out, r.book_balance, r.completed_at, r.created_at,
                r.statement_name IS NOT NULL AS has_statement, ${P.NAME_SQL("e", "u")} AS completed_by_name
           FROM bank_reconciliations r LEFT JOIN users u ON u.id = r.completed_by LEFT JOIN employees e ON e.id = u.employee_id
          WHERE r.bank_account_id = ? ORDER BY (r.status = 'draft') DESC, r.statement_date DESC, r.id DESC`
      )
      .all(acct.id);
    const n = (v) => (v == null ? null : P.money(v));
    const history = rows.map((r) => ({ ...r, statement_balance: n(r.statement_balance), deposits_in_transit: n(r.deposits_in_transit), outstanding_out: n(r.outstanding_out), book_balance: n(r.book_balance) }));
    const latest = history.find((r) => r.status === "completed") || null;
    res.json({
      account: acct,
      history,
      draft_id: history.find((r) => r.status === "draft")?.id || null,
      latest_id: latest?.id || null,
      last_statement_date: latest?.statement_date || null,
      today: await todayLocal(),
      can_edit: ctx.pays,
    });
  })
);

router.post(
  "/bank-accounts/:id/reconciliations",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await gate(req, res, { edit: true });
    if (!ctx) return;
    const acct = await P.bankBalance(req.params.id);
    if (!acct) return res.status(404).json({ error: "Bank account not found" });
    if (!acct.tracked) return res.status(400).json({ error: "Set this account's balance forwarded first (Edit the account)" });
    const draft = await db.prepare("SELECT id, statement_date FROM bank_reconciliations WHERE bank_account_id = ? AND status = 'draft'").get(acct.id);
    if (draft) return res.status(409).json({ error: `A reconciliation for the ${draft.statement_date} statement is already open — finish or discard it first`, draft_id: draft.id });
    const b = req.body || {};
    const date = String(b.statement_date || "").trim();
    const bad = await checkDate(acct, date);
    if (bad) return res.status(400).json({ error: bad });
    const bal = checkBalance(b.statement_balance);
    if (bal.error) return res.status(400).json({ error: bal.error });
    const f = checkFile(b.file);
    if (f.error) return res.status(400).json({ error: f.error });
    let info;
    try {
      info = await db
        .prepare(
          `INSERT INTO bank_reconciliations (bank_account_id, statement_date, statement_balance, notes, statement_name, statement_mime, statement_data, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(acct.id, date, bal.value, clean(b.notes, 500) || null, f.file?.name || null, f.file?.mime || null, f.file?.data || null, ctx.userId);
    } catch (err) {
      if (err.code === "23505") return res.status(409).json({ error: "A reconciliation for this account was just started by someone else — reload" });
      throw err;
    }
    await logRequestEvent(req, "bank_recon_start", {
      entityType: "bank_reconciliations",
      entityId: info.lastInsertRowid,
      details: { bank_account_id: acct.id, statement_date: date, statement_balance: bal.value, statement_file: !!f.file },
    });
    res.status(201).json({ ...(await R.view(info.lastInsertRowid)), can_edit: true });
  })
);

async function loadRec(req, res, opts) {
  const ctx = await gate(req, res, opts);
  if (!ctx) return null;
  const rec = await db.prepare("SELECT * FROM bank_reconciliations WHERE id = ?").get(req.params.id);
  if (!rec) {
    res.status(404).json({ error: "Reconciliation not found" });
    return null;
  }
  return { ctx, rec };
}

router.get(
  "/bank-reconciliations/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const got = await loadRec(req, res);
    if (!got) return;
    res.json({ ...(await R.view(got.rec.id)), can_edit: got.ctx.pays });
  })
);

router.get(
  "/bank-reconciliations/:id/statement",
  requireAuth,
  asyncHandler(async (req, res) => {
    const got = await loadRec(req, res);
    if (!got) return;
    const { rec } = got;
    if (!rec.statement_data) return res.status(404).json({ error: "No statement file attached" });
    const m = FILE_DATA_URL.exec(rec.statement_data);
    if (!m) return res.status(404).json({ error: "No statement file attached" });
    res.setHeader("Content-Type", m[1]);
    res.setHeader("Content-Disposition", `inline; filename="${String(rec.statement_name || "statement").replace(/["\r\n]/g, "")}"`);
    res.send(Buffer.from(m[2], "base64"));
  })
);

router.put(
  "/bank-reconciliations/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const got = await loadRec(req, res, { edit: true });
    if (!got) return;
    const { rec } = got;
    if (rec.status !== "draft") return res.status(400).json({ error: "This reconciliation is finished — reopen it to change it" });
    const acct = await P.bankBalance(rec.bank_account_id);
    const b = req.body || {};
    let date = rec.statement_date;
    if (b.statement_date !== undefined && b.statement_date !== rec.statement_date) {
      date = String(b.statement_date || "").trim();
      const bad = await checkDate(acct, date, rec.id);
      if (bad) return res.status(400).json({ error: bad });
    }
    let balance = P.money(rec.statement_balance);
    if (b.statement_balance !== undefined) {
      const bal = checkBalance(b.statement_balance);
      if (bal.error) return res.status(400).json({ error: bal.error });
      balance = bal.value;
    }
    let ticks = R.parseTicks(rec.ticks);
    if (b.ticks !== undefined) {
      if (!Array.isArray(b.ticks) || b.ticks.some((t) => !/^[pe]:\d+$/.test(String(t)))) return res.status(400).json({ error: "Bad list of ticked items" });
      ticks = [...new Set(b.ticks.map(String))];
    }
    let file = { name: rec.statement_name, mime: rec.statement_mime, data: rec.statement_data };
    if (b.remove_file) file = { name: null, mime: null, data: null };
    if (b.file) {
      const f = checkFile(b.file);
      if (f.error) return res.status(400).json({ error: f.error });
      file = f.file;
    }
    const notes = b.notes === undefined ? rec.notes : clean(b.notes, 500) || null;
    // A statement line resolved by hand (an item added to the ledger for it).
    let importRows = rec.import_rows;
    if (Array.isArray(b.import_links) && importRows) {
      const rows = JSON.parse(importRows);
      for (const link of b.import_links) {
        const row = rows[Number(link.row)];
        if (row && /^[pe]:\d+$/.test(String(link.key))) {
          row.matched_key = String(link.key);
          row.how = "added by hand";
          if (!ticks.includes(row.matched_key)) ticks.push(row.matched_key);
        }
      }
      importRows = JSON.stringify(rows);
    }
    await db
      .prepare(
        `UPDATE bank_reconciliations SET statement_date = ?, statement_balance = ?, ticks = ?, notes = ?, statement_name = ?, statement_mime = ?, statement_data = ?, import_rows = ?
          WHERE id = ? AND status = 'draft'`
      )
      .run(date, balance, JSON.stringify(ticks), notes, file.name, file.mime, file.data, importRows, rec.id);
    if (date !== rec.statement_date || balance !== P.money(rec.statement_balance) || file.data !== rec.statement_data) {
      await logRequestEvent(req, "bank_recon_edit", {
        entityType: "bank_reconciliations",
        entityId: rec.id,
        details: {
          statement_date: { from: rec.statement_date, to: date },
          statement_balance: { from: P.money(rec.statement_balance), to: balance },
          statement_file: file.data === rec.statement_data ? "unchanged" : file.data ? "replaced" : "removed",
        },
      });
    }
    res.json({ ...(await R.view(rec.id)), can_edit: true });
  })
);

router.post(
  "/bank-reconciliations/:id/import",
  requireAuth,
  asyncHandler(async (req, res) => {
    const got = await loadRec(req, res, { edit: true });
    if (!got) return;
    const { rec } = got;
    if (rec.status !== "draft") return res.status(400).json({ error: "This reconciliation is finished — reopen it to import again" });
    const b = req.body || {};
    const text = String(b.csv || "");
    if (!text.trim()) return res.status(400).json({ error: "Choose the bank's CSV file" });
    if (text.length > 2 * 1024 * 1024) return res.status(400).json({ error: "The CSV file is over 2 MB" });
    let mapping = null;
    if (b.mapping && typeof b.mapping === "object") {
      mapping = {};
      for (const k of ["date", "description", "debit", "credit", "amount", "check_no", "reference", "balance"]) {
        if (b.mapping[k] !== undefined && b.mapping[k] !== null && b.mapping[k] !== "") mapping[k] = Number(b.mapping[k]);
      }
    }
    const dateFormat = b.date_format === "dmy" || b.date_format === "mdy" ? b.date_format : null;
    const read = CSV.readStatement(text, { mapping, dateFormat });
    if (read.error) return res.status(400).json({ error: read.error, header: read.header || null, mapping: read.mapping || null });
    // Only lines up to the statement date belong to this statement.
    const lines = read.lines.filter((l) => l.date <= rec.statement_date);
    const later = read.lines.length - lines.length;
    const v = await R.view(rec.id);
    const ticked = new Set(v.lines.filter((l) => l.ticked).map((l) => l.key));
    CSV.matchLines(lines, v.lines, ticked);
    const ticks = [...new Set([...ticked, ...lines.filter((l) => l.matched_key).map((l) => l.matched_key)])];
    await db
      .prepare("UPDATE bank_reconciliations SET import_name = ?, import_rows = ?, ticks = ? WHERE id = ? AND status = 'draft'")
      .run(clean(b.name, 120) || "statement.csv", JSON.stringify(lines.map((l, i) => ({ ...l, i }))), JSON.stringify(ticks), rec.id);
    const summary = {
      lines: lines.length, matched: lines.filter((l) => l.matched_key).length, unmatched: lines.filter((l) => !l.matched_key).length,
      skipped: read.skipped, after_statement_date: later, header: read.header, mapping: read.mapping, date_format: read.date_format, suggested_balance: [...lines].reverse().find((l) => l.balance != null)?.balance ?? null,
    };
    await logRequestEvent(req, "bank_recon_import", {
      entityType: "bank_reconciliations",
      entityId: rec.id,
      details: { file: clean(b.name, 120), lines: summary.lines, matched: summary.matched, unmatched: summary.unmatched, skipped: summary.skipped, after_statement_date: later },
    });
    res.json({ ...(await R.view(rec.id)), can_edit: true, import_summary: summary });
  })
);

router.post(
  "/bank-reconciliations/:id/complete",
  requireAuth,
  asyncHandler(async (req, res) => {
    const got = await loadRec(req, res, { edit: true });
    if (!got) return;
    let done;
    try {
      done = await R.complete(got.rec.id, got.ctx.userId);
    } catch (err) {
      if (err instanceof R.ReconError) return res.status(err.status).json({ error: err.message });
      throw err;
    }
    await logRequestEvent(req, "bank_recon_complete", {
      entityType: "bank_reconciliations",
      entityId: got.rec.id,
      details: { bank_account_id: done.account_id, statement_date: done.statement_date, ...done.figures, ticked: done.ticked, outstanding: done.outstanding, checks_cleared: done.checks_cleared },
    });
    res.json({ ...(await R.view(got.rec.id)), can_edit: true, checks_cleared: done.checks_cleared });
  })
);

router.delete(
  "/bank-reconciliations/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const got = await loadRec(req, res, { edit: true });
    if (!got) return;
    const { rec } = got;
    if (rec.status !== "draft") return res.status(400).json({ error: "Only an unfinished reconciliation can be discarded" });
    await db.prepare("DELETE FROM bank_reconciliations WHERE id = ? AND status = 'draft'").run(rec.id);
    await logRequestEvent(req, "bank_recon_discard", {
      entityType: "bank_reconciliations",
      entityId: rec.id,
      details: { bank_account_id: rec.bank_account_id, statement_date: rec.statement_date, statement_balance: P.money(rec.statement_balance) },
    });
    res.status(204).end();
  })
);

router.post(
  "/bank-reconciliations/:id/reopen",
  requireAuth,
  asyncHandler(async (req, res) => {
    const got = await loadRec(req, res, { edit: true });
    if (!got) return;
    const reason = clean(req.body?.reason, 500);
    if (reason.length < 3) return res.status(400).json({ error: "Say why it is reopened" });
    let done;
    try {
      done = await R.reopen(got.rec.id);
    } catch (err) {
      if (err instanceof R.ReconError) return res.status(err.status).json({ error: err.message });
      throw err;
    }
    await logRequestEvent(req, "bank_recon_reopen", {
      entityType: "bank_reconciliations",
      entityId: got.rec.id,
      details: { bank_account_id: done.account_id, statement_date: done.statement_date, items_freed: done.freed, reason },
    });
    res.json({ ...(await R.view(got.rec.id)), can_edit: true });
  })
);

module.exports = router;
