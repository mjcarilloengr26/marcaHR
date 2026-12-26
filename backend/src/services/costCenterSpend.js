const { COUNTED_SQL } = require("./expenseScope");
const db = require("../db");

const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Spend is matched to a cost centre by folded name, not by a foreign key.
// expense_reports.cost_center has always been text and still holds whatever
// was typed before the list existed; matching on the name means those older
// reports keep counting instead of falling out of every total the moment a
// managed list appeared.
//
// Only counted statuses (see expenseScope): a refused claim is not spend, and
// a draft is somebody part-way through typing — neither should eat a budget.
// Petty cash vouchers count here too, by their own cost centre and date: the
// fund's replenishment request is left out of the payment figure below (it is
// not 'manual'), so each peso is counted once, when the custodian paid it.
const SPEND_SQL = `
  SELECT key, SUM(spent) AS spent, SUM(reports)::int AS reports
  FROM (
    SELECT LOWER(TRIM(r.cost_center)) AS key,
           COALESCE(SUM(i.amount), 0) AS spent,
           COUNT(DISTINCT r.id) AS reports
    FROM expense_reports r
    JOIN expense_items i ON i.report_id = r.id
    WHERE r.status IN ${COUNTED_SQL}
      AND COALESCE(TRIM(r.cost_center), '') <> ''
      AND substr(r.created_at, 1, 4) = ?
    GROUP BY 1
    UNION ALL
    SELECT LOWER(TRIM(v.cost_center)), COALESCE(SUM(v.amount), 0), 0
    FROM petty_cash_vouchers v
    WHERE v.status = 'active'
      AND COALESCE(TRIM(v.cost_center), '') <> ''
      AND substr(v.voucher_date, 1, 4) = ?
    GROUP BY 1
  ) x
  GROUP BY key`;

// Payment requests filed by hand against a cost centre count as well: a
// supplier bill paid through Payments is spend just as much as a receipt on an
// expense report. Requests made FROM an expense report or a cash advance are
// left out — that spending is already counted on the report — and so is a
// request returned for fixing or cancelled. Pending counts, as a submitted
// expense report does: the money has been asked for.
const PAYMENT_STATUSES_SQL = "('pending','approved','issued','paid')";
const PAY_SPEND_SQL = `
  SELECT LOWER(TRIM(r.cost_center)) AS key,
         COALESCE(SUM(r.amount), 0) AS spent,
         COUNT(*)::int AS requests
  FROM payment_requests r
  WHERE r.source = 'manual' AND r.category <> 'cash_advance'
    AND r.status IN ${PAYMENT_STATUSES_SQL}
    AND COALESCE(TRIM(r.cost_center), '') <> ''
    AND substr(r.created_at, 1, 4) = ?
  GROUP BY 1`;

// Lives in a service rather than in costcenters.routes.js because the Snapshot
// page rolls the same figures up into a single "N over allocation" line. Two
// copies of this join is exactly how the counted-status filter drifted before
// expenseScope was written, so there is one copy from the start this time.
async function withSpend(year) {
  const [centers, budgets, expenseSpend, paySpend] = await Promise.all([
    db.prepare("SELECT * FROM cost_centers ORDER BY name").all(),
    db.prepare("SELECT cost_center_id, amount FROM cost_center_budgets WHERE year = ?").all(year),
    db.prepare(SPEND_SQL).all(String(year), String(year)),
    db.prepare(PAY_SPEND_SQL).all(String(year)),
  ]);
  // One row per name: expense-report spend and payment spend side by side.
  const merged = new Map();
  for (const e of expenseSpend) merged.set(e.key, { key: e.key, expense_spent: Number(e.spent), reports: e.reports, payment_spent: 0, requests: 0 });
  for (const p of paySpend) {
    const m = merged.get(p.key) || { key: p.key, expense_spent: 0, reports: 0, payment_spent: 0, requests: 0 };
    m.payment_spent = Number(p.spent);
    m.requests = p.requests;
    merged.set(p.key, m);
  }
  const spend = [...merged.values()].map((m) => ({ ...m, spent: m.expense_spent + m.payment_spent }));

  const budgetById = new Map(budgets.map((b) => [b.cost_center_id, Number(b.amount)]));
  const spendByKey = new Map(spend.map((s) => [s.key, s]));

  const rows = centers.map((c) => {
    const hit = spendByKey.get(String(c.name).trim().toLowerCase());
    const spent = money(hit ? hit.spent : 0);
    const budget = money(budgetById.get(c.id) || 0);
    return {
      ...c,
      year,
      budget,
      spent,
      reports: hit ? hit.reports : 0,
      expense_spent: money(hit ? hit.expense_spent : 0),
      payment_spent: money(hit ? hit.payment_spent : 0),
      payment_requests: hit ? hit.requests : 0,
      remaining: money(budget - spent),
      // Null rather than 0 when nothing is allocated: "0% used" reads as
      // healthy, and an unbudgeted cost centre is not healthy, it is unknown.
      usedPercent: budget > 0 ? Math.round((spent / budget) * 1000) / 10 : null,
      overBudget: budget > 0 && spent > budget,
    };
  });

  // Spend booked against a name nobody has put on the list — an older report,
  // or a rename. Surfaced rather than silently dropped, because it is real
  // money that no budget is watching.
  const known = new Set(centers.map((c) => String(c.name).trim().toLowerCase()));
  const unassigned = spend
    .filter((s) => !known.has(s.key))
    .map((s) => ({ name: s.key, spent: money(s.spent), reports: s.reports, payment_requests: s.requests }));

  return { rows, unassigned };
}

// The one-line version the Snapshot needs: how much is allocated, how much has
// gone, and how many cost centres are in trouble or unwatched.
async function spendRollup(year) {
  const { rows, unassigned } = await withSpend(year);
  return {
    year,
    centers: rows.length,
    budget: money(rows.reduce((n, r) => n + r.budget, 0)),
    spent: money(rows.reduce((n, r) => n + r.spent, 0) + unassigned.reduce((n, u) => n + u.spent, 0)),
    overBudget: rows.filter((r) => r.overBudget).length,
    // Allocated nothing at all: their spend is real but nothing is measuring it.
    unbudgeted: rows.filter((r) => r.budget === 0).length,
    unmatched: {
      names: unassigned.length,
      spent: money(unassigned.reduce((n, u) => n + u.spent, 0)),
    },
  };
}

// The budget check for one payment request: the cost centre's budget for the
// year, what is already spent or asked for (leaving this request out), and
// where this request would take it. Null when the name is not a cost centre
// on the list or nothing is budgeted for it — there is nothing to check.
async function budgetCheck(costCenter, year, amount, exceptRequestId = 0) {
  const key = String(costCenter || "").trim().toLowerCase();
  if (!key) return null;
  const { rows } = await withSpend(year);
  const row = rows.find((r) => String(r.name).trim().toLowerCase() === key);
  if (!row) return { center: null, name: costCenter, budget: 0, known: false };
  let spent = row.spent;
  if (exceptRequestId) {
    const self = await db
      .prepare(`SELECT amount FROM payment_requests WHERE id = ? AND source = 'manual' AND status IN ${PAYMENT_STATUSES_SQL} AND LOWER(TRIM(cost_center)) = ? AND substr(created_at, 1, 4) = ?`)
      .get(exceptRequestId, key, String(year));
    if (self) spent = money(spent - Number(self.amount));
  }
  const after = money(spent + Number(amount || 0));
  return {
    center: row.id,
    name: row.name,
    known: true,
    year,
    budget: row.budget,
    spent,
    amount: money(amount),
    after,
    remaining_before: money(row.budget - spent),
    budgeted: row.budget > 0,
    over: row.budget > 0 && after > row.budget + 0.001,
    over_by: row.budget > 0 ? money(Math.max(0, after - row.budget)) : 0,
  };
}

module.exports = { withSpend, spendRollup, budgetCheck, money, PAYMENT_STATUSES_SQL };
