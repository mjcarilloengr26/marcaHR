const express = require("express");
const db = require("../db");
const { requireAuth, requireRole } = require("../middleware/auth");
const asyncHandler = require("../middleware/asyncHandler");
const { appTimezone } = require("../services/timezone");
const { logRequestEvent } = require("../services/auditLog");
const { createZipStream, MAX_ENTRIES, MAX_BYTES } = require("../services/zipStream");

// Backups of clock-in/out selfies and expense receipts, downloaded as one ZIP
// to the admin's own computer — so a copy exists before the selfie clean-up
// deletes anything, and receipts have a copy outside the database.
//
//   GET /api/backups/:kind/summary?scope=new|range&from=&to=   what a backup would hold
//   GET /api/backups/:kind?scope=new|range&from=&to=           the ZIP itself
//
// kind: selfies | receipts | dtr (DTR pages, dated by their cut-off).
// scope=new (the default) is everything not in an earlier backup;
// scope=range is everything dated from..to, backed up before or not.
//
// Inside the ZIP: one folder per month, files named so they make sense
// without the app (date, person, what it is, and the record number), and an
// index.csv that lists every file against its record.
//
// A finished download stamps the records it held (selfie_backed_up_at /
// receipt_backed_up_at). Selfies from today are left unstamped: a clock-out
// photo may still be added, and it would otherwise be missing from every
// backup. Admin only: these are people's faces and the company's receipts.

const router = express.Router();
const BATCH = 25;

const KINDS = {
  selfies: {
    label: "selfie",
    stamp: "selfie_backed_up_at",
    table: "attendance",
    dateCol: "a.date",
    from: `FROM attendance a JOIN employees e ON e.id = a.employee_id`,
    has: `(a.clock_in_photo IS NOT NULL OR a.clock_out_photo IS NOT NULL)`,
    files: `((a.clock_in_photo IS NOT NULL)::int + (a.clock_out_photo IS NOT NULL)::int)`,
    bytes: `(COALESCE(octet_length(a.clock_in_photo), 0) + COALESCE(octet_length(a.clock_out_photo), 0))`,
    rows: `SELECT a.id, a.date, a.status, a.clock_in, a.clock_out, a.clock_in_photo, a.clock_out_photo,
                  e.first_name || ' ' || e.last_name AS employee_name`,
  },
  receipts: {
    label: "receipt",
    stamp: "receipt_backed_up_at",
    table: "expense_items",
    dateCol: "a.expense_date",
    from: `FROM expense_items a JOIN expense_reports r ON r.id = a.report_id JOIN employees e ON e.id = r.employee_id`,
    has: `(a.receipt_data IS NOT NULL)`,
    files: `1`,
    bytes: `COALESCE(octet_length(a.receipt_data), 0)`,
    rows: `SELECT a.id, a.report_id, a.expense_date, a.category, a.description, a.amount, a.receipt_ref,
                  a.supplier_name, a.receipt_name, a.receipt_data, r.title AS report_title, r.status AS report_status,
                  e.first_name || ' ' || e.last_name AS employee_name`,
  },
  dtr: {
    label: "DTR page",
    stamp: "backed_up_at",
    table: "dtr_pages",
    dateCol: "s.period_start",
    from: `FROM dtr_pages a JOIN dtr_submissions s ON s.id = a.submission_id LEFT JOIN employees e ON e.id = s.employee_id`,
    has: `(a.image_data IS NOT NULL)`,
    files: `1`,
    bytes: `COALESCE(octet_length(a.image_data), 0)`,
    rows: `SELECT a.id, a.page_no, a.image_data, s.id AS submission_id, s.period_start, s.period_end, s.send_to,
                  s.status, s.submitted_at,
                  COALESCE(e.first_name || ' ' || e.last_name, s.worker_name || COALESCE(' (' || s.worker_company || ')', '')) AS employee_name`,
  },
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;

// Shared by summary and download, so the two can never disagree on what a
// backup holds.
function scopeOf(req) {
  const kind = KINDS[req.params.kind];
  if (!kind) return { error: "Backups are for selfies, receipts or DTRs" };
  const scope = req.query.scope === "range" ? "range" : "new";
  let where = `${kind.has}`;
  const params = [];
  if (scope === "new") {
    where += ` AND a.${kind.stamp} IS NULL`;
  } else {
    const { from, to } = req.query;
    if (!DATE.test(String(from || "")) || !DATE.test(String(to || ""))) {
      return { error: "Choose a from and to date (YYYY-MM-DD)" };
    }
    if (from > to) return { error: "The from date is after the to date" };
    where += ` AND ${kind.dateCol} BETWEEN ? AND ?`;
    params.push(from, to);
  }
  return { kind, scope, where, params, from: req.query.from || null, to: req.query.to || null };
}

async function summarise(s) {
  const row = await db
    .prepare(
      `SELECT COUNT(*)::int AS records, COALESCE(SUM(${s.kind.files}), 0)::int AS files,
              COALESCE(SUM(${s.kind.bytes}), 0)::bigint AS stored_bytes,
              MIN(${s.kind.dateCol}) AS oldest, MAX(${s.kind.dateCol}) AS newest
         ${s.kind.from} WHERE ${s.where}`
    )
    .get(...s.params);
  const last = await db
    .prepare(`SELECT MAX(${s.kind.stamp}) AS at FROM ${s.kind.table}`)
    .get();
  return {
    records: row.records,
    files: row.files,
    // Stored as base64 text, which is a third larger than the files it holds.
    bytes: Math.round(Number(row.stored_bytes) * 0.75),
    oldest: row.oldest,
    newest: row.newest,
    lastBackupAt: last?.at || null,
  };
}

function decodeDataUrl(value) {
  const m = /^data:([^;,]*)(;base64)?,([\s\S]*)$/.exec(String(value || ""));
  if (!m) return { type: "application/octet-stream", data: Buffer.from(String(value || ""), "utf8") };
  return { type: m[1] || "application/octet-stream", data: m[2] ? Buffer.from(m[3], "base64") : Buffer.from(decodeURIComponent(m[3]), "utf8") };
}

const EXT = { "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp", "image/heic": "heic", "application/pdf": "pdf" };
function extFor(type, name) {
  if (EXT[type]) return EXT[type];
  const fromName = /\.([a-z0-9]{2,5})$/i.exec(String(name || ""));
  return fromName ? fromName[1].toLowerCase() : "bin";
}

// Safe on Windows, macOS and inside a ZIP: no path characters, no control
// characters, no trailing dots, and short enough to stay under path limits.
function clean(text, max = 60) {
  const s = String(text || "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "");
  return s.length > max ? s.slice(0, max).trim() : s;
}

function csvCell(v) {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

router.get(
  "/:kind/summary",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const s = scopeOf(req);
    if (s.error) return res.status(400).json({ error: s.error });
    res.json({ kind: req.params.kind, scope: s.scope, ...(await summarise(s)) });
  })
);

router.get(
  "/:kind",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const s = scopeOf(req);
    if (s.error) return res.status(400).json({ error: s.error });
    const sum = await summarise(s);
    if (sum.files === 0) {
      return res.status(400).json({
        error: s.scope === "new" ? `Every ${s.kind.label} is already in a backup — nothing new to download` : `No ${s.kind.label}s in that date range`,
      });
    }
    if (sum.files + 1 > MAX_ENTRIES || sum.bytes > MAX_BYTES) {
      return res.status(400).json({ error: "That is too much for one download — choose a shorter date range" });
    }

    const tz = await appTimezone();
    const today = new Date().toLocaleDateString("en-CA", { timeZone: tz });
    const zipName = `marca-${req.params.kind}-backup-${today}.zip`;
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${zipName}"`);
    res.setHeader("Cache-Control", "no-store");

    const zip = createZipStream(res);
    const index = [];
    const stampIds = [];
    const isSelfies = req.params.kind === "selfies";
    const isDtr = req.params.kind === "dtr";
    index.push(
      isSelfies
        ? ["file", "attendance_id", "employee", "date", "photo", "clock_in", "clock_out", "status"]
        : isDtr
          ? ["file", "dtr_id", "employee", "cut_off_from", "cut_off_to", "page", "sent_to", "status", "sent_at_utc"]
          : ["file", "item_id", "report_id", "report", "report_status", "employee", "expense_date", "category", "description", "amount", "receipt_ref", "supplier", "original_file_name"]
    );

    try {
      // Keyset paging by id: each batch is a fresh, small query, and the
      // order is stable even while new records arrive mid-download.
      let afterId = 0;
      for (;;) {
        const batch = await db
          .prepare(`${s.kind.rows} ${s.kind.from} WHERE ${s.where} AND a.id > ? ORDER BY a.id LIMIT ${BATCH}`)
          .all(...s.params, afterId);
        if (batch.length === 0) break;
        afterId = batch[batch.length - 1].id;

        for (const r of batch) {
          if (isSelfies) {
            const month = String(r.date).slice(0, 7);
            for (const [which, photo] of [["in", r.clock_in_photo], ["out", r.clock_out_photo]]) {
              if (!photo) continue;
              const { type, data } = decodeDataUrl(photo);
              const file = `selfies/${month}/${r.date} ${clean(r.employee_name)} - clock-${which} #${r.id}.${extFor(type)}`;
              await zip.add(file, data);
              index.push([file, r.id, r.employee_name, r.date, `clock-${which}`, r.clock_in, r.clock_out, r.status]);
            }
            if (String(r.date) < today) stampIds.push(r.id);
          } else if (isDtr) {
            const month = String(r.period_start).slice(0, 7);
            const { type, data } = decodeDataUrl(r.image_data);
            const file = `dtr/${month}/${r.period_start} to ${r.period_end} ${clean(r.employee_name)} - page ${r.page_no} #${r.submission_id}.${extFor(type)}`;
            await zip.add(file, data);
            index.push([file, r.submission_id, r.employee_name, r.period_start, r.period_end, r.page_no, (r.send_to || []).join(" "), r.status, r.submitted_at]);
            stampIds.push(r.id);
          } else {
            const month = String(r.expense_date).slice(0, 7);
            const { type, data } = decodeDataUrl(r.receipt_data);
            const file = `receipts/${month}/${r.expense_date} ${clean(r.employee_name)} - ${clean(r.description || r.category, 40)} - report ${r.report_id} item ${r.id}.${extFor(type, r.receipt_name)}`;
            await zip.add(file, data);
            index.push([file, r.id, r.report_id, r.report_title, r.report_status, r.employee_name, r.expense_date, r.category, r.description, r.amount, r.receipt_ref, r.supplier_name, r.receipt_name]);
            stampIds.push(r.id);
          }
        }
      }
      // Byte-order mark so Excel opens the names with their accents intact.
      const csv = "﻿" + index.map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
      await zip.add("index.csv", Buffer.from(csv, "utf8"));
      await zip.finish();
    } catch (err) {
      // Headers are gone, so the only honest signal left is a broken
      // download; nothing is stamped, so the next backup picks these up.
      console.error(`Backup of ${req.params.kind} failed part-way:`, err.message);
      res.destroy(err);
      return;
    }

    const stampedAt = new Date().toISOString().replace("T", " ").slice(0, 19);
    for (let i = 0; i < stampIds.length; i += 500) {
      await db
        .prepare(`UPDATE ${s.kind.table} SET ${s.kind.stamp} = ? WHERE id = ANY(?::int[])`)
        .run(stampedAt, stampIds.slice(i, i + 500));
    }
    await logRequestEvent(req, "photo_backup", {
      entityType: s.kind.table,
      details: {
        kind: req.params.kind,
        scope: s.scope,
        from: s.from,
        to: s.to,
        files: zip.count - 1,
        records: sum.records,
        bytes: sum.bytes,
        stamped: stampIds.length,
      },
    });
  })
);

module.exports = router;
