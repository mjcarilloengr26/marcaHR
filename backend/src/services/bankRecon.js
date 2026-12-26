const db = require("../db");
const P = require("./payments");

// Bank reconciliation: matching an account's book against the bank's statement.
//
// One reconciliation per statement, in date order. It starts from the last
// reconciled statement's ending balance (or, for the first one, the account's
// balance forwarded) and lists every ledger item not yet reconciled that is
// dated on or before the statement date: checks and transfers paid from the
// account, and the money in or out recorded in its ledger. Finance ticks what
// the statement shows.
//
//   cleared balance  = opening + ticked money in − ticked money out
//   difference       = statement balance − cleared balance      (must be 0)
//
// and the usual reconciliation statement, which agrees with it:
//
//   statement balance + deposits in transit − outstanding checks and transfers
//     = adjusted bank balance = book balance on the statement date
//
// Finishing stamps recon_id on the ticked items (they can no longer be
// voided), marks ticked released checks cleared on the statement date, and
// keeps the figures and the outstanding items for the record.

const money = P.money;
const PAY_DATE = P.PAY_DATE_SQL;

async function lastCompleted(accountId, { before = null } = {}) {
  return db
    .prepare(
      `SELECT * FROM bank_reconciliations WHERE bank_account_id = ? AND status = 'completed' AND (?::int IS NULL OR id <> ?::int)
        ORDER BY statement_date DESC, id DESC LIMIT 1`
    )
    .get(accountId, before, before);
}

// Unreconciled, live ledger items of the account dated from the balance
// forwarded up to the statement date.
async function candidates(acct, statementDate) {
  const pays = await db
    .prepare(
      `SELECT d.id, ${PAY_DATE} AS date, d.method, d.amount, d.voucher_no, d.check_no, d.reference, d.status, d.issued_at AS created_at,
              d.request_id, r.reference AS request_reference, r.payee
         FROM disbursements d JOIN payment_requests r ON r.id = d.request_id
        WHERE d.bank_account_id = ? AND d.method IN ('check','bank_transfer') AND d.status <> 'voided' AND d.recon_id IS NULL
          AND ${PAY_DATE} >= ? AND ${PAY_DATE} <= ?`
    )
    .all(acct.id, acct.balance_as_of, statementDate);
  const entries = await db
    .prepare(
      `SELECT e.id, e.entry_date AS date, e.kind, e.amount, e.description, e.reference, e.created_at
         FROM bank_entries e
        WHERE e.bank_account_id = ? AND e.status = 'active' AND e.recon_id IS NULL AND e.entry_date >= ? AND e.entry_date <= ?`
    )
    .all(acct.id, acct.balance_as_of, statementDate);
  return sortLines([...pays.map(payLine), ...entries.map(entryLine)]);
}

function payLine(d) {
  const unreleased = d.method === "check" && d.status === "issued";
  return {
    key: `p:${d.id}`, type: "payment", id: d.id, request_id: d.request_id, date: d.date, created_at: d.created_at, status: d.status,
    description: `${d.method === "check" ? `Check no. ${d.check_no}` : "Bank transfer"} — ${d.payee}`,
    reference: [d.voucher_no, d.request_reference, d.reference].filter(Boolean).join(" · "),
    amount_in: 0, amount_out: money(d.amount), check_no: d.method === "check" ? d.check_no : null, ref: d.reference || "",
    tickable: !unreleased, note: unreleased ? "Not yet released to the payee, so it cannot be on the statement" : null,
  };
}

function entryLine(e) {
  return {
    key: `e:${e.id}`, type: "entry", id: e.id, date: e.date, created_at: e.created_at, kind: e.kind,
    description: e.description, reference: e.reference || "",
    amount_in: e.kind === "deposit" ? money(e.amount) : 0, amount_out: e.kind === "withdrawal" ? money(e.amount) : 0, check_no: null, ref: e.reference || "",
    tickable: true, note: null,
  };
}

function sortLines(lines) {
  return lines.sort((a, b) => (a.date === b.date ? String(a.created_at).localeCompare(String(b.created_at)) : a.date < b.date ? -1 : 1));
}

// The book balance at the end of a date: forwarded plus every live item dated
// from the balance forwarded up to that date, reconciled or not.
async function bookBalanceAt(acct, date) {
  const r = await db
    .prepare(
      `SELECT
         COALESCE((SELECT SUM(CASE WHEN e.kind = 'deposit' THEN e.amount ELSE -e.amount END) FROM bank_entries e
                    WHERE e.bank_account_id = ? AND e.status = 'active' AND e.entry_date >= ? AND e.entry_date <= ?), 0) AS entries,
         COALESCE((SELECT SUM(d.amount) FROM disbursements d
                    WHERE d.bank_account_id = ? AND d.method IN ('check','bank_transfer') AND d.status <> 'voided' AND ${PAY_DATE} >= ? AND ${PAY_DATE} <= ?), 0) AS paid`
    )
    .get(acct.id, acct.balance_as_of, date, acct.id, acct.balance_as_of, date);
  return money(Number(acct.balance_forwarded) + Number(r.entries) - Number(r.paid));
}

function figures({ opening, statement, ticked, unticked, book }) {
  const sum = (list, k) => money(list.reduce((t, l) => t + l[k], 0));
  const cleared_in = sum(ticked, "amount_in");
  const cleared_out = sum(ticked, "amount_out");
  const cleared_balance = money(opening + cleared_in - cleared_out);
  const deposits_in_transit = sum(unticked, "amount_in");
  const outstanding_out = sum(unticked, "amount_out");
  const adjusted_bank = money(statement + deposits_in_transit - outstanding_out);
  return {
    opening_balance: opening, cleared_in, cleared_out, cleared_balance, statement_balance: statement,
    difference: money(statement - cleared_balance), deposits_in_transit, outstanding_out, adjusted_bank, book_balance: book,
  };
}

const parseTicks = (t) => {
  try {
    const v = JSON.parse(t || "[]");
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
};

// Everything the reconciliation screen shows.
async function view(recId) {
  const rec = await db.prepare("SELECT * FROM bank_reconciliations WHERE id = ?").get(recId);
  if (!rec) return null;
  const acct = await P.bankBalance(rec.bank_account_id);
  const who = async (id) => (id ? (await db.prepare(`SELECT ${P.NAME_SQL("e", "u")} AS n FROM users u LEFT JOIN employees e ON e.id = u.employee_id WHERE u.id = ?`).get(id))?.n : null);
  const base = {
    id: rec.id, bank_account_id: rec.bank_account_id, statement_date: rec.statement_date, status: rec.status, notes: rec.notes,
    statement_file: rec.statement_name ? { name: rec.statement_name, mime: rec.statement_mime } : null,
    created_by_name: await who(rec.created_by), created_at: rec.created_at, completed_by_name: await who(rec.completed_by), completed_at: rec.completed_at,
    account: acct,
  };
  if (rec.status === "completed") {
    const pays = await db
      .prepare(
        `SELECT d.id, ${PAY_DATE} AS date, d.method, d.amount, d.voucher_no, d.check_no, d.reference, d.status, d.issued_at AS created_at,
                d.request_id, r.reference AS request_reference, r.payee
           FROM disbursements d JOIN payment_requests r ON r.id = d.request_id WHERE d.recon_id = ?`
      )
      .all(rec.id);
    const entries = await db
      .prepare("SELECT e.id, e.entry_date AS date, e.kind, e.amount, e.description, e.reference, e.created_at FROM bank_entries e WHERE e.recon_id = ?")
      .all(rec.id);
    let outstanding = [];
    try {
      outstanding = JSON.parse(rec.outstanding || "[]");
    } catch {
      outstanding = [];
    }
    const n = (v) => (v == null ? null : money(v));
    const fig = {
      opening_balance: n(rec.opening_balance), cleared_in: n(rec.cleared_in), cleared_out: n(rec.cleared_out),
      statement_balance: n(rec.statement_balance), deposits_in_transit: n(rec.deposits_in_transit), outstanding_out: n(rec.outstanding_out), book_balance: n(rec.book_balance),
    };
    fig.cleared_balance = money(fig.opening_balance + fig.cleared_in - fig.cleared_out);
    fig.difference = money(fig.statement_balance - fig.cleared_balance);
    fig.adjusted_bank = money(fig.statement_balance + fig.deposits_in_transit - fig.outstanding_out);
    const latest = await lastCompleted(rec.bank_account_id);
    return { ...base, figures: fig, reconciled: sortLines([...pays.map(payLine), ...entries.map(entryLine)]), outstanding, is_latest: latest?.id === rec.id };
  }
  const prev = await lastCompleted(rec.bank_account_id, { before: rec.id });
  const opening = prev ? money(prev.statement_balance) : acct.balance_forwarded;
  const lines = await candidates(acct, rec.statement_date);
  const tickSet = new Set(parseTicks(rec.ticks));
  for (const l of lines) l.ticked = l.tickable && tickSet.has(l.key);
  const fig = figures({
    opening,
    statement: money(rec.statement_balance),
    ticked: lines.filter((l) => l.ticked),
    unticked: lines.filter((l) => !l.ticked),
    book: await bookBalanceAt(acct, rec.statement_date),
  });
  return { ...base, opening_from: prev ? { statement_date: prev.statement_date, id: prev.id } : { balance_as_of: acct.balance_as_of }, figures: fig, lines, import: importOf(rec, tickSet) };
}

// The imported statement lines, each marked matched while its ledger item is
// still ticked.
function importOf(rec, tickSet) {
  if (!rec.import_rows) return null;
  let rows = [];
  try {
    rows = JSON.parse(rec.import_rows);
  } catch {
    return null;
  }
  const out = rows.map((r) => ({ ...r, matched: !!r.matched_key && tickSet.has(r.matched_key) }));
  return { name: rec.import_name, rows: out, matched: out.filter((r) => r.matched).length, unmatched: out.filter((r) => !r.matched).length };
}

class ReconError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

async function complete(recId, userId) {
  return db.transaction(async () => {
    const v = await view(recId);
    if (!v) throw new ReconError("Reconciliation not found", 404);
    if (v.status !== "draft") throw new ReconError("This reconciliation is already finished");
    if (v.figures.difference !== 0) throw new ReconError(`It does not balance yet: the statement and the ticked items differ by ${await P.amountText(v.figures.difference)}`);
    const ticked = v.lines.filter((l) => l.ticked);
    const unticked = v.lines.filter((l) => !l.ticked);
    let checksCleared = 0;
    for (const l of ticked) {
      if (l.type === "payment") {
        const r = await db.prepare("UPDATE disbursements SET recon_id = ? WHERE id = ? AND recon_id IS NULL AND status <> 'voided'").run(recId, l.id);
        if (r.changes !== 1) throw new ReconError("A payment on this statement has just changed — reload and check again", 409);
        const c = await db
          .prepare("UPDATE disbursements SET status = 'cleared', cleared_on = ?, cleared_by = ? WHERE id = ? AND method = 'check' AND status = 'released'")
          .run(v.statement_date, userId, l.id);
        checksCleared += c.changes;
      } else {
        const r = await db.prepare("UPDATE bank_entries SET recon_id = ? WHERE id = ? AND recon_id IS NULL AND status = 'active'").run(recId, l.id);
        if (r.changes !== 1) throw new ReconError("An entry on this statement has just changed — reload and check again", 409);
      }
    }
    const f = v.figures;
    const keep = unticked.map(({ key, type, id, request_id, date, description, reference, amount_in, amount_out, note }) => ({ key, type, id, request_id, date, description, reference, amount_in, amount_out, note }));
    await db
      .prepare(
        `UPDATE bank_reconciliations SET status = 'completed', opening_balance = ?, cleared_in = ?, cleared_out = ?, deposits_in_transit = ?, outstanding_out = ?,
           book_balance = ?, outstanding = ?, ticks = ?, completed_by = ?, completed_at = ? WHERE id = ? AND status = 'draft'`
      )
      .run(f.opening_balance, f.cleared_in, f.cleared_out, f.deposits_in_transit, f.outstanding_out, f.book_balance, JSON.stringify(keep), JSON.stringify(ticked.map((l) => l.key)), userId, P.nowUtc(), recId);
    return { figures: f, ticked: ticked.length, outstanding: unticked.length, checks_cleared: checksCleared, account_id: v.bank_account_id, statement_date: v.statement_date };
  })();
}

// Only the latest finished statement of an account can be reopened, and only
// when no other draft is open. Its items are freed and ticked again in the
// draft; checks it marked cleared stay cleared (they did clear).
async function reopen(recId) {
  return db.transaction(async () => {
    const rec = await db.prepare("SELECT * FROM bank_reconciliations WHERE id = ?").get(recId);
    if (!rec) throw new ReconError("Reconciliation not found", 404);
    if (rec.status !== "completed") throw new ReconError("Only a finished reconciliation can be reopened");
    const latest = await lastCompleted(rec.bank_account_id);
    if (latest.id !== rec.id) throw new ReconError(`Reopen the later statement (${latest.statement_date}) first`);
    const draft = await db.prepare("SELECT statement_date FROM bank_reconciliations WHERE bank_account_id = ? AND status = 'draft'").get(rec.bank_account_id);
    if (draft) throw new ReconError(`Finish or discard the open reconciliation (${draft.statement_date}) first`);
    const pays = await db.prepare("SELECT id FROM disbursements WHERE recon_id = ?").all(rec.id);
    const entries = await db.prepare("SELECT id FROM bank_entries WHERE recon_id = ?").all(rec.id);
    await db.prepare("UPDATE disbursements SET recon_id = NULL WHERE recon_id = ?").run(rec.id);
    await db.prepare("UPDATE bank_entries SET recon_id = NULL WHERE recon_id = ?").run(rec.id);
    const ticks = [...pays.map((p) => `p:${p.id}`), ...entries.map((e) => `e:${e.id}`)];
    await db
      .prepare(
        `UPDATE bank_reconciliations SET status = 'draft', ticks = ?, outstanding = NULL, opening_balance = NULL, cleared_in = NULL, cleared_out = NULL,
           deposits_in_transit = NULL, outstanding_out = NULL, book_balance = NULL, completed_by = NULL, completed_at = NULL WHERE id = ?`
      )
      .run(JSON.stringify(ticks), rec.id);
    return { freed: ticks.length, statement_date: rec.statement_date, account_id: rec.bank_account_id };
  })();
}

module.exports = { lastCompleted, candidates, bookBalanceAt, view, complete, reopen, parseTicks, ReconError };
