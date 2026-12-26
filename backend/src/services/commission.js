const db = require("../db");
const { withRollup } = require("./projectRollup");

// Sales commission.
//
//   commission = tier rate × amount collected
//
// The tier comes from the project's profit margin — contract value less every
// cost the Projects page counts against the job (purchase orders, expense
// reports including SOP, stock issued) — so the margin here is the same figure
// the Projects register shows. The base is what the customer has actually paid,
// receipt by receipt, so nothing is earned before the money arrives and a part
// payment earns part of the commission.
//
// Who earns it: the owner of the order the invoice was raised from. An invoice
// with no order is shared among the owners of the project's orders by order
// value; with no orders at all it is listed as "no salesperson" for an Admin to
// sort out rather than credited to a guess.
//
// The margin is the project's margin today. It moves as costs land, so a
// receipt from March is re-rated if a late supplier bill pushes the job into a
// lower tier — the summary always shows commission on today's numbers.

const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const DEFAULT_TIERS = [
  { from: 10, to: 29.99, rate: 0.5 },
  { from: 30, to: 50, rate: 1 },
  { from: 50.01, to: null, rate: 2 },
];

async function settings() {
  const row = await db.prepare("SELECT * FROM commission_settings WHERE id = 1").get();
  const tiers = row?.tiers ? (typeof row.tiers === "string" ? JSON.parse(row.tiers) : row.tiers) : DEFAULT_TIERS;
  return {
    tiers: tiers.map((t) => ({ from: Number(t.from), to: t.to == null ? null : Number(t.to), rate: Number(t.rate) })),
    exclude_vat: row ? Boolean(row.exclude_vat) : true,
    count_withholding: row ? Boolean(row.count_withholding) : true,
    updated_at: row?.updated_at || null,
    updated_by: row?.updated_by || null,
  };
}

// Tiers as typed by an Admin: from/to margin % (two decimals, both inclusive),
// the last one may be open-ended. Refused when two overlap, because a margin
// that fits two tiers has no single answer.
function checkTiers(input) {
  if (!Array.isArray(input) || input.length === 0) return { error: "Add at least one tier" };
  if (input.length > 12) return { error: "At most 12 tiers" };
  const num = (v) => (v === "" || v === null || v === undefined ? null : Number(String(v).replace(/,/g, "")));
  const tiers = [];
  for (const [i, t] of input.entries()) {
    const from = num(t.from);
    const to = num(t.to);
    const rate = num(t.rate);
    const n = i + 1;
    if (from === null || !Number.isFinite(from)) return { error: `Tier ${n}: enter the margin it starts at` };
    if (to !== null && !Number.isFinite(to)) return { error: `Tier ${n}: the margin it ends at is not a number` };
    if (rate === null || !Number.isFinite(rate) || rate < 0 || rate > 100) return { error: `Tier ${n}: the commission must be 0 to 100%` };
    if (from < -1000 || from > 1000 || (to !== null && (to < -1000 || to > 1000))) return { error: `Tier ${n}: margin out of range` };
    if (to !== null && to < from) return { error: `Tier ${n}: it ends below where it starts` };
    tiers.push({ from: round2(from), to: to === null ? null : round2(to), rate: Math.round(rate * 1000) / 1000 });
  }
  tiers.sort((a, b) => a.from - b.from);
  for (let i = 1; i < tiers.length; i++) {
    const prev = tiers[i - 1];
    if (prev.to === null || prev.to >= tiers[i].from) {
      return { error: `Tiers overlap: ${prev.from}%${prev.to === null ? " and up" : `–${prev.to}%`} and ${tiers[i].from}% onwards` };
    }
  }
  return { tiers };
}

// The rate for a margin, matched at two decimals like the tiers are typed.
function rateFor(marginPercent, tiers) {
  if (marginPercent === null || marginPercent === undefined || !Number.isFinite(marginPercent)) return null;
  const m = round2(marginPercent);
  const t = tiers.find((x) => m >= x.from && (x.to === null || m <= x.to));
  return t ? t.rate : 0;
}

const RECEIPTS_SQL = `
  SELECT rc.id, rc.invoice_id, rc.kind, rc.amount, rc.received_on, rc.reference,
         i.invoice_number, i.project_id, i.order_id, i.customer_name, i.vat_rate, i.currency, i.fx_rate,
         o.owner_id AS order_owner_id, o.order_number
  FROM invoice_receipts rc
  JOIN invoices i ON i.id = rc.invoice_id
  LEFT JOIN orders o ON o.id = i.order_id AND o.status <> 'cancelled'
  WHERE i.status <> 'cancelled' AND rc.kind IN ('payment', 'withholding')
    AND rc.received_on >= ? AND rc.received_on <= ?
  ORDER BY rc.received_on, rc.id`;

const PROJECT_OWNERS_SQL = `
  SELECT project_id, owner_id, COALESCE(SUM(amount), 0) AS value
  FROM orders
  WHERE project_id IS NOT NULL AND owner_id IS NOT NULL AND status <> 'cancelled'
  GROUP BY project_id, owner_id`;

// SOP spending not yet tied to a job: it reduces no project's margin, so the
// commission on whatever job it was for is too high until someone links it.
const SOP_UNLINKED_SQL = `
  SELECT COUNT(DISTINCT r.id)::int AS reports, COALESCE(SUM(i.amount), 0) AS amount
  FROM expense_items i
  JOIN expense_reports r ON r.id = i.report_id
  WHERE r.project_id IS NULL AND lower(btrim(COALESCE(i.category, ''))) = 'sop'
    AND r.status IN ('submitted', 'approved', 'reimbursed')`;

async function employeeNames(ids) {
  if (!ids.length) return new Map();
  const rows = await db
    .prepare(`SELECT id, first_name || ' ' || last_name AS name, position FROM employees WHERE id IN (${ids.map(() => "?").join(",")})`)
    .all(...ids);
  return new Map(rows.map((r) => [r.id, r]));
}

// Every commission line in a date range: one per receipt per salesperson.
async function lines(from, to) {
  const [cfg, projects, receipts, owners] = await Promise.all([
    settings(),
    withRollup(),
    db.prepare(RECEIPTS_SQL).all(from, to),
    db.prepare(PROJECT_OWNERS_SQL).all(),
  ]);
  const projectBy = new Map(projects.map((p) => [p.id, p]));
  const ownersBy = new Map();
  for (const o of owners) {
    if (!ownersBy.has(o.project_id)) ownersBy.set(o.project_id, []);
    ownersBy.get(o.project_id).push({ owner_id: o.owner_id, value: Number(o.value) });
  }

  const out = [];
  for (const r of receipts) {
    if (r.kind === "withholding" && !cfg.count_withholding) continue;
    const fx = r.currency === "USD" ? Number(r.fx_rate) || null : 1;
    const gross = money(Number(r.amount) * (fx || 1));
    const vat = Number(r.vat_rate) || 0;
    const base = cfg.exclude_vat && vat > 0 ? money(gross / (1 + vat / 100)) : gross;

    const p = r.project_id ? projectBy.get(r.project_id) : null;
    const contract = p ? Number(p.contract_value) : 0;
    const spent = p ? Number(p.spend.total) : 0;
    const marginPercent = p && contract > 0 ? ((contract - spent) / contract) * 100 : null;
    const rate = rateFor(marginPercent, cfg.tiers);
    let problem = null;
    if (!p) problem = "no_project";
    else if (contract <= 0) problem = "no_contract_value";
    else if (r.currency === "USD" && !fx) problem = "no_fx_rate";

    // Split among salespeople.
    let shares;
    if (r.order_owner_id) shares = [{ owner_id: r.order_owner_id, share: 1 }];
    else {
      const list = (p && ownersBy.get(p.id)) || [];
      const total = list.reduce((n, o) => n + o.value, 0);
      shares = total > 0 ? list.map((o) => ({ owner_id: o.owner_id, share: o.value / total })) : list.length ? list.map((o) => ({ owner_id: o.owner_id, share: 1 / list.length })) : [{ owner_id: null, share: 1 }];
    }

    for (const s of shares) {
      const shareBase = money(base * s.share);
      const commission = rate && !problem ? money((shareBase * rate) / 100) : 0;
      out.push({
        receipt_id: r.id,
        received_on: r.received_on,
        kind: r.kind,
        reference: r.reference,
        invoice_id: r.invoice_id,
        invoice_number: r.invoice_number,
        customer_name: r.customer_name,
        order_number: r.order_number || null,
        project_id: p ? p.id : null,
        project: p ? `${p.code} — ${p.name}` : null,
        salesperson_id: s.owner_id,
        share: Math.round(s.share * 10000) / 10000,
        collected: money(gross * s.share),
        base: shareBase,
        margin_percent: marginPercent === null ? null : round2(marginPercent),
        rate: problem ? null : rate,
        commission,
        problem,
      });
    }
  }
  return { cfg, lines: out };
}

const BUCKET = (line) => (!line.salesperson_id ? "unassigned" : String(line.salesperson_id));

// Admin view: per salesperson, with the lines behind each total, and what is
// keeping commission from being worked out.
async function summary(from, to) {
  const { cfg, lines: all } = await lines(from, to);
  const ids = [...new Set(all.map((l) => l.salesperson_id).filter(Boolean))];
  const names = await employeeNames(ids);
  const groups = new Map();
  for (const l of all) {
    const k = BUCKET(l);
    if (!groups.has(k)) {
      const e = l.salesperson_id ? names.get(l.salesperson_id) : null;
      groups.set(k, { salesperson_id: l.salesperson_id, name: e ? e.name : "No salesperson", position: e?.position || null, collected: 0, base: 0, commission: 0, receipts: 0, lines: [] });
    }
    const g = groups.get(k);
    g.collected = money(g.collected + l.collected);
    g.base = money(g.base + l.base);
    g.commission = money(g.commission + l.commission);
    g.receipts += 1;
    g.lines.push(l);
  }
  const people = [...groups.values()].sort((a, b) => (a.salesperson_id ? 0 : 1) - (b.salesperson_id ? 0 : 1) || b.commission - a.commission);
  const sop = await db.prepare(SOP_UNLINKED_SQL).get();
  const problems = {
    no_project: all.filter((l) => l.problem === "no_project").length,
    no_contract_value: all.filter((l) => l.problem === "no_contract_value").length,
    no_fx_rate: all.filter((l) => l.problem === "no_fx_rate").length,
    no_salesperson: all.filter((l) => !l.salesperson_id).length,
    below_tiers: all.filter((l) => !l.problem && l.rate === 0).length,
    sop_unlinked: { reports: sop.reports, amount: money(sop.amount) },
  };
  return {
    from,
    to,
    settings: cfg,
    people,
    totals: {
      collected: money(people.reduce((n, p) => n + p.collected, 0)),
      base: money(people.reduce((n, p) => n + p.base, 0)),
      commission: money(people.reduce((n, p) => n + p.commission, 0)),
      receipts: all.length,
    },
    problems,
  };
}

// A salesperson's own view: what they earned and on which payments, without
// the tiers, margins, rates or anybody else's figures.
async function mine(employeeId, from, to) {
  const { lines: all } = await lines(from, to);
  const own = all
    .filter((l) => l.salesperson_id === employeeId && !l.problem && l.commission > 0)
    .map((l) => ({
      received_on: l.received_on,
      invoice_number: l.invoice_number,
      customer_name: l.customer_name,
      project: l.project,
      order_number: l.order_number,
      collected: l.collected,
      commission: l.commission,
    }));
  return {
    from,
    to,
    lines: own,
    total: money(own.reduce((n, l) => n + l.commission, 0)),
    collected: money(own.reduce((n, l) => n + l.collected, 0)),
  };
}

// Calendar range for year + optional month (1–12) or quarter (1–4).
function periodRange({ year, month, quarter }) {
  const y = Number(year);
  if (!Number.isInteger(y) || y < 2000 || y > 2100) return { error: "Pick a year" };
  const pad = (n) => String(n).padStart(2, "0");
  const last = (yy, mm) => new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  if (month) {
    const m = Number(month);
    if (!Number.isInteger(m) || m < 1 || m > 12) return { error: "Month must be 1 to 12" };
    return { from: `${y}-${pad(m)}-01`, to: `${y}-${pad(m)}-${pad(last(y, m))}` };
  }
  if (quarter) {
    const q = Number(quarter);
    if (!Number.isInteger(q) || q < 1 || q > 4) return { error: "Quarter must be 1 to 4" };
    const m1 = (q - 1) * 3 + 1;
    return { from: `${y}-${pad(m1)}-01`, to: `${y}-${pad(m1 + 2)}-${pad(last(y, m1 + 2))}` };
  }
  return { from: `${y}-01-01`, to: `${y}-12-31` };
}

module.exports = { DEFAULT_TIERS, settings, checkTiers, rateFor, lines, summary, mine, periodRange };
