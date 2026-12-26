const PDFDocument = require("pdfkit");
const db = require("../db");

// Expanded withholding tax (EWT) on supplier payments, and BIR form 2307.
//
// A request keeps the invoice's gross amount. When Finance picks a tax code
// (ATC) the tax is worked out on the base — the amount without VAT when the
// supplier is VAT-registered (gross / 1.12), else the gross — and the check or
// transfer goes out for gross minus tax. The tax is the company's to remit to
// the BIR; the supplier gets a 2307 for each quarter, listing what was paid to
// them per month and what was withheld, so they can credit it.
//
// The quarter a payment falls in is the date the money went out (the check
// handed over, the transfer made), since that is when the tax was withheld.

const VAT_RATE = 0.12;
const EWT_CATEGORIES = new Set(["supplier", "bill", "other"]);
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

async function codes({ activeOnly = false } = {}) {
  const rows = await db.prepare(`SELECT atc, description, rate, active, sort_order FROM ewt_codes ${activeOnly ? "WHERE active" : ""} ORDER BY sort_order, atc`).all();
  return rows.map((r) => ({ ...r, rate: Number(r.rate) }));
}

function compute(amount, rate, vat) {
  const base = money(vat ? Number(amount) / (1 + VAT_RATE) : Number(amount));
  return { base, tax: money((base * Number(rate)) / 100) };
}

// The withholding fields of a request, from what was typed. An empty code is
// no withholding. The base can be typed (a mixed invoice, part of it exempt);
// otherwise it comes from the amount.
async function checkEwt(body, category, amount) {
  const atc = String(body.ewt_atc || "").trim().toUpperCase();
  if (!atc) return { fields: { ewt_atc: null, ewt_rate: null, ewt_vat: false, ewt_base: null, ewt_amount: 0 } };
  if (!EWT_CATEGORIES.has(category)) return { error: "Withholding tax applies only to supplier, bill and other payments" };
  const code = await db.prepare("SELECT atc, rate, active FROM ewt_codes WHERE atc = ?").get(atc);
  if (!code) return { error: `Tax code ${atc} is not on the list — add it under Withholding tax first` };
  const vat = Boolean(body.ewt_vat);
  const rate = Number(code.rate);
  let base;
  const typed = body.ewt_base === undefined || body.ewt_base === null ? "" : String(body.ewt_base).replace(/,/g, "").trim();
  if (typed) {
    base = money(typed);
    if (!(base > 0)) return { error: "The amount subject to withholding must be more than zero" };
    if (base > Number(amount) + 0.001) return { error: "The amount subject to withholding cannot be more than the amount of the request" };
  } else {
    base = compute(amount, rate, vat).base;
  }
  const tax = money((base * rate) / 100);
  if (!(tax > 0)) return { error: "The withholding tax comes to zero — check the amount" };
  if (tax >= Number(amount)) return { error: "The withholding tax cannot be the whole payment" };
  return { fields: { ewt_atc: code.atc, ewt_rate: rate, ewt_vat: vat, ewt_base: base, ewt_amount: tax } };
}

const netOf = (row) => money(Number(row.amount) - Number(row.ewt_amount || 0));

// Quarter boundaries: q 1..4 of year.
function quarterRange(year, quarter) {
  const m0 = (quarter - 1) * 3 + 1;
  const pad = (n) => String(n).padStart(2, "0");
  const lastDay = new Date(Date.UTC(year, m0 + 2, 0)).getUTCDate();
  return { from: `${year}-${pad(m0)}-01`, to: `${year}-${pad(m0 + 2)}-${pad(lastDay)}`, months: [m0, m0 + 1, m0 + 2] };
}

const PAID_ON_SQL = "COALESCE(d.released_on, d.check_date, substr(r.paid_at, 1, 10))";

// Every paid request with tax withheld in the quarter, one line each.
async function quarterLines(year, quarter) {
  const { from, to } = quarterRange(year, quarter);
  return linesBetween(from, to);
}

async function linesBetween(from, to) {
  const rows = await db
    .prepare(
      `SELECT r.id, r.reference, r.payee, r.payee_supplier_id, r.payee_tin, r.payee_address, r.amount, r.ewt_atc, r.ewt_rate, r.ewt_base, r.ewt_amount,
              s.name AS supplier_name, s.tin AS supplier_tin, s.address AS supplier_address, c.description AS atc_description,
              d.voucher_no, ${PAID_ON_SQL} AS paid_on
         FROM payment_requests r
         JOIN disbursements d ON d.request_id = r.id AND d.status <> 'voided'
         LEFT JOIN suppliers s ON s.id = r.payee_supplier_id
         LEFT JOIN ewt_codes c ON c.atc = r.ewt_atc
        WHERE r.status = 'paid' AND r.ewt_amount > 0 AND ${PAID_ON_SQL} BETWEEN ? AND ?
        ORDER BY ${PAID_ON_SQL}, r.id`
    )
    .all(from, to);
  return rows.map((r) => ({
    ...r,
    payee_key: r.payee_supplier_id ? `s${r.payee_supplier_id}` : `n:${String(r.payee).trim().toLowerCase()}`,
    payee_name: r.supplier_name || r.payee,
    tin: r.supplier_tin || r.payee_tin || "",
    address: r.supplier_address || r.payee_address || "",
    amount: Number(r.amount),
    ewt_rate: Number(r.ewt_rate),
    ewt_base: Number(r.ewt_base),
    ewt_amount: Number(r.ewt_amount),
    month: Number(String(r.paid_on).slice(5, 7)),
  }));
}

// The quarter grouped by payee, then by tax code, with the three months.
async function quarterSummary(year, quarter) {
  const range = quarterRange(year, quarter);
  const lines = await quarterLines(year, quarter);
  const payees = new Map();
  for (const l of lines) {
    if (!payees.has(l.payee_key)) payees.set(l.payee_key, { key: l.payee_key, supplier_id: l.payee_supplier_id, name: l.payee_name, tin: l.tin, address: l.address, codes: new Map(), base: 0, tax: 0, payments: 0 });
    const p = payees.get(l.payee_key);
    if (!p.tin && l.tin) p.tin = l.tin;
    if (!p.address && l.address) p.address = l.address;
    if (!p.codes.has(l.ewt_atc)) p.codes.set(l.ewt_atc, { atc: l.ewt_atc, description: l.atc_description || "", rate: l.ewt_rate, months: [0, 0, 0], base: 0, tax: 0 });
    const c = p.codes.get(l.ewt_atc);
    const i = range.months.indexOf(l.month);
    if (i >= 0) c.months[i] = money(c.months[i] + l.ewt_base);
    c.base = money(c.base + l.ewt_base);
    c.tax = money(c.tax + l.ewt_amount);
    p.base = money(p.base + l.ewt_base);
    p.tax = money(p.tax + l.ewt_amount);
    p.payments++;
  }
  const list = [...payees.values()]
    .map((p) => ({ ...p, codes: [...p.codes.values()], missing_tin: !p.tin }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return {
    year, quarter, ...range, payees: list, lines,
    totals: { base: money(list.reduce((t, p) => t + p.base, 0)), tax: money(list.reduce((t, p) => t + p.tax, 0)), payees: list.length, payments: lines.length },
  };
}

const MONTH = ["", "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const fmt = (n) => Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// The 2307 details for one payee and quarter, as a PDF: payee and payor
// details, the period, and per tax code the income payments of each month,
// their total and the tax withheld. It is laid out after the BIR form so it
// can be copied onto the official form (or eBIRForms) and signed.
async function pdf2307(summary, payeeKey) {
  const p = summary.payees.find((x) => x.key === payeeKey);
  if (!p) return null;
  const branding = (await db.prepare("SELECT * FROM branding_settings WHERE id = 1").get()) || {};
  const payor = {
    name: (branding.invoice_company_name || "").trim() || branding.company_name || "",
    tin: branding.company_tin || "",
    address: branding.company_address || "",
  };
  const doc = new PDFDocument({ size: "A4", margin: 40 });
  const chunks = [];
  doc.on("data", (c) => chunks.push(c));
  const done = new Promise((resolve) => doc.on("end", () => resolve(Buffer.concat(chunks))));
  const W = doc.page.width - 80;
  const L = 40;

  doc.font("Helvetica-Bold").fontSize(13).text("Certificate of Creditable Tax Withheld at Source", L, 40, { width: W, align: "center" });
  doc.font("Helvetica").fontSize(9).fillColor("#555").text("BIR Form No. 2307 — details for the period. Copy onto the official form (or eBIRForms) and sign.", { width: W, align: "center" });
  doc.moveDown(0.8).fillColor("#000");
  doc.font("Helvetica-Bold").fontSize(10).text(`For the period ${summary.from} to ${summary.to}  (Q${summary.quarter} ${summary.year})`, { width: W });
  doc.moveDown(0.6);

  const block = (title, rows) => {
    doc.font("Helvetica-Bold").fontSize(9).fillColor("#333").text(title, L, doc.y, { width: W });
    doc.moveDown(0.2);
    for (const [k, v, warn] of rows) {
      const y = doc.y;
      doc.font("Helvetica").fontSize(9).fillColor("#666").text(k, L, y, { width: 130 });
      doc.font("Helvetica").fontSize(9).fillColor(warn ? "#b00020" : "#000").text(v || "—", L + 135, y, { width: W - 135 });
      doc.moveDown(0.15);
    }
    doc.moveDown(0.5).fillColor("#000");
  };
  block("Part I — Payee information", [
    ["Taxpayer Identification No.", p.tin || "Missing — add the TIN to the supplier record", !p.tin],
    ["Payee's name", p.name],
    ["Registered address", p.address],
  ]);
  block("Part II — Payor information", [
    ["Taxpayer Identification No.", payor.tin || "Missing — add the company TIN under Branding", !payor.tin],
    ["Payor's name", payor.name],
    ["Registered address", payor.address],
  ]);

  doc.font("Helvetica-Bold").fontSize(9).text("Part III — Details of monthly income payments and taxes withheld", L, doc.y, { width: W });
  doc.moveDown(0.4);
  const cols = [
    { h: "Income payments subject to expanded withholding tax", w: 150 },
    { h: "ATC", w: 45 },
    { h: `1st month (${MONTH[summary.months[0]].slice(0, 3)})`, w: 64, num: true },
    { h: `2nd month (${MONTH[summary.months[1]].slice(0, 3)})`, w: 64, num: true },
    { h: `3rd month (${MONTH[summary.months[2]].slice(0, 3)})`, w: 64, num: true },
    { h: "Total", w: 64, num: true },
    { h: "Tax withheld", w: W - 451, num: true },
  ];
  const row = (cells, bold) => {
    const y = doc.y;
    let x = L;
    let h = 0;
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(8);
    cells.forEach((c, i) => {
      const opts = { width: cols[i].w - 4, align: cols[i].num ? "right" : "left" };
      h = Math.max(h, doc.heightOfString(String(c), opts));
      doc.text(String(c), x + 2, y, opts);
      x += cols[i].w;
    });
    doc.y = y + h + 5;
    doc.moveTo(L, doc.y - 2).lineTo(L + W, doc.y - 2).strokeColor("#ccc").lineWidth(0.5).stroke();
  };
  row(cols.map((c) => c.h), true);
  for (const c of p.codes) {
    row([`${c.description || c.atc} (${c.rate}%)`, c.atc, fmt(c.months[0]), fmt(c.months[1]), fmt(c.months[2]), fmt(c.base), fmt(c.tax)]);
  }
  const m = [0, 1, 2].map((i) => money(p.codes.reduce((t, c) => t + c.months[i], 0)));
  row(["Total", "", fmt(m[0]), fmt(m[1]), fmt(m[2]), fmt(p.base), fmt(p.tax)], true);
  doc.moveDown(0.4);
  doc.font("Helvetica").fontSize(8).fillColor("#555").text("Amounts in PHP. Income payments are the amounts subject to withholding (net of VAT where the payee is VAT-registered).", L, doc.y, { width: W });

  doc.moveDown(0.8).fillColor("#000").font("Helvetica-Bold").fontSize(9).text("Payments in the period", L, doc.y, { width: W });
  doc.moveDown(0.3);
  for (const l of summary.lines.filter((x) => x.payee_key === payeeKey)) {
    doc.font("Helvetica").fontSize(8).text(`${l.paid_on}  ${l.voucher_no || ""}  ${l.reference}  ${l.ewt_atc} ${l.ewt_rate}%  —  gross ${fmt(l.amount)}, subject to tax ${fmt(l.ewt_base)}, withheld ${fmt(l.ewt_amount)}`, L, doc.y, { width: W });
  }

  doc.moveDown(2);
  const y = doc.y;
  doc.moveTo(L, y + 24).lineTo(L + 220, y + 24).strokeColor("#000").stroke();
  doc.moveTo(L + W - 220, y + 24).lineTo(L + W, y + 24).stroke();
  doc.font("Helvetica").fontSize(8).text("Signature of payor / authorized representative over printed name", L, y + 28, { width: 220 });
  doc.text("Signature of payee / authorized representative over printed name", L + W - 220, y + 28, { width: 220 });
  doc.end();
  return done;
}

module.exports = { VAT_RATE, EWT_CATEGORIES, codes, compute, checkEwt, netOf, quarterRange, quarterLines, linesBetween, quarterSummary, pdf2307 };
