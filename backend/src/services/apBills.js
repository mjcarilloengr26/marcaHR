const db = require("../db");
const P = require("./payments");
const { appTimezone } = require("./timezone");

// Accounts payable: supplier bills and how much of each is still owed.
//
// A bill is recorded when it arrives. It is paid through payment requests
// linked to it — one for the whole bill or several part payments — and the
// requests carry the bill's number as their invoice number, so the usual
// invoice checks (never ask for more than the bill, never pay it twice) apply
// unchanged. A bill's figures:
//   requested  live requests not yet paid (filed, approved, check issued)
//   paid       requests paid
//   balance    amount - paid               what is still owed
//   unrequested amount - requested - paid  what nobody has asked to pay yet
// Aging is the balance by how far past its due date the bill is.

const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
const BUCKETS = [
  { key: "current", label: "Not yet due" },
  { key: "d1_30", label: "1–30 days overdue" },
  { key: "d31_60", label: "31–60 days overdue" },
  { key: "d61_90", label: "61–90 days overdue" },
  { key: "d90", label: "Over 90 days overdue" },
];

async function today() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: await appTimezone(), year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const bucketOf = (overdue) => (overdue <= 0 ? "current" : overdue <= 30 ? "d1_30" : overdue <= 60 ? "d31_60" : overdue <= 90 ? "d61_90" : "d90");

const BILL_SQL = `
  SELECT b.id, b.supplier_id, s.name AS supplier_name, s.tin AS supplier_tin, b.bill_no, b.bill_date, b.due_date, b.amount, b.description,
         b.purchase_order_id, po.po_number, b.cost_center, b.status, b.file_name, b.file_mime,
         b.created_at, b.created_by, ${P.NAME_SQL("ce", "cu")} AS created_by_name, b.updated_at,
         b.cancelled_at, b.cancel_reason, ${P.NAME_SQL("xe", "xu")} AS cancelled_by_name,
         COALESCE((SELECT SUM(r.amount) FROM payment_requests r WHERE r.supplier_bill_id = b.id AND r.status IN ('pending','approved','issued')), 0) AS requested,
         COALESCE((SELECT SUM(r.amount) FROM payment_requests r WHERE r.supplier_bill_id = b.id AND r.status = 'paid'), 0) AS paid,
         (SELECT COUNT(*)::int FROM payment_requests r WHERE r.supplier_bill_id = b.id AND r.status NOT IN ('cancelled','rejected')) AS live_requests,
         (SELECT MAX(substr(r.paid_at, 1, 10)) FROM payment_requests r WHERE r.supplier_bill_id = b.id AND r.status = 'paid') AS last_paid_on
    FROM supplier_bills b
    JOIN suppliers s ON s.id = b.supplier_id
    LEFT JOIN purchase_orders po ON po.id = b.purchase_order_id
    LEFT JOIN users cu ON cu.id = b.created_by LEFT JOIN employees ce ON ce.id = cu.employee_id
    LEFT JOIN users xu ON xu.id = b.cancelled_by LEFT JOIN employees xe ON xe.id = xu.employee_id`;

function shape(b, asOf) {
  const amount = money(b.amount);
  const requested = money(b.requested);
  const paid = money(b.paid);
  const balance = b.status === "cancelled" ? 0 : money(amount - paid);
  const overdue = balance > 0 ? daysBetween(b.due_date, asOf) : 0;
  let state;
  if (b.status === "cancelled") state = "cancelled";
  else if (balance <= 0.005) state = "paid";
  else if (paid > 0) state = "part_paid";
  else if (requested > 0) state = "requested";
  else state = overdue > 0 ? "overdue" : "open";
  return {
    ...b,
    amount, requested, paid, balance,
    unrequested: b.status === "cancelled" ? 0 : money(Math.max(0, amount - requested - paid)),
    days_overdue: Math.max(0, overdue),
    days_to_due: balance > 0 ? -overdue : null,
    bucket: balance > 0 ? bucketOf(overdue) : null,
    state,
    has_file: Boolean(b.file_name),
  };
}

// The bills, filtered. status: open (anything still owed), paid, cancelled, all.
async function list({ status = "open", supplierId = null, q = "", asOf = null } = {}) {
  const day = asOf || (await today());
  const where = [];
  const args = [];
  if (supplierId) {
    where.push("b.supplier_id = ?");
    args.push(Number(supplierId));
  }
  if (q) {
    where.push("(lower(b.bill_no) LIKE ? OR lower(s.name) LIKE ? OR lower(COALESCE(b.description, '')) LIKE ?)");
    const like = `%${String(q).toLowerCase()}%`;
    args.push(like, like, like);
  }
  if (status === "cancelled") where.push("b.status = 'cancelled'");
  else if (status !== "all") where.push("b.status = 'open'");
  const rows = await db.prepare(`${BILL_SQL} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY b.due_date, b.id`).all(...args);
  let bills = rows.map((b) => shape(b, day));
  if (status === "open") bills = bills.filter((b) => b.balance > 0.005);
  if (status === "paid") bills = bills.filter((b) => b.state === "paid");
  return { as_of: day, bills };
}

async function one(id) {
  const b = await db.prepare(`${BILL_SQL} WHERE b.id = ?`).get(Number(id));
  return b ? shape(b, await today()) : null;
}

// Owed per supplier by age, with the totals and what falls due this week.
async function aging() {
  const { as_of, bills } = await list({ status: "open" });
  const bySupplier = new Map();
  const totals = Object.fromEntries(BUCKETS.map((x) => [x.key, 0]));
  for (const b of bills) {
    if (!bySupplier.has(b.supplier_id)) bySupplier.set(b.supplier_id, { supplier_id: b.supplier_id, name: b.supplier_name, bills: 0, total: 0, ...Object.fromEntries(BUCKETS.map((x) => [x.key, 0])) });
    const s = bySupplier.get(b.supplier_id);
    s[b.bucket] = money(s[b.bucket] + b.balance);
    s.total = money(s.total + b.balance);
    s.bills++;
    totals[b.bucket] = money(totals[b.bucket] + b.balance);
  }
  const total = money(Object.values(totals).reduce((t, v) => t + v, 0));
  const week = bills.filter((b) => b.days_to_due !== null && b.days_to_due >= 0 && b.days_to_due <= 7);
  const overdue = bills.filter((b) => b.days_overdue > 0);
  return {
    as_of,
    buckets: BUCKETS,
    suppliers: [...bySupplier.values()].sort((a, b) => b.total - a.total),
    totals: { ...totals, total, bills: bills.length },
    due_this_week: { count: week.length, amount: money(week.reduce((t, b) => t + b.balance, 0)), unrequested: money(week.reduce((t, b) => t + b.unrequested, 0)) },
    overdue: { count: overdue.length, amount: money(overdue.reduce((t, b) => t + b.balance, 0)), unrequested: money(overdue.reduce((t, b) => t + b.unrequested, 0)) },
  };
}

// The bill a request is filed against, checked: open, the same supplier, and
// something left to ask for. Returns the fields the request takes from it.
async function forRequest(billId, exceptRequestId = 0) {
  const b = await db.prepare(`${BILL_SQL} WHERE b.id = ?`).get(Number(billId));
  if (!b) return { error: "That supplier bill was not found" };
  if (b.status === "cancelled") return { error: `Bill ${b.bill_no} from ${b.supplier_name} was cancelled` };
  let used = money(Number(b.requested) + Number(b.paid));
  if (exceptRequestId) {
    const self = await db.prepare("SELECT amount FROM payment_requests WHERE id = ? AND supplier_bill_id = ? AND status NOT IN ('cancelled','rejected')").get(exceptRequestId, b.id);
    if (self) used = money(used - Number(self.amount));
  }
  const left = money(Number(b.amount) - used);
  if (left <= 0.005) return { error: `Bill ${b.bill_no} from ${b.supplier_name} is already fully requested or paid` };
  return { bill: b, left };
}

// Bills owed and not yet asked for that are overdue or fall due within `days`
// — the daily reminder to Finance. Returns how many it listed.
async function emailDueReminder(days = 7) {
  const { bills } = await list({ status: "open" });
  const due = bills.filter((b) => b.unrequested > 0.005 && b.days_to_due !== null && b.days_to_due <= days);
  if (!due.length) return 0;
  const to = await P.financeAndAdminEmails();
  if (!to.length) return 0;
  const company = (await db.prepare("SELECT company_name FROM branding_settings WHERE id = 1").get())?.company_name || "MARCA GROUP";
  const lines = [];
  for (const b of due) {
    const when = b.days_overdue > 0 ? `${b.days_overdue} day${b.days_overdue === 1 ? "" : "s"} OVERDUE` : b.days_to_due === 0 ? "due TODAY" : `due in ${b.days_to_due} day${b.days_to_due === 1 ? "" : "s"}`;
    lines.push(`  • ${b.supplier_name} — bill ${b.bill_no}, ${await P.amountText(b.unrequested)} not yet requested — ${when} (${b.due_date})`);
  }
  P.guardedMail({
    to,
    subject: `Supplier bills to pay: ${due.length} due or overdue`,
    text: `These supplier bills are overdue or fall due within ${days} days, and no payment request has been filed for them yet:\n\n${lines.join("\n")}\n\nFile the payment from Payments → Bills in ${company}.\n\n${company}`,
  });
  return due.length;
}

module.exports = { BUCKETS, list, one, aging, forRequest, emailDueReminder, today };
