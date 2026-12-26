const { Pool, types } = require("pg");

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is required (a Postgres connection string, e.g. from Supabase)");
}

// node-postgres returns BIGINT (COUNT(*), etc.) and NUMERIC/DECIMAL columns as
// strings by default, to avoid silently losing precision on values too large
// for a JS double. This app's counts and money amounts never approach that
// range, and leaving them as strings is far more dangerous in practice: doing
// arithmetic like `count1 + count2` silently string-concatenates instead of
// adding ("1" + "3" -> "13"), and `count === 0` is always false against a
// string. That exact bug class produced garbled funnel totals across the
// Sales/Overview dashboards and let expense reports with zero items bypass a
// submit-time validation check. Parsing both types as real numbers globally,
// once, here — rather than remembering Number(...) at every call site — is
// what actually prevents this bug from being reintroduced by future code.
types.setTypeParser(20, (val) => parseInt(val, 10)); // int8 / bigint (COUNT(*), SUM(integer), etc.)
types.setTypeParser(1700, (val) => parseFloat(val)); // numeric / decimal

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  // Supabase is a network round-trip away and opening a fresh TLS Postgres
  // connection to it costs roughly a second. The default idleTimeoutMillis
  // (10s) meant a quiet minute was enough to throw the connection away, so
  // the next request — very often someone signing in — paid that second
  // before its first query even ran. Hold connections open instead, and keep
  // the TCP socket alive so an idle one is not dropped by anything in between.
  keepAlive: true,
  idleTimeoutMillis: 0,
  // Supabase's session-mode pooler allows 15 client connections in total, and
  // holding connections open (above) means an instance keeps its whole
  // allocation for as long as it runs. Two instances therefore have to fit
  // inside 15 — and they routinely coexist, because a deploy runs the new
  // instance before retiring the old one. At 10 each that overlap exhausted
  // the pooler and every request failed; 5 leaves room for the overlap plus a
  // migration or a psql session.
  max: 5,
});

// Holding idle connections open means a connection killed at the far end (a
// Supabase restart, a network blip) surfaces as an error on the pool rather
// than on any one query — and an unhandled one of those takes the whole
// process down. pg has already discarded the bad client by the time this
// fires, so logging is all that is needed; the next query opens a fresh one.
pool.on("error", (err) => {
  console.error("Postgres pool error (idle client discarded):", err.message);
});

// Every route file was written against node:sqlite's synchronous
// db.prepare(sql).get/all/run(...params) shape. Rather than rewrite every
// query across ~20 route files into a different API, this shim keeps that
// exact call shape but backs it with Postgres — callers just need to await
// the result now (get/all/run all return promises).
//
// currentExecutor lets db.transaction() route every query issued inside its
// callback through one checked-out client instead of the shared pool, so
// multi-statement writes are actually atomic. Safe as plain module state
// because Node is single-threaded and every transaction() call is awaited to
// completion (BEGIN...COMMIT/ROLLBACK) before the next statement runs — two
// transactions can't interleave and stomp on this variable.
let currentExecutor = pool;

// SQLite placeholders are positional "?"; Postgres wants "$1, $2, ...".
function toPgParams(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

function prepare(sql) {
  const pgSql = toPgParams(sql);
  // node:sqlite's .run() returns lastInsertRowid for INSERTs; Postgres has no
  // equivalent, so auto-append RETURNING id to any INSERT that doesn't
  // already have one. Every table in this schema has an `id` primary key, so
  // this is safe everywhere .run() is used for an insert.
  const isPlainInsert = /^\s*insert/i.test(sql) && !/returning/i.test(sql);
  const runSql = isPlainInsert ? `${pgSql} RETURNING id` : pgSql;
  return {
    async get(...params) {
      const { rows } = await currentExecutor.query(pgSql, params);
      return rows[0];
    },
    async all(...params) {
      const { rows } = await currentExecutor.query(pgSql, params);
      return rows;
    },
    async run(...params) {
      const { rows, rowCount } = await currentExecutor.query(runSql, params);
      return { lastInsertRowid: rows[0]?.id, changes: rowCount };
    },
  };
}

const db = {
  prepare,
  async exec(sql) {
    await currentExecutor.query(sql);
  },
  transaction(fn) {
    return async (...args) => {
      const client = await pool.connect();
      const prevExecutor = currentExecutor;
      currentExecutor = client;
      try {
        await client.query("BEGIN");
        const result = await fn(...args);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        currentExecutor = prevExecutor;
        client.release();
      }
    };
  },
};

// Schema is created fresh against Supabase (no pre-existing production data
// to migrate), so this is the final table shape directly — no need to carry
// the historical ALTER TABLE patches that accumulated over the SQLite era.
// "TEXT ... DEFAULT to_char(now() AT TIME ZONE 'UTC', ...)" keeps timestamp
// columns as plain UTC-formatted strings in exactly the shape the app's JS
// already parses everywhere (e.g. "2026-08-07 03:15:59"), rather than
// switching to native Postgres timestamp types and having to touch every
// date-handling call site across the app.
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS departments (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT
);

CREATE TABLE IF NOT EXISTS locations (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  lat DOUBLE PRECISION NOT NULL,
  lng DOUBLE PRECISION NOT NULL,
  radius_meters NUMERIC(14,3) NOT NULL DEFAULT 1000,
  address TEXT
);

CREATE TABLE IF NOT EXISTS employees (
  id SERIAL PRIMARY KEY,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  phone TEXT,
  department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL,
  location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL,
  position TEXT,
  manager_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  hire_date TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  base_salary NUMERIC(14,2) DEFAULT 0,
  address TEXT,
  photo TEXT,
  deduction_sss NUMERIC(14,2) NOT NULL DEFAULT 0,
  deduction_hdmf NUMERIC(14,2) NOT NULL DEFAULT 0,
  deduction_philhealth NUMERIC(14,2) NOT NULL DEFAULT 0,
  deduction_taxes NUMERIC(14,2) NOT NULL DEFAULT 0,
  deduction_loans NUMERIC(14,2) NOT NULL DEFAULT 0,
  deduction_cash_advances NUMERIC(14,2) NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('admin','hr','employee')),
  employee_id INTEGER REFERENCES employees(id) ON DELETE CASCADE,
  terms_version TEXT,
  terms_accepted_at TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS leave_types (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  default_days_per_year INTEGER NOT NULL DEFAULT 0,
  -- Whether a day of this leave is deducted from pay.
  --
  -- A flag rather than matching the name against "no pay", because this
  -- decides money: renaming a type would silently start paying for days that
  -- should not be paid, and nobody would find out until a payslip was
  -- questioned. It also lets a second unpaid type exist — suspension, extended
  -- absence — without teaching payroll another spelling.
  is_unpaid BOOLEAN NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS leave_balances (
  id SERIAL PRIMARY KEY,
  employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  leave_type_id INTEGER NOT NULL REFERENCES leave_types(id) ON DELETE CASCADE,
  year INTEGER NOT NULL,
  allocated_days NUMERIC(14,3) NOT NULL DEFAULT 0,
  used_days NUMERIC(14,3) NOT NULL DEFAULT 0,
  UNIQUE(employee_id, leave_type_id, year)
);

CREATE TABLE IF NOT EXISTS leave_requests (
  id SERIAL PRIMARY KEY,
  employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  leave_type_id INTEGER NOT NULL REFERENCES leave_types(id) ON DELETE CASCADE,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  days NUMERIC(14,3) NOT NULL,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','cancelled')),
  reviewed_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  review_note TEXT,
  attachment_name TEXT,
  attachment_type TEXT,
  attachment_data TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS attendance (
  id SERIAL PRIMARY KEY,
  employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'present' CHECK(status IN ('present','absent','late','half_day','leave')),
  clock_in TEXT,
  clock_out TEXT,
  clock_in_lat DOUBLE PRECISION,
  clock_in_lng DOUBLE PRECISION,
  clock_in_accuracy NUMERIC(14,3),
  clock_in_distance_m NUMERIC(14,3),
  clock_out_lat DOUBLE PRECISION,
  clock_out_lng DOUBLE PRECISION,
  clock_out_accuracy NUMERIC(14,3),
  clock_out_distance_m NUMERIC(14,3),
  clock_in_photo TEXT,
  clock_out_photo TEXT,
  note TEXT,
  UNIQUE(employee_id, date)
);

CREATE TABLE IF NOT EXISTS payroll_records (
  id SERIAL PRIMARY KEY,
  employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  period_month INTEGER NOT NULL,
  period_year INTEGER NOT NULL,
  base_salary NUMERIC(14,2) NOT NULL DEFAULT 0,
  bonuses NUMERIC(14,2) NOT NULL DEFAULT 0,
  overtime_pay NUMERIC(14,2) NOT NULL DEFAULT 0,
  night_differential_pay NUMERIC(14,2) NOT NULL DEFAULT 0,
  deductions NUMERIC(14,2) NOT NULL DEFAULT 0,
  deduction_sss NUMERIC(14,2) NOT NULL DEFAULT 0,
  deduction_hdmf NUMERIC(14,2) NOT NULL DEFAULT 0,
  deduction_philhealth NUMERIC(14,2) NOT NULL DEFAULT 0,
  deduction_taxes NUMERIC(14,2) NOT NULL DEFAULT 0,
  deduction_loans NUMERIC(14,2) NOT NULL DEFAULT 0,
  deduction_cash_advances NUMERIC(14,2) NOT NULL DEFAULT 0,
  net_pay NUMERIC(14,2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','finalized','paid')),
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE(employee_id, period_month, period_year)
);

CREATE TABLE IF NOT EXISTS board_columns (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS board_cards (
  id SERIAL PRIMARY KEY,
  column_id INTEGER NOT NULL REFERENCES board_columns(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  due_date TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

-- A card can be assigned to multiple employees (or all of them) at once, so
-- assignment is many-to-many rather than the single employee_id column above
-- (kept in place, unused going forward, rather than dropped).
CREATE TABLE IF NOT EXISTS board_card_assignees (
  id SERIAL PRIMARY KEY,
  card_id INTEGER NOT NULL REFERENCES board_cards(id) ON DELETE CASCADE,
  employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  UNIQUE (card_id, employee_id)
);

CREATE TABLE IF NOT EXISTS expense_reports (
  id SERIAL PRIMARY KEY,
  employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  expense_type TEXT,
  cash_advance_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  cost_center TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','submitted','approved','rejected','reimbursed')),
  notes TEXT,
  reviewed_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  review_note TEXT,
  submitted_at TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

-- Money released to an employee, tracked in its own right so one advance can
-- be liquidated by several reports and carry a running balance until it is
-- settled. Before this, the advance lived on the report itself, which meant a
-- single PHP 100,000 release had to be liquidated in one submission or not at
-- all, and unused cash could only sit forever as "due to company".
--
-- The balance is never stored. outstanding = amount - returned - liquidated,
-- computed on read from the linked reports, because a stored copy is a second
-- source of truth that drifts the first time a report is edited.
--
-- A negative outstanding is the employee having spent more than they were
-- given: that excess is a reimbursement owed back to them against this same
-- advance, not a separate claim.
CREATE TABLE IF NOT EXISTS cash_advances (
  id SERIAL PRIMARY KEY,
  reference TEXT NOT NULL UNIQUE,
  employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  date_released TEXT NOT NULL,
  purpose TEXT,
  cost_center TEXT,
  -- Cash handed back unspent. Cumulative rather than one row per hand-back:
  -- the audit log records each change, and a returns table is more machinery
  -- than a figure that moves a handful of times needs.
  returned_amount NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (returned_amount >= 0),
  -- Requesting money and holding money are different states, so an advance is
  -- routed for approval before it exists as cash: 'pending' is asked for,
  -- 'open' is approved and released, 'rejected' was refused. 'settled' is a
  -- human decision rather than a computed one — an advance can be fully
  -- liquidated on paper while a receipt is still being chased.
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK(status IN ('pending','open','rejected','settled','cancelled')),
  decided_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  decided_at TEXT,
  decision_note TEXT,
  -- Who squared the advance off, and when. Approving an advance and settling
  -- it are different acts by different people at different times, so settling
  -- gets its own name rather than sharing decided_by: the question asked of a
  -- closed advance is who accounted for the money, not who allowed it.
  settled_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  settled_at TEXT,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  created_by INTEGER REFERENCES employees(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_cash_advances_employee ON cash_advances(employee_id);

CREATE TABLE IF NOT EXISTS expense_items (
  id SERIAL PRIMARY KEY,
  report_id INTEGER NOT NULL REFERENCES expense_reports(id) ON DELETE CASCADE,
  expense_date TEXT NOT NULL,
  category TEXT,
  description TEXT,
  amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  receipt_ref TEXT,
  receipt_name TEXT,
  receipt_type TEXT,
  receipt_data TEXT
);

-- The customer as a record rather than a string. Before this, the name was
-- retyped on every deal, order, work order, invoice and project, so the same
-- company existed several times over under slightly different spellings and
-- there was nowhere to keep an email, a TIN or payment terms. Billing needs
-- all three, and "what have we invoiced this customer" needs the identity.
CREATE TABLE IF NOT EXISTS customers (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  -- Where invoices go. Nullable because a customer can exist long before
  -- anyone has an address for them, and refusing to record the customer until
  -- someone does would just push the name back into free text.
  email TEXT,
  -- Everyone else who should receive a copy: accounts payable, the project
  -- manager, a shared mailbox. Kept separate from the primary rather than as
  -- one list, because an invoice is addressed TO somebody — that is who is
  -- being asked to pay — and the rest are copied.
  cc_emails TEXT[] NOT NULL DEFAULT '{}',
  contact_person TEXT,
  phone TEXT,
  billing_address TEXT,
  -- Required on a Philippine sales invoice, so it belongs on the customer
  -- rather than being retyped per invoice.
  tin TEXT,
  -- Drives the invoice due date instead of it being guessed each time.
  payment_terms_days INTEGER NOT NULL DEFAULT 30,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','inactive')),
  notes TEXT,
  created_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS deals (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  value NUMERIC(14,2) NOT NULL DEFAULT 0,
  stage TEXT NOT NULL DEFAULT 'lead' CHECK(stage IN ('lead','qualified','proposal','negotiation','won','lost')),
  owner_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  expected_close_date TEXT,
  notes TEXT,
  competitor TEXT,
  -- When the deal last moved stage. "Days in stage" is the question a pipeline
  -- review actually asks, and created_at cannot answer it: a deal opened in
  -- January and pushed to Proposal yesterday is not a stale proposal.
  stage_changed_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS orders (
  id SERIAL PRIMARY KEY,
  order_number TEXT NOT NULL UNIQUE,
  customer_name TEXT NOT NULL,
  amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'placed' CHECK(status IN ('placed','processing','shipped','delivered','cancelled')),
  created_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  status_changed_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  status_changed_at TEXT,
  owner_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  deal_id INTEGER UNIQUE REFERENCES deals(id) ON DELETE SET NULL,
  order_date TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD'),
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS sales_targets (
  id SERIAL PRIMARY KEY,
  employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  period_type TEXT NOT NULL DEFAULT 'monthly' CHECK(period_type IN ('monthly','quarterly','yearly')),
  period_year INTEGER NOT NULL,
  period_index INTEGER NOT NULL DEFAULT 0,
  target_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE(employee_id, period_type, period_year, period_index)
);

CREATE TABLE IF NOT EXISTS work_orders (
  id SERIAL PRIMARY KEY,
  work_order_number TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  description TEXT,
  address TEXT,
  order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
  assigned_to INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  priority TEXT NOT NULL DEFAULT 'medium' CHECK(priority IN ('low','medium','high','urgent')),
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','assigned','in_progress','completed','cancelled')),
  created_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  status_changed_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  status_changed_at TEXT,
  scheduled_date TEXT,
  completed_at TEXT,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS invoices (
  id SERIAL PRIMARY KEY,
  invoice_number TEXT NOT NULL UNIQUE,
  order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL,
  amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','sent','paid','overdue','cancelled')),
  -- Amounts here are VAT-inclusive, matching how orders are quoted. The rate
  -- is stored per invoice rather than read from a setting, so an invoice
  -- issued today still shows the VAT that was actually charged if the rate
  -- ever changes. Zero-rated and exempt sales use 0.
  vat_rate NUMERIC(5,2) NOT NULL DEFAULT 12,
  created_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  status_changed_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  status_changed_at TEXT,
  issue_date TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD'),
  due_date TEXT,
  paid_date TEXT,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

-- What the invoice is actually charging for. Until now an invoice was a single
-- amount with no breakdown, which is fine for an internal record and useless
-- as a document to send a customer.
--
-- Items are optional: the sixteen invoices that predate this have none, and an
-- invoice with no items keeps the amount that was typed on it. Where items do
-- exist they are the source of truth and the invoice total is recalculated
-- from them, so the two can never disagree.
CREATE TABLE IF NOT EXISTS invoice_items (
  id SERIAL PRIMARY KEY,
  invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  description TEXT NOT NULL,
  quantity NUMERIC(14,2) NOT NULL DEFAULT 1,
  -- "lot", "pc", "m", "day" — whatever the trade uses. Free text on purpose.
  unit TEXT,
  unit_price NUMERIC(14,2) NOT NULL DEFAULT 0,
  -- Stored rather than derived on read, so exports and totals agree to the
  -- centavo with what the customer was shown. Always computed server-side.
  amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE INDEX IF NOT EXISTS invoice_items_invoice_idx ON invoice_items(invoice_id);

CREATE TABLE IF NOT EXISTS purchase_orders (
  id SERIAL PRIMARY KEY,
  po_number TEXT NOT NULL UNIQUE,
  vendor_name TEXT NOT NULL,
  description TEXT,
  amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','submitted','approved','received','cancelled')),
  requested_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  -- What the purchase was for. Completes the chain the rest of the app already
  -- has — opportunity to order to work order — so spend can be traced back to
  -- the job that caused it. Nullable on purpose: office supplies and general
  -- overheads are real purchases with no job behind them, and forcing a link
  -- would only produce a fake one.
  work_order_id INTEGER REFERENCES work_orders(id) ON DELETE SET NULL,
  -- The vendor's own quotation number, as printed on their quote. Ours is
  -- po_number; theirs is this. Without it, matching a delivery or an invoice
  -- back to what was actually quoted means digging through email.
  quote_reference TEXT,
  -- Who signed the spend off, and when. requested_by above already records who
  -- raised it, so together they answer the two questions an audit asks of any
  -- purchase: who wanted this, and who agreed to pay for it.
  approved_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  approved_at TEXT,
  order_date TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD'),
  expected_delivery_date TEXT,
  received_date TEXT,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS inventory_items (
  id SERIAL PRIMARY KEY,
  sku TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  category TEXT,
  unit TEXT NOT NULL DEFAULT 'pcs',
  quantity_on_hand NUMERIC(14,3) NOT NULL DEFAULT 0,
  reorder_level NUMERIC(14,3) NOT NULL DEFAULT 0,
  unit_cost NUMERIC(14,2) NOT NULL DEFAULT 0,
  unit_price NUMERIC(14,2) NOT NULL DEFAULT 0,
  location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS inventory_transactions (
  id SERIAL PRIMARY KEY,
  item_id INTEGER NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK(type IN ('in','out','adjustment')),
  quantity NUMERIC(14,3) NOT NULL,
  reason TEXT,
  reference TEXT,
  created_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS inventory_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  alarm_threshold_percent NUMERIC(14,3) NOT NULL DEFAULT 20,
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS attendance_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  face_recognition_enabled INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

-- Time-boxed page access: lets an admin give one user access to one page
-- (e.g. Inventory) until expires_at, after which it simply stops matching the
-- "active grant" query and access reverts to whatever their role allows.
-- Nothing needs to run on a schedule to revoke it. role_label is a free-text
-- name for the arrangement ("Inventory Staff") shown in the admin list.
-- Enforced server-side in middleware/auth.js, not just in the UI.
CREATE TABLE IF NOT EXISTS page_access_grants (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  page_key TEXT NOT NULL,
  role_label TEXT,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_page_access_grants_user ON page_access_grants(user_id);

-- The cost centres the company books spend against, and what each is allowed
-- to spend in a year. Kept as a managed list rather than the free text the
-- expense form used to accept: "Engineering" and "engineering" were two cost
-- centres as far as any total was concerned, and a budget cannot be checked
-- against spend that is spelled three ways.
--
-- Names are matched case-insensitively by the unique index, so a second
-- spelling cannot be created at all.
CREATE TABLE IF NOT EXISTS cost_centers (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  code TEXT,
  -- Retired rather than deleted: spend already booked against a cost centre
  -- has to keep reporting even after the company stops using it.
  active BOOLEAN NOT NULL DEFAULT true,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_cost_centers_name ON cost_centers(LOWER(TRIM(name)));

-- One allocation per cost centre per year. A year of its own rather than a
-- single "budget" column, because last year's figure is what this year's
-- overspend is judged against and overwriting it loses that.
CREATE TABLE IF NOT EXISTS cost_center_budgets (
  id SERIAL PRIMARY KEY,
  cost_center_id INTEGER NOT NULL REFERENCES cost_centers(id) ON DELETE CASCADE,
  year INTEGER NOT NULL,
  amount NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (amount >= 0),
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE(cost_center_id, year)
);

-- One row per pair per day, written whenever the header reads a live rate.
-- The provider only returns the latest figure, so a day-on-day comparison has
-- to come from our own history. Snapshots are kept from the same provider the
-- current rate comes from: comparing against a second provider would fold the
-- spread between them into the movement and report drift that never happened.
CREATE TABLE IF NOT EXISTS exchange_rate_history (
  id SERIAL PRIMARY KEY,
  base TEXT NOT NULL,
  quote TEXT NOT NULL,
  rate_date TEXT NOT NULL,
  rate NUMERIC(18,6) NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE(base, quote, rate_date)
);

CREATE INDEX IF NOT EXISTS idx_exchange_rate_history_pair
  ON exchange_rate_history(base, quote, rate_date DESC);

-- App-wide currency and language, set by an admin at Administration >
-- Localization. Only the ISO currency code is stored — the symbol and where
-- it sits relative to the number are derived per-locale by Intl on the
-- client, which gets placement right for currencies the app has never been
-- explicitly taught (e.g. "1.234 €" vs "€1,234").
CREATE TABLE IF NOT EXISTS app_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  currency_code TEXT NOT NULL DEFAULT 'PHP',
  language TEXT NOT NULL DEFAULT 'en',
  -- How long an open opportunity may sit in one stage before it is called
  -- stale. Configurable because it is a sales-cycle judgement, not a constant:
  -- a 30-day rule that fits fast-moving supply quotes would flag every
  -- long-lead engineering bid as a failure.
  stale_deal_days INTEGER NOT NULL DEFAULT 30,
  -- Which days a project plan may schedule work on. Only the Gantt reads it:
  -- payroll has its own weekend rule and attendance records whatever actually
  -- happened, neither of which should change because a planner chose a
  -- six-day week.
  --
  -- Defaults to the whole week, which is exactly the behaviour that existed
  -- before the setting — a plan already entered keeps every date it had until
  -- somebody deliberately chooses a shorter week.
  working_week TEXT NOT NULL DEFAULT 'mon_sun' CHECK(working_week IN ('mon_fri','mon_sat','mon_sun')),
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);

-- Admin-defined sidebar ordering. One row per menu link (item_key is the
-- link's route, e.g. "/inventory"); position orders it within its own
-- section. Links with no row here fall back to their built-in order, so a
-- newly shipped menu item still shows up instead of disappearing.
-- id is present (rather than item_key being the primary key) because the
-- prepare() shim above appends "RETURNING id" to any plain INSERT — every
-- table here is expected to have one, and omitting it makes inserts fail.
CREATE TABLE IF NOT EXISTS nav_menu_order (
  id SERIAL PRIMARY KEY,
  item_key TEXT NOT NULL UNIQUE,
  position INTEGER NOT NULL,
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

-- Company logo shown on the login screen and sidebar header. logo_data is a
-- base64 data URL (client-compressed to PNG before upload, image.js) or NULL
-- to fall back to the default "M" mark — same storage pattern as attendance
-- clock-in photos and expense receipts elsewhere in this schema.
CREATE TABLE IF NOT EXISTS branding_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  logo_data TEXT,
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);

-- Idle-session auto-logout: the frontend (useIdleLogout hook) signs a user
-- out client-side after this many minutes of no mouse/keyboard/touch
-- activity, as a data-security measure against a workstation left signed in
-- and unattended. Editable only by admins at Administration > Security.
CREATE TABLE IF NOT EXISTS security_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  idle_timeout_minutes INTEGER NOT NULL DEFAULT 15,
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);

-- Inputs to the automatic payroll calculation (base pay proration + overtime),
-- kept editable rather than hardcoded since neither figure is safe to assume
-- for every company.
CREATE TABLE IF NOT EXISTS payroll_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  standard_hours_per_day NUMERIC(14,3) NOT NULL DEFAULT 8,
  overtime_multiplier NUMERIC(14,3) NOT NULL DEFAULT 1.25,
  regular_start_time TEXT NOT NULL DEFAULT '08:00',
  regular_end_time TEXT NOT NULL DEFAULT '17:00',
  overtime_start_time TEXT NOT NULL DEFAULT '17:00',
  overtime_end_time TEXT NOT NULL DEFAULT '22:00',
  night_shift_multiplier NUMERIC(14,3) NOT NULL DEFAULT 1.10,
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

-- Single editable row holding the post-login Terms and Conditions / Data
-- Privacy / Cybersecurity notice shown by TermsGate. version is bumped on
-- every save (see PUT /api/terms) so editing the text automatically makes
-- every user — even ones who already accepted an earlier version — see and
-- re-accept the notice on their next login.
CREATE TABLE IF NOT EXISTS terms_content (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  content TEXT NOT NULL,
  version TEXT NOT NULL,
  -- Short footer notice shown on the (pre-login, unauthenticated) sign-in
  -- screen — editable separately from the content column above since it
  -- isn't a consent document, just a pointer to one, so changing it doesn't
  -- need to force every user to re-accept anything.
  login_notice TEXT NOT NULL DEFAULT 'Use of this application is subject to MARCA Group''s Terms and Conditions.',
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_deal_id ON orders(deal_id) WHERE deal_id IS NOT NULL;

-- Audit trail: who did what, when. user_email is denormalized (kept even if the
-- user row is later deleted) so log rows stay readable forever, which a hard FK
-- alone can't guarantee — ON DELETE SET NULL only protects the row from being
-- deleted, not from losing its human-readable identity.
CREATE TABLE IF NOT EXISTS employee_assets (
  id SERIAL PRIMARY KEY,
  employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  asset_type TEXT NOT NULL,
  brand TEXT,
  model TEXT,
  serial_number TEXT,
  asset_tag TEXT,
  -- How many of the item were handed over. A request for five pairs of gloves
  -- was becoming one row that said "gloves", and the count was lost at the
  -- point of issue with nothing on the employee's page to show it.
  quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity >= 1),
  -- How many of that quantity have come back and been accepted. Kept separate
  -- from quantity rather than decrementing it, so the record still says how
  -- many were issued in the first place. Outstanding is quantity minus this,
  -- and the row closes as 'returned' when nothing is outstanding.
  returned_quantity INTEGER NOT NULL DEFAULT 0 CHECK (returned_quantity >= 0),
  date_issued TEXT NOT NULL,
  date_returned TEXT,
  -- 'replaced' is kept distinct from 'returned' on purpose: both mean the item
  -- is no longer with the employee, but only one of them means a replacement
  -- was issued, and the difference matters when auditing what a leaver still
  -- holds versus what was swapped out mid-employment.
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','returned','replaced')),
  condition_note TEXT,
  notes TEXT,
  market_value NUMERIC(14,2),
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE INDEX IF NOT EXISTS idx_employee_assets_employee ON employee_assets(employee_id);

CREATE TABLE IF NOT EXISTS asset_requests (
  id SERIAL PRIMARY KEY,
  employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  asset_type TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1,
  reason TEXT,
  needed_by TEXT,
  -- 'approved' and 'issued' are separate steps: approval is the decision, and
  -- issuance is the moment the item actually changes hands and joins the
  -- register. Collapsing them would let an approved-but-unfulfilled request
  -- read as though the employee already had the kit.
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','issued')),
  review_note TEXT,
  reviewed_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  reviewed_at TEXT,
  asset_id INTEGER REFERENCES employee_assets(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE INDEX IF NOT EXISTS idx_asset_requests_employee ON asset_requests(employee_id);

-- An employee handing an issued asset back. Filing one does not return the
-- asset: the row sits pending until HR accepts it, and only acceptance moves
-- employee_assets to 'returned'. Until then the item is still charged to the
-- employee, which is the point — otherwise anyone could clear their own
-- record by declaring it handed back.
--
-- asset_condition is the reviewer's judgement, not the employee's claim. HR
-- can accept a return and still record it as damaged; the two decisions are
-- separate because an item can genuinely come back broken and still need to
-- come off the employee's list.
--
-- photo_data is a base64 data URL, the same storage pattern as expense
-- receipts and clock-in photos. It is never selected by the list query — see
-- the has_photo column in assetReturns.routes.js — because these are phone
-- photos and a list of them would be megabytes.
CREATE TABLE IF NOT EXISTS asset_returns (
  id SERIAL PRIMARY KEY,
  asset_id INTEGER NOT NULL REFERENCES employee_assets(id) ON DELETE CASCADE,
  employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  return_date TEXT NOT NULL,
  -- How many are being handed back. A partial return is the normal case for
  -- consumable kit: five pairs of gloves go out, two come back.
  quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity >= 1),
  employee_note TEXT,
  photo_data TEXT,
  photo_name TEXT,
  photo_type TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','rejected')),
  asset_condition TEXT CHECK(asset_condition IN ('good','damaged','incomplete')),
  review_note TEXT,
  reviewed_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  reviewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE INDEX IF NOT EXISTS idx_asset_returns_employee ON asset_returns(employee_id);
CREATE INDEX IF NOT EXISTS idx_asset_returns_asset ON asset_returns(asset_id);

-- One open return per asset. Enforced here rather than only in the route so
-- two quick submissions cannot both pass the check and both insert.
CREATE UNIQUE INDEX IF NOT EXISTS idx_asset_returns_one_pending
  ON asset_returns(asset_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS business_reviews (
  id SERIAL PRIMARY KEY,
  period_type TEXT NOT NULL CHECK(period_type IN ('monthly','quarterly','yearly')),
  period_year INTEGER NOT NULL,
  period_index INTEGER NOT NULL,
  period_label TEXT NOT NULL,
  -- The figures the narrative was written from, kept verbatim. A review read
  -- six months later must be checkable against what was true when it was
  -- written, not against what the database says today.
  fact_sheet TEXT NOT NULL,
  narrative TEXT,
  model TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  -- Why the written half is missing, when it is: no API key, a refusal, or an
  -- error. The figures are still worth keeping either way.
  narrative_error TEXT,
  generated_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE(period_type, period_year, period_index)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  user_email TEXT,
  action TEXT NOT NULL,
  entity_type TEXT,
  entity_id INTEGER,
  details TEXT,
  ip_address TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at DESC);

-- A project is the thing a contract is won for and delivered against: it has a
-- start, an end it is meant to hit, a value it was sold at, and a cost it
-- actually ran up. Before it existed the only handle on project work was the
-- "Project" cost centre and the "Project Expenses" type, which is one bucket
-- holding every job at once — enough to say what projects cost in total, never
-- enough to say which one lost money.
--
-- Kept separate from cost centres rather than folded into them. A cost centre
-- is a standing part of the company that gets a yearly allocation; a project
-- starts, finishes and goes away, and is measured against its own contract
-- value rather than a calendar year. A project may still be booked to one, so
-- the link is here and optional.
CREATE TABLE IF NOT EXISTS projects (
  id SERIAL PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  client_name TEXT,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'planned'
    CHECK(status IN ('planned','active','on_hold','completed','cancelled')),
  start_date TEXT,
  -- What was promised, and what actually happened. Both are kept: overwriting
  -- the target with the real finish date destroys the only evidence that a
  -- project ran late, which is the question the next estimate turns on.
  target_end_date TEXT,
  actual_end_date TEXT,
  contract_value NUMERIC(14,2) NOT NULL DEFAULT 0,
  owner_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  cost_center_id INTEGER REFERENCES cost_centers(id) ON DELETE SET NULL,
  notes TEXT,
  created_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_code ON projects(LOWER(TRIM(code)));

-- The scheduled work inside a project: one row per bar on the Gantt. Distinct
-- from board_cards on purpose. The Task Board is for ad-hoc work that has a due
-- date and a column; a Gantt task has a span, a position in a plan and a
-- progress figure, and forcing one table to be both would give the board
-- columns it does not use and the chart dates it does not have.
--
-- parent_id groups tasks into phases. A parent's dates are derived from its
-- children rather than stored, so a phase can never claim to end before the
-- work inside it does.
CREATE TABLE IF NOT EXISTS project_tasks (
  id SERIAL PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  parent_id INTEGER REFERENCES project_tasks(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  percent_complete INTEGER NOT NULL DEFAULT 0 CHECK (percent_complete BETWEEN 0 AND 100),
  assignee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  -- A milestone is a date, not a span: a handover, an inspection, a payment
  -- point. Stored with equal start and end so every query can treat it as a
  -- task, and drawn as a marker rather than a bar.
  is_milestone BOOLEAN NOT NULL DEFAULT false,
  position INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  -- When the row last changed and who changed it. A plan is only worth reading
  -- if you can tell how old it is: a bar showing 20% is a different thing
  -- depending on whether that was set this morning or in March, and the chart
  -- has no way to say which without this.
  --
  -- Written on every edit including the automatic ones, because a task that
  -- moved because its predecessor slipped has changed just as much as one
  -- somebody dragged.
  updated_at TEXT,
  updated_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  CHECK (end_date >= start_date)
);

CREATE INDEX IF NOT EXISTS idx_project_tasks_project ON project_tasks(project_id, position);

-- What has to finish before a task can start. Finish-to-start only: it is the
-- link every construction plan is actually written in, and the other three
-- (SS, FF, SF) are a vocabulary people have to be taught before the chart can
-- be trusted. lag_days is the gap after the predecessor ends — curing time, a
-- delivery window, an inspection booked a fortnight out.
--
-- A separate table rather than a predecessor_id column, because "commissioning
-- waits on mechanical AND electrical" is the ordinary case and a single column
-- forces the plan to lie about one of them.
--
-- Cycles are refused when the link is created rather than guarded against when
-- the chart is drawn: a loop would make rescheduling never terminate, and by
-- the time it is stored there is no good answer about which link to ignore.
CREATE TABLE IF NOT EXISTS project_task_dependencies (
  id SERIAL PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES project_tasks(id) ON DELETE CASCADE,
  depends_on_id INTEGER NOT NULL REFERENCES project_tasks(id) ON DELETE CASCADE,
  lag_days INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (task_id, depends_on_id),
  CHECK (task_id <> depends_on_id)
);

CREATE INDEX IF NOT EXISTS idx_task_deps_task ON project_task_dependencies(task_id);
CREATE INDEX IF NOT EXISTS idx_task_deps_pred ON project_task_dependencies(depends_on_id);
`;

// One-time correction from the original 3 ad-hoc demo leave types to the 5
// company-standard ones, preserving existing leave_requests/leave_balances
// (which reference these rows by id) via rename rather than delete+recreate.
// Safe to run on every boot: each rename only ever fires once (the old name
// stops existing after it fires), and the insert-if-missing step uses
// ON CONFLICT DO NOTHING so it never clobbers a default_days_per_year that
// HR has since changed via PUT /leave/types/:id.
async function ensureLeaveTypeTaxonomy() {
  const renames = [
    ["Vacation", "Vacation Leave"],
    ["Sick", "Sick Leave"],
    ["Personal", "Emergency Leave"],
  ];
  for (const [oldName, newName] of renames) {
    await pool.query("UPDATE leave_types SET name = $1, default_days_per_year = 5 WHERE name = $2", [newName, oldName]);
  }
  // Each type carries its own yearly allocation rather than a shared 5.
  // Offset Leave gets none on purpose: it is earned by working overtime and
  // taken back later, so an annual grant would hand everybody free days they
  // never worked for. HR can still set a figure per employee under Leave
  // balances, and the amount is editable at Leave > types like any other.
  const requiredTypes = [
    ["Vacation Leave", 5],
    ["Paternity/Maternity Leave", 5],
    ["Sick Leave", 5],
    ["Emergency Leave", 5],
    ["No Pay Leave", 5],
    ["Offset Leave", 0],
  ];
  for (const [name, days] of requiredTypes) {
    await pool.query(
      "INSERT INTO leave_types (name, default_days_per_year) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING",
      [name, days]
    );
  }
}

// Payroll moved from whole-month to semi-monthly (15th / end-of-month) cutoffs.
// period_half distinguishes the two runs within a month: 0 means a legacy
// whole-month record from before this change (left as-is, never touched), 1
// is the 1st-15th run, 2 is the 16th-end run. The original UNIQUE constraint
// only covered (employee_id, period_month, period_year), which would block
// two half-month records for the same employee/month from coexisting, so it's
// replaced with one that also includes period_half. Both steps are safe to
// repeat: the column add is a no-op after the first run (IF NOT EXISTS), and
// the constraint add/drop pair is idempotent via IF EXISTS / catching 42P07
// (duplicate_object) on a re-add.
async function ensurePayrollPeriodHalf() {
  await pool.query("ALTER TABLE payroll_records ADD COLUMN IF NOT EXISTS period_half SMALLINT NOT NULL DEFAULT 0");
  await pool.query(
    "ALTER TABLE payroll_records DROP CONSTRAINT IF EXISTS payroll_records_employee_id_period_month_period_year_key"
  );
  try {
    await pool.query(
      "ALTER TABLE payroll_records ADD CONSTRAINT payroll_records_unique_period UNIQUE (employee_id, period_month, period_year, period_half)"
    );
  } catch (err) {
    if (err.code !== "42P07") throw err;
  }
}

// Backfills each card's pre-existing single employee_id assignee into the new
// board_card_assignees join table, so cards created before multi-assignee
// support still show their original assignee. Safe to repeat: ON CONFLICT DO
// NOTHING means a card already backfilled (or since reassigned) is untouched.
// employee_assets shipped before assets carried a value. CREATE TABLE IF NOT
// EXISTS won't add a column to a table that already exists, so any deployment
// that already ran the register needs this explicitly.
async function ensureAssetMarketValue() {
  await pool.query("ALTER TABLE employee_assets ADD COLUMN IF NOT EXISTS market_value REAL");
}

// deals and app_settings both predate stale-deal tracking, and CREATE TABLE
// IF NOT EXISTS won't add a column to a table that already exists. Existing
// deals get their created_at as the stage date — the most honest available
// answer, since nothing recorded when they last moved.
async function ensureDealAging() {
  await pool.query("ALTER TABLE deals ADD COLUMN IF NOT EXISTS stage_changed_at TEXT");
  await pool.query("UPDATE deals SET stage_changed_at = created_at WHERE stage_changed_at IS NULL");
  await pool.query("ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS stale_deal_days INTEGER NOT NULL DEFAULT 30");
}

// When the scheduled business review goes out. This lived in environment
// variables first, which meant changing the send time was a redeploy and only
// whoever holds the Render login could do it. It belongs to whoever runs the
// company, so it lives in the database behind an admin screen.
//
// send_on is 'month_end' or 'first_of_next'. Month-end delivers the review
// inside the month it covers, at the cost of missing whatever is recorded
// after the send hour on the final day; first_of_next captures the month
// whole but arrives a day later.
// employee_assets predates quantity, and CREATE TABLE IF NOT EXISTS will not
// add a column to a table that already exists. Everything already issued was
// recorded as a single item, which is what the default says.
// expense_reports predates cash advances having their own identity. Nothing
// is migrated: existing reports keep the advance recorded on themselves and
// go on working exactly as before, and only reports created against an
// advance carry this. Rewriting live records to fit a new shape is a risk the
// feature does not need to take.
// cash_advances predates the approval step, so the CHECK has to be replaced
// rather than added to — Postgres will not widen one in place. Anything
// already released stays 'open': it was approved by the act of releasing it,
// and retro-flagging live advances as unapproved would be a lie.
// Seed the managed list from whatever the free-text field already holds, so
// the dropdown starts with the cost centres actually in use rather than empty
// — an empty list would make every existing report unfileable and force
// somebody to retype names they had already entered.
//
// Only ever inserts. A name an admin has since renamed or retired is not
// resurrected by a stale report still carrying the old spelling.
async function seedCostCenters() {
  await pool.query(
    `INSERT INTO cost_centers (name)
     SELECT DISTINCT ON (LOWER(TRIM(cost_center))) TRIM(cost_center)
     FROM expense_reports
     WHERE COALESCE(TRIM(cost_center), '') <> ''
       AND LOWER(TRIM(cost_center)) NOT IN (SELECT LOWER(TRIM(name)) FROM cost_centers)
     ORDER BY LOWER(TRIM(cost_center)), TRIM(cost_center)`
  );
}

async function ensureCashAdvanceApproval() {
  await pool.query("ALTER TABLE cash_advances ADD COLUMN IF NOT EXISTS decided_by INTEGER REFERENCES employees(id) ON DELETE SET NULL");
  await pool.query("ALTER TABLE cash_advances ADD COLUMN IF NOT EXISTS decided_at TEXT");
  await pool.query("ALTER TABLE cash_advances ADD COLUMN IF NOT EXISTS decision_note TEXT");
  await pool.query("ALTER TABLE cash_advances DROP CONSTRAINT IF EXISTS cash_advances_status_check");
  await pool.query(
    "ALTER TABLE cash_advances ADD CONSTRAINT cash_advances_status_check CHECK (status IN ('pending','open','rejected','settled','cancelled'))"
  );
  await pool.query("ALTER TABLE cash_advances ALTER COLUMN status SET DEFAULT 'pending'");
}

async function ensureCashAdvanceLink() {
  await pool.query(
    "ALTER TABLE expense_reports ADD COLUMN IF NOT EXISTS cash_advance_id INTEGER REFERENCES cash_advances(id) ON DELETE SET NULL"
  );
  await pool.query("CREATE INDEX IF NOT EXISTS idx_expense_reports_advance ON expense_reports(cash_advance_id)");
  // Postgres does not index a foreign key just because it is one, and every
  // expense figure in the app joins or groups expense_items by report_id: the
  // list totals, the category split, the advance position, the export, the
  // business review. At 25 items the sequential scan costs nothing measurable
  // — this is not why anything is slow today — but it is the one table here
  // that grows with every receipt anybody files.
  await pool.query("CREATE INDEX IF NOT EXISTS idx_expense_items_report ON expense_items(report_id)");
}

async function ensureAssetQuantity() {
  await pool.query("ALTER TABLE employee_assets ADD COLUMN IF NOT EXISTS quantity INTEGER NOT NULL DEFAULT 1");
  await pool.query("ALTER TABLE employee_assets ADD COLUMN IF NOT EXISTS returned_quantity INTEGER NOT NULL DEFAULT 0");
  await pool.query("ALTER TABLE asset_returns ADD COLUMN IF NOT EXISTS quantity INTEGER NOT NULL DEFAULT 1");
  // Anything already closed came back in full, by definition of how the
  // register worked before partial returns existed.
  await pool.query(
    "UPDATE employee_assets SET returned_quantity = quantity WHERE status IN ('returned','replaced') AND returned_quantity = 0"
  );
}

async function ensureReviewSchedule() {
  await pool.query("ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS review_enabled BOOLEAN NOT NULL DEFAULT true");
  await pool.query("ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS review_send_on TEXT NOT NULL DEFAULT 'month_end'");
  await pool.query("ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS review_send_hour INTEGER NOT NULL DEFAULT 20");
  await pool.query("ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS review_monthly BOOLEAN NOT NULL DEFAULT true");
  await pool.query("ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS review_quarterly BOOLEAN NOT NULL DEFAULT true");
  await pool.query("ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS review_yearly BOOLEAN NOT NULL DEFAULT true");
}

// Postgres REAL is 4-byte single precision — about seven significant digits.
// That is enough for 1,234.56 and not enough for 484,012.56, which it silently
// stores as 484,013. Every money column in the app was REAL, so any amount
// above ~99,999.99 quietly lost its centavos on save. It looked like a UI bug
// for a long time because the figure typed in was correct and only the stored
// one was wrong.
//
// Money moves to NUMERIC(14,2): exact decimal, no binary-float drift, and
// db.js already parses NUMERIC into a JS number so nothing downstream changes.
// Coordinates move to DOUBLE PRECISION, which is what they always needed.
// Quantities, day counts and multipliers get three decimals.
const MONEY_COLUMNS = [
  ["deals", "value"],
  ["employee_assets", "market_value"],
  ["employees", "base_salary"],
  ["employees", "deduction_sss"],
  ["employees", "deduction_hdmf"],
  ["employees", "deduction_philhealth"],
  ["employees", "deduction_taxes"],
  ["employees", "deduction_loans"],
  ["employees", "deduction_cash_advances"],
  ["expense_items", "amount"],
  ["expense_reports", "cash_advance_amount"],
  ["inventory_items", "unit_cost"],
  ["inventory_items", "unit_price"],
  ["invoices", "amount"],
  ["orders", "amount"],
  ["payroll_records", "base_salary"],
  ["payroll_records", "bonuses"],
  ["payroll_records", "overtime_pay"],
  ["payroll_records", "night_differential_pay"],
  ["payroll_records", "deductions"],
  ["payroll_records", "deduction_sss"],
  ["payroll_records", "deduction_hdmf"],
  ["payroll_records", "deduction_philhealth"],
  ["payroll_records", "deduction_taxes"],
  ["payroll_records", "deduction_loans"],
  ["payroll_records", "deduction_cash_advances"],
  ["payroll_records", "net_pay"],
  ["purchase_orders", "amount"],
  ["sales_targets", "target_amount"],
];

const COORDINATE_COLUMNS = [
  ["attendance", "clock_in_lat"],
  ["attendance", "clock_in_lng"],
  ["attendance", "clock_out_lat"],
  ["attendance", "clock_out_lng"],
  ["attendance", "clock_in_accuracy"],
  ["attendance", "clock_in_distance_m"],
  ["attendance", "clock_out_accuracy"],
  ["attendance", "clock_out_distance_m"],
  ["locations", "lat"],
  ["locations", "lng"],
];

const QUANTITY_COLUMNS = [
  ["inventory_items", "quantity_on_hand"],
  ["inventory_items", "reorder_level"],
  ["inventory_transactions", "quantity"],
  ["inventory_settings", "alarm_threshold_percent"],
  ["leave_balances", "allocated_days"],
  ["leave_balances", "used_days"],
  ["leave_requests", "days"],
  ["locations", "radius_meters"],
  ["payroll_settings", "standard_hours_per_day"],
  ["payroll_settings", "overtime_multiplier"],
  ["payroll_settings", "night_shift_multiplier"],
];

async function widenRealColumns() {
  const convert = async (table, column, type, roundTo) => {
    const existing = await pool.query(
      `SELECT data_type FROM information_schema.columns
       WHERE table_name = $1 AND column_name = $2`,
      [table, column]
    );
    const row = existing.rows[0];
    // Absent on installs that predate the table, and already done on a second
    // boot — either way there is nothing to convert.
    if (!row || row.data_type !== "real") return false;
    // Rounded on the way across: casting a REAL straight to NUMERIC exposes the
    // binary-float noise underneath it (0.1 becomes 0.100000001490116).
    const using =
      roundTo === null
        ? `${column}::double precision`
        : `ROUND(${column}::numeric, ${roundTo})`;
    await pool.query(`ALTER TABLE ${table} ALTER COLUMN ${column} TYPE ${type} USING ${using}`);
    return true;
  };

  let changed = 0;
  for (const [t, c] of MONEY_COLUMNS) changed += (await convert(t, c, "NUMERIC(14,2)", 2)) ? 1 : 0;
  for (const [t, c] of COORDINATE_COLUMNS) changed += (await convert(t, c, "DOUBLE PRECISION", null)) ? 1 : 0;
  for (const [t, c] of QUANTITY_COLUMNS) changed += (await convert(t, c, "NUMERIC(14,3)", 3)) ? 1 : 0;
  if (changed > 0) console.log(`Widened ${changed} column(s) off REAL so amounts keep their decimals`);
}

// purchase_orders predates the work-order link, and CREATE TABLE IF NOT EXISTS
// will not add a column to a table that already exists.
async function ensurePurchaseOrderWorkOrder() {
  await pool.query("ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS work_order_id INTEGER REFERENCES work_orders(id) ON DELETE SET NULL");
  await pool.query("CREATE INDEX IF NOT EXISTS idx_purchase_orders_work_order ON purchase_orders(work_order_id)");
  await pool.query("ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS approved_by INTEGER REFERENCES employees(id) ON DELETE SET NULL");
  await pool.query("ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS approved_at TEXT");

  // Orders, invoices and work orders have no approval step of their own, so
  // the pair that answers the same question is who raised it and who last
  // moved it — which in practice is whoever marked it delivered, paid or
  // completed. The current status names which of those it was.
  for (const table of ["orders", "invoices", "work_orders"]) {
    await pool.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES employees(id) ON DELETE SET NULL`);
    await pool.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS status_changed_by INTEGER REFERENCES employees(id) ON DELETE SET NULL`);
    await pool.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS status_changed_at TEXT`);
  }
}

async function ensureBoardCardAssignees() {
  await pool.query(
    `INSERT INTO board_card_assignees (card_id, employee_id)
     SELECT id, employee_id FROM board_cards WHERE employee_id IS NOT NULL
     ON CONFLICT (card_id, employee_id) DO NOTHING`
  );
}

// expense_reports predates the expense_type (Operating/Project) classification
// added alongside the Title/Purpose dropdown — existing deployed tables need
// this column added explicitly since CREATE TABLE IF NOT EXISTS is a no-op on
// a table that already exists. Existing rows are left with a NULL expense_type
// rather than backfilled, since there's no reliable way to infer which type an
// old free-text title belonged to.
async function ensureExpenseType() {
  await pool.query("ALTER TABLE expense_reports ADD COLUMN IF NOT EXISTS expense_type TEXT");
}

// Everything a project's money and delivery is measured from. These tables all
// predate projects, and CREATE TABLE IF NOT EXISTS will not add a column to a
// table that already exists, so the link has to be added explicitly here.
//
// Nullable everywhere, with no backfill: most records genuinely do not belong
// to a project, and guessing which of the old ones did would put invented
// figures into a project P&L that is supposed to be the reliable one.
// app_settings predates the planning calendar. Added with the whole-week
// default so an existing plan is untouched until the setting is changed.
// project_tasks predates the update stamp. Left NULL on existing rows rather
// than backfilled from created_at: "never touched since it was created" is the
// truth about those tasks, and inventing an edit date would be worse than the
// chart saying nothing.
// leave_types predates the paid/unpaid distinction. Seeded from the name once,
// because that is the only signal the existing rows carry — after this the flag
// is what counts and the name is free to change.
async function ensureUnpaidLeaveFlag() {
  await pool.query("ALTER TABLE leave_types ADD COLUMN IF NOT EXISTS is_unpaid BOOLEAN NOT NULL DEFAULT false");
  await pool.query("UPDATE leave_types SET is_unpaid = true WHERE name ~* 'no[[:space:]]*pay' AND is_unpaid = false");
}

// Half-day leave. 'full' covers every day from start to end; 'am' and 'pm' are
// half of a single day (start_date = end_date) and count as 0.5 against the
// allowance. Every row filed before this existed was whole days.
async function ensureLeaveDayPart() {
  await pool.query("ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS day_part TEXT NOT NULL DEFAULT 'full'");
  await pool.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leave_requests_day_part_check') THEN
      ALTER TABLE leave_requests ADD CONSTRAINT leave_requests_day_part_check CHECK (day_part IN ('full','am','pm'));
    END IF;
  END $$`);
}

async function ensureTaskUpdateStamp() {
  await pool.query("ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS updated_at TEXT");
  await pool.query(
    "ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS updated_by INTEGER REFERENCES employees(id) ON DELETE SET NULL"
  );
  await pool.query("CREATE INDEX IF NOT EXISTS idx_project_tasks_updated ON project_tasks(updated_at DESC)");
}

async function ensureWorkingWeek() {
  await pool.query(
    "ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS working_week TEXT NOT NULL DEFAULT 'mon_sun'"
  );
}

async function ensureProjectLinks() {
  for (const table of ["expense_reports", "purchase_orders", "invoices", "work_orders", "orders"]) {
    await pool.query(
      `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL`
    );
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_${table}_project ON ${table}(project_id)`);
  }
}

// Regular/overtime shift windows and the night shift differential multiplier
// predate this column set — existing deployed payroll_settings rows need
// these added explicitly with the same defaults the fresh-install schema
// uses, so payroll calculation has sane values immediately rather than NULLs.
async function ensurePayrollTimeSettings() {
  await pool.query("ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS regular_start_time TEXT NOT NULL DEFAULT '08:00'");
  await pool.query("ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS regular_end_time TEXT NOT NULL DEFAULT '17:00'");
  await pool.query("ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS overtime_start_time TEXT NOT NULL DEFAULT '17:00'");
  await pool.query("ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS overtime_end_time TEXT NOT NULL DEFAULT '22:00'");
  await pool.query("ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS night_shift_multiplier REAL NOT NULL DEFAULT 1.10");

  // How often people are paid, and so how much of the monthly base salary one
  // payroll period is worth. Semi-monthly (1st-15th and 16th-end) is the
  // default because that is what the period_half column already assumed.
  await pool.query("ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS pay_frequency TEXT NOT NULL DEFAULT 'semi_monthly'");

  // How attendance feeds into base pay.
  //   'fixed'       - a salaried employee earns the whole period's salary, less
  //                   whatever absences are actually recorded against them.
  //   'worked_days' - pay only for days attendance shows they worked.
  // Default is fixed: the worked_days rule quietly pays everyone zero at any
  // company that does not use the attendance module, which is not a sensible
  // thing for payroll to do on its own.
  await pool.query("ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS attendance_basis TEXT NOT NULL DEFAULT 'fixed'");
}

async function ensurePayrollNightDifferential() {
  await pool.query("ALTER TABLE payroll_records ADD COLUMN IF NOT EXISTS night_differential_pay REAL NOT NULL DEFAULT 0");
}

// Deductions used to be one lump number; HR needs to see and edit it broken
// down into the actual statutory/voluntary categories below. `deductions`
// itself is kept as the stored total (sum of these six) rather than derived
// on every read, so existing reads (payroll table, Excel export) keep working
// unchanged.
async function ensurePayrollDeductionBreakdown() {
  await pool.query("ALTER TABLE payroll_records ADD COLUMN IF NOT EXISTS deduction_sss REAL NOT NULL DEFAULT 0");
  await pool.query("ALTER TABLE payroll_records ADD COLUMN IF NOT EXISTS deduction_hdmf REAL NOT NULL DEFAULT 0");
  await pool.query("ALTER TABLE payroll_records ADD COLUMN IF NOT EXISTS deduction_philhealth REAL NOT NULL DEFAULT 0");
  await pool.query("ALTER TABLE payroll_records ADD COLUMN IF NOT EXISTS deduction_taxes REAL NOT NULL DEFAULT 0");
  await pool.query("ALTER TABLE payroll_records ADD COLUMN IF NOT EXISTS deduction_loans REAL NOT NULL DEFAULT 0");
  await pool.query("ALTER TABLE payroll_records ADD COLUMN IF NOT EXISTS deduction_cash_advances REAL NOT NULL DEFAULT 0");
}

// Existing deployed accounts predate the mandatory post-login Terms and
// Conditions / Data Privacy / Cybersecurity acknowledgment — both columns
// come in NULL for them, which is exactly what should make every existing
// user see the acceptance gate once on their next login.
// Points the five tables that carry a customer name at the customers table,
// and folds the names already in the data into real records.
//
// The name stays on each row. It is what was actually written on that order or
// invoice at the time, and rewriting history to match a customer later renamed
// would quietly change documents that have already gone out. customer_id is
// the identity; customer_name is the historical record.
async function ensureCustomerLinks() {
  const CARRIERS = [
    ["deals", "customer_name"],
    ["orders", "customer_name"],
    ["work_orders", "customer_name"],
    ["invoices", "customer_name"],
    ["projects", "client_name"],
  ];

  // The customers table predates cc_emails, so existing installs need the
  // column added — CREATE TABLE IF NOT EXISTS will not do it.
  await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS cc_emails TEXT[] NOT NULL DEFAULT '{}'`);
  await pool.query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS quote_reference TEXT`);
  // Money paid back TO the employee. returned_amount only ever ran one way —
  // employee hands cash back — so an advance the employee overspent could
  // never be brought to zero: the company owed them and there was nowhere to
  // record paying it.
  await pool.query(`ALTER TABLE cash_advances ADD COLUMN IF NOT EXISTS reimbursed_amount NUMERIC(14,2) NOT NULL DEFAULT 0`);
  // Settling moves real money and closes the record, so it needs a name
  // against it. Advances settled before this shipped keep a null — inventing
  // an actor for them would be worse than admitting nobody recorded one.
  await pool.query(
    `ALTER TABLE cash_advances ADD COLUMN IF NOT EXISTS settled_by INTEGER REFERENCES employees(id) ON DELETE SET NULL`
  );
  await pool.query(`ALTER TABLE cash_advances ADD COLUMN IF NOT EXISTS settled_at TEXT`);
  // Existing invoices were raised VAT-inclusive at the standard rate, so 12 is
  // the right default for them as well as for new ones.
  await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS vat_rate NUMERIC(5,2) NOT NULL DEFAULT 12`);

  // What actually settled a statement, one row per receipt.
  //
  // Before this an invoice was paid or not paid, and "collected" was the sum
  // of whole invoices marked paid. A customer who pays less than the face
  // value had nowhere to go: marking it paid overstates collections by the
  // shortfall, leaving it sent understates them by the whole payment, and
  // editing the amount down is worse than either — what is left to bill on an
  // order is the order less the invoices raised against it, so reducing an
  // invoice silently makes the difference billable again.
  //
  // The kinds are not the same thing and must not be added up as one:
  //
  //   payment     cash actually banked.
  //   withholding tax the customer withheld and remitted on our behalf —
  //               creditable withholding, evidenced by BIR Form 2307. The
  //               invoice IS settled by it; it is simply not cash, so it must
  //               not inflate what the business collected.
  //   adjustment  an agreed discount, retention, or write-off. Settles the
  //               receivable and will never arrive as money.
  //
  // All three reduce what is outstanding. Only payment is cash.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS invoice_receipts (
      id SERIAL PRIMARY KEY,
      invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('payment','withholding','adjustment')),
      amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
      received_on TEXT NOT NULL,
      -- The deposit slip, the cheque number, the 2307 serial, or why the
      -- adjustment was agreed. What an auditor asks for next.
      reference TEXT,
      note TEXT,
      recorded_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      recorded_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    )
  `);
  await pool.query("CREATE INDEX IF NOT EXISTS idx_invoice_receipts_invoice ON invoice_receipts(invoice_id)");
  await pool.query("CREATE INDEX IF NOT EXISTS idx_invoice_receipts_date ON invoice_receipts(received_on)");

  // How a sale is treated for VAT, as a classification rather than a rate.
  //
  // Zero-rated and VAT-exempt are both 0%, and they are not the same thing —
  // BIR classifies them separately and the label belongs on the document. With
  // only the rate stored, a zero-rated statement was headed "VATable sales",
  // which is the one thing it is not.
  //
  // On the customer so it is set once rather than remembered on every
  // statement, and copied onto each statement as it is raised so changing a
  // customer's status later cannot rewrite what a document already sent them
  // said — the same reason the VAT rate and the exchange rate are snapshotted.
  await pool.query(
    `ALTER TABLE customers ADD COLUMN IF NOT EXISTS vat_treatment TEXT NOT NULL DEFAULT 'standard'`
  );
  await pool.query(
    `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS vat_treatment TEXT NOT NULL DEFAULT 'standard'`
  );
  for (const table of ["customers", "invoices"]) {
    await pool
      .query(
        `ALTER TABLE ${table} ADD CONSTRAINT ${table}_vat_treatment_check
         CHECK (vat_treatment IN ('standard','zero_rated','exempt'))`
      )
      .catch(() => {
        /* already constrained */
      });
  }
  // Statements raised before this are all at the standard rate — the default
  // above is already right for them, and nothing needs rewriting.
  // Peso unless someone says otherwise. Stored on the invoice rather than read
  // from the app-wide currency setting, because both kinds are raised side by
  // side and an invoice's currency must not change when a setting does.
  await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'PHP'`);
  // The USD/PHP rate on the day the statement was raised, frozen there.
  //
  // A statement in a foreign currency is a commercial record, not a live
  // readout: re-reading today's rate would make the peso equivalent printed
  // beside it drift daily, and two people opening the same statement a week
  // apart would see different figures. Taken once at creation and never
  // updated. Null on statements raised before this shipped, and on any raised
  // while no rate was on file.
  await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS fx_rate NUMERIC(18,6)`);
  await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS fx_rate_date TEXT`);

  // An invoice is reviewed before it goes out. "approved" is the state between
  // a draft anyone can edit and a document that has reached the customer:
  // signed off, frozen, but not yet sent. Nothing sends without passing
  // through it.
  await pool.query(`
    ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_status_check;
    ALTER TABLE invoices ADD CONSTRAINT invoices_status_check
      CHECK (status IN ('draft','approved','sent','paid','overdue','cancelled'));
  `);
  await pool.query(`
    ALTER TABLE invoices ADD COLUMN IF NOT EXISTS approved_by INTEGER REFERENCES employees(id) ON DELETE SET NULL;
    ALTER TABLE invoices ADD COLUMN IF NOT EXISTS approved_at TEXT;
    ALTER TABLE invoices ADD COLUMN IF NOT EXISTS sent_by INTEGER REFERENCES employees(id) ON DELETE SET NULL;
    ALTER TABLE invoices ADD COLUMN IF NOT EXISTS sent_at TEXT;
    ALTER TABLE invoices ADD COLUMN IF NOT EXISTS sent_to TEXT;
    -- What raised this statement, when it was not a person: "order delivered",
    -- "project milestone", and so on. NULL means somebody created it by hand.
    -- Drives the review queue: an automatically raised draft has had no human
    -- eyes on it yet, and needs to be told apart from one that has.
    ALTER TABLE invoices ADD COLUMN IF NOT EXISTS auto_source TEXT;
    ALTER TABLE invoices ADD COLUMN IF NOT EXISTS auto_source_ref TEXT;
  `);

  // Billing that repeats: retainers, maintenance contracts, anything charged
  // every period regardless of what happened. A schedule is created FROM a
  // statement already raised by hand — "bill this again every month" — which
  // is both how people think about it and how each run knows what to charge.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS billing_schedules (
      id SERIAL PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
      description TEXT NOT NULL,
      -- The statement each run copies its lines from. Repointed to the newest
      -- one after every run, so edits made at review carry forward.
      source_invoice_id INTEGER REFERENCES invoices(id) ON DELETE SET NULL,
      cadence TEXT NOT NULL DEFAULT 'monthly'
        CHECK(cadence IN ('weekly','fortnightly','monthly','quarterly','yearly')),
      next_run_date TEXT NOT NULL,
      -- Stops on its own at the end of a fixed-term contract rather than
      -- billing a customer forever because nobody remembered to switch it off.
      end_date TEXT,
      active BOOLEAN NOT NULL DEFAULT true,
      last_run_at TEXT,
      last_invoice_id INTEGER REFERENCES invoices(id) ON DELETE SET NULL,
      created_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    );
    CREATE INDEX IF NOT EXISTS billing_schedules_due_idx ON billing_schedules(active, next_run_date);
  `);

  // What a project task is worth billing when it completes. Nullable on
  // purpose: most tasks are work, not milestones, and forcing a figure onto
  // every one would produce noise rather than a billing plan.
  await pool.query(`ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS billable_amount NUMERIC(14,2)`);
  // Set once a milestone has raised its statement, so re-opening and
  // re-completing a task cannot bill the customer twice for it.
  await pool.query(`ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS billed_invoice_id INTEGER REFERENCES invoices(id) ON DELETE SET NULL`);
  await pool.query(`
    DO $$ BEGIN
      ALTER TABLE invoices ADD CONSTRAINT invoices_currency_check CHECK (currency IN ('PHP','USD'));
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;
  `);

  // The letterhead. An invoice is a document that leaves the building, so the
  // company's own details have to be recorded somewhere an admin controls
  // rather than hard-coded into a template.
  await pool.query(`
    -- The invoicing entity, kept apart from the application's own name and
    -- mark. The sign-in screen is reachable by anyone with the URL and serves
    -- its branding unauthenticated; the company that issues the invoices does
    -- not have to be the identity on that page. Both fall back to the app's
    -- when unset, so an install that wants one identity still gets one.
    ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS invoice_company_name TEXT;
    ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS invoice_logo_data TEXT;
    ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS company_address TEXT;
    ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS company_tin TEXT;
    ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS company_phone TEXT;
    ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS company_email TEXT;
    ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS company_website TEXT;
    ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS payment_instructions TEXT;
    -- A separate foreign-currency account rather than more free text in the
    -- peso one: an overseas client paying the wrong account is an expensive
    -- mistake, and the two need to be visibly distinct on the document.
    ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS payment_instructions_usd TEXT;
    -- Its own field because SWIFT/BIC is a structured identifier a bank will
    -- reject if it is wrong, not a line of prose.
    ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS swift_code TEXT;
    ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS invoice_footer TEXT;
    -- The covering email. Editable because the right tone for a customer is a
    -- business decision, not a developer's — and because the wording that
    -- suits a construction client differs from one chasing a retainer.
    ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS invoice_email_subject TEXT;
    ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS invoice_email_body TEXT;
  `);

  // Sent as three statements rather than twenty-five. Every round trip to a
  // hosted database is ~270ms and a chance for the connection to drop, which
  // is exactly how this step failed the first time it ran.
  await pool.query(
    CARRIERS.map(
      ([t]) => `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL;`
    ).join("\n")
  );

  const everyName = CARRIERS.map(
    ([t, c]) => `SELECT ${c} AS name FROM ${t} WHERE ${c} IS NOT NULL AND btrim(${c}) <> ''`
  ).join(" UNION ALL ");

  // One record per distinct name, matched case- and whitespace-insensitively
  // so "ABC Corp", "abc corp " and "ABC  Corp" become one customer rather than
  // three. The spelling used most often across the data wins, since that is
  // the one staff actually recognise.
  await pool.query(
    `INSERT INTO customers (name)
     SELECT (array_agg(btrim(name) ORDER BY n DESC, spelling))[1]
     FROM (SELECT name, btrim(name) AS spelling, COUNT(*) AS n
           FROM (${everyName}) every_name
           GROUP BY name) counted
     GROUP BY lower(btrim(name))
     ON CONFLICT (name) DO NOTHING`
  );

  // Link every row whose name matches a customer, ignoring case and padding.
  // Only fills blanks, so a link someone has since corrected by hand is never
  // overwritten by a re-run.
  await pool.query(
    CARRIERS.map(
      ([t, c]) => `UPDATE ${t} t SET customer_id = c.id
       FROM customers c
       WHERE t.customer_id IS NULL AND t.${c} IS NOT NULL
         AND lower(btrim(t.${c})) = lower(btrim(c.name));`
    ).join("\n")
  );
}

async function ensureUserTermsAcceptance() {
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_version TEXT");
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_accepted_at TEXT");
}

// Standing per-employee deduction amounts (SSS, HDMF, PhilHealth, taxes,
// loans, cash advances). These typically don't change cut-off to cut-off, so
// each payroll record's deduction breakdown defaults to whatever is here
// instead of resetting to 0 every period; editing the breakdown on a payroll
// record (POST /payroll) writes the new amounts back here too, so the change
// carries forward into future cut-offs until HR/admin edits it again.
// terms_content predates the login-screen notice field — existing deployed
// rows need it added explicitly, same default the fresh-install schema uses.
async function ensureLoginNotice() {
  await pool.query(
    "ALTER TABLE terms_content ADD COLUMN IF NOT EXISTS login_notice TEXT NOT NULL DEFAULT 'Use of this application is subject to MARCA Group''s Terms and Conditions.'"
  );
}

async function ensureEmployeeStandingDeductions() {
  await pool.query("ALTER TABLE employees ADD COLUMN IF NOT EXISTS deduction_sss REAL NOT NULL DEFAULT 0");
  await pool.query("ALTER TABLE employees ADD COLUMN IF NOT EXISTS deduction_hdmf REAL NOT NULL DEFAULT 0");
  await pool.query("ALTER TABLE employees ADD COLUMN IF NOT EXISTS deduction_philhealth REAL NOT NULL DEFAULT 0");
  await pool.query("ALTER TABLE employees ADD COLUMN IF NOT EXISTS deduction_taxes REAL NOT NULL DEFAULT 0");
  await pool.query("ALTER TABLE employees ADD COLUMN IF NOT EXISTS deduction_loans REAL NOT NULL DEFAULT 0");
  await pool.query("ALTER TABLE employees ADD COLUMN IF NOT EXISTS deduction_cash_advances REAL NOT NULL DEFAULT 0");

  // What the base_salary figure on an employee actually represents:
  //   'monthly'      - a whole month's pay (the default, and what every
  //                    existing row held, so no backfill is needed).
  //   'semi_monthly' - the amount paid each cut-off, i.e. half a month.
  // Separate from payroll_settings.pay_frequency, which is how often the
  // company runs payroll. One is how the number was written down, the other
  // is how often it is paid out, and they are not always the same.
  await pool.query("ALTER TABLE employees ADD COLUMN IF NOT EXISTS salary_basis TEXT NOT NULL DEFAULT 'monthly'");

  // Birthday, YYYY-MM-DD. Drives the greeting card the employee sees after
  // signing in on their birthday. Set by HR; only HR/admin and the employee
  // themselves get it back (full employee rows go nowhere else).
  await pool.query("ALTER TABLE employees ADD COLUMN IF NOT EXISTS birth_date TEXT");

  // Who the money was actually paid to. Kept per expense item rather than per
  // report because a single liquidation routinely covers several suppliers,
  // and a TIN is only meaningful next to the specific purchase it belongs to.
  await pool.query("ALTER TABLE expense_items ADD COLUMN IF NOT EXISTS supplier_name TEXT");
  await pool.query("ALTER TABLE expense_items ADD COLUMN IF NOT EXISTS supplier_address TEXT");
  await pool.query("ALTER TABLE expense_items ADD COLUMN IF NOT EXISTS supplier_tin TEXT");

  // Stock issued to a job is project cost.
  //
  // Until now a project's cost was expense reports plus purchase orders, so
  // material taken off the shelf for a job landed nowhere: the warehouse went
  // on absorbing it and the project's margin read better than it was. Tagging
  // the movement is what connects the two.
  await pool.query(
    "ALTER TABLE inventory_transactions ADD COLUMN IF NOT EXISTS project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL"
  );
  // The cost at the moment of the movement, not today's.
  //
  // An item's unit_cost is a standing figure that moves every time stock is
  // bought at a different price. Multiplying quantity by the current cost at
  // read time would mean re-pricing one item silently rewrote the cost of
  // every project it had ever gone to. Frozen here, the same way a statement
  // freezes its exchange rate.
  await pool.query("ALTER TABLE inventory_transactions ADD COLUMN IF NOT EXISTS unit_cost_at_move NUMERIC(14,2)");
  // Signed, as the effect on the project: positive when stock goes out to a
  // job, negative when it comes back. The rollup is then a plain SUM with no
  // rule about types encoded a second time somewhere else.
  await pool.query("ALTER TABLE inventory_transactions ADD COLUMN IF NOT EXISTS project_value NUMERIC(14,2)");
  await pool.query(
    "CREATE INDEX IF NOT EXISTS idx_inventory_transactions_project ON inventory_transactions(project_id) WHERE project_id IS NOT NULL"
  );

  // Which purchase order a receipt came from.
  //
  // Free text in the reason field was already being used for this — "PO 1001"
  // — which is a link nothing can check. Structured, it closes the one way a
  // project could be charged twice for the same goods: a PO tagged to a job
  // books its cost at purchase, so if those goods then enter stock and are
  // issued to that same job, the job pays for them again.
  //
  // The two paths are now mutually exclusive, enforced from both ends. A
  // project-tagged PO is a direct-to-site purchase and its goods do not enter
  // stock; anything bought into stock is bought untagged, and the job is
  // charged when the material is issued.
  await pool.query(
    "ALTER TABLE inventory_transactions ADD COLUMN IF NOT EXISTS purchase_order_id INTEGER REFERENCES purchase_orders(id) ON DELETE SET NULL"
  );
  await pool.query(
    "CREATE INDEX IF NOT EXISTS idx_inventory_transactions_po ON inventory_transactions(purchase_order_id) WHERE purchase_order_id IS NOT NULL"
  );

  // The expense category vocabulary, moved out of the source and into here so
  // an admin can extend it without a deploy.
  //
  // active vs deleted is the whole design. A category that has been used is
  // never removed: expense lines store the category as text, so dropping the
  // row would leave that spend referring to a word the list no longer knows —
  // and the dashboard, which folds anything unlisted into "Others", would
  // quietly reclassify years of history. Retiring it keeps it known to the
  // charts and stops it being offered for anything new. Only a category
  // nothing has ever used can actually be deleted.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS expense_categories (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      active BOOLEAN NOT NULL DEFAULT true,
      -- "Others" is the escape hatch the whole scheme rests on; it cannot be
      -- retired or removed, or there would be nowhere to file an oddity.
      is_system BOOLEAN NOT NULL DEFAULT false,
      created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
      created_by INTEGER REFERENCES employees(id) ON DELETE SET NULL
    )
  `);
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_expense_categories_name ON expense_categories(lower(name))");

  // Seeded from the list that used to live in the code, so nothing changes on
  // the day this ships. Does nothing on every start after the first.
  try {
    const { TERMS, OTHER } = require("./services/expenseOptions");
    for (const name of TERMS) {
      await pool.query(
        `INSERT INTO expense_categories (name, is_system) VALUES ($1, $2)
         ON CONFLICT (name) DO NOTHING`,
        [name, name === OTHER]
      );
    }
    // Deliberately NOT seeded from what is already in expense_items. The
    // free-text entries that predate the closed list are exactly what should
    // read as "Others" on the charts; bringing them in here would make them
    // known categories again and undo that.
  } catch (err) {
    console.warn("Could not seed expense categories:", err.message);
  }

  // Duplicate-receipt detection.
  //
  // A fingerprint of the receipt image, which is the only signal here that
  // nobody can edit around: the vendor name can be spelled differently, the
  // amount retyped and the OR number left blank, but the same photograph
  // filed twice hashes the same both times. The other checks catch the honest
  // mistake of keying one receipt in twice; this one catches somebody trying.
  await pool.query("ALTER TABLE expense_items ADD COLUMN IF NOT EXISTS receipt_hash TEXT");
  await pool.query("CREATE INDEX IF NOT EXISTS idx_expense_items_receipt_hash ON expense_items(receipt_hash)");
  // An official receipt number is unique per vendor by law, so the pair is
  // what identifies a receipt.
  await pool.query(
    "CREATE INDEX IF NOT EXISTS idx_expense_items_vendor_ref ON expense_items(supplier_name, receipt_ref)"
  );
  await pool.query("CREATE INDEX IF NOT EXISTS idx_expense_items_vendor_date ON expense_items(supplier_name, expense_date)");

  // What HR decided about a flagged pair.
  //
  // The check finds candidates; it does not know the answer. Two taxi rides at
  // the same fare on the same day are genuinely identical and genuinely both
  // real, so a cleared cluster has to stay cleared rather than reappearing
  // every time the page is opened — and who cleared it, and why, is exactly
  // the audit trail a duplicate claim needs.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS expense_duplicate_reviews (
      id SERIAL PRIMARY KEY,
      cluster_key TEXT NOT NULL UNIQUE,
      -- Null while the employee has been asked to explain but nobody has
      -- decided yet. Asking is a step before the verdict, not a verdict.
      verdict TEXT CHECK (verdict IN ('cleared','confirmed')),
      note TEXT,
      decided_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      decided_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    )
  `);

  // Asking the employee to explain comes before deciding, so a row can exist
  // with no verdict on it yet. Installs that got the table before this need
  // the constraint relaxed — CREATE TABLE IF NOT EXISTS will not do it.
  await pool.query("ALTER TABLE expense_duplicate_reviews ALTER COLUMN verdict DROP NOT NULL");
  await pool.query("ALTER TABLE expense_duplicate_reviews ADD COLUMN IF NOT EXISTS asked_at TEXT");
  await pool.query(
    "ALTER TABLE expense_duplicate_reviews ADD COLUMN IF NOT EXISTS asked_by INTEGER REFERENCES employees(id) ON DELETE SET NULL"
  );
  // Who it actually went to, kept as text: the point of recording it is to be
  // able to say later that the question was put, and to whom, even if the
  // employee record is gone by then.
  await pool.query("ALTER TABLE expense_duplicate_reviews ADD COLUMN IF NOT EXISTS asked_to TEXT");

  // Fingerprint whatever is already on file. Runs once — afterwards every
  // upload arrives with its hash already computed.
  try {
    const pending = await pool.query(
      "SELECT id, receipt_data FROM expense_items WHERE receipt_data IS NOT NULL AND receipt_hash IS NULL"
    );
    if (pending.rows.length) {
      const { createHash } = require("crypto");
      for (const row of pending.rows) {
        const hash = createHash("sha256").update(String(row.receipt_data)).digest("hex");
        await pool.query("UPDATE expense_items SET receipt_hash = $1 WHERE id = $2", [hash, row.id]);
      }
      console.log(`Fingerprinted ${pending.rows.length} existing receipt image(s) for duplicate checking`);
    }
  } catch (err) {
    // A backfill that cannot run must not stop the app starting; the checks
    // simply see fewer images until it does.
    console.warn("Could not fingerprint existing receipts:", err.message);
  }

  // The company this installation belongs to. Kept in the database rather
  // than hardcoded so the same build can be deployed for a different
  // company without touching the source.
  await pool.query("ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS company_name TEXT NOT NULL DEFAULT 'MARCA GROUP'");

  // The timezone this installation operates in. Attendance decides what
  // "today" means from it, and every displayed timestamp is rendered in it,
  // so it has to be one setting rather than a constant repeated per file.
  // Defaults to Asia/Manila, which is what it was hardcoded to.
  await pool.query("ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS timezone TEXT NOT NULL DEFAULT 'Asia/Manila'");

  // Who else is bidding. Free text rather than a lookup table — a
  // competitor on one deal is usually a name someone heard in a meeting,
  // not an entity worth maintaining a record for.
  await pool.query("ALTER TABLE deals ADD COLUMN IF NOT EXISTS competitor TEXT");

  // Automatic clean-up of clock-in/out selfies. A selfie is proof that the
  // right person clocked in, which is settled within weeks; kept forever they
  // were 86% of the database. Off until an admin turns it on, because turning
  // it on deletes photos for good. The attendance record itself — times,
  // place, status — is never touched.
  await pool.query("ALTER TABLE attendance_settings ADD COLUMN IF NOT EXISTS selfie_cleanup_enabled INTEGER NOT NULL DEFAULT 0");
  await pool.query("ALTER TABLE attendance_settings ADD COLUMN IF NOT EXISTS selfie_keep_months INTEGER NOT NULL DEFAULT 3");

  // Backups to the admin's own computer (GET /api/backups/...). The stamp
  // says a photo has been downloaded in a backup, so "only what is new" can
  // pick up where the last one stopped, and the clean-up can be told to
  // delete nothing that was never backed up — on by default.
  await pool.query("ALTER TABLE attendance ADD COLUMN IF NOT EXISTS selfie_backed_up_at TEXT");
  await pool.query("ALTER TABLE expense_items ADD COLUMN IF NOT EXISTS receipt_backed_up_at TEXT");
  await pool.query("ALTER TABLE attendance_settings ADD COLUMN IF NOT EXISTS selfie_require_backup INTEGER NOT NULL DEFAULT 1");

  // DTR uploads (routes/dtr.routes.js). An employee photographs their daily
  // time record for one pay cut-off — the 1st to 15th, or the 16th to the
  // month's end — and sends it to any of their manager, Admin, HR and Finance
  // (all by default; send_to holds the list). It then follows an approval
  // route, one step per row in dtr_steps: the manager approves first, then
  // any one of the Admin/HR/Finance people it was sent to gives the final
  // approval. Each step is decided the way leave, expense reports and cash
  // advances are: an optional note, never by the person who sent it, and a
  // rejection at any step ends the route. One submission per person per
  // cut-off: a pending or rejected one can be sent again, which replaces the
  // pages and starts the route over; an approved one is final. The pictures are
  // compressed on the phone before upload and kept in their own table, so
  // listing submissions never reads an image. After the keep period an admin
  // sets (6 months by default) the pictures are deleted and the submission
  // stays as a record that it was sent and received.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS dtr_submissions (
      id SERIAL PRIMARY KEY,
      employee_id INTEGER REFERENCES employees(id) ON DELETE CASCADE,
      worker_name TEXT,
      worker_company TEXT,
      route_manager_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      period_start TEXT NOT NULL,
      period_end TEXT NOT NULL,
      send_to TEXT[] NOT NULL CHECK (cardinality(send_to) > 0 AND send_to <@ ARRAY['admin','hr','finance','manager']::text[]),
      note TEXT,
      pages INTEGER NOT NULL DEFAULT 0,
      bytes INTEGER NOT NULL DEFAULT 0,
      original_bytes INTEGER,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
      submitted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      submitted_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
      decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      decided_at TEXT,
      decision_note TEXT,
      current_step INTEGER,
      images_deleted_at TEXT,
      UNIQUE (employee_id, period_start),
      CHECK (employee_id IS NOT NULL OR worker_name IS NOT NULL)
    )`);
  // A DTR can be sent "for others": for another employee (employee_id set,
  // submitted_by is whoever uploaded it), or for someone not in the system
  // such as subcontractor labor (employee_id NULL, worker_name/company set).
  // One per outside worker per cut-off for each person who uploads them.
  // route_manager_id is the manager who approves the first step, fixed when
  // it is sent: the employee's own manager, or for an outside worker the
  // manager of whoever uploaded it.
  await pool.query(
    "CREATE UNIQUE INDEX IF NOT EXISTS uq_dtr_outside_worker ON dtr_submissions (submitted_by, lower(worker_name), period_start) WHERE employee_id IS NULL"
  );
  await pool.query(`
    CREATE TABLE IF NOT EXISTS dtr_steps (
      id SERIAL PRIMARY KEY,
      submission_id INTEGER NOT NULL REFERENCES dtr_submissions(id) ON DELETE CASCADE,
      step_no INTEGER NOT NULL,
      step_key TEXT NOT NULL CHECK (step_key IN ('manager','final')),
      approver_groups TEXT[] NOT NULL,
      status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','pending','approved','rejected')),
      decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      decided_at TEXT,
      note TEXT,
      UNIQUE (submission_id, step_no)
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS dtr_pages (
      id SERIAL PRIMARY KEY,
      submission_id INTEGER NOT NULL REFERENCES dtr_submissions(id) ON DELETE CASCADE,
      page_no INTEGER NOT NULL,
      image_data TEXT,
      bytes INTEGER NOT NULL DEFAULT 0,
      backed_up_at TEXT,
      UNIQUE (submission_id, page_no)
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS idx_dtr_submissions_status ON dtr_submissions (status, period_start)");
  // On by default at 6 months, as the owner asked; the backup safeguard is
  // there for an admin who wants a copy first, and off by default so the
  // clean-up does what it says without a backup routine behind it.
  await pool.query("ALTER TABLE attendance_settings ADD COLUMN IF NOT EXISTS dtr_cleanup_enabled INTEGER NOT NULL DEFAULT 1");
  await pool.query("ALTER TABLE attendance_settings ADD COLUMN IF NOT EXISTS dtr_keep_months INTEGER NOT NULL DEFAULT 6");
  await pool.query("ALTER TABLE attendance_settings ADD COLUMN IF NOT EXISTS dtr_require_backup INTEGER NOT NULL DEFAULT 0");

  // Gantt "create link": a subcontractor or employee with no portal login
  // drafts a schedule through a link, and nothing reaches the chart until an
  // admin or the project's owner approves it. Only a SHA-256 of the token is
  // kept, so the table alone cannot open a link.
  //   mode 'new'      — they propose a whole new project and its tasks
  //   mode 'existing' — they add tasks to project_id
  //   mode 'view'     — they see project_id's whole chart (no download) and
  //                     propose corrections to its tasks, or new ones
  // owner_id on a 'new' link is the employee who will own the project; they
  // review it alongside the admins.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS gantt_links (
      id SERIAL PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      mode TEXT NOT NULL CHECK (mode IN ('new','existing','view')),
      project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
      owner_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      label TEXT NOT NULL CHECK (char_length(label) BETWEEN 2 AND 120),
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      last_used_at TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
      CHECK ((mode <> 'new') = (project_id IS NOT NULL))
    )`);
  // One schedule per link. Resending replaces it while it is still waiting or
  // was sent back; once approved it is closed and project_id is the project
  // its tasks went into.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS gantt_submissions (
      id SERIAL PRIMARY KEY,
      link_id INTEGER NOT NULL UNIQUE REFERENCES gantt_links(id) ON DELETE CASCADE,
      data JSONB NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','returned','approved')),
      revision INTEGER NOT NULL DEFAULT 1,
      review_note TEXT,
      reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      reviewed_at TEXT,
      project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
      submitted_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    )`);
  // Inventory links: an admin or HR picks some items and sends a link to
  // employees, who must be signed in to use it. Through it they correct the
  // count and details of just those items, or add new ones; nothing touches
  // stock until an admin or HR approves it. employee_id null means any signed-in
  // employee holding the link.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS inventory_links (
      id SERIAL PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL CHECK (char_length(label) BETWEEN 2 AND 120),
      item_ids INTEGER[] NOT NULL DEFAULT '{}',
      allow_new BOOLEAN NOT NULL DEFAULT TRUE,
      employee_id INTEGER REFERENCES employees(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    )`);
  // One open proposal per person per link; once approved they can send
  // another (the next count).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS inventory_link_submissions (
      id SERIAL PRIMARY KEY,
      link_id INTEGER NOT NULL REFERENCES inventory_links(id) ON DELETE CASCADE,
      submitted_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      data JSONB NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','returned','approved')),
      revision INTEGER NOT NULL DEFAULT 1,
      review_note TEXT,
      reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      reviewed_at TEXT,
      submitted_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    )`);
  await pool.query(
    "CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_link_open ON inventory_link_submissions (link_id, submitted_by) WHERE status <> 'approved'"
  );
  // Photos. Kept out of the submission's JSON so listing submissions never
  // drags pictures along: inventory_link_photos holds them while a new item
  // waits for review (item_key is its "a1", "a2"… in the submission), and
  // approval moves them onto the created item in inventory_item_photos.
  // Compressed JPEG data URLs, a few hundred KB each at most.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS inventory_link_photos (
      id SERIAL PRIMARY KEY,
      submission_id INTEGER NOT NULL REFERENCES inventory_link_submissions(id) ON DELETE CASCADE,
      item_key TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 1,
      image_data TEXT NOT NULL,
      bytes INTEGER NOT NULL DEFAULT 0
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS idx_inventory_link_photos_sub ON inventory_link_photos (submission_id)");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS inventory_item_photos (
      id SERIAL PRIMARY KEY,
      item_id INTEGER NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
      image_data TEXT NOT NULL,
      bytes INTEGER NOT NULL DEFAULT 0,
      added_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      source TEXT,
      created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS idx_inventory_item_photos_item ON inventory_item_photos (item_id)");
}

// Seeded once on first boot only (ON CONFLICT DO NOTHING) — after that this
// row is entirely owned by admins via PUT /api/terms, so re-running migrate
// never overwrites edits. version matches what the login gate has always
// checked for, so this migration alone doesn't force existing users to
// re-accept; only an actual edit through the admin page does.
const DEFAULT_TERMS_CONTENT = `By continuing to use this application, you acknowledge and agree to the following terms governing your access to MARCA Group's Human Resources system.

1. Data Privacy
This system collects and processes personal information necessary for employment administration, including your name, contact details, employment records, attendance and time logs, GPS location at clock-in/out, photographs captured for attendance verification, performance records, and payroll and compensation data. This information is collected solely for legitimate HR, payroll, and business operations purposes, is accessible only to authorized personnel, and will not be shared with third parties except as required by law or company policy. You have the right to request access to, correction of, or clarification about your personal data held in this system.

2. Cybersecurity & Acceptable Use
You are responsible for keeping your login credentials confidential and must not share your account with anyone else. Any activity performed under your account is presumed to be yours. Attempting to access data, records, or accounts you are not authorized to view is strictly prohibited. All access and changes made within this system are logged for security and audit purposes. Suspected security incidents, unauthorized access, or lost/compromised credentials must be reported to HR or IT administration immediately.

3. Acknowledgment
Misuse of this system, including unauthorized data access, sharing of credentials, or circumvention of security controls, may result in disciplinary action up to and including termination, and may carry legal liability under applicable data privacy law. Use of this application is further subject to MARCA Group's Terms and Conditions.`;
const DEFAULT_TERMS_VERSION = "2026-08-11";

// What the schema code looks like right now. Any edit to this file, or to the
// expense vocabulary the categories are seeded from, changes it — and a
// changed fingerprint is what makes the next boot run the migrations.
const SCHEMA_FINGERPRINT = (() => {
  const { createHash } = require("crypto");
  const { readFileSync } = require("fs");
  const path = require("path");
  const h = createHash("sha256");
  // Line endings normalised first: a Windows checkout and Render's Linux one
  // hold the same code in different bytes, and two machines disagreeing on the
  // fingerprint would keep forcing each other into a full run.
  for (const f of [__filename, path.join(__dirname, "services", "expenseOptions.js")]) {
    h.update(readFileSync(f, "utf8").split("\r\n").join("\n"));
  }
  return h.digest("hex").slice(0, 16);
})();

let migrated = null;
// Idempotent: safe to call on every boot, and on almost every boot it now does
// nothing.
//
// The full run is 223 queries sent one after another, ~255 ms each to the
// database, which came to 68.7 seconds measured — and the server does not open
// its port until it finishes. That minute was paid on every deploy and, worse,
// on every wake from sleep, since the hosting plan idles the API when nobody
// is using it. It read as "the app is slow to load" because for that minute
// nothing loads at all.
//
// So the fingerprint of the schema code is stored after a successful run, and
// a boot that finds the same fingerprint skips the lot: one small query
// instead of 223. A deploy that changes this file still migrates in full, once.
// FORCE_MIGRATE=1 runs it regardless, for the day somebody changes the
// database by hand and wants the app to put things back.
db.migrate = function () {
  if (!migrated) {
    migrated = (async () => {
      const started = Date.now();
      await pool.query(
        `CREATE TABLE IF NOT EXISTS schema_meta (
           id INTEGER PRIMARY KEY CHECK (id = 1),
           fingerprint TEXT NOT NULL,
           migrated_at TEXT NOT NULL
         )`
      );
      const { rows } = await pool.query("SELECT fingerprint FROM schema_meta WHERE id = 1");
      if (rows[0]?.fingerprint === SCHEMA_FINGERPRINT && process.env.FORCE_MIGRATE !== "1") {
        console.log(`Schema unchanged (${SCHEMA_FINGERPRINT}) — migrations skipped in ${Date.now() - started} ms`);
        return;
      }
      await runMigrations();
      // Written only after every step succeeded. A run that fails part-way
      // leaves the old fingerprint, so the next boot tries again in full.
      await pool.query(
        `INSERT INTO schema_meta (id, fingerprint, migrated_at) VALUES (1, $1, $2)
         ON CONFLICT (id) DO UPDATE SET fingerprint = EXCLUDED.fingerprint, migrated_at = EXCLUDED.migrated_at`,
        [SCHEMA_FINGERPRINT, new Date().toISOString()]
      );
      console.log(`Migrated to ${SCHEMA_FINGERPRINT} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    })();
  }
  return migrated;
};

function runMigrations() {
  return pool
      .query(SCHEMA_SQL)
      .then(() =>
        pool.query(
          "INSERT INTO inventory_settings (id, alarm_threshold_percent) VALUES (1, 20) ON CONFLICT (id) DO NOTHING"
        )
      )
      .then(() =>
        pool.query(
          "INSERT INTO security_settings (id, idle_timeout_minutes) VALUES (1, 15) ON CONFLICT (id) DO NOTHING"
        )
      )
      .then(() => pool.query("INSERT INTO branding_settings (id, logo_data) VALUES (1, NULL) ON CONFLICT (id) DO NOTHING"))
      .then(() =>
        pool.query("INSERT INTO app_settings (id, currency_code, language) VALUES (1, 'PHP', 'en') ON CONFLICT (id) DO NOTHING")
      )
      .then(() =>
        pool.query("INSERT INTO terms_content (id, content, version) VALUES (1, $1, $2) ON CONFLICT (id) DO NOTHING", [
          DEFAULT_TERMS_CONTENT,
          DEFAULT_TERMS_VERSION,
        ])
      )
      .then(() =>
        pool.query(
          "INSERT INTO attendance_settings (id, face_recognition_enabled) VALUES (1, 0) ON CONFLICT (id) DO NOTHING"
        )
      )
      .then(() =>
        pool.query(
          "INSERT INTO payroll_settings (id, standard_hours_per_day, overtime_multiplier) VALUES (1, 8, 1.25) ON CONFLICT (id) DO NOTHING"
        )
      )
      .then(() => ensureLeaveTypeTaxonomy())
      .then(() => ensurePayrollPeriodHalf())
      .then(() => ensureBoardCardAssignees())
      .then(() => ensureAssetMarketValue())
      .then(() => ensureDealAging())
      .then(() => ensureReviewSchedule())
      .then(() => ensureAssetQuantity())
      .then(() => ensureCashAdvanceLink())
      .then(() => ensureCashAdvanceApproval())
      .then(() => seedCostCenters())
      .then(() => widenRealColumns())
      .then(() => ensurePurchaseOrderWorkOrder())
      .then(() => ensureExpenseType())
      .then(() => ensureProjectLinks())
      .then(() => ensureWorkingWeek())
      .then(() => ensureTaskUpdateStamp())
      .then(() => ensureUnpaidLeaveFlag())
      .then(() => ensureLeaveDayPart())
      .then(() => ensurePayrollTimeSettings())
      .then(() => ensurePayrollNightDifferential())
      .then(() => ensurePayrollDeductionBreakdown())
      .then(() => ensureEmployeeStandingDeductions())
      .then(() => ensureUserTermsAcceptance())
      .then(() => ensureCustomerLinks())
      .then(() => ensureLoginNotice())
      .then(() => ensureAppraisals())
      .then(() => ensureAwards())
      .then(() => backfillPaidInvoiceReceipts())
      .then(() => ensurePayments())
      .then(() => ensureCommission())
      .then(() => ensurePettyCash())
      .then(() => ensureApprovals())
      .then(() => ensureInbox());
}

// Payments: request for payment (RFP) -> approval route -> disbursement
// (check, bank transfer or cash). See routes/payments.routes.js for the flow
// and services/payments.js for the rules. Every peso that leaves the company
// is meant to pass through here, so each step is stamped with who and when.
//
// payment_requests     one request: payee, amount, purpose, what it pays for
//                      (a PO, a cash advance, an expense report) and where it
//                      is on its route. status: pending (on its route),
//                      approved (ready to pay), rejected (sent back), issued
//                      (check prepared, not yet handed over), paid, cancelled.
// payment_request_steps  the route, one row per step: manager -> finance ->
//                      admin (only at or above payment_settings.admin_threshold).
// payment_files        supporting documents of the request (kind 'support':
//                      invoice, billing, quotation) and proof of payment (kind
//                      'proof': signed voucher or receipt, deposit slip,
//                      transfer screenshot), kept out of the list queries.
// disbursements        how it was paid. One live (not voided) disbursement per
//                      request; a voided check keeps its number, so the check
//                      register has no gaps.
// bank_accounts        the company accounts checks are drawn on.
// Sales commission: a tier from the project's profit margin times what the
// customer has paid. One row of settings, edited by an Admin. Tiers are stored
// as from/to margin percentages (two decimals, both ends inclusive) so they read
// exactly as the owner set them: 10–29.99% → 0.5%, 30–50% → 1%, 50.01% up → 2%.
//
// SOP spending belongs to a job, so a cash advance can now name its project:
// the report that liquidates it starts on the same project, and an SOP line
// cannot be submitted without one (expenses.routes.js).
// Petty cash: a fixed float (imprest) held by a custodian.
//
//   fund      the float itself; its size is what was paid into it (fund and
//             top-up movements whose payment request was paid) less cash handed
//             back.
//   movement  every peso into or out of the float as a whole: the opening
//             funding, a top-up, a replenishment, cash returned. Money in goes
//             through Payments like every other payment (a payment request
//             with source 'petty_cash'), so it is approved, paid and on the
//             register; the movement only says what the request was for.
//   voucher   one petty cash voucher (PCV): what the custodian paid out. It is
//             "open" until a replenishment takes it, and replenished once that
//             replenishment's payment request is paid. A cancelled
//             replenishment frees its vouchers again.
//   count     a cash count against what the books say is on hand.
//
// Nothing here stores a balance. Cash on hand, the float and each voucher's
// state are worked out from the movements, their requests and the vouchers,
// the same way bank balances and supplier bills are.
async function ensurePettyCash() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS petty_cash_funds (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      custodian_employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
      cost_center TEXT,
      low_alert_percent NUMERIC(5,2) NOT NULL DEFAULT 25 CHECK (low_alert_percent >= 0 AND low_alert_percent <= 100),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed')),
      notes TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
      closed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      closed_at TEXT,
      low_alerted_at TEXT
    )`);
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS uq_petty_cash_funds_name ON petty_cash_funds(lower(btrim(name))) WHERE status = 'active'");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS petty_cash_movements (
      id SERIAL PRIMARY KEY,
      fund_id INTEGER NOT NULL REFERENCES petty_cash_funds(id) ON DELETE RESTRICT,
      kind TEXT NOT NULL CHECK (kind IN ('fund','top_up','replenish','return')),
      amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
      movement_date TEXT NOT NULL,
      payment_request_id INTEGER REFERENCES payment_requests(id) ON DELETE SET NULL,
      bank_entry_id INTEGER REFERENCES bank_entries(id) ON DELETE SET NULL,
      note TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS idx_petty_cash_movements_fund ON petty_cash_movements(fund_id)");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS petty_cash_vouchers (
      id SERIAL PRIMARY KEY,
      fund_id INTEGER NOT NULL REFERENCES petty_cash_funds(id) ON DELETE RESTRICT,
      voucher_no TEXT NOT NULL UNIQUE,
      voucher_date TEXT NOT NULL,
      payee TEXT NOT NULL,
      category TEXT NOT NULL,
      description TEXT,
      amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
      project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
      cost_center TEXT,
      receipt_ref TEXT,
      no_receipt_reason TEXT,
      file_name TEXT,
      file_mime TEXT,
      file_data TEXT,
      movement_id INTEGER REFERENCES petty_cash_movements(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','voided')),
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TEXT,
      voided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      voided_at TEXT,
      void_reason TEXT
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS idx_petty_cash_vouchers_fund ON petty_cash_vouchers(fund_id, voucher_date)");
  await pool.query("CREATE INDEX IF NOT EXISTS idx_petty_cash_vouchers_project ON petty_cash_vouchers(project_id)");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS petty_cash_counts (
      id SERIAL PRIMARY KEY,
      fund_id INTEGER NOT NULL REFERENCES petty_cash_funds(id) ON DELETE RESTRICT,
      counted_on TEXT NOT NULL,
      counted_amount NUMERIC(14,2) NOT NULL CHECK (counted_amount >= 0),
      expected_amount NUMERIC(14,2) NOT NULL,
      note TEXT,
      counted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    )`);
  // Payment requests that fund or replenish a petty cash float.
  await pool.query("ALTER TABLE payment_requests ADD COLUMN IF NOT EXISTS petty_cash_fund_id INTEGER REFERENCES petty_cash_funds(id) ON DELETE SET NULL");
  await pool.query(`
    DO $$ BEGIN
      ALTER TABLE payment_requests DROP CONSTRAINT IF EXISTS payment_requests_category_check;
      ALTER TABLE payment_requests ADD CONSTRAINT payment_requests_category_check
        CHECK (category IN ('supplier','bill','cash_advance','reimbursement','payroll','government','other','petty_cash'));
      ALTER TABLE payment_requests DROP CONSTRAINT IF EXISTS payment_requests_source_check;
      ALTER TABLE payment_requests ADD CONSTRAINT payment_requests_source_check
        CHECK (source IN ('manual','cash_advance','expense_report','petty_cash'));
    END $$;`);
}

// Approval delegation and overdue-approval reminders.
//
//   approval_delegations  "while I am away, X approves for me", from starts_on
//                         to ends_on inclusive (app timezone). Covers the steps
//                         that wait on one named person: the manager step of a
//                         payment request and of a DTR. Cancelled, never deleted.
//   approval_settings     one row: whether the morning reminder goes out, after
//                         how many days an approval counts as overdue, and when
//                         Admins are copied.
//   on_behalf_of          on a signed step: the manager the delegate signed for.
// In-app notifications (the bell). One row per person per message: every
// e-mail the app sends to someone with a login is also kept here, so it can be
// read in the app even when e-mail is off or lands in spam.
//   kind   what it is about (payment, leave, dtr…), for the icon and filter
//   link   the page it opens, inside the app
async function ensureInbox() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_notifications (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL DEFAULT 'general',
      title TEXT NOT NULL,
      body TEXT,
      link TEXT,
      created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
      read_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_user_notifications_user ON user_notifications (user_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_user_notifications_unread ON user_notifications (user_id) WHERE read_at IS NULL;
  `);
}

async function ensureApprovals() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS approval_delegations (
      id SERIAL PRIMARY KEY,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      delegate_employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      starts_on TEXT NOT NULL,
      ends_on TEXT NOT NULL,
      note TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
      cancelled_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      cancelled_at TEXT,
      CHECK (employee_id <> delegate_employee_id),
      CHECK (ends_on >= starts_on)
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS idx_approval_delegations_delegate ON approval_delegations(delegate_employee_id) WHERE cancelled_at IS NULL");
  await pool.query("CREATE INDEX IF NOT EXISTS idx_approval_delegations_employee ON approval_delegations(employee_id) WHERE cancelled_at IS NULL");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS approval_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      remind_enabled BOOLEAN NOT NULL DEFAULT true,
      remind_after_days INTEGER NOT NULL DEFAULT 2 CHECK (remind_after_days BETWEEN 1 AND 60),
      escalate_after_days INTEGER NOT NULL DEFAULT 5 CHECK (escalate_after_days BETWEEN 1 AND 90),
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TEXT
    )`);
  await pool.query("INSERT INTO approval_settings (id) VALUES (1) ON CONFLICT DO NOTHING");
  await pool.query("ALTER TABLE payment_request_steps ADD COLUMN IF NOT EXISTS on_behalf_of INTEGER REFERENCES employees(id) ON DELETE SET NULL");
  await pool.query("ALTER TABLE dtr_steps ADD COLUMN IF NOT EXISTS on_behalf_of INTEGER REFERENCES employees(id) ON DELETE SET NULL");
}

async function ensureCommission() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS commission_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      tiers JSONB NOT NULL,
      exclude_vat BOOLEAN NOT NULL DEFAULT true,
      count_withholding BOOLEAN NOT NULL DEFAULT true,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TEXT
    )
  `);
  await pool.query(
    `INSERT INTO commission_settings (id, tiers) VALUES (1, $1::jsonb) ON CONFLICT (id) DO NOTHING`,
    [JSON.stringify([
      { from: 10, to: 29.99, rate: 0.5 },
      { from: 30, to: 50, rate: 1 },
      { from: 50.01, to: null, rate: 2 },
    ])]
  );
  await pool.query("ALTER TABLE cash_advances ADD COLUMN IF NOT EXISTS project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL");
}

async function ensurePayments() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS payment_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      admin_threshold NUMERIC(14,2) NOT NULL DEFAULT 50000 CHECK (admin_threshold >= 0),
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TEXT
    )`);
  await pool.query("INSERT INTO payment_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
  // Admin switch: leave the manager step out of new requests (Finance first).
  await pool.query("ALTER TABLE payment_settings ADD COLUMN IF NOT EXISTS skip_manager BOOLEAN NOT NULL DEFAULT false");
  await pool.query("ALTER TABLE payment_settings ADD COLUMN IF NOT EXISTS skip_finance BOOLEAN NOT NULL DEFAULT false");
  // Post-dated checks: Finance is e-mailed this many days before a check's date.
  await pool.query("ALTER TABLE payment_settings ADD COLUMN IF NOT EXISTS pdc_remind_days INTEGER NOT NULL DEFAULT 3");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bank_accounts (
      id SERIAL PRIMARY KEY,
      bank_name TEXT NOT NULL,
      account_name TEXT NOT NULL,
      account_number TEXT,
      next_check_no TEXT,
      active BOOLEAN NOT NULL DEFAULT true,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS payment_requests (
      id SERIAL PRIMARY KEY,
      reference TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL CHECK (category IN ('supplier','bill','cash_advance','reimbursement','payroll','government','other')),
      payee TEXT NOT NULL,
      payee_employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      payee_tin TEXT,
      payee_address TEXT,
      purpose TEXT NOT NULL,
      amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
      invoice_ref TEXT,
      due_date TEXT,
      cost_center TEXT,
      preferred_method TEXT CHECK (preferred_method IN ('check','bank_transfer','cash')),
      purchase_order_id INTEGER REFERENCES purchase_orders(id) ON DELETE SET NULL,
      cash_advance_id INTEGER REFERENCES cash_advances(id) ON DELETE SET NULL,
      expense_report_id INTEGER REFERENCES expense_reports(id) ON DELETE SET NULL,
      source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','cash_advance','expense_report')),
      requested_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      requester_employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      route_manager_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','issued','paid','cancelled')),
      current_step INTEGER NOT NULL DEFAULT 1,
      submitted_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
      decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      decided_at TEXT,
      decision_note TEXT,
      cancelled_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      cancelled_at TEXT,
      cancel_reason TEXT,
      paid_at TEXT,
      created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS idx_payment_requests_status ON payment_requests(status)");
  await pool.query("CREATE INDEX IF NOT EXISTS idx_payment_requests_requested_by ON payment_requests(requested_by)");
  // One live request per cash advance / expense report, so approving one
  // twice can never pay it twice.
  await pool.query(
    "CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_requests_cash_advance ON payment_requests(cash_advance_id) WHERE cash_advance_id IS NOT NULL AND source = 'cash_advance' AND status <> 'cancelled'"
  );
  await pool.query(
    "CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_requests_expense_report ON payment_requests(expense_report_id) WHERE expense_report_id IS NOT NULL AND source = 'expense_report' AND status <> 'cancelled'"
  );
  await pool.query(`
    CREATE TABLE IF NOT EXISTS payment_request_steps (
      id SERIAL PRIMARY KEY,
      request_id INTEGER NOT NULL REFERENCES payment_requests(id) ON DELETE CASCADE,
      step_no INTEGER NOT NULL,
      step_key TEXT NOT NULL CHECK (step_key IN ('manager','finance','admin')),
      status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','pending','approved','rejected')),
      decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      decided_at TEXT,
      note TEXT,
      UNIQUE (request_id, step_no)
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS disbursements (
      id SERIAL PRIMARY KEY,
      request_id INTEGER NOT NULL REFERENCES payment_requests(id) ON DELETE RESTRICT,
      voucher_no TEXT NOT NULL UNIQUE,
      method TEXT NOT NULL CHECK (method IN ('check','bank_transfer','cash')),
      amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
      bank_account_id INTEGER REFERENCES bank_accounts(id) ON DELETE RESTRICT,
      check_no TEXT,
      check_date TEXT,
      reference TEXT,
      status TEXT NOT NULL CHECK (status IN ('issued','released','cleared','voided')),
      issued_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      issued_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
      released_to TEXT,
      released_on TEXT,
      released_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      released_at TEXT,
      cleared_on TEXT,
      cleared_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      voided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      voided_at TEXT,
      void_reason TEXT,
      notes TEXT
    )`);
  await pool.query(
    "CREATE UNIQUE INDEX IF NOT EXISTS uq_disbursements_check_no ON disbursements(bank_account_id, check_no) WHERE method = 'check'"
  );
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS uq_disbursements_live ON disbursements(request_id) WHERE status <> 'voided'");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS payment_files (
      id SERIAL PRIMARY KEY,
      request_id INTEGER NOT NULL REFERENCES payment_requests(id) ON DELETE CASCADE,
      disbursement_id INTEGER REFERENCES disbursements(id) ON DELETE SET NULL,
      kind TEXT NOT NULL CHECK (kind IN ('support','proof')),
      name TEXT NOT NULL,
      mime TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      data TEXT NOT NULL,
      uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS idx_payment_files_request ON payment_files(request_id)");

  // Check booklets: each booklet the bank hands over, by its reference and
  // check-number range, who holds it now (check_booklet_moves is the custody
  // trail) and what became of every leaf — issued on a voucher
  // (disbursements.booklet_id), voided, or spoiled blank (check_spoiled_leaves).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS check_booklets (
      id SERIAL PRIMARY KEY,
      bank_account_id INTEGER NOT NULL REFERENCES bank_accounts(id) ON DELETE RESTRICT,
      booklet_ref TEXT NOT NULL,
      first_no TEXT NOT NULL,
      last_no TEXT NOT NULL,
      received_on TEXT NOT NULL,
      received_from TEXT,
      holder TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled')),
      notes TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
      UNIQUE (bank_account_id, booklet_ref)
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS check_booklet_moves (
      id SERIAL PRIMARY KEY,
      booklet_id INTEGER NOT NULL REFERENCES check_booklets(id) ON DELETE CASCADE,
      moved_on TEXT NOT NULL,
      from_holder TEXT,
      to_holder TEXT NOT NULL,
      note TEXT,
      recorded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      recorded_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS check_spoiled_leaves (
      id SERIAL PRIMARY KEY,
      booklet_id INTEGER NOT NULL REFERENCES check_booklets(id) ON DELETE CASCADE,
      check_no TEXT NOT NULL,
      reason TEXT NOT NULL,
      recorded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      recorded_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
      UNIQUE (booklet_id, check_no)
    )`);
  await pool.query("ALTER TABLE disbursements ADD COLUMN IF NOT EXISTS booklet_id INTEGER REFERENCES check_booklets(id) ON DELETE SET NULL");
  // Bank balances: an account's balance forwarded (the balance at the start of
  // balance_as_of), plus money in and out recorded against it (bank_entries:
  // deposits, interest, bank charges, transfers between accounts), minus the
  // checks and transfers paid from it in Payments. low_balance_alert is the
  // level below which Finance and the Admins are reminded to fund it.
  await pool.query("ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS balance_forwarded NUMERIC(14,2)");
  await pool.query("ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS balance_as_of TEXT");
  await pool.query("ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS low_balance_alert NUMERIC(14,2)");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bank_entries (
      id SERIAL PRIMARY KEY,
      bank_account_id INTEGER NOT NULL REFERENCES bank_accounts(id) ON DELETE RESTRICT,
      entry_date TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('deposit','withdrawal')),
      amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
      description TEXT NOT NULL,
      reference TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','voided')),
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
      voided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      voided_at TEXT,
      void_reason TEXT
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS idx_bank_entries_account ON bank_entries(bank_account_id, entry_date)");
  // Bank reconciliation: one row per bank statement. A draft keeps the items
  // ticked so far (ticks, JSON); finishing it stamps recon_id on every ticked
  // payment and entry, which then cannot be voided, and keeps the figures and
  // the outstanding items of that day (outstanding, JSON) for the report.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bank_reconciliations (
      id SERIAL PRIMARY KEY,
      bank_account_id INTEGER NOT NULL REFERENCES bank_accounts(id) ON DELETE RESTRICT,
      statement_date TEXT NOT NULL,
      statement_balance NUMERIC(14,2) NOT NULL,
      opening_balance NUMERIC(14,2),
      cleared_in NUMERIC(14,2),
      cleared_out NUMERIC(14,2),
      deposits_in_transit NUMERIC(14,2),
      outstanding_out NUMERIC(14,2),
      book_balance NUMERIC(14,2),
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','completed')),
      ticks TEXT NOT NULL DEFAULT '[]',
      outstanding TEXT,
      notes TEXT,
      statement_name TEXT,
      statement_mime TEXT,
      statement_data TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
      completed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      completed_at TEXT
    )`);
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS uq_bank_recon_draft ON bank_reconciliations(bank_account_id) WHERE status = 'draft'");
  // The bank's CSV export imported into a reconciliation: its lines as read
  // (JSON), each with the ledger item it was matched to, if any.
  await pool.query("ALTER TABLE bank_reconciliations ADD COLUMN IF NOT EXISTS import_name TEXT");
  await pool.query("ALTER TABLE bank_reconciliations ADD COLUMN IF NOT EXISTS import_rows TEXT");
  await pool.query("ALTER TABLE disbursements ADD COLUMN IF NOT EXISTS recon_id INTEGER REFERENCES bank_reconciliations(id) ON DELETE SET NULL");
  await pool.query("ALTER TABLE bank_entries ADD COLUMN IF NOT EXISTS recon_id INTEGER REFERENCES bank_reconciliations(id) ON DELETE SET NULL");
  // The supplier's invoice behind a request: its date and amount, next to the
  // number already kept in invoice_ref. With them a request is checked against
  // the PO and the invoice (no paying past either, no paying an invoice twice).
  await pool.query("ALTER TABLE payment_requests ADD COLUMN IF NOT EXISTS invoice_date TEXT");
  await pool.query("ALTER TABLE payment_requests ADD COLUMN IF NOT EXISTS invoice_amount NUMERIC(14,2)");
  await pool.query(
    "CREATE INDEX IF NOT EXISTS payment_requests_invoice_idx ON payment_requests (lower(btrim(payee)), lower(btrim(invoice_ref))) WHERE invoice_ref IS NOT NULL"
  );
  // Supplier records: who the company pays. Until now a supplier was only a
  // name typed on a PO or an expense receipt; a record keeps its TIN, address
  // and bank details in one place, and a payment request picks its payee from
  // it so every payment to a supplier traces back to the same record.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS suppliers (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      tin TEXT,
      address TEXT,
      contact_person TEXT,
      phone TEXT,
      email TEXT,
      bank_name TEXT,
      bank_account_name TEXT,
      bank_account_no TEXT,
      payment_terms_days INTEGER,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
      notes TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TEXT
    )`);
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS suppliers_name_key ON suppliers (lower(btrim(name)))");
  await pool.query("ALTER TABLE payment_requests ADD COLUMN IF NOT EXISTS payee_supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL");
  await pool.query("CREATE INDEX IF NOT EXISTS payment_requests_po_idx ON payment_requests (purchase_order_id) WHERE purchase_order_id IS NOT NULL");

  // Expanded withholding tax on a supplier payment. The request keeps the
  // gross amount (what the invoice says); the tax is worked out on the base
  // (the amount without VAT when the supplier is VAT-registered) and the
  // check or transfer goes out for the net. The tax is remitted to the BIR
  // and the supplier is given form 2307 for it.
  await pool.query("ALTER TABLE payment_requests ADD COLUMN IF NOT EXISTS ewt_atc TEXT");
  await pool.query("ALTER TABLE payment_requests ADD COLUMN IF NOT EXISTS ewt_rate NUMERIC(6,3)");
  await pool.query("ALTER TABLE payment_requests ADD COLUMN IF NOT EXISTS ewt_vat BOOLEAN NOT NULL DEFAULT false");
  await pool.query("ALTER TABLE payment_requests ADD COLUMN IF NOT EXISTS ewt_base NUMERIC(14,2)");
  await pool.query("ALTER TABLE payment_requests ADD COLUMN IF NOT EXISTS ewt_amount NUMERIC(14,2) NOT NULL DEFAULT 0");
  // The tax codes (ATC) Finance picks from, with their rates. Seeded with the
  // common ones; Finance keeps the list in step with the BIR's current rates.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ewt_codes (
      atc TEXT PRIMARY KEY,
      description TEXT NOT NULL,
      rate NUMERIC(6,3) NOT NULL CHECK (rate > 0 AND rate < 100),
      active BOOLEAN NOT NULL DEFAULT true,
      sort_order INTEGER NOT NULL DEFAULT 0,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TEXT
    )`);
  const { rows: ewtCount } = await pool.query("SELECT COUNT(*)::int AS n FROM ewt_codes");
  if (ewtCount[0].n === 0) {
    const seed = [
      ["WC158", "Goods — corporate supplier (top withholding agent)", 1],
      ["WI158", "Goods — individual supplier (top withholding agent)", 1],
      ["WC160", "Services — corporate supplier (top withholding agent)", 2],
      ["WI160", "Services — individual supplier (top withholding agent)", 2],
      ["WC120", "Contractors and subcontractors — corporate", 2],
      ["WI120", "Contractors and subcontractors — individual", 2],
      ["WC100", "Rental of property — corporate lessor", 5],
      ["WI100", "Rental of property — individual lessor", 5],
      ["WC010", "Professional fees — corporate, gross income ₱720,000 or less", 10],
      ["WC011", "Professional fees — corporate, gross income over ₱720,000", 15],
      ["WI010", "Professional fees — individual, gross income ₱3M or less", 5],
      ["WI011", "Professional fees — individual, gross income over ₱3M", 10],
    ];
    for (let i = 0; i < seed.length; i++) {
      await pool.query("INSERT INTO ewt_codes (atc, description, rate, sort_order) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [...seed[i], i + 1]);
    }
  }

  // Accounts payable: a supplier's bill, recorded when it arrives so what the
  // company owes is known before anyone files a payment for it. Paid through
  // payment requests linked to it (one or several, part payments allowed);
  // what is left is the bill's balance, aged by its due date.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS supplier_bills (
      id SERIAL PRIMARY KEY,
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
      bill_no TEXT NOT NULL,
      bill_date TEXT NOT NULL,
      due_date TEXT NOT NULL,
      amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
      description TEXT,
      purchase_order_id INTEGER REFERENCES purchase_orders(id) ON DELETE SET NULL,
      cost_center TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','cancelled')),
      file_name TEXT,
      file_mime TEXT,
      file_data TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TEXT,
      cancelled_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      cancelled_at TEXT,
      cancel_reason TEXT
    )`);
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_bills_no ON supplier_bills (supplier_id, lower(btrim(bill_no))) WHERE status <> 'cancelled'");
  await pool.query("CREATE INDEX IF NOT EXISTS supplier_bills_due_idx ON supplier_bills (due_date) WHERE status = 'open'");
  await pool.query("ALTER TABLE payment_requests ADD COLUMN IF NOT EXISTS supplier_bill_id INTEGER REFERENCES supplier_bills(id) ON DELETE SET NULL");
  await pool.query("CREATE INDEX IF NOT EXISTS payment_requests_bill_idx ON payment_requests (supplier_bill_id) WHERE supplier_bill_id IS NOT NULL");

  // Budget check on payment requests against the cost centre's budget for
  // the year: off, warn (shown to the requester and every approver), or
  // block (refused when it would go over).
  await pool.query("ALTER TABLE payment_settings ADD COLUMN IF NOT EXISTS budget_check TEXT NOT NULL DEFAULT 'warn'");
}

// Annual appraisals — see routes/appraisals.routes.js for the flow and
// services/appraisalForms.js for the forms and the scoring.
//
// appraisal_forms holds one rating sheet per role (sections and criteria as
// JSON, weights in percent). The defaults are inserted only while the table is
// empty, so a form HR renames or deletes never comes back on the next boot.
//
// appraisals keeps its own copy of the form (form_snapshot) taken when it is
// started, so changing a form never alters an appraisal under way or done.
// Ratings are JSON maps of ref → 1..5. One appraisal per employee per year.
async function ensureAppraisals() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS appraisal_forms (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      subtitle TEXT,
      job_titles TEXT NOT NULL DEFAULT '[]',
      sections TEXT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT true,
      position INTEGER NOT NULL DEFAULT 0,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TEXT,
      created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS appraisals (
      id SERIAL PRIMARY KEY,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      year INTEGER NOT NULL,
      period_start TEXT,
      period_end TEXT,
      form_id INTEGER REFERENCES appraisal_forms(id) ON DELETE SET NULL,
      form_snapshot TEXT NOT NULL,
      job_title TEXT,
      department TEXT,
      evaluator_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'self' CHECK (status IN ('self','evaluator','signoff','completed')),
      self_ratings TEXT NOT NULL DEFAULT '{}',
      manager_ratings TEXT NOT NULL DEFAULT '{}',
      self_notes TEXT,
      achievements TEXT,
      growth TEXT,
      action_plan TEXT,
      employee_comment TEXT,
      self_score NUMERIC(4,2),
      final_score NUMERIC(4,2),
      rating_band TEXT,
      returned_note TEXT,
      returned_at TEXT,
      returned_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      started_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      started_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
      self_submitted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      self_submitted_at TEXT,
      self_skipped BOOLEAN NOT NULL DEFAULT false,
      evaluated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      evaluated_at TEXT,
      signed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      signed_at TEXT,
      updated_at TEXT
    )`);
  // Performance reviews of several types. Annual and mid-year: one each per
  // person per year. Probationary and special reviews can happen more than once.
  await pool.query("ALTER TABLE appraisals ADD COLUMN IF NOT EXISTS eval_type TEXT NOT NULL DEFAULT 'annual'");
  await pool.query("ALTER TABLE appraisals DROP CONSTRAINT IF EXISTS appraisals_eval_type_check");
  await pool.query(
    "ALTER TABLE appraisals ADD CONSTRAINT appraisals_eval_type_check CHECK (eval_type IN ('annual','midyear','probationary','special'))"
  );
  await pool.query("ALTER TABLE appraisals ADD COLUMN IF NOT EXISTS title TEXT");
  // Probationary: the evaluator's recommendation (regularize / extend / end) and a note.
  await pool.query("ALTER TABLE appraisals ADD COLUMN IF NOT EXISTS recommendation TEXT");
  await pool.query("ALTER TABLE appraisals ADD COLUMN IF NOT EXISTS recommendation_note TEXT");
  await pool.query("ALTER TABLE appraisals DROP CONSTRAINT IF EXISTS appraisals_employee_id_year_key");
  await pool.query(
    "CREATE UNIQUE INDEX IF NOT EXISTS uq_appraisals_periodic ON appraisals (employee_id, year, eval_type) WHERE eval_type IN ('annual','midyear')"
  );
  // When the whole appraisal should be finished (signed off). Optional.
  await pool.query("ALTER TABLE appraisals ADD COLUMN IF NOT EXISTS due_date TEXT");
  // The employee's certification, word for word, as they agreed to it when sending.
  await pool.query("ALTER TABLE appraisals ADD COLUMN IF NOT EXISTS self_certification TEXT");
  // Job descriptions: one per role (on its form), plus duties HR writes for one person.
  await pool.query("ALTER TABLE appraisal_forms ADD COLUMN IF NOT EXISTS job_description TEXT");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS employee_job_notes (
      id SERIAL PRIMARY KEY,
      employee_id INTEGER NOT NULL UNIQUE REFERENCES employees(id) ON DELETE CASCADE,
      duties TEXT,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TEXT
    )`);
  // prepare().run() returns the new row's id, so every table needs one.
  await pool.query("ALTER TABLE employee_job_notes ADD COLUMN IF NOT EXISTS id SERIAL");
  await pool.query("CREATE INDEX IF NOT EXISTS idx_appraisals_year ON appraisals (year)");
  await pool.query("CREATE INDEX IF NOT EXISTS idx_appraisals_evaluator ON appraisals (evaluator_id)");
  // "Quantity Surveyor / Cost Estimator" became three roles: Quantity Surveyor,
  // Cost Estimator and Costing Supervisor. The combined form is renamed to
  // Quantity Surveyor and given its own criteria and description, but only
  // while nobody has edited it (updated_by IS NULL); an edited one is left alone.
  {
    const { DEFAULT_FORMS } = require("./services/appraisalForms");
    const { DEFAULT_JOB_DESCRIPTIONS } = require("./services/jobDescriptions");
    const qs = DEFAULT_FORMS.find((f) => f.name === "Quantity Surveyor");
    const taken = await pool.query("SELECT 1 FROM appraisal_forms WHERE name = 'Quantity Surveyor'");
    if (qs && taken.rowCount === 0) {
      await pool.query(
        `UPDATE appraisal_forms SET name = $1, subtitle = $2, job_titles = $3, sections = $4, job_description = $5
          WHERE name = 'Quantity Surveyor / Cost Estimator' AND updated_by IS NULL`,
        [qs.name, qs.subtitle, JSON.stringify(qs.job_titles), JSON.stringify(qs.sections), JSON.stringify(DEFAULT_JOB_DESCRIPTIONS[qs.name])]
      );
    }
  }
  // Built-in role forms. Each is added once, ever: the names already added are
  // remembered, so a role HR deletes stays deleted, while a role added to the
  // defaults in a later version still reaches an existing database.
  await pool.query("CREATE TABLE IF NOT EXISTS appraisal_form_seeds (id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE, seeded_at TEXT)");
  {
    const { DEFAULT_FORMS } = require("./services/appraisalForms");
    const seeded = new Set((await pool.query("SELECT name FROM appraisal_form_seeds")).rows.map((r) => r.name));
    const { rows: top } = await pool.query("SELECT COALESCE(MAX(position), 0)::int AS p FROM appraisal_forms");
    let next = top[0].p;
    for (const [i, form] of DEFAULT_FORMS.entries()) {
      if (seeded.has(form.name)) continue;
      // A form of that name already there (a database from before this list) counts as added.
      await pool.query(
        "INSERT INTO appraisal_forms (name, subtitle, job_titles, sections, position) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (name) DO NOTHING",
        [form.name, form.subtitle, JSON.stringify(form.job_titles), JSON.stringify(form.sections), top[0].p === 0 ? i + 1 : ++next]
      );
      await pool.query("INSERT INTO appraisal_form_seeds (name, seeded_at) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING", [form.name, new Date().toISOString()]);
    }
  }
  // Fill in the default job description of a role only while it has none
  // (NULL). One HR cleared on purpose is stored as "{}", so it stays clear.
  const { DEFAULT_JOB_DESCRIPTIONS } = require("./services/jobDescriptions");
  for (const [name, jd] of Object.entries(DEFAULT_JOB_DESCRIPTIONS)) {
    await pool.query("UPDATE appraisal_forms SET job_description = $1 WHERE name = $2 AND job_description IS NULL", [JSON.stringify(jd), name]);
  }
}

// Statements marked paid before payments were recorded have no payments
// behind them, so once the dashboards read collections from payments they
// would drop to nothing. Each gets one payment for its full amount on the day
// it was marked paid — which is exactly what "paid" asserted at the time — and
// a note saying so, so anybody who knows tax was withheld can see why the
// figure is round and correct it.
//
// Only touches paid statements with no payments at all, so it runs to nothing
// after the first time and never doubles anything up.
async function backfillPaidInvoiceReceipts() {
  const { rowCount } = await pool.query(
    `INSERT INTO invoice_receipts (invoice_id, kind, amount, received_on, reference, note)
     SELECT i.id, 'payment', i.amount,
            COALESCE(NULLIF(i.paid_date, ''), SUBSTRING(i.status_changed_at FROM 1 FOR 10), i.issue_date),
            NULL,
            'Recorded from the old "paid" status — the full amount was assumed. If tax was withheld, remove this and record the payment again with the 2307.'
     FROM invoices i
     WHERE i.status = 'paid' AND i.amount > 0
       AND NOT EXISTS (SELECT 1 FROM invoice_receipts r WHERE r.invoice_id = i.id)`
  );
  if (rowCount > 0) console.log(`Recorded ${rowCount} payment(s) for statements marked paid before payments were tracked`);
}

// Leaderboard and year-end awards — see services/leaderboard.js.
// award_settings: one year's weights, grace minutes and manager criteria.
// award_ratings: the manager's assessment of one person for one year.
// holidays: the company holiday calendar (not expected days; working one counts
//   as extended hours).
// award_categories: awards HR made up, each with its own criteria; managers
//   nominate people and rate them on those (award_category_ratings).
// awards: what HR has published, one row per winner. award_key is a built-in
//   award or "custom:<category id>"; a department award names its department
//   in label. A published award shows as a badge for a year.
async function ensureAwards() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS award_settings (
      id SERIAL PRIMARY KEY,
      year INTEGER NOT NULL UNIQUE,
      perf_weight INTEGER NOT NULL DEFAULT 40 CHECK (perf_weight BETWEEN 0 AND 100),
      att_weight INTEGER NOT NULL DEFAULT 25 CHECK (att_weight BETWEEN 0 AND 100),
      mgr_weight INTEGER NOT NULL DEFAULT 20 CHECK (mgr_weight BETWEEN 0 AND 100),
      extra_weight INTEGER NOT NULL DEFAULT 15 CHECK (extra_weight BETWEEN 0 AND 100),
      grace_minutes INTEGER NOT NULL DEFAULT 10 CHECK (grace_minutes BETWEEN 0 AND 120),
      show_ranking BOOLEAN NOT NULL DEFAULT false,
      criteria TEXT,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TEXT
    )`);
  // Months with the company, by 31 December, before anyone can win an award.
  await pool.query("ALTER TABLE award_settings ADD COLUMN IF NOT EXISTS min_months INTEGER NOT NULL DEFAULT 0 CHECK (min_months BETWEEN 0 AND 24)");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS award_ratings (
      id SERIAL PRIMARY KEY,
      year INTEGER NOT NULL,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      ratings TEXT NOT NULL DEFAULT '{}',
      comment TEXT,
      rated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      rated_at TEXT,
      UNIQUE (year, employee_id)
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS holidays (
      id SERIAL PRIMARY KEY,
      date TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'regular' CHECK (kind IN ('regular','special')),
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS award_categories (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      icon TEXT,
      description TEXT,
      criteria TEXT NOT NULL DEFAULT '[]',
      active BOOLEAN NOT NULL DEFAULT true,
      position INTEGER NOT NULL DEFAULT 0,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TEXT
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS award_category_seeds (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      seeded_at TEXT
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS award_category_ratings (
      id SERIAL PRIMARY KEY,
      year INTEGER NOT NULL,
      category_id INTEGER NOT NULL REFERENCES award_categories(id) ON DELETE CASCADE,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      ratings TEXT NOT NULL DEFAULT '{}',
      comment TEXT,
      rated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      rated_at TEXT,
      UNIQUE (year, category_id, employee_id)
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS awards (
      id SERIAL PRIMARY KEY,
      year INTEGER NOT NULL,
      award_key TEXT NOT NULL,
      label TEXT,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      citation TEXT,
      published_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      published_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    )`);
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS uq_awards_winner ON awards (year, award_key, COALESCE(label, ''), employee_id)");
  // The date printed on a year's award certificates ("Given this 19th day of
  // December 2026"), usually the awarding ceremony. Set by HR; without one a
  // certificate uses the day its award was published. Kept apart from
  // awards.published_at, which also times the badge and orders the list.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS award_certificate_dates (
      year INTEGER PRIMARY KEY,
      given_on TEXT NOT NULL,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    )`);
  // A manager's (or HR's) explanation for a day the clock did not record —
  // the portal was down, or a clock-out was missed because overtime ran past
  // midnight. Read by the leaderboard only: the attendance record itself, the
  // DTRs and payroll are left exactly as clocked.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS attendance_justifications (
      id SERIAL PRIMARY KEY,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      date TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('present', 'clock_out')),
      clock_in TEXT,
      clock_out TEXT,
      next_day BOOLEAN NOT NULL DEFAULT false,
      reason TEXT NOT NULL,
      justified_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      justified_at TEXT NOT NULL,
      UNIQUE (employee_id, date)
    )`);
  // Sample categories, each added once ever: one HR deletes stays deleted.
  const { DEFAULT_CATEGORIES } = require("./services/leaderboard");
  const seeded = new Set((await pool.query("SELECT name FROM award_category_seeds")).rows.map((r) => r.name));
  for (const [i, c] of DEFAULT_CATEGORIES.entries()) {
    if (seeded.has(c.name)) continue;
    await pool.query(
      "INSERT INTO award_categories (name, icon, description, criteria, position) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (name) DO NOTHING",
      [c.name, c.icon, c.description, JSON.stringify(c.criteria), i + 1]
    );
    await pool.query("INSERT INTO award_category_seeds (name, seeded_at) VALUES ($1, to_char(now(), 'YYYY-MM-DD HH24:MI:SS')) ON CONFLICT (name) DO NOTHING", [c.name]);
  }
}

// Rerun by the appraisal tests to check the upgrade of an older database.
db.ensureAppraisals = ensureAppraisals;

module.exports = db;
