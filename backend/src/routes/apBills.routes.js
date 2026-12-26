const express = require("express");
const db = require("../db");
const { requireAuth } = require("../middleware/auth");
const asyncHandler = require("../middleware/asyncHandler");
const { logRequestEvent } = require("../services/auditLog");
const P = require("../services/payments");
const AP = require("../services/apBills");
const E = require("../services/ewt");
const { budgetCheck } = require("../services/costCenterSpend");

// Accounts payable (supplier bills), withholding tax and the budget hint.
// Mounted on /api/payments ahead of payments.routes.js, whose "/:id" would
// otherwise take "/bills" as a request id.
//
//   GET    /api/payments/bills                    bills ?status=open|paid|cancelled|all&supplier_id=&q=
//   GET    /api/payments/bills/aging              what is owed per supplier by age, due this week
//   POST   /api/payments/bills                    record a bill (Finance, Admin)
//   GET    /api/payments/bills/:id                one bill with its payment requests
//   PUT    /api/payments/bills/:id                change it (amount and supplier only while nothing is requested)
//   POST   /api/payments/bills/:id/cancel         cancel it (nothing requested against it)
//   GET    /api/payments/bills/:id/file           the bill's scan
//   GET    /api/payments/withholding              the quarter's tax withheld per payee ?year=&quarter=
//   GET    /api/payments/withholding/2307         one payee's 2307 for the quarter, as a PDF ?year=&quarter=&payee=
//   GET    /api/payments/withholding/codes        the tax codes (ATC) and rates
//   PUT    /api/payments/withholding/codes        change the list (Finance, Admin)
//   GET    /api/payments/budget-check             a cost centre's budget against an amount ?cost_center=&amount=&except=

const router = express.Router();
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const FILE_DATA_URL = /^data:(image\/(?:jpeg|png|webp)|application\/pdf);base64,([A-Za-z0-9+/=]+)$/;
const MAX_FILE_BYTES = 3 * 1024 * 1024;
const clean = (v, max = 300) => String(v ?? "").trim().replace(/\s+/g, " ").slice(0, max);
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

async function actor(req, res, { edit = false } = {}) {
  const ctx = await P.actorOf(req.user);
  if (edit ? !ctx.pays : !ctx.seesAll) {
    res.status(403).json({ error: edit ? "Only Finance or an Admin records supplier bills" : "Only Finance, Admin and HR see supplier bills" });
    return null;
  }
  return ctx;
}

function checkFile(f) {
  if (!f) return { file: null };
  const m = FILE_DATA_URL.exec(String(f.data || ""));
  if (!m) return { error: "The bill must be a photo (JPG, PNG, WebP) or a PDF" };
  if (Buffer.byteLength(m[2], "base64") > MAX_FILE_BYTES) return { error: "The bill's file is over 3 MB" };
  return { file: { name: clean(f.name, 120) || "bill", mime: m[1], data: f.data } };
}

// The bill's fields, checked. A new supplier name makes a supplier record.
async function checkBill(body, { existing = null } = {}) {
  let supplierId = body.supplier_id ? Number(body.supplier_id) : existing?.supplier_id || null;
  let supplierName = null;
  if (!supplierId) {
    supplierName = clean(body.supplier_name, 160);
    if (supplierName.length < 2) return { error: "Choose the supplier, or type a new supplier's name" };
    const found = await db.prepare("SELECT id FROM suppliers WHERE lower(btrim(name)) = lower(btrim(?))").get(supplierName);
    if (found) {
      supplierId = found.id;
      supplierName = null;
    }
  }
  let terms = 30;
  if (supplierId) {
    const sup = await db.prepare("SELECT id, name, status, payment_terms_days FROM suppliers WHERE id = ?").get(supplierId);
    if (!sup) return { error: "That supplier record was not found" };
    if (sup.payment_terms_days != null) terms = Number(sup.payment_terms_days);
  }
  const billNo = clean(body.bill_no ?? existing?.bill_no, 80);
  if (!billNo) return { error: "Type the bill or invoice number as printed on it" };
  const billDate = String(body.bill_date ?? existing?.bill_date ?? "").trim();
  if (!DATE.test(billDate)) return { error: "Choose the bill's date" };
  let dueDate = String(body.due_date ?? existing?.due_date ?? "").trim();
  if (!dueDate) dueDate = addDays(billDate, terms);
  if (!DATE.test(dueDate)) return { error: "The due date must be a date" };
  if (dueDate < billDate) return { error: "The due date cannot be before the bill's date" };
  const amount = P.money(String(body.amount ?? existing?.amount ?? "").replace(/,/g, ""));
  if (!(amount > 0) || amount > 999999999999) return { error: "Type the bill's total amount" };
  let poId = body.purchase_order_id === undefined ? existing?.purchase_order_id || null : body.purchase_order_id ? Number(body.purchase_order_id) : null;
  if (poId) {
    const po = await db.prepare("SELECT id FROM purchase_orders WHERE id = ?").get(poId);
    if (!po) return { error: "That purchase order was not found" };
  }
  // Never two live bills with the same number from the same supplier.
  if (supplierId) {
    const dup = await db
      .prepare("SELECT id FROM supplier_bills WHERE supplier_id = ? AND lower(btrim(bill_no)) = lower(btrim(?)) AND status <> 'cancelled' AND id <> ?")
      .get(supplierId, billNo, existing?.id || 0);
    if (dup) return { error: `Bill ${billNo} from this supplier is already recorded`, bill_id: dup.id };
  }
  const f = checkFile(body.file);
  if (f.error) return { error: f.error };
  return {
    supplierName,
    bill: {
      supplier_id: supplierId,
      bill_no: billNo,
      bill_date: billDate,
      due_date: dueDate,
      amount,
      description: body.description === undefined ? existing?.description || null : clean(body.description, 500) || null,
      purchase_order_id: poId,
      cost_center: body.cost_center === undefined ? existing?.cost_center || null : clean(body.cost_center, 120) || null,
    },
    file: f.file,
  };
}

router.get(
  "/bills",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await actor(req, res);
    if (!ctx) return;
    const status = ["open", "paid", "cancelled", "all"].includes(req.query.status) ? req.query.status : "open";
    const out = await AP.list({ status, supplierId: req.query.supplier_id || null, q: clean(req.query.q, 80) });
    res.json({ ...out, can_edit: ctx.pays });
  })
);

router.get(
  "/bills/aging",
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!(await actor(req, res))) return;
    res.json(await AP.aging());
  })
);

router.post(
  "/bills",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await actor(req, res, { edit: true });
    if (!ctx) return;
    const c = await checkBill(req.body || {});
    if (c.error) return res.status(c.bill_id ? 409 : 400).json({ error: c.error, bill_id: c.bill_id });
    const made = await db.transaction(async () => {
      if (!c.bill.supplier_id) {
        const s = await db.prepare("INSERT INTO suppliers (name, created_by, notes) VALUES (?, ?, 'Created from a supplier bill')").run(c.supplierName, ctx.userId);
        c.bill.supplier_id = s.lastInsertRowid;
        await logRequestEvent(req, "supplier_create", { entityType: "suppliers", entityId: s.lastInsertRowid, details: { name: c.supplierName, from: "supplier bill" } });
      }
      const x = c.bill;
      const r = await db
        .prepare(
          `INSERT INTO supplier_bills (supplier_id, bill_no, bill_date, due_date, amount, description, purchase_order_id, cost_center, file_name, file_mime, file_data, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(x.supplier_id, x.bill_no, x.bill_date, x.due_date, x.amount, x.description, x.purchase_order_id, x.cost_center, c.file?.name || null, c.file?.mime || null, c.file?.data || null, ctx.userId);
      return r.lastInsertRowid;
    })();
    const bill = await AP.one(made);
    await logRequestEvent(req, "supplier_bill_create", {
      entityType: "supplier_bills",
      entityId: made,
      details: { supplier: bill.supplier_name, bill_no: bill.bill_no, amount: bill.amount, bill_date: bill.bill_date, due_date: bill.due_date, file: Boolean(c.file) },
    });
    res.status(201).json(bill);
  })
);

router.get(
  "/bills/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await actor(req, res);
    if (!ctx) return;
    const bill = await AP.one(req.params.id);
    if (!bill) return res.status(404).json({ error: "Supplier bill not found" });
    const requests = await db
      .prepare(
        `SELECT r.id, r.reference, r.amount, r.ewt_amount, (r.amount - r.ewt_amount) AS net_amount, r.status, r.submitted_at, r.paid_at,
                (SELECT d.voucher_no FROM disbursements d WHERE d.request_id = r.id AND d.status <> 'voided' ORDER BY d.id DESC LIMIT 1) AS voucher_no
           FROM payment_requests r WHERE r.supplier_bill_id = ? ORDER BY r.id`
      )
      .all(bill.id);
    res.json({
      ...bill,
      requests: requests.map((r) => ({ ...r, amount: Number(r.amount), ewt_amount: Number(r.ewt_amount), net_amount: Number(r.net_amount) })),
      can_edit: ctx.pays && bill.status === "open",
      can_change_amount: ctx.pays && bill.status === "open" && bill.live_requests === 0,
      can_cancel: ctx.pays && bill.status === "open" && bill.live_requests === 0,
      can_request: bill.status === "open" && bill.unrequested > 0.005,
    });
  })
);

router.put(
  "/bills/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await actor(req, res, { edit: true });
    if (!ctx) return;
    const existing = await db.prepare("SELECT * FROM supplier_bills WHERE id = ?").get(Number(req.params.id));
    if (!existing) return res.status(404).json({ error: "Supplier bill not found" });
    if (existing.status !== "open") return res.status(400).json({ error: "This bill was cancelled" });
    const before = await AP.one(existing.id);
    const body = req.body || {};
    // Once a payment is asked for, the supplier, number and date stay, and the
    // amount cannot drop below what is already requested or paid.
    if (before.live_requests > 0) {
      const changed = (k) => body[k] !== undefined && String(body[k]).trim() !== String(existing[k] ?? "").trim();
      if (["supplier_id", "bill_no", "bill_date"].some(changed)) {
        return res.status(400).json({ error: "A payment is already requested for this bill — its supplier, number and date can no longer change" });
      }
    }
    const c = await checkBill({ ...body, supplier_id: body.supplier_id || existing.supplier_id }, { existing });
    if (c.error) return res.status(c.bill_id ? 409 : 400).json({ error: c.error, bill_id: c.bill_id });
    const used = P.money(before.requested + before.paid);
    if (c.bill.amount < used - 0.001) return res.status(400).json({ error: `${await P.amountText(used)} is already requested or paid against this bill — the amount cannot be less` });
    const x = c.bill;
    await db
      .prepare(
        `UPDATE supplier_bills SET supplier_id = ?, bill_no = ?, bill_date = ?, due_date = ?, amount = ?, description = ?, purchase_order_id = ?, cost_center = ?,
           file_name = COALESCE(?, file_name), file_mime = COALESCE(?, file_mime), file_data = COALESCE(?, file_data), updated_by = ?, updated_at = ?
         WHERE id = ? AND status = 'open'`
      )
      .run(x.supplier_id, x.bill_no, x.bill_date, x.due_date, x.amount, x.description, x.purchase_order_id, x.cost_center, c.file?.name || null, c.file?.mime || null, c.file?.data || null, ctx.userId, P.nowUtc(), existing.id);
    const diff = {};
    for (const k of ["supplier_id", "bill_no", "bill_date", "due_date", "amount", "description", "purchase_order_id", "cost_center"]) {
      const a = existing[k] == null ? null : k === "amount" ? Number(existing[k]) : existing[k];
      if (String(a ?? "") !== String(x[k] ?? "")) diff[k] = { from: a, to: x[k] };
    }
    if (c.file) diff.file = { to: c.file.name };
    await logRequestEvent(req, "supplier_bill_edit", { entityType: "supplier_bills", entityId: existing.id, details: { bill_no: x.bill_no, changes: diff } });
    res.json(await AP.one(existing.id));
  })
);

router.post(
  "/bills/:id/cancel",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await actor(req, res, { edit: true });
    if (!ctx) return;
    const bill = await AP.one(req.params.id);
    if (!bill) return res.status(404).json({ error: "Supplier bill not found" });
    if (bill.status !== "open") return res.status(400).json({ error: "This bill is already cancelled" });
    if (bill.live_requests > 0) return res.status(400).json({ error: "A payment is requested or made for this bill — cancel that request first" });
    const reason = clean(req.body?.reason, 300);
    if (reason.length < 3) return res.status(400).json({ error: "Say why the bill is cancelled (entered twice, wrong supplier…)" });
    await db.prepare("UPDATE supplier_bills SET status = 'cancelled', cancelled_by = ?, cancelled_at = ?, cancel_reason = ? WHERE id = ? AND status = 'open'").run(ctx.userId, P.nowUtc(), reason, bill.id);
    await logRequestEvent(req, "supplier_bill_cancel", { entityType: "supplier_bills", entityId: bill.id, details: { supplier: bill.supplier_name, bill_no: bill.bill_no, amount: bill.amount, reason } });
    res.json(await AP.one(bill.id));
  })
);

router.get(
  "/bills/:id/file",
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!(await actor(req, res))) return;
    const b = await db.prepare("SELECT file_name, file_mime, file_data FROM supplier_bills WHERE id = ?").get(Number(req.params.id));
    if (!b?.file_data) return res.status(404).json({ error: "No file attached to this bill" });
    const buf = Buffer.from(String(b.file_data).split(",")[1] || "", "base64");
    res.setHeader("Content-Type", b.file_mime || "application/octet-stream");
    res.setHeader("Content-Disposition", `inline; filename="${String(b.file_name || "bill").replace(/[^\w.\- ]/g, "_")}"`);
    res.send(buf);
  })
);

// Withholding tax ------------------------------------------------------------

function quarterOf(req) {
  const now = new Date();
  const year = Number(req.query.year) || now.getFullYear();
  const quarter = Number(req.query.quarter) || Math.floor(now.getMonth() / 3) + 1;
  if (!(year >= 2000 && year <= 2100) || ![1, 2, 3, 4].includes(quarter)) return null;
  return { year, quarter };
}

router.get(
  "/withholding/codes",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    res.json({ codes: await E.codes(), can_edit: ctx.pays, vat_rate: E.VAT_RATE });
  })
);

router.put(
  "/withholding/codes",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.pays) return res.status(403).json({ error: "Only Finance or an Admin changes the tax codes" });
    const list = Array.isArray(req.body?.codes) ? req.body.codes : null;
    if (!list || !list.length) return res.status(400).json({ error: "Send the list of tax codes" });
    if (list.length > 100) return res.status(400).json({ error: "Up to 100 tax codes" });
    const seen = new Set();
    const rows = [];
    for (let i = 0; i < list.length; i++) {
      const c = list[i] || {};
      const atc = clean(c.atc, 10).toUpperCase();
      if (!/^[A-Z]{2}\d{3}[A-Z]?$/.test(atc)) return res.status(400).json({ error: `Row ${i + 1}: a tax code looks like WC158` });
      if (seen.has(atc)) return res.status(400).json({ error: `${atc} is on the list twice` });
      seen.add(atc);
      const description = clean(c.description, 200);
      if (description.length < 3) return res.status(400).json({ error: `${atc}: say what it is for` });
      const rate = Number(String(c.rate).replace(/%/g, ""));
      if (!(rate > 0 && rate < 100)) return res.status(400).json({ error: `${atc}: the rate is a percentage, e.g. 1 or 2` });
      rows.push({ atc, description, rate: Math.round(rate * 1000) / 1000, active: c.active !== false, sort_order: i + 1 });
    }
    const before = await E.codes();
    await db.transaction(async () => {
      for (const r of rows) {
        await db
          .prepare(
            `INSERT INTO ewt_codes (atc, description, rate, active, sort_order, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (atc) DO UPDATE SET description = excluded.description, rate = excluded.rate, active = excluded.active, sort_order = excluded.sort_order,
               updated_by = excluded.updated_by, updated_at = excluded.updated_at
             RETURNING atc`
          )
          .run(r.atc, r.description, r.rate, r.active, r.sort_order, ctx.userId, P.nowUtc());
      }
      // A code left off the list is switched off, not deleted: payments
      // already made under it still need it for their 2307.
      const keep = rows.map((r) => r.atc);
      await db.prepare("UPDATE ewt_codes SET active = false, updated_by = ?, updated_at = ? WHERE NOT (atc = ANY(?::text[])) AND active").run(ctx.userId, P.nowUtc(), keep);
    })();
    const after = await E.codes();
    const changes = [];
    for (const a of after) {
      const b = before.find((x) => x.atc === a.atc);
      if (!b) changes.push({ atc: a.atc, added: { rate: a.rate, active: a.active } });
      else if (b.rate !== a.rate || b.active !== a.active || b.description !== a.description) changes.push({ atc: a.atc, from: { rate: b.rate, active: b.active, description: b.description }, to: { rate: a.rate, active: a.active, description: a.description } });
    }
    await logRequestEvent(req, "ewt_codes_edit", { entityType: "ewt_codes", entityId: null, details: { changes } });
    res.json({ codes: after, can_edit: true, vat_rate: E.VAT_RATE });
  })
);

router.get(
  "/withholding",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.seesAll) return res.status(403).json({ error: "Only Finance, Admin and HR see withholding tax" });
    const q = quarterOf(req);
    if (!q) return res.status(400).json({ error: "Choose a year and a quarter (1 to 4)" });
    const s = await E.quarterSummary(q.year, q.quarter);
    const branding = (await db.prepare("SELECT company_tin FROM branding_settings WHERE id = 1").get()) || {};
    res.json({ ...s, company_tin_missing: !branding.company_tin });
  })
);

router.get(
  "/withholding/2307",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!ctx.seesAll) return res.status(403).json({ error: "Only Finance, Admin and HR see withholding tax" });
    const q = quarterOf(req);
    if (!q) return res.status(400).json({ error: "Choose a year and a quarter (1 to 4)" });
    const key = String(req.query.payee || "");
    const s = await E.quarterSummary(q.year, q.quarter);
    const pdf = await E.pdf2307(s, key);
    if (!pdf) return res.status(404).json({ error: "No tax was withheld from that payee in the quarter" });
    const p = s.payees.find((x) => x.key === key);
    await logRequestEvent(req, "ewt_2307_print", { entityType: "suppliers", entityId: p.supplier_id || null, details: { payee: p.name, year: q.year, quarter: q.quarter, base: p.base, tax: p.tax } });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="2307 ${String(p.name).replace(/[^\w.\- ]/g, "_")} Q${q.quarter} ${q.year}.pdf"`);
    res.send(pdf);
  })
);

// Budget hint for the request form ---------------------------------------------

router.get(
  "/budget-check",
  requireAuth,
  asyncHandler(async (req, res) => {
    const { budget_check } = await P.settings();
    const name = clean(req.query.cost_center, 120);
    if (budget_check === "off" || !name) return res.json({ mode: budget_check, budget: null });
    const year = Number((await AP.today()).slice(0, 4));
    const amount = P.money(String(req.query.amount || "0").replace(/,/g, ""));
    const exceptId = Number(req.query.except) || 0;
    res.json({ mode: budget_check, budget: await budgetCheck(name, year, amount, exceptId) });
  })
);

module.exports = router;
