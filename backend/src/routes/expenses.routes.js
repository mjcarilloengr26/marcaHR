const { createHash } = require("crypto");
const { findDuplicates } = require("../services/duplicateExpenses");
const { askAboutDuplicateExpenses } = require("../notifications");
const express = require("express");
const { fromExpenseReport, liveRequestForReport, issuedOnRecord, syncRecord } = require("../services/payments");
const db = require("../db");
const { requireAuth, requireRole, requireSelfOrRole } = require("../middleware/auth");
const { notifyExpenseSubmitted, notifyExpenseStatusChanged } = require("../notifications");
const asyncHandler = require("../middleware/asyncHandler");
const { logRequestEvent } = require("../services/auditLog");
const { advancePositions } = require("../services/advancePosition");
const { resolveCostCenter } = require("../services/costCenterName");
const { COUNTED_SQL } = require("../services/expenseScope");

// Two decimal places, the same rounding every money figure in this app uses.
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

const router = express.Router();

// What is left on one advance, and where the rest could go.
//
// Spending past an advance is allowed on purpose: somebody who genuinely paid
// more than they were given is owed the excess, and refusing that would leave
// them unable to claim their own money back. What is not sensible is doing it
// while another released advance sits untouched — the overspend then reads as
// a debt to the employee at the same moment the company is still holding cash
// with them, and the two references have to be unpicked by hand later.
//
// So the refusal is conditional: only when there is somewhere else the excess
// could have gone. `excludeReportId` leaves the report being edited out of the
// tally, so its own existing lines are not counted twice.
async function advanceRoom(advanceId, excludeReportId = null) {
  const row = await db
    .prepare(
      `SELECT a.amount, a.returned_amount,
              COALESCE((SELECT SUM(i.amount)
                        FROM expense_reports r JOIN expense_items i ON i.report_id = r.id
                        WHERE r.cash_advance_id = a.id AND r.status IN ${COUNTED_SQL}
                          AND r.id <> ?), 0) AS liquidated
       FROM cash_advances a WHERE a.id = ?`
    )
    .get(excludeReportId || 0, advanceId);
  if (!row) return 0;
  return money(Number(row.amount) - Number(row.returned_amount) - Number(row.liquidated));
}

// Other advances of the same employee that are released and still have money
// on them. Only 'open' counts: 'pending' has been asked for, not handed over,
// and telling somebody to split onto cash they have not received would be
// worse than saying nothing.
async function otherAdvancesWithRoom(employeeId, exceptAdvanceId) {
  const rows = await db
    .prepare(
      `SELECT a.id, a.reference,
              a.amount - a.returned_amount - COALESCE((SELECT SUM(i.amount)
                 FROM expense_reports r JOIN expense_items i ON i.report_id = r.id
                 WHERE r.cash_advance_id = a.id AND r.status IN ${COUNTED_SQL}), 0) AS remaining
       FROM cash_advances a
       WHERE a.employee_id = ? AND a.status = 'open' AND a.id <> ?`
    )
    .all(employeeId, exceptAdvanceId || 0);
  return rows.filter((r) => money(r.remaining) > 0).map((r) => ({ ...r, remaining: money(r.remaining) }));
}

// Would this report, once the change lands, spend past its advance while the
// employee still holds another? Returns the refusal text, or null to allow.
//
// `delta` is what the report's total becomes, so the caller works out the new
// figure and this only judges it.
async function splitRefusal(report, newTotal) {
  if (!report.cash_advance_id) return null;
  const advance = await db.prepare("SELECT id, reference FROM cash_advances WHERE id = ?").get(report.cash_advance_id);
  if (!advance) return null;
  const left = await advanceRoom(advance.id, report.id);
  if (money(newTotal) <= left) return null;
  const others = await otherAdvancesWithRoom(report.employee_id, advance.id);
  if (others.length === 0) return null;
  return splitMessage(advance.reference, left, money(newTotal), others);
}

// The refusal, when there is genuinely a better way to file it.
function splitMessage(reference, left, total, others) {
  const over = money(total - left);
  // Named biggest-first and only the two largest: somebody holding five
  // advances does not need all five recited back, they need to know where the
  // excess will actually fit.
  const ranked = [...others].sort((a, z) => z.remaining - a.remaining);
  const named = ranked.slice(0, 2).map((o) => `${o.reference} (${o.remaining} left)`).join(" or ");
  const rest = ranked.length - 2;
  const where = rest > 0 ? `${named}, or ${rest} other advance${rest === 1 ? "" : "s"}` : named;
  return (
    `This comes to ${total} but only ${left} is left on ${reference} — ${over} more than the advance covers. ` +
    `You still hold ${where}, so split it: claim ${left} against ${reference} and file the remaining ${over} against the other advance. ` +
    `File it all here only if you paid the excess yourself, which means settling the other advance first.`
  );
}

const { EXPENSE_TYPES, resolveChoice, activeCategories, activeTitles, forgetCategories } = require("../services/expenseOptions");

// Accepts a base64 data URL (image, PDF, etc.) or null. Caps the stored size
// defensively even though express.json()'s limit already bounds the whole
// request — a single field shouldn't be allowed to approach that cap.
function parseReceipt(body) {
  const data = body?.receipt_data;
  if (!data) return { name: null, type: null, data: null, hash: null };
  if (typeof data !== "string" || !data.startsWith("data:") || data.length > 6_000_000) {
    return { name: null, type: null, data: null, hash: null };
  }
  return {
    name: typeof body.receipt_name === "string" ? body.receipt_name.slice(0, 255) : null,
    type: typeof body.receipt_type === "string" ? body.receipt_type.slice(0, 100) : null,
    data,
    // Fingerprinted as it arrives, so the duplicate check never has to read
    // every stored image back to compare them. The same photograph filed twice
    // hashes the same however the fields around it were typed.
    hash: createHash("sha256").update(data).digest("hex"),
  };
}

// Receipt blobs are deliberately excluded from the item list. A report's
// receipts are the overwhelming majority of its payload — a single one runs to
// a third of a megabyte base64 — and opening a report only needs to know that
// an attachment exists, not to carry it. has_receipt drives the paperclip
// link, which fetches the bytes from GET /:id/items/:itemId/receipt when
// someone actually clicks it.
//
// Same reasoning, and the same shape, as the attendance list's
// has_clock_in_photo.
// A date has to be a real calendar day in a year an expense could be from.
// The format check alone let "0006-09-01" through — a slip for 2026 — and an
// item dated two thousand years ago drops out of every yearly total and trend
// without anyone noticing. Twenty years back covers any late claim; one year
// ahead covers a booking made in advance.
function expenseDateProblem(value) {
  const v = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return "give the date as YYYY-MM-DD";
  const d = new Date(`${v}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) return `${v} is not a real date`;
  const year = Number(v.slice(0, 4));
  const now = new Date().getUTCFullYear();
  if (year < now - 20 || year > now + 1) return `the year ${year} looks mistyped — check the date`;
  return null;
}

const ITEM_COLUMNS = `id, report_id, expense_date, category, description, amount, receipt_ref,
  receipt_name, receipt_type, supplier_name, supplier_address, supplier_tin,
  (receipt_data IS NOT NULL) AS has_receipt`;

// `balance` is kept for out-of-pocket claims, where a debt really is created
// by the report and really is owed to the employee. On a funded report it is
// zero: the cash left the company when the advance was released, and this
// report only accounts for where it went.
function shapeTotals(report, total_expenses, extra = {}) {
  const position = report.cash_advance_id ? extra.position : null;
  return {
    ...report,
    total_expenses,
    ...(extra.categories ? { categories: extra.categories } : {}),
    ...(position || {}),
    balance: position ? 0 : Number((report.cash_advance_amount - total_expenses).toFixed(2)),
  };
}

// Who was paid, where they are, and their TIN. Mandatory on every line, with
// one deliberate escape.
//
// The export already carried these three columns and they came out as "—",
// because nothing ever made anyone fill them in — so the admin retyped supplier
// details by hand off the receipt photos when preparing a report. Requiring
// them at entry is the only place that can be fixed: the person holding the
// receipt is the only one who can read it.
//
// The escape is "N/A", which the form fills in when a line genuinely has no
// receipt. A great many real expenses have none, and forcing an invention
// would be worse than an honest blank — but it has to be an explicit N/A
// rather than an empty box, so a reader can tell "no receipt exists" apart
// from "nobody bothered".
const NO_RECEIPT = "N/A";

function resolveSupplier(raw, where) {
  const out = {};
  for (const field of ["supplier_name", "supplier_address", "supplier_tin"]) {
    const v = String(raw?.[field] ?? "").trim();
    if (!v) {
      const label = field.replace("supplier_", "").replace("tin", "TIN");
      return { error: `${where}: give the supplier ${label}, or mark the line as having no receipt` };
    }
    out[field] = v;
  }
  return out;
}

// The report's title is derived from what is on it, never typed.
//
// It used to be its own dropdown drawn from the same vocabulary as the line
// categories, so the form asked the same question twice and the two answers
// could disagree: a report titled "Maintenance" holding items categorised
// "Car Maintenance" produced two dashboard charts with identical amounts and
// different labels. Worse, a title is one value for a whole report while money
// is spent per line, so a report covering several categories landed entirely
// in one bucket — 29,954 of Meals, Transport, Laundry and fees all credited to
// "Allowance".
//
// Categories are per line and therefore true, so the title now follows them.
function deriveTitle(categories) {
  const seen = [];
  for (const c of categories) {
    const v = typeof c === "string" ? c.trim() : "";
    if (v && !seen.some((s) => s.toLowerCase() === v.toLowerCase())) seen.push(v);
  }
  if (seen.length === 0) return null;
  if (seen.length === 1) return seen[0];
  // Names the largest contributor rather than listing all of them, which would
  // not fit a column: the count says the rest are there.
  return `${seen[0]} + ${seen.length - 1} more`;
}

// Recomputed after any change to the lines. Without this the title is right
// when the report is filed and silently wrong the moment a line is added,
// edited or removed — which is exactly the drift the derivation exists to end.
async function refreshDerivedTitle(reportId) {
  const rows = await db
    .prepare(
      `SELECT category, SUM(amount) AS total FROM expense_items
       WHERE report_id = ? AND COALESCE(TRIM(category), '') <> ''
       GROUP BY category ORDER BY 2 DESC`
    )
    .all(reportId);
  const title = deriveTitle(rows.map((r) => r.category));
  // A report stripped back to no lines keeps whatever it last said rather than
  // becoming blank, so the list never shows a nameless row.
  if (title) await db.prepare("UPDATE expense_reports SET title = ? WHERE id = ?").run(title, reportId);
  return title;
}

async function withTotals(report) {
  const totals = await db
    .prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM expense_items WHERE report_id = ?")
    .get(report.id);
  const total_expenses = totals.total;
  const [positions, payment] = await Promise.all([advancePositions([report.cash_advance_id]), liveRequestForReport(report.id)]);
  return { ...shapeTotals(report, total_expenses, { position: positions.get(report.cash_advance_id) }), payment_request: payment || null };
}

// Same shape as withTotals, but for a whole list at once: one GROUP BY query
// for every report's item sum instead of one query per report. The list
// endpoint used to award each report its own round trip via withTotals in a
// loop — harmless at a handful of reports, but a real, growing N+1 as reports
// accumulate (measured ~2.9s for just 11 reports before this fix).
async function withTotalsBatch(reports) {
  if (reports.length === 0) return [];
  const placeholders = reports.map(() => "?").join(",");
  const ids = reports.map((r) => r.id);

  // All three read from the same set of report ids and none of them needs an
  // answer from the others, so they go together. Run in sequence they cost
  // three round trips to a database a network hop away, which was most of the
  // time this endpoint took.
  //
  // The category grouping is case-insensitive and labelled with the spelling
  // used most often in that report: "sop" and "SOP" are one category typed
  // twice and must not appear as two lines. mode() picks the spelling rather
  // than an arbitrary MIN, which would silently prefer whichever sorts first.
  const [sums, catRows, positions] = await Promise.all([
    db
      .prepare(`SELECT report_id, COALESCE(SUM(amount), 0) AS total FROM expense_items WHERE report_id IN (${placeholders}) GROUP BY report_id`)
      .all(...ids),
    db
      .prepare(
        `SELECT report_id,
                COALESCE(NULLIF(TRIM(mode() WITHIN GROUP (ORDER BY category)), ''), 'Uncategorised') AS category,
                COALESCE(SUM(amount), 0) AS total,
                COUNT(*)::int AS items
         FROM expense_items
         WHERE report_id IN (${placeholders})
         GROUP BY report_id, LOWER(TRIM(COALESCE(category, '')))
         ORDER BY report_id, 3 DESC`
      )
      .all(...ids),
    advancePositions(reports.map((r) => r.cash_advance_id)),
  ]);

  const totalByReportId = new Map(sums.map((s) => [s.report_id, s.total]));

  const catsByReportId = new Map();
  for (const c of catRows) {
    const list = catsByReportId.get(c.report_id) || [];
    list.push({ category: c.category, total: c.total, items: c.items });
    catsByReportId.set(c.report_id, list);
  }

  return reports.map((report) =>
    shapeTotals(report, totalByReportId.get(report.id) || 0, {
      categories: catsByReportId.get(report.id) || [],
      position: positions.get(report.cash_advance_id),
    })
  );
}

router.get(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    let sql = `SELECT r.*, (e.first_name || ' ' || e.last_name) AS employee_name,
                    a.reference AS advance_reference, a.amount AS advance_amount,
                    pr.code AS project_code, pr.name AS project_name
             FROM expense_reports r
             JOIN employees e ON e.id = r.employee_id
             LEFT JOIN cash_advances a ON a.id = r.cash_advance_id
             LEFT JOIN projects pr ON pr.id = r.project_id
             WHERE 1=1`;
    const params = [];

    if (req.user.role === "employee") {
      sql += " AND r.employee_id = ?";
      params.push(req.user.employee_id);
    } else if (req.query.employee_id) {
      sql += " AND r.employee_id = ?";
      params.push(req.query.employee_id);
    }

    if (req.query.status) {
      sql += " AND r.status = ?";
      params.push(req.query.status);
    }

    sql += " ORDER BY r.created_at DESC";
    const reports = await db.prepare(sql).all(...params);
    res.json(await withTotalsBatch(reports));
  })
);

// The vocabularies the form must offer. Served rather than duplicated in the
// page so the list on screen cannot drift from the list the server enforces.
// Declared before "/:id" or Express would read "options" as a report id.
router.get(
  "/options",
  requireAuth,
  asyncHandler(async (req, res) => {
    // The active list only: a retired category is still understood when it
    // comes back from the database, but must not be offered for anything new.
    const categories = await activeCategories();
    res.json({ types: EXPENSE_TYPES, titles: categories, categories });
  })
);

// Who is asking, named rather than left anonymous: "asked by Mark" answers the
// question the recipient actually has. Falls back to nothing rather than
// guessing, since an admin account need not have an employee row.
async function actorName(req) {
  if (!req.user?.employee_id) return null;
  const row = await db
    .prepare("SELECT first_name, last_name FROM employees WHERE id = ?")
    .get(req.user.employee_id);
  return row ? `${row.first_name} ${row.last_name}`.trim() : null;
}

// The category vocabulary itself. Admin only to change, because every chart
// that groups spend depends on it: one careless addition and the figures stop
// comparing across periods, which is the whole reason the list is closed.
//
// Readable by anyone who can file an expense — the picker needs it — but that
// is served by /options; this one carries the usage counts and retired entries
// an administrator needs and nobody else should see.
router.get(
  "/categories",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const rows = await db
      .prepare(
        `SELECT c.id, c.name, c.active, c.is_system, c.created_at,
                (SELECT COUNT(*) FROM expense_items i WHERE btrim(i.category) = c.name)::int AS uses,
                COALESCE((SELECT SUM(i.amount) FROM expense_items i WHERE btrim(i.category) = c.name), 0) AS total
         FROM expense_categories c
         ORDER BY c.is_system, lower(c.name)`
      )
      .all();
    res.json(rows.map((r) => ({ ...r, total: Number(r.total) })));
  })
);

router.post(
  "/categories",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const name = String(req.body?.name || "").trim().replace(/\s+/g, " ");
    if (!name) return res.status(400).json({ error: "Give the category a name" });
    if (name.length > 60) return res.status(400).json({ error: "Keep the name under 60 characters" });

    const clash = await db
      .prepare("SELECT name, active FROM expense_categories WHERE lower(name) = lower(?)")
      .get(name);
    if (clash) {
      // A retired one coming back is a restore, not a duplicate — and saying
      // so beats refusing with "already exists" for something not on the list.
      return res.status(400).json({
        error: clash.active
          ? `"${clash.name}" is already a category`
          : `"${clash.name}" exists but is retired — bring it back instead of adding it again`,
      });
    }

    await db
      .prepare("INSERT INTO expense_categories (name, created_by) VALUES (?, ?)")
      .run(name, req.user.employee_id || null);
    forgetCategories();
    await logRequestEvent(req, "create_expense_category", {
      entityType: "expense_category",
      details: { name },
    });
    res.status(201).json({ name });
  })
);

// Retire or restore. Retiring takes a category off the picker without touching
// the spend already filed under it — the charts still know the word.
router.put(
  "/categories/:id",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const row = await db.prepare("SELECT * FROM expense_categories WHERE id = ?").get(req.params.id);
    if (!row) return res.status(404).json({ error: "No such category" });
    if (row.is_system) return res.status(400).json({ error: `"${row.name}" is built in and cannot be changed` });
    const active = !!req.body?.active;

    await db.prepare("UPDATE expense_categories SET active = ? WHERE id = ?").run(active, row.id);
    forgetCategories();
    await logRequestEvent(req, active ? "restore_expense_category" : "retire_expense_category", {
      entityType: "expense_category",
      entityId: row.id,
      details: { name: row.name },
    });
    res.json({ ...row, active });
  })
);

// Only a category nothing has ever used can actually go. Deleting one that has
// spend behind it would leave those lines naming a word the list no longer
// knows, and the dashboard folds anything unknown into "Others" — so the
// delete would silently reclassify history. Retiring is the answer there, and
// the error says so rather than just refusing.
router.delete(
  "/categories/:id",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const row = await db.prepare("SELECT * FROM expense_categories WHERE id = ?").get(req.params.id);
    if (!row) return res.status(404).json({ error: "No such category" });
    if (row.is_system) return res.status(400).json({ error: `"${row.name}" is built in and cannot be removed` });

    const uses = (
      await db
        .prepare("SELECT COUNT(*) AS c FROM expense_items WHERE btrim(category) = ?")
        .get(row.name)
    ).c;
    if (Number(uses) > 0) {
      return res.status(400).json({
        error: `${uses} expense line${Number(uses) === 1 ? "" : "s"} already use "${row.name}". Retire it instead — deleting it would move that spend to Others on every chart.`,
      });
    }

    await db.prepare("DELETE FROM expense_categories WHERE id = ?").run(row.id);
    forgetCategories();
    await logRequestEvent(req, "delete_expense_category", {
      entityType: "expense_category",
      entityId: row.id,
      details: { name: row.name },
    });
    res.status(204).end();
  })
);

// What this employee has already claimed, so the form can say so as a line is
// typed rather than a fortnight later.
//
// The whole set is sent once when the form opens instead of a request per
// keystroke: an employee has a few dozen claimed lines, it is a date and an
// amount each, and a round trip per character would be slower and worse.
//
// Deliberately narrow — same employee, same date, same amount. The looser rule
// (anything dated before the last date already claimed) was measured against
// the live data first and would have fired on 15.4% of all lines, roughly one
// in six, which is a warning people learn to click past within a week. This
// one fires on 0.3%, and it is still the exact shape of the mistake it exists
// for: a new report picked up from a date already covered by the last one.
//
// Rejected reports are excluded: nothing on one was paid, so re-entering those
// lines is the correct thing to do, not a duplicate.
router.get(
  "/claimed-lines",
  requireAuth,
  asyncHandler(async (req, res) => {
    const asked = Number(req.query.employee_id);
    const employeeId = Number.isInteger(asked) && asked > 0 ? asked : req.user.employee_id;
    if (!employeeId) return res.json([]);
    // An employee may only look at their own; HR and admin file on behalf of
    // others and need theirs.
    if (employeeId !== req.user.employee_id && !["admin", "hr"].includes(req.user.role)) {
      return res.status(403).json({ error: "Insufficient permissions" });
    }

    const rows = await db
      .prepare(
        `SELECT i.expense_date, i.amount, i.description, i.category,
                r.id AS report_id, r.title, r.status
         FROM expense_items i
         JOIN expense_reports r ON r.id = i.report_id
         WHERE r.employee_id = ? AND r.status IN ('submitted','approved','reimbursed')
         ORDER BY i.expense_date DESC`
      )
      .all(employeeId);
    res.json(rows.map((r) => ({ ...r, amount: Number(r.amount) })));
  })
);

// Lines that look like the same receipt claimed twice, for somebody to judge.
//
// HR and admin only: it names other people's claims side by side, which is not
// something an employee should be able to browse. Declared before "/:id" for
// the same reason "options" is.
router.get(
  "/duplicates",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    res.json(await findDuplicates());
  })
);

// The verdict on one cluster. "cleared" means a human looked and these are
// genuinely separate purchases; "confirmed" means they are not, and the
// reports themselves are then rejected in the ordinary way — this records the
// finding, it does not reject anything on its own.
router.put(
  "/duplicates/:key/review",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const verdict = String(req.body?.verdict || "");
    if (!["cleared", "confirmed"].includes(verdict)) {
      return res.status(400).json({ error: "verdict must be cleared or confirmed" });
    }
    const note = String(req.body?.note || "").trim() || null;
    const key = String(req.params.key || "").slice(0, 400);
    if (!key) return res.status(400).json({ error: "Which cluster?" });

    await db
      .prepare(
        `INSERT INTO expense_duplicate_reviews (cluster_key, verdict, note, decided_by)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (cluster_key) DO UPDATE SET verdict = excluded.verdict, note = excluded.note,
           decided_by = excluded.decided_by,
           decided_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')`
      )
      .run(key, verdict, note, req.user.employee_id || null);

    await logRequestEvent(req, "review_duplicate_expenses", {
      entityType: "expense_duplicate",
      details: { cluster_key: key, verdict, note },
    });
    res.json(await findDuplicates());
  })
);

// Put the question to the employee.
//
// A duplicate check produces a suspicion, and the person who can settle it in
// one sentence is the one who filed the claim. Asking them first is both
// quicker than an investigation and fairer than one — at this point nothing is
// proven, and the commonest answer is a good one.
//
// Sends synchronously and reports what happened: somebody pressed a button and
// is waiting to know whether the mail went. Recorded against the cluster so
// the page can show it is waiting on a reply rather than on nobody.
router.post(
  "/duplicates/:key/ask",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const key = String(req.params.key || "").slice(0, 400);
    const { clusters } = await findDuplicates();
    const cluster = clusters.find((c) => c.key === key);
    if (!cluster) return res.status(404).json({ error: "That duplicate is no longer listed" });

    // One email per person, carrying only their own lines — a cluster spanning
    // two employees must not show either of them the other's claim.
    const byEmployee = new Map();
    for (const item of cluster.items) {
      const list = byEmployee.get(item.employee_id) || [];
      list.push(item);
      byEmployee.set(item.employee_id, list);
    }

    const asker = await actorName(req);
    const branding = await db.prepare("SELECT company_email FROM branding_settings WHERE id = 1").get();
    const sent = [];
    const failed = [];
    for (const [employeeId, items] of byEmployee) {
      const employee = await db
        .prepare("SELECT id, first_name, last_name, email FROM employees WHERE id = ?")
        .get(employeeId);
      try {
        sent.push(
          await askAboutDuplicateExpenses({
            employee,
            items,
            asker,
            // Back to whoever asked, not to the company's public address: the
            // reply is an answer to their question, and sales@ is where
            // customers write.
            replyTo: req.user.email || branding?.company_email || undefined,
          })
        );
      } catch (err) {
        failed.push(`${employee ? `${employee.first_name} ${employee.last_name}` : `#${employeeId}`}: ${err.message}`);
      }
    }

    if (sent.length) {
      await db
        .prepare(
          `INSERT INTO expense_duplicate_reviews (cluster_key, asked_at, asked_by, asked_to)
           VALUES (?, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'), ?, ?)
           ON CONFLICT (cluster_key) DO UPDATE SET
             asked_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
             asked_by = excluded.asked_by, asked_to = excluded.asked_to`
        )
        .run(key, req.user.employee_id || null, sent.join(", "));
      await logRequestEvent(req, "ask_duplicate_expenses", {
        entityType: "expense_duplicate",
        details: { cluster_key: key, asked: sent },
      });
    }

    // A partial failure is reported rather than hidden: "asked" on the page has
    // to mean the mail actually left.
    if (failed.length && !sent.length) return res.status(400).json({ error: failed.join("; ") });
    res.json({ ...(await findDuplicates()), sent, failed });
  })
);

// Undo a verdict — a decision made in haste, or new information.
router.delete(
  "/duplicates/:key/review",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    await db.prepare("DELETE FROM expense_duplicate_reviews WHERE cluster_key = ?").run(String(req.params.key || ""));
    res.json(await findDuplicates());
  })
);

router.get(
  "/:id",
  requireAuth,
  asyncHandler(async (req, res, next) => {
    const report = await db.prepare("SELECT * FROM expense_reports WHERE id = ?").get(req.params.id);
    if (!report) return res.status(404).json({ error: "Expense report not found" });
    req.expenseReport = report;
    next();
  }),
  requireSelfOrRole((req) => req.expenseReport.employee_id, "admin", "hr"),
  asyncHandler(async (req, res) => {
    const employee = await db
      .prepare("SELECT first_name, last_name, email FROM employees WHERE id = ?")
      .get(req.expenseReport.employee_id);
    const items = await db
      .prepare(`SELECT ${ITEM_COLUMNS} FROM expense_items WHERE report_id = ? ORDER BY expense_date, id`)
      .all(req.params.id);
    const project = req.expenseReport.project_id
      ? await db.prepare("SELECT code, name FROM projects WHERE id = ?").get(req.expenseReport.project_id)
      : null;
    res.json({ ...(await withTotals(req.expenseReport)), employee, items, project_code: project?.code || null, project_name: project?.name || null });
  })
);

// One receipt's actual bytes, fetched only when someone opens it. Guarded the
// same way as the report it belongs to: the owner, or HR/admin.
router.get(
  "/:id/items/:itemId/receipt",
  requireAuth,
  asyncHandler(async (req, res, next) => {
    const report = await db.prepare("SELECT * FROM expense_reports WHERE id = ?").get(req.params.id);
    if (!report) return res.status(404).json({ error: "Expense report not found" });
    req.expenseReport = report;
    next();
  }),
  requireSelfOrRole((req) => req.expenseReport.employee_id, "admin", "hr"),
  asyncHandler(async (req, res) => {
    // Matched on the report too, so an id from another report cannot be read
    // through a report the caller happens to have access to.
    const item = await db
      .prepare("SELECT receipt_name, receipt_type, receipt_data FROM expense_items WHERE id = ? AND report_id = ?")
      .get(req.params.itemId, req.params.id);
    if (!item || !item.receipt_data) return res.status(404).json({ error: "No receipt attached to that item" });
    res.json({ receipt_name: item.receipt_name, receipt_type: item.receipt_type, receipt_data: item.receipt_data });
  })
);

router.post(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const employee_id = req.user.role === "employee" ? req.user.employee_id : body.employee_id || req.user.employee_id;
    const { expense_type, cash_advance_amount, cost_center, notes, cash_advance_id, project_id } = body;
    if (!employee_id) return res.status(400).json({ error: "employee is required" });
    // Type, cost centre and category are all mandatory now. Every breakdown on
    // the dashboard groups by one of them, and a blank turns into an
    // "Unspecified" slice that means nothing and cannot be acted on — the
    // report has to say which pot the money came out of.
    if (!expense_type) {
      return res.status(400).json({ error: "Expenses type is required" });
    }
    if (!EXPENSE_TYPES.includes(expense_type)) {
      return res.status(400).json({ error: `expense_type must be one of: ${EXPENSE_TYPES.join(", ")}` });
    }
    const cc = await resolveCostCenter(body.cost_center, { required: true });
    if (cc.error) return res.status(400).json({ error: cc.error });
    body.cost_center = cc.name;

    // Lines can arrive with the report, so one dialog creates both. They stay
    // optional: the backend ships before the frontend, and for those few
    // minutes the old page is still posting a header on its own.
    const rawItems = Array.isArray(body.items) ? body.items : [];
    const lines = [];
    for (const [i, raw] of rawItems.entries()) {
      const where = `Line ${i + 1}`;
      const categoryChoice = resolveChoice({
        choice: raw?.category,
        other: raw?.category_other,
        allowed: await activeCategories(),
        label: `${where} category`,
      });
      if (categoryChoice.error) return res.status(400).json({ error: categoryChoice.error });

      const expense_date = String(raw?.expense_date || "").trim();
      const dateProblem = expenseDateProblem(expense_date);
      if (dateProblem) return res.status(400).json({ error: `${where}: ${dateProblem}` });
      const amount = Number(raw?.amount);
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ error: `${where}: amount must be more than zero` });
      }
      let receipt;
      try {
        receipt = parseReceipt(raw || {});
      } catch (err) {
        return res.status(400).json({ error: `${where}: ${err.message}` });
      }
      const supplier = resolveSupplier(raw, where);
      if (supplier.error) return res.status(400).json({ error: supplier.error });
      lines.push({
        expense_date,
        category: categoryChoice.value,
        description: String(raw?.description || "").trim() || null,
        amount,
        receipt_ref: String(raw?.receipt_ref || "").trim() || null,
        receipt,
        ...supplier,
      });
    }

    // Title comes from the lines when there are lines. The old title field is
    // still honoured when a caller sends one and no lines, which is what the
    // previous page does — and what every report already in the database was
    // created with.
    let title = null;
    if (lines.length > 0) {
      const byCategory = new Map();
      for (const l of lines) byCategory.set(l.category, (byCategory.get(l.category) || 0) + l.amount);
      const ordered = [...byCategory.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c);
      title = deriveTitle(ordered);
    } else {
      const titleChoice = resolveChoice({
        choice: body.title,
        other: body.title_other,
        allowed: await activeTitles(),
        label: "Title / purpose",
      });
      if (titleChoice.error) return res.status(400).json({ error: titleChoice.error });
      title = titleChoice.value;
    }

    // Two kinds of claim, and the difference is whether money was handed over
    // first.
    //
    // A liquidation accounts for a released advance: the money lives on the
    // advance and nowhere else, so the report never carries an amount of its
    // own — recording it in both places would double-count it everywhere the
    // two are summed.
    //
    // A reimbursement is out of pocket. There is no advance to name and
    // requiring one would mean nobody could claim back a PHP 200 taxi without
    // asking for cash first, which is not how anybody works.
    let advance = null;
    if (cash_advance_id) {
      advance = await db.prepare("SELECT * FROM cash_advances WHERE id = ?").get(cash_advance_id);
      if (!advance) return res.status(400).json({ error: "That cash advance does not exist" });
      if (advance.employee_id !== Number(employee_id)) {
        return res.status(400).json({ error: "That advance was released to somebody else" });
      }
      if (advance.status !== "open") {
        return res.status(400).json({ error: `That advance is ${advance.status} and cannot take liquidation` });
      }
    }
    const advanceId = advance ? advance.id : null;

    // Checked before anything is written, so a refusal leaves nothing behind.
    if (advance && lines.length > 0) {
      const total = money(lines.reduce((n, l) => n + (Number(l.amount) || 0), 0));
      const left = await advanceRoom(advance.id);
      if (total > left) {
        const others = await otherAdvancesWithRoom(employee_id, advance.id);
        if (others.length > 0) {
          return res.status(400).json({
            error: splitMessage(advance.reference, left, total, others),
            advance: { reference: advance.reference, remaining: left },
            others,
          });
        }
      }
    }

    // One transaction: a report that exists with none of its lines is the
    // phantom draft the merged dialog is meant to stop creating.
    let reportId;
    await db.transaction(async () => {
      const info = await db
        .prepare(
          `INSERT INTO expense_reports (employee_id, title, expense_type, cash_advance_amount, cost_center, notes, status, cash_advance_id, project_id)
       VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?)`
        )
        .run(
          employee_id,
          title,
          expense_type || null,
          0,
          // body.cost_center, not the destructured copy: the check above rewrites
          // it to the spelling the admin defined, and the copy was taken before
          // that. Independent of the advance on purpose — one advance can fund
          // several projects, so inheriting its cost centre would file work
          // against the wrong one more often than the right one.
          body.cost_center || null,
          notes || null,
          advanceId,
          // Optional, and left null rather than guessed. Overheads genuinely
          // belong to no project, and inventing a link would put made-up cost
          // into a project P&L that is meant to be the trustworthy one. An
          // advance that named its project (SOP is always for a job) is not a
          // guess, so the report starts on that project.
          project_id || (advance && advance.project_id) || null
        );
      reportId = info.lastInsertRowid;

      for (const l of lines) {
        await db
          .prepare(
            `INSERT INTO expense_items (report_id, expense_date, category, description, amount, receipt_ref, receipt_name, receipt_type, receipt_data, receipt_hash, supplier_name, supplier_address, supplier_tin)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            reportId, l.expense_date, l.category, l.description, l.amount, l.receipt_ref,
            l.receipt.name, l.receipt.type, l.receipt.data, l.receipt.hash,
            l.supplier_name, l.supplier_address, l.supplier_tin
          );
      }
    })();

    await logRequestEvent(req, "create_expense_report", {
      entityType: "expense_report",
      entityId: reportId,
      details: { title, expense_type, cost_center: body.cost_center, lines: lines.length },
    });

    res
      .status(201)
      .json(await withTotals(await db.prepare("SELECT * FROM expense_reports WHERE id = ?").get(reportId)));
  })
);

// SOP is spent for a job, so it is charged to one. A report with an SOP line
// cannot go forward without its project: unlinked, the SOP lowers no project's
// margin, and the job — and the sales commission worked out from it — looks
// more profitable than it was.
async function sopNeedsProject(report) {
  if (report.project_id) return null;
  const row = await db
    .prepare("SELECT COUNT(*)::int AS n FROM expense_items WHERE report_id = ? AND lower(btrim(COALESCE(category, ''))) = 'sop'")
    .get(report.id);
  if (!row || row.n === 0) return null;
  return `This report has ${row.n} SOP line${row.n === 1 ? "" : "s"}. Pick the project the SOP was for — SOP is charged to the job it was spent on.`;
}

async function loadEditableReport(req, res, next) {
  const report = await db.prepare("SELECT * FROM expense_reports WHERE id = ?").get(req.params.id);
  if (!report) return res.status(404).json({ error: "Expense report not found" });
  const isOwner = req.user.employee_id === report.employee_id;
  const isHr = ["admin", "hr"].includes(req.user.role);
  if (!isOwner && !isHr) return res.status(403).json({ error: "Insufficient permissions" });
  if (report.status !== "draft" && !isHr) {
    return res.status(400).json({ error: "Only draft reports can be edited" });
  }
  if (report.status !== "draft") {
    // HR correcting a filed report: not once its reimbursement is out, and a
    // reimbursement still on its route is re-filed at the corrected amount.
    const held = await issuedOnRecord({ expenseReportId: report.id });
    if (held) return res.status(400).json({ error: held });
    res.on("finish", () => {
      if (res.statusCode < 400) syncRecord({ expenseReportId: report.id }, req.user.id, `Expense report "${report.title}" was edited`).catch(() => {});
    });
  }
  req.expenseReport = report;
  next();
}

router.put(
  "/:id",
  requireAuth,
  asyncHandler(loadEditableReport),
  asyncHandler(async (req, res) => {
    const { title, expense_type, cash_advance_amount, cost_center, notes, project_id } = req.body || {};
    // Held to the same rule as creating one, or a report could be filed
    // correctly and then edited back to blank.
    if (expense_type !== undefined) {
      if (!expense_type) return res.status(400).json({ error: "Expenses type is required" });
      if (!EXPENSE_TYPES.includes(expense_type)) {
        return res.status(400).json({ error: `expense_type must be one of: ${EXPENSE_TYPES.join(", ")}` });
      }
    }
    let costCenterName = cost_center;
    if (cost_center !== undefined) {
      const cc = await resolveCostCenter(cost_center, { required: true });
      if (cc.error) return res.status(400).json({ error: cc.error });
      costCenterName = cc.name;
    }
    const report = req.expenseReport;
    await db
      .prepare(
        "UPDATE expense_reports SET title = ?, expense_type = ?, cash_advance_amount = ?, cost_center = ?, notes = ?, project_id = ? WHERE id = ?"
      )
      .run(
        title ?? report.title,
        expense_type !== undefined ? expense_type || null : report.expense_type,
        cash_advance_amount ?? report.cash_advance_amount,
        cost_center !== undefined ? costCenterName : report.cost_center,
        notes !== undefined ? notes : report.notes,
        project_id !== undefined ? project_id || null : report.project_id,
        report.id
      );
    res.json(await withTotals(await db.prepare("SELECT * FROM expense_reports WHERE id = ?").get(report.id)));
  })
);

// Link a filed report to the cash advance it was spent from, change which
// advance it draws on, or unlink it. A report can only name its advance when
// it is created, so one filed with "None" while its owner held an open advance
// had no way back: the spending counted as a reimbursement and the advance sat
// open with nothing against it. That is an administrator's correction, so it
// is refused to everyone else and written to the audit log with both sides.
//
// Only open advances take part, on either end. A settled advance's balance
// was signed off by somebody; moving a report onto or off it would quietly
// rewrite a closed account.
router.put(
  "/:id/cash-advance",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const report = await db.prepare("SELECT * FROM expense_reports WHERE id = ?").get(req.params.id);
    if (!report) return res.status(404).json({ error: "Expense report not found" });
    if (report.status === "rejected") {
      return res.status(400).json({ error: "A rejected report does not count against any advance. Reopen it first." });
    }

    const raw = (req.body || {}).cash_advance_id;
    const nextId = raw === null || raw === "" || raw === undefined ? null : Number(raw);
    if (nextId !== null && !Number.isInteger(nextId)) return res.status(400).json({ error: "cash_advance_id must be an advance id or null" });
    if ((report.cash_advance_id ?? null) === nextId) {
      return res.json(await withTotals(report));
    }

    // Reimbursed through Payments already: moving it onto an advance would pay
    // the same spending twice.
    const held = await issuedOnRecord({ expenseReportId: report.id });
    if (held) return res.status(400).json({ error: held });

    let from = null;
    if (report.cash_advance_id) {
      from = await db.prepare("SELECT id, reference, status FROM cash_advances WHERE id = ?").get(report.cash_advance_id);
      if (from && from.status !== "open") {
        return res.status(400).json({
          error: `This report is part of ${from.reference}, which is ${from.status}. A closed advance's balance cannot be changed.`,
        });
      }
    }
    let to = null;
    if (nextId !== null) {
      to = await db.prepare("SELECT id, reference, status, employee_id FROM cash_advances WHERE id = ?").get(nextId);
      if (!to) return res.status(400).json({ error: "That cash advance does not exist" });
      if (to.employee_id !== report.employee_id) {
        return res.status(400).json({ error: "That advance was released to somebody else" });
      }
      if (to.status !== "open") {
        return res.status(400).json({ error: `${to.reference} is ${to.status} and cannot take liquidation` });
      }
    }

    await db.prepare("UPDATE expense_reports SET cash_advance_id = ? WHERE id = ?").run(nextId, report.id);
    logRequestEvent(req, "link_cash_advance", {
      entityType: "expense_report",
      entityId: report.id,
      details: { from: from?.reference ?? null, to: to?.reference ?? null },
    });
    // Settled through an advance now, it no longer needs a reimbursement (or,
    // taken off one, it needs one): the request follows.
    await syncRecord({ expenseReportId: report.id }, req.user.id, `Expense report "${report.title}" was relinked`);
    if (report.status === "approved" && nextId === null) await fromExpenseReport(report.id, req.user.id);
    res.json(await withTotals(await db.prepare("SELECT * FROM expense_reports WHERE id = ?").get(report.id)));
  })
);

// Deleting destroys the trail, so a whole report can only be removed by an
// administrator. Staff still edit and remove lines on their own drafts —
// that is composing a claim, not erasing one that was filed.
router.delete(
  "/:id",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const report = await db.prepare("SELECT * FROM expense_reports WHERE id = ?").get(req.params.id);
    if (!report) return res.status(404).json({ error: "Expense report not found" });
    const held = await issuedOnRecord({ expenseReportId: report.id });
    if (held) return res.status(400).json({ error: held });
    await db
      .prepare("UPDATE payment_requests SET status = 'cancelled', cancelled_by = ?, cancelled_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'), cancel_reason = ? WHERE expense_report_id = ? AND status IN ('pending','approved','rejected')")
      .run(req.user.id, `Expense report "${report.title}" was deleted`, report.id);
    await db.prepare("DELETE FROM expense_reports WHERE id = ?").run(report.id);
    res.status(204).end();
  })
);

router.post(
  "/:id/items",
  requireAuth,
  asyncHandler(loadEditableReport),
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const { expense_date, description, amount, receipt_ref, supplier_name, supplier_address, supplier_tin } = body;
    const categoryChoice = resolveChoice({
      choice: body.category,
      other: body.category_other,
      allowed: await activeCategories(),
      label: "Category",
    });
    if (categoryChoice.error) return res.status(400).json({ error: categoryChoice.error });
    const category = categoryChoice.value;
    if (!expense_date || amount === undefined) {
      return res.status(400).json({ error: "expense_date and amount are required" });
    }
    const dateProblem = expenseDateProblem(expense_date);
    if (dateProblem) return res.status(400).json({ error: `Date: ${dateProblem}` });
    // What the report would come to with this line on it.
    const current = await db
      .prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM expense_items WHERE report_id = ?")
      .get(req.expenseReport.id);
    const refusal = await splitRefusal(req.expenseReport, Number(current.total) + Number(amount));
    if (refusal) return res.status(400).json({ error: refusal });

    const receipt = parseReceipt(body);
    const info = await db
      .prepare(
        `INSERT INTO expense_items (report_id, expense_date, category, description, amount, receipt_ref, receipt_name, receipt_type, receipt_data, receipt_hash, supplier_name, supplier_address, supplier_tin)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        req.expenseReport.id,
        expense_date,
        category || null,
        description || null,
        amount,
        receipt_ref || null,
        receipt.name,
        receipt.type,
        receipt.data,
        receipt.hash,
        supplier_name?.trim() || null,
        supplier_address?.trim() || null,
        supplier_tin?.trim() || null
      );
    // Without ITEM_COLUMNS this echoes the receipt straight back to the client
    // that just uploaded it, doubling the cost of every attachment for bytes
    // the caller already holds.
    await refreshDerivedTitle(req.expenseReport.id);
    res
      .status(201)
      .json(await db.prepare(`SELECT ${ITEM_COLUMNS} FROM expense_items WHERE id = ?`).get(info.lastInsertRowid));
  })
);

router.delete(
  "/items/:itemId",
  requireAuth,
  asyncHandler(async (req, res) => {
    const item = await db.prepare("SELECT * FROM expense_items WHERE id = ?").get(req.params.itemId);
    if (!item) return res.status(404).json({ error: "Expense item not found" });
    const report = await db.prepare("SELECT * FROM expense_reports WHERE id = ?").get(item.report_id);
    const isOwner = req.user.employee_id === report.employee_id;
    const isHr = ["admin", "hr"].includes(req.user.role);
    if (!isOwner && !isHr) return res.status(403).json({ error: "Insufficient permissions" });
    if (report.status !== "draft" && !isHr) {
      return res.status(400).json({ error: "Only draft reports can be edited" });
    }
    if (report.status !== "draft") {
      // HR correcting a filed report: not once its reimbursement is out, and a
      // reimbursement still on its route is re-filed at the corrected amount.
      const held = await issuedOnRecord({ expenseReportId: report.id });
      if (held) return res.status(400).json({ error: held });
      res.on("finish", () => {
        if (res.statusCode < 400) syncRecord({ expenseReportId: report.id }, req.user.id, `Expense report "${report.title}" was edited`).catch(() => {});
      });
    }
    await db.prepare("DELETE FROM expense_items WHERE id = ?").run(req.params.itemId);
    await refreshDerivedTitle(item.report_id);
    res.status(204).end();
  })
);

// Edit one line. Removing and retyping was the only way to correct a figure or
// a category, which on a rejected report meant re-entering the receipt too —
// the exact thing that had been queried.
//
// Guarded like the delete above: the owner while the report is a draft, or HR
// at any time.
router.put(
  "/items/:itemId",
  requireAuth,
  asyncHandler(async (req, res) => {
    const item = await db.prepare("SELECT * FROM expense_items WHERE id = ?").get(req.params.itemId);
    if (!item) return res.status(404).json({ error: "Expense item not found" });
    const report = await db.prepare("SELECT * FROM expense_reports WHERE id = ?").get(item.report_id);
    const isOwner = req.user.employee_id === report.employee_id;
    const isHr = ["admin", "hr"].includes(req.user.role);
    if (!isOwner && !isHr) return res.status(403).json({ error: "Insufficient permissions" });
    if (report.status !== "draft" && !isHr) {
      return res.status(400).json({ error: "Only draft reports can be edited" });
    }
    if (report.status !== "draft") {
      // HR correcting a filed report: not once its reimbursement is out, and a
      // reimbursement still on its route is re-filed at the corrected amount.
      const held = await issuedOnRecord({ expenseReportId: report.id });
      if (held) return res.status(400).json({ error: held });
      res.on("finish", () => {
        if (res.statusCode < 400) syncRecord({ expenseReportId: report.id }, req.user.id, `Expense report "${report.title}" was edited`).catch(() => {});
      });
    }

    const body = req.body || {};
    const categoryChoice = resolveChoice({
      choice: body.category,
      other: body.category_other,
      allowed: await activeCategories(),
      label: "Category",
    });
    if (categoryChoice.error) return res.status(400).json({ error: categoryChoice.error });

    const expense_date = String(body.expense_date || "").trim();
    const dateProblem = expenseDateProblem(expense_date);
    if (dateProblem) return res.status(400).json({ error: `Date: ${dateProblem}` });
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: "Amount must be more than zero" });
    }

    const text = (v) => {
      const t = typeof v === "string" ? v.trim() : v == null ? "" : String(v).trim();
      return t === "" ? null : t;
    };

    // This route loads the report itself rather than going through
    // loadEditableReport, so the local copy is what the guard is given.
    const currentTotal = await db
      .prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM expense_items WHERE report_id = ?")
      .get(report.id);
    const refusal = await splitRefusal(report, Number(currentTotal.total) - Number(item.amount) + amount);
    if (refusal) return res.status(400).json({ error: refusal });

    // A new file replaces the old one; sending nothing keeps whatever is
    // already attached. Replacing a receipt is the common reason for editing a
    // rejected line, so losing it silently would defeat the point.
    const photo = parseReceipt(body);
    const keepReceipt = !body.receipt_data;

    await db
      .prepare(
        `UPDATE expense_items SET expense_date = ?, category = ?, description = ?, amount = ?,
                receipt_ref = ?, supplier_name = ?, supplier_address = ?, supplier_tin = ?,
                receipt_name = CASE WHEN ?::boolean THEN receipt_name ELSE ? END,
                receipt_type = CASE WHEN ?::boolean THEN receipt_type ELSE ? END,
                receipt_data = CASE WHEN ?::boolean THEN receipt_data ELSE ? END,
                receipt_hash = CASE WHEN ?::boolean THEN receipt_hash ELSE ? END,
                -- A replaced receipt has not been backed up yet.
                receipt_backed_up_at = CASE WHEN ?::boolean THEN receipt_backed_up_at ELSE NULL END
         WHERE id = ?`
      )
      .run(
        expense_date,
        categoryChoice.value,
        text(body.description),
        amount,
        text(body.receipt_ref),
        text(body.supplier_name),
        text(body.supplier_address),
        text(body.supplier_tin),
        keepReceipt, photo.name,
        keepReceipt, photo.type,
        keepReceipt, photo.data,
        keepReceipt, photo.hash,
        keepReceipt,
        req.params.itemId
      );

    await logRequestEvent(req, "edit_expense_item", {
      entityType: "expense_item",
      entityId: Number(req.params.itemId),
      details: {
        report_id: item.report_id,
        was: { category: item.category, amount: item.amount, expense_date: item.expense_date },
        now: { category: categoryChoice.value, amount, expense_date },
        receipt_replaced: !keepReceipt,
      },
    });

    await refreshDerivedTitle(item.report_id);
    res.json(await db.prepare(`SELECT ${ITEM_COLUMNS} FROM expense_items WHERE id = ?`).get(req.params.itemId));
  })
);

router.put(
  "/:id/submit",
  requireAuth,
  asyncHandler(async (req, res) => {
    const report = await db.prepare("SELECT * FROM expense_reports WHERE id = ?").get(req.params.id);
    if (!report) return res.status(404).json({ error: "Expense report not found" });
    const isOwner = req.user.employee_id === report.employee_id;
    const isHr = ["admin", "hr"].includes(req.user.role);
    if (!isOwner && !isHr) return res.status(403).json({ error: "Insufficient permissions" });
    if (report.status !== "draft") return res.status(400).json({ error: "Only draft reports can be submitted" });

    const itemCount = (await db.prepare("SELECT COUNT(*) AS c FROM expense_items WHERE report_id = ?").get(report.id)).c;
    if (itemCount === 0) return res.status(400).json({ error: "Add at least one expense item before submitting" });
    const sop = await sopNeedsProject(report);
    if (sop) return res.status(400).json({ error: sop, needs_project: true });

    await db
      .prepare("UPDATE expense_reports SET status = 'submitted', submitted_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') WHERE id = ?")
      .run(report.id);
    notifyExpenseSubmitted({ employee_id: report.employee_id, title: report.title });
    res.json(await withTotals(await db.prepare("SELECT * FROM expense_reports WHERE id = ?").get(report.id)));
  })
);

// Send a rejected report back to draft so it can be corrected and submitted
// again. Without this a rejection was terminal: the report froze, and the only
// way to claim the money was to type the whole thing in a second time.
//
// review_note is deliberately kept. Whoever is fixing the report needs to see
// why it came back while they are editing it, and the next decision overwrites
// the note anyway.
router.put(
  "/:id/reopen",
  requireAuth,
  asyncHandler(async (req, res) => {
    const report = await db.prepare("SELECT * FROM expense_reports WHERE id = ?").get(req.params.id);
    if (!report) return res.status(404).json({ error: "Expense report not found" });
    const isOwner = req.user.employee_id === report.employee_id;
    const isHr = ["admin", "hr"].includes(req.user.role);
    if (!isOwner && !isHr) return res.status(403).json({ error: "Insufficient permissions" });
    // Only a rejection reopens. Pulling an approved or reimbursed report back
    // into draft would let settled money be edited after the fact.
    if (report.status !== "rejected") {
      return res.status(400).json({ error: `Only a rejected report can be reopened — this one is ${report.status}` });
    }

    await db
      .prepare("UPDATE expense_reports SET status = 'draft', submitted_at = NULL WHERE id = ?")
      .run(report.id);
    await logRequestEvent(req, "reopen_expense_report", {
      entityType: "expense_report",
      entityId: report.id,
      details: { title: report.title, employee_id: report.employee_id, was: report.review_note || null },
    });
    res.json(await withTotals(await db.prepare("SELECT * FROM expense_reports WHERE id = ?").get(report.id)));
  })
);

router.put(
  "/:id/status",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const { status, review_note } = req.body || {};
    if (!["approved", "rejected", "reimbursed"].includes(status)) {
      return res.status(400).json({ error: "status must be approved, rejected or reimbursed" });
    }
    const report = await db.prepare("SELECT * FROM expense_reports WHERE id = ?").get(req.params.id);
    if (!report) return res.status(404).json({ error: "Expense report not found" });
    if (status === "reimbursed" && report.status !== "approved") {
      return res.status(400).json({ error: "Only approved reports can be marked reimbursed" });
    }
    // Paid through Payments: the report turns reimbursed when Finance
    // releases the money, not by hand.
    if (status === "reimbursed") {
      const live = await liveRequestForReport(report.id);
      if (live) {
        return res.status(400).json({
          error: `Finance is paying this through payment request ${live.reference} (${live.status}); it is marked reimbursed when the payment is released`,
        });
      }
    }
    if ((status === "approved" || status === "rejected") && report.status !== "submitted") {
      return res.status(400).json({ error: "Only submitted reports can be approved or rejected" });
    }
    // Nobody decides their own claim, or marks their own money as paid.
    if (report.employee_id && report.employee_id === req.user.employee_id) {
      return res.status(403).json({ error: "This is your own expense report — another HR person or an Admin has to decide it" });
    }
    if (status === "approved") {
      const sop = await sopNeedsProject(report);
      if (sop) return res.status(400).json({ error: sop, needs_project: true });
    }
    await db
      .prepare("UPDATE expense_reports SET status = ?, reviewed_by = ?, review_note = ? WHERE id = ?")
      .run(status, req.user.employee_id || null, review_note || null, req.params.id);
    if (status === "approved") await fromExpenseReport(report.id, req.user.id);
    notifyExpenseStatusChanged({ employee_id: report.employee_id, title: report.title, status });
    res.json(await withTotals(await db.prepare("SELECT * FROM expense_reports WHERE id = ?").get(req.params.id)));
  })
);

// Charge a filed report to a project, or move it to another one, at any stage.
// Only the project changes — no amount, no line — so it is allowed even after
// the money is out: SOP filed before every SOP had to name its job is linked
// here, and the project's margin (and the commission on it) corrects itself.
router.put(
  "/:id/project",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const report = await db.prepare("SELECT * FROM expense_reports WHERE id = ?").get(req.params.id);
    if (!report) return res.status(404).json({ error: "Expense report not found" });
    const raw = (req.body || {}).project_id;
    const projectId = raw === null || raw === "" || raw === undefined ? null : Number(raw);
    let project = null;
    if (projectId !== null) {
      project = await db.prepare("SELECT id, code, name FROM projects WHERE id = ?").get(projectId);
      if (!project) return res.status(400).json({ error: "That project does not exist" });
    } else {
      const sop = await sopNeedsProject({ ...report, project_id: null });
      if (sop && report.status !== "draft") return res.status(400).json({ error: "This report has SOP, so it has to stay on a project" });
    }
    if ((report.project_id || null) === projectId) return res.json(await withTotals(report));
    await db.prepare("UPDATE expense_reports SET project_id = ? WHERE id = ?").run(projectId, report.id);
    await logRequestEvent(req, "expense_report_project", {
      entityType: "expense_report",
      entityId: report.id,
      details: { title: report.title, status: report.status, was: report.project_id || null, now: projectId, project: project ? `${project.code} — ${project.name}` : null },
    });
    res.json(await withTotals(await db.prepare("SELECT * FROM expense_reports WHERE id = ?").get(report.id)));
  })
);

module.exports = router;
