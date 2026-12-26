const express = require("express");
const db = require("../db");
const { requireAuth } = require("../middleware/auth");
const asyncHandler = require("../middleware/asyncHandler");
const { logRequestEvent } = require("../services/auditLog");
const P = require("../services/payments");
const PC = require("../services/pettyCash");
const { resolveCostCenter } = require("../services/costCenterName");
const { activeCategories } = require("../services/expenseOptions");

// Petty cash fund (imprest), under Payments.
//
//   GET    /api/payments/petty-cash                      funds you can see, and options
//   POST   /api/payments/petty-cash/funds                set up a fund; files its funding request (Finance, Admin)
//   GET    /api/payments/petty-cash/funds/:id            one fund: vouchers, movements, counts
//   PUT    /api/payments/petty-cash/funds/:id            name, custodian, cost centre, alert (Finance, Admin)
//   POST   /api/payments/petty-cash/funds/:id/top-up     raise the float; files a request (Finance, Admin)
//   POST   /api/payments/petty-cash/funds/:id/return     cash handed back, lowering the float (Finance, Admin)
//   POST   /api/payments/petty-cash/funds/:id/close      hand back what is left and close (Finance, Admin)
//   POST   /api/payments/petty-cash/funds/:id/vouchers   record a voucher (custodian, Finance, Admin)
//   POST   /api/payments/petty-cash/funds/:id/replenish  bundle open vouchers into a request (custodian, Finance, Admin)
//   POST   /api/payments/petty-cash/funds/:id/counts     record a cash count (custodian, Finance, Admin)
//   PUT    /api/payments/petty-cash/vouchers/:id         change an open voucher
//   POST   /api/payments/petty-cash/vouchers/:id/void    void an open voucher
//   GET    /api/payments/petty-cash/vouchers/:id/file    its receipt
//
// HR sees every fund (read only), as with the rest of Payments.

const router = express.Router();
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const FILE_DATA_URL = /^data:(image\/(?:jpeg|png|webp)|application\/pdf);base64,([A-Za-z0-9+/=]+)$/;
const MAX_FILE_BYTES = 3 * 1024 * 1024;
const clean = (v, max = 300) => String(v ?? "").trim().replace(/\s+/g, " ").slice(0, max);
const money = PC.money;
const amountOf = (v) => (v === "" || v === null || v === undefined ? NaN : Number(String(v).replace(/,/g, "")));
const isSop = (c) => String(c || "").trim().toLowerCase() === "sop";
const today = () => P.localDate(new Date(), "Asia/Manila");

async function load(req, res, id) {
  const ctx = await P.actorOf(req.user);
  const f = await PC.fund(Number(id));
  if (!f) {
    res.status(404).json({ error: "Petty cash fund not found" });
    return null;
  }
  const custodian = ctx.employeeId != null && Number(ctx.employeeId) === Number(f.custodian_employee_id);
  if (!ctx.seesAll && !custodian) {
    res.status(403).json({ error: "Only the fund's custodian, Finance, Admin and HR see this fund" });
    return null;
  }
  // HR follows every fund but does not run one, unless it is theirs.
  const runs = ctx.pays || custodian;
  return { ctx, f, custodian, runs };
}

function payOnly(res, ctx) {
  if (ctx.pays) return true;
  res.status(403).json({ error: "Only Finance or an Admin manages petty cash funds" });
  return false;
}

function checkFile(f) {
  if (!f) return { file: null };
  const m = FILE_DATA_URL.exec(String(f.data || ""));
  if (!m) return { error: "The receipt must be a photo (JPG, PNG, WebP) or a PDF" };
  if (Buffer.byteLength(m[2], "base64") > MAX_FILE_BYTES) return { error: "The receipt is over 3 MB" };
  return { file: { name: clean(f.name, 120) || "receipt", mime: m[1], data: f.data } };
}

async function checkProject(projectId, category) {
  const id = projectId === "" || projectId === null || projectId === undefined ? null : Number(projectId);
  if (id === null) return isSop(category) ? { error: "SOP is charged to a job — pick the project it was for" } : { id: null };
  const p = await db.prepare("SELECT id FROM projects WHERE id = ?").get(id);
  return p ? { id } : { error: "That project does not exist" };
}

async function checkFund(body, { existing = null } = {}) {
  const name = body.name === undefined && existing ? existing.name : clean(body.name, 80);
  if (name.length < 2) return { error: "Name the fund, e.g. 'Head office petty cash'" };
  const custodianId = body.custodian_employee_id === undefined && existing ? existing.custodian_employee_id : Number(body.custodian_employee_id);
  const emp = await db.prepare("SELECT id, status FROM employees WHERE id = ?").get(custodianId || 0);
  if (!emp) return { error: "Choose the custodian — the person who keeps the cash" };
  let costCenter = existing ? existing.cost_center : null;
  if (body.cost_center !== undefined) {
    const cc = await resolveCostCenter(body.cost_center);
    if (cc.error) return { error: cc.error };
    costCenter = cc.name || null;
  }
  const pct = body.low_alert_percent === undefined || body.low_alert_percent === "" ? (existing ? existing.low_alert_percent : 25) : Number(body.low_alert_percent);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) return { error: "The low-cash alert is a percentage from 0 to 100" };
  const dup = await db
    .prepare("SELECT id FROM petty_cash_funds WHERE status = 'active' AND lower(btrim(name)) = lower(btrim(?)) AND id <> ?")
    .get(name, existing ? existing.id : 0);
  if (dup) return { error: "There is already an open fund with that name" };
  return { name, custodianId, costCenter, pct, notes: body.notes === undefined && existing ? existing.notes : clean(body.notes, 500) || null };
}

async function checkVoucher(body, f, { existing = null, ctxCash }) {
  const date = body.voucher_date === undefined && existing ? existing.voucher_date : String(body.voucher_date || "");
  if (!DATE.test(date)) return { error: "Give the voucher's date" };
  if (date > today()) return { error: "A voucher cannot be dated in the future" };
  const payee = body.payee === undefined && existing ? existing.payee : clean(body.payee, 160);
  if (payee.length < 2) return { error: "Who was paid?" };
  let category = body.category === undefined && existing ? existing.category : clean(body.category, 80);
  const list = await activeCategories();
  const match = list.find((c) => c.toLowerCase() === category.toLowerCase());
  if (!match) return { error: "Choose what it was for from the expense categories" };
  category = match;
  const amount = body.amount === undefined && existing ? Number(existing.amount) : amountOf(body.amount);
  if (!Number.isFinite(amount) || amount <= 0) return { error: "The amount must be more than zero" };
  const room = money(ctxCash + (existing ? Number(existing.amount) : 0));
  if (money(amount) > room) return { error: `Only ${await P.amountText(room)} is on hand in this fund — replenish it first` };
  const proj = await checkProject(body.project_id === undefined && existing ? existing.project_id : body.project_id, category);
  if (proj.error) return { error: proj.error };
  let costCenter = existing ? existing.cost_center : f.cost_center;
  if (body.cost_center !== undefined) {
    const cc = await resolveCostCenter(body.cost_center);
    if (cc.error) return { error: cc.error };
    costCenter = cc.name || f.cost_center || null;
  }
  const fileCheck = checkFile(body.file);
  if (fileCheck.error) return { error: fileCheck.error };
  const hasFile = Boolean(fileCheck.file) || Boolean(existing && existing.has_file);
  const noReceipt = body.no_receipt_reason === undefined && existing ? existing.no_receipt_reason : clean(body.no_receipt_reason, 200) || null;
  if (!hasFile && !noReceipt) return { error: "Attach the receipt, or say why there is none" };
  return {
    date,
    payee,
    category,
    amount: money(amount),
    projectId: proj.id,
    costCenter,
    description: body.description === undefined && existing ? existing.description : clean(body.description, 300) || null,
    receiptRef: body.receipt_ref === undefined && existing ? existing.receipt_ref : clean(body.receipt_ref, 60) || null,
    noReceipt: hasFile ? null : noReceipt,
    file: fileCheck.file,
  };
}

// ---- Funds ----------------------------------------------------------------

router.get(
  "/petty-cash",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    const all = ctx.seesAll;
    const list = await PC.funds({ employeeId: ctx.employeeId, all, includeClosed: all && req.query.closed === "1" });
    res.json({
      me: { pays: ctx.pays, seesAll: ctx.seesAll, employee_id: ctx.employeeId },
      funds: list,
      categories: await activeCategories(),
      // Who can keep a fund: for Finance/Admin choosing a custodian.
      employees: ctx.pays
        ? await db.prepare("SELECT id, first_name || ' ' || last_name AS name, position FROM employees WHERE status = 'active' ORDER BY first_name, last_name").all()
        : [],
    });
  })
);

router.post(
  "/petty-cash/funds",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    if (!payOnly(res, ctx)) return;
    const v = await checkFund(req.body || {});
    if (v.error) return res.status(400).json({ error: v.error });
    const amount = amountOf(req.body?.amount);
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: "How much should the fund hold? The amount must be more than zero" });
    const info = await db
      .prepare("INSERT INTO petty_cash_funds (name, custodian_employee_id, cost_center, low_alert_percent, notes, created_by) VALUES (?, ?, ?, ?, ?, ?)")
      .run(v.name, v.custodianId, v.costCenter, v.pct, v.notes, ctx.userId);
    const f = await PC.fund(info.lastInsertRowid);
    const made = await PC.fileRequest(f, { kind: "fund", amount: money(amount), purpose: `Petty cash fund "${f.name}" — opening float, kept by ${f.custodian_name}`, ctx });
    await logRequestEvent(req, "petty_cash_fund_create", {
      entityType: "petty_cash_funds",
      entityId: f.id,
      details: { name: f.name, custodian: f.custodian_name, float: money(amount), cost_center: f.cost_center, request: made.reference },
    });
    P.emailStepPeople(made.id).catch(() => {});
    res.status(201).json({ ...(await PC.fund(f.id)), request: made });
  })
);

router.get(
  "/petty-cash/funds/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const L = await load(req, res, req.params.id);
    if (!L) return;
    const { f, ctx, runs, custodian } = L;
    const live = await db
      .prepare(`SELECT COUNT(*)::int AS n FROM payment_requests WHERE petty_cash_fund_id = ? AND status IN ('pending','approved','issued','rejected')`)
      .get(f.id);
    res.json({
      fund: f,
      vouchers: await PC.vouchers(f.id, { state: req.query.state || "all" }),
      movements: await PC.movements(f.id),
      counts: await PC.counts(f.id),
      can: {
        record: runs && f.status === "active" && f.cash_on_hand > 0,
        replenish: runs && f.status === "active" && f.open.count > 0,
        count: runs && f.status === "active",
        manage: ctx.pays,
        top_up: ctx.pays && f.status === "active",
        return_cash: ctx.pays && f.status === "active" && f.cash_on_hand > 0,
        close: ctx.pays && f.status === "active" && f.open.count === 0 && f.in_replenishment.count === 0 && live.n === 0,
        custodian,
      },
      bank_accounts: ctx.pays ? await db.prepare("SELECT id, bank_name, account_name, account_number FROM bank_accounts WHERE active ORDER BY bank_name").all() : [],
    });
  })
);

router.put(
  "/petty-cash/funds/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const L = await load(req, res, req.params.id);
    if (!L || !payOnly(res, L.ctx)) return;
    const { f } = L;
    if (f.status !== "active") return res.status(400).json({ error: "This fund is closed" });
    const v = await checkFund(req.body || {}, { existing: f });
    if (v.error) return res.status(400).json({ error: v.error });
    await db
      .prepare("UPDATE petty_cash_funds SET name = ?, custodian_employee_id = ?, cost_center = ?, low_alert_percent = ?, notes = ? WHERE id = ?")
      .run(v.name, v.custodianId, v.costCenter, v.pct, v.notes, f.id);
    const now = await PC.fund(f.id);
    await logRequestEvent(req, "petty_cash_fund_edit", {
      entityType: "petty_cash_funds",
      entityId: f.id,
      details: {
        was: { name: f.name, custodian: f.custodian_name, cost_center: f.cost_center, low_alert_percent: f.low_alert_percent },
        now: { name: now.name, custodian: now.custodian_name, cost_center: now.cost_center, low_alert_percent: now.low_alert_percent },
        cash_on_hand: now.cash_on_hand,
      },
    });
    res.json(now);
  })
);

router.post(
  "/petty-cash/funds/:id/top-up",
  requireAuth,
  asyncHandler(async (req, res) => {
    const L = await load(req, res, req.params.id);
    if (!L || !payOnly(res, L.ctx)) return;
    const { f, ctx } = L;
    if (f.status !== "active") return res.status(400).json({ error: "This fund is closed" });
    const amount = amountOf(req.body?.amount);
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: "The top-up must be more than zero" });
    const made = await PC.fileRequest(f, { kind: "top_up", amount: money(amount), purpose: `Petty cash fund "${f.name}" — float raised by ${await P.amountText(amount)}`, ctx });
    await logRequestEvent(req, "petty_cash_top_up", { entityType: "petty_cash_funds", entityId: f.id, details: { name: f.name, amount: money(amount), request: made.reference } });
    P.emailStepPeople(made.id).catch(() => {});
    res.status(201).json({ ...(await PC.fund(f.id)), request: made });
  })
);

// Cash handed back by the custodian. Lowers the float; deposited to a bank
// account when one is named, so the bank ledger shows it arriving.
async function returnCash(req, f, ctx, { amount, date, bankId, note }) {
  let bankEntryId = null;
  if (bankId) {
    const bank = await db.prepare("SELECT id FROM bank_accounts WHERE id = ? AND active").get(bankId);
    if (!bank) return { error: "Choose an active bank account, or leave it blank" };
  }
  await db.transaction(async () => {
    if (bankId) {
      const be = await db
        .prepare("INSERT INTO bank_entries (bank_account_id, entry_date, kind, amount, description, reference, created_by) VALUES (?, ?, 'deposit', ?, ?, ?, ?)")
        .run(bankId, date, amount, `Petty cash returned — ${f.name}`, note || null, ctx.userId);
      bankEntryId = be.lastInsertRowid;
    }
    await db
      .prepare("INSERT INTO petty_cash_movements (fund_id, kind, amount, movement_date, bank_entry_id, note, created_by) VALUES (?, 'return', ?, ?, ?, ?, ?)")
      .run(f.id, amount, date, bankEntryId, note || null, ctx.userId);
  })();
  return { bankEntryId };
}

router.post(
  "/petty-cash/funds/:id/return",
  requireAuth,
  asyncHandler(async (req, res) => {
    const L = await load(req, res, req.params.id);
    if (!L || !payOnly(res, L.ctx)) return;
    const { f, ctx } = L;
    if (f.status !== "active") return res.status(400).json({ error: "This fund is closed" });
    const b = req.body || {};
    const amount = amountOf(b.amount);
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: "How much was handed back?" });
    if (money(amount) > f.cash_on_hand) return res.status(400).json({ error: `Only ${await P.amountText(f.cash_on_hand)} is on hand` });
    const date = DATE.test(String(b.date || "")) ? b.date : today();
    const out = await returnCash(req, f, ctx, { amount: money(amount), date, bankId: b.bank_account_id ? Number(b.bank_account_id) : null, note: clean(b.note, 200) });
    if (out.error) return res.status(400).json({ error: out.error });
    await logRequestEvent(req, "petty_cash_return", { entityType: "petty_cash_funds", entityId: f.id, details: { name: f.name, amount: money(amount), date, bank_entry: out.bankEntryId } });
    res.json(await PC.fund(f.id));
  })
);

router.post(
  "/petty-cash/funds/:id/close",
  requireAuth,
  asyncHandler(async (req, res) => {
    const L = await load(req, res, req.params.id);
    if (!L || !payOnly(res, L.ctx)) return;
    const { f, ctx } = L;
    if (f.status !== "active") return res.status(400).json({ error: "This fund is already closed" });
    if (f.open.count > 0) return res.status(400).json({ error: `${f.open.count} voucher${f.open.count === 1 ? " is" : "s are"} not replenished yet — replenish or void ${f.open.count === 1 ? "it" : "them"} first` });
    if (f.in_replenishment.count > 0) return res.status(400).json({ error: "A replenishment is still being paid — finish or cancel it first" });
    const live = await db.prepare("SELECT reference FROM payment_requests WHERE petty_cash_fund_id = ? AND status IN ('pending','approved','issued','rejected') LIMIT 1").get(f.id);
    if (live) return res.status(400).json({ error: `Payment request ${live.reference} for this fund is still open — finish or cancel it first` });
    const b = req.body || {};
    const date = DATE.test(String(b.date || "")) ? b.date : today();
    if (f.cash_on_hand > 0) {
      const out = await returnCash(req, f, ctx, { amount: f.cash_on_hand, date, bankId: b.bank_account_id ? Number(b.bank_account_id) : null, note: clean(b.note, 200) || "Fund closed" });
      if (out.error) return res.status(400).json({ error: out.error });
    }
    await db.prepare("UPDATE petty_cash_funds SET status = 'closed', closed_by = ?, closed_at = ? WHERE id = ?").run(ctx.userId, P.nowUtc(), f.id);
    await logRequestEvent(req, "petty_cash_fund_close", { entityType: "petty_cash_funds", entityId: f.id, details: { name: f.name, returned: f.cash_on_hand, date } });
    res.json(await PC.fund(f.id));
  })
);

// ---- Vouchers -------------------------------------------------------------

router.post(
  "/petty-cash/funds/:id/vouchers",
  requireAuth,
  asyncHandler(async (req, res) => {
    const L = await load(req, res, req.params.id);
    if (!L) return;
    const { f, ctx, runs } = L;
    if (!runs) return res.status(403).json({ error: "Only the custodian, Finance or an Admin records vouchers" });
    if (f.status !== "active") return res.status(400).json({ error: "This fund is closed" });
    if (f.float <= 0) return res.status(400).json({ error: "The fund has not been funded yet — its opening payment has to be paid first" });
    const v = await checkVoucher(req.body || {}, f, { ctxCash: f.cash_on_hand });
    if (v.error) return res.status(400).json({ error: v.error });
    const voucherNo = await P.nextNumber("petty_cash_vouchers", "voucher_no", "PCV");
    const info = await db
      .prepare(
        `INSERT INTO petty_cash_vouchers (fund_id, voucher_no, voucher_date, payee, category, description, amount, project_id, cost_center,
                                          receipt_ref, no_receipt_reason, file_name, file_mime, file_data, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(f.id, voucherNo, v.date, v.payee, v.category, v.description, v.amount, v.projectId, v.costCenter, v.receiptRef, v.noReceipt,
        v.file?.name || null, v.file?.mime || null, v.file?.data || null, ctx.userId);
    await logRequestEvent(req, "petty_cash_voucher_create", {
      entityType: "petty_cash_vouchers",
      entityId: info.lastInsertRowid,
      details: { fund: f.name, voucher_no: voucherNo, payee: v.payee, category: v.category, amount: v.amount, project_id: v.projectId, receipt: Boolean(v.file) },
    });
    await PC.alertIfNowLow(f.id, f.low);
    const row = await db.prepare(`${PC.VOUCHER_SQL} WHERE v.id = ?`).get(info.lastInsertRowid);
    res.status(201).json({ voucher: row, fund: await PC.fund(f.id) });
  })
);

async function loadVoucher(req, res) {
  const v = await db.prepare(`${PC.VOUCHER_SQL} WHERE v.id = ?`).get(Number(req.params.id));
  if (!v) {
    res.status(404).json({ error: "Voucher not found" });
    return null;
  }
  const L = await load(req, res, v.fund_id);
  if (!L) return null;
  return { ...L, v };
}

router.put(
  "/petty-cash/vouchers/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const L = await loadVoucher(req, res);
    if (!L) return;
    const { f, v, ctx, runs } = L;
    if (!runs) return res.status(403).json({ error: "Only the custodian, Finance or an Admin changes vouchers" });
    if (v.state !== "open") return res.status(400).json({ error: v.state === "voided" ? "This voucher is void" : `This voucher is on replenishment ${v.request_reference} — cancel that request to change it` });
    const c = await checkVoucher(req.body || {}, f, { existing: v, ctxCash: f.cash_on_hand });
    if (c.error) return res.status(400).json({ error: c.error });
    await db
      .prepare(
        `UPDATE petty_cash_vouchers SET voucher_date = ?, payee = ?, category = ?, description = ?, amount = ?, project_id = ?, cost_center = ?,
                receipt_ref = ?, no_receipt_reason = ?, file_name = COALESCE(?, file_name), file_mime = COALESCE(?, file_mime),
                file_data = COALESCE(?, file_data), updated_by = ?, updated_at = ?
          WHERE id = ?`
      )
      .run(c.date, c.payee, c.category, c.description, c.amount, c.projectId, c.costCenter, c.receiptRef, c.noReceipt,
        c.file?.name || null, c.file?.mime || null, c.file?.data || null, ctx.userId, P.nowUtc(), v.id);
    await logRequestEvent(req, "petty_cash_voucher_edit", {
      entityType: "petty_cash_vouchers",
      entityId: v.id,
      details: { voucher_no: v.voucher_no, was: { amount: money(v.amount), category: v.category, payee: v.payee, project_id: v.project_id }, now: { amount: c.amount, category: c.category, payee: c.payee, project_id: c.projectId } },
    });
    await PC.alertIfNowLow(f.id, f.low);
    res.json({ voucher: await db.prepare(`${PC.VOUCHER_SQL} WHERE v.id = ?`).get(v.id), fund: await PC.fund(f.id) });
  })
);

router.post(
  "/petty-cash/vouchers/:id/void",
  requireAuth,
  asyncHandler(async (req, res) => {
    const L = await loadVoucher(req, res);
    if (!L) return;
    const { f, v, ctx, runs } = L;
    if (!runs) return res.status(403).json({ error: "Only the custodian, Finance or an Admin voids vouchers" });
    if (v.state !== "open") return res.status(400).json({ error: v.state === "voided" ? "Already void" : `This voucher is on replenishment ${v.request_reference} — cancel that request first` });
    const reason = clean(req.body?.reason, 200);
    if (reason.length < 3) return res.status(400).json({ error: "Say why the voucher is void" });
    await db.prepare("UPDATE petty_cash_vouchers SET status = 'voided', voided_by = ?, voided_at = ?, void_reason = ? WHERE id = ?").run(ctx.userId, P.nowUtc(), reason, v.id);
    await logRequestEvent(req, "petty_cash_voucher_void", { entityType: "petty_cash_vouchers", entityId: v.id, details: { fund: f.name, voucher_no: v.voucher_no, amount: money(v.amount), reason } });
    res.json({ fund: await PC.fund(f.id) });
  })
);

// The receipt: the custodian, Finance/Admin/HR, and whoever is approving the
// replenishment it is on (the custodian's manager).
router.get(
  "/petty-cash/vouchers/:id/file",
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = await P.actorOf(req.user);
    const v = await db
      .prepare(
        `SELECT v.file_name, v.file_mime, v.file_data, f.custodian_employee_id, r.route_manager_id, r.id AS request_id
           FROM petty_cash_vouchers v JOIN petty_cash_funds f ON f.id = v.fund_id
           LEFT JOIN petty_cash_movements m ON m.id = v.movement_id
           LEFT JOIN payment_requests r ON r.id = m.payment_request_id
          WHERE v.id = ?`
      )
      .get(Number(req.params.id));
    if (!v) return res.status(404).json({ error: "Voucher not found" });
    const me = ctx.employeeId != null ? Number(ctx.employeeId) : null;
    const allowed = ctx.seesAll || (me !== null && (me === Number(v.custodian_employee_id) || (ctx.managerIds || []).includes(Number(v.route_manager_id))));
    if (!allowed) return res.status(403).json({ error: "You cannot open this receipt" });
    if (!v.file_data) return res.status(404).json({ error: "No receipt attached to this voucher" });
    const buf = Buffer.from(String(v.file_data).split(",")[1] || "", "base64");
    res.setHeader("Content-Type", v.file_mime || "application/octet-stream");
    res.setHeader("Content-Disposition", `inline; filename="${String(v.file_name || "receipt").replace(/[^\w.\- ]/g, "_")}"`);
    res.send(buf);
  })
);

// ---- Replenishment and counts ---------------------------------------------------

router.post(
  "/petty-cash/funds/:id/replenish",
  requireAuth,
  asyncHandler(async (req, res) => {
    const L = await load(req, res, req.params.id);
    if (!L) return;
    const { f, ctx, runs } = L;
    if (!runs) return res.status(403).json({ error: "Only the custodian, Finance or an Admin asks for a replenishment" });
    if (f.status !== "active") return res.status(400).json({ error: "This fund is closed" });
    const open = await PC.vouchers(f.id, { state: "open" });
    if (!open.length) return res.status(400).json({ error: "No open vouchers to replenish" });
    const amount = money(open.reduce((n, v) => n + Number(v.amount), 0));
    const nos = open.map((v) => v.voucher_no).sort();
    const purpose = `Petty cash replenishment — ${f.name}: ${open.length} voucher${open.length === 1 ? "" : "s"} (${nos[0]}${nos.length > 1 ? ` to ${nos[nos.length - 1]}` : ""})`;
    const made = await PC.fileRequest(f, { kind: "replenish", amount, purpose, ctx, voucherIds: open.map((v) => v.id) });
    await logRequestEvent(req, "petty_cash_replenish", { entityType: "petty_cash_funds", entityId: f.id, details: { name: f.name, amount, vouchers: nos, request: made.reference } });
    P.emailStepPeople(made.id).catch(() => {});
    res.status(201).json({ ...(await PC.fund(f.id)), request: made });
  })
);

router.post(
  "/petty-cash/funds/:id/counts",
  requireAuth,
  asyncHandler(async (req, res) => {
    const L = await load(req, res, req.params.id);
    if (!L) return;
    const { f, ctx, runs } = L;
    if (!runs) return res.status(403).json({ error: "Only the custodian, Finance or an Admin records a cash count" });
    if (f.status !== "active") return res.status(400).json({ error: "This fund is closed" });
    const b = req.body || {};
    const counted = amountOf(b.counted_amount);
    if (!Number.isFinite(counted) || counted < 0) return res.status(400).json({ error: "Enter the cash counted" });
    const date = DATE.test(String(b.counted_on || "")) ? b.counted_on : today();
    if (date > today()) return res.status(400).json({ error: "A count cannot be dated in the future" });
    const variance = money(counted - f.cash_on_hand);
    const note = clean(b.note, 300) || null;
    if (Math.abs(variance) >= 0.01 && !note) return res.status(400).json({ error: `The count is ${variance > 0 ? "over" : "short"} by ${await P.amountText(Math.abs(variance))} — say why in the note` });
    const info = await db
      .prepare("INSERT INTO petty_cash_counts (fund_id, counted_on, counted_amount, expected_amount, note, counted_by) VALUES (?, ?, ?, ?, ?, ?)")
      .run(f.id, date, money(counted), f.cash_on_hand, note, ctx.userId);
    await logRequestEvent(req, "petty_cash_count", { entityType: "petty_cash_counts", entityId: info.lastInsertRowid, details: { fund: f.name, counted: money(counted), expected: f.cash_on_hand, variance, note } });
    if (Math.abs(variance) >= 0.01) {
      const to = [...new Set((await P.financeAndAdminEmails()).filter(Boolean).map((e) => e.toLowerCase()))];
      if (to.length) {
        P.guardedMail({
          to,
          subject: `Petty cash count ${variance > 0 ? "over" : "short"}: ${f.name} — ${await P.amountText(Math.abs(variance))}`,
          text: `The cash count of "${f.name}" on ${date} found ${await P.amountText(counted)}; the books say ${await P.amountText(f.cash_on_hand)} should be on hand.\n\nNote: ${note}`,
        });
      }
    }
    res.status(201).json({ fund: await PC.fund(f.id), count: { counted_on: date, counted_amount: money(counted), expected_amount: f.cash_on_hand, variance } });
  })
);

module.exports = router;
