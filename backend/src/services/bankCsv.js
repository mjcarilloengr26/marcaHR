// Reading a bank's CSV statement export and matching its lines to the ledger.
//
// Banks lay their exports out differently, so the columns are found by their
// header names (and can be overridden): date, description, debit/withdrawal,
// credit/deposit — or one signed amount column — check number, reference and
// running balance. Account details printed above the header are skipped.
//
// Matching, each ledger item used once, in this order:
//   1. a check number on the line equals a check's number, same amount
//   2. a reference on the line equals the item's reference, same amount
//   3. same amount and direction, book date within MATCH_DAYS of the line's
//      date (a check can only clear after it was written); nearest date wins

const MATCH_DAYS = 10;
const MAX_ROWS = 3000;
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const s = String(text || "").replace(/^\uFEFF/, "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === "," || ch === ";" || ch === "\t") {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(cell.trim());
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  row.push(cell.trim());
  if (row.some((c) => c !== "")) rows.push(row);
  return rows;
}

const FIELDS = {
  date: /^(transaction |txn |posting |post |value |trans\.? )?date$|^date$/i,
  description: /description|particulars|details|narrative|remarks|transaction$|memo/i,
  debit: /debit|withdraw|dr\b|money out|payments?$/i,
  credit: /credit|deposit|cr\b|money in|receipts?$/i,
  amount: /^amount|amount$/i,
  check_no: /check|cheque|chk/i,
  reference: /ref/i,
  balance: /balance/i,
};

// The header row: the first with a date column and at least three cells.
function findHeader(rows) {
  for (let i = 0; i < Math.min(rows.length, 30); i++) {
    const r = rows[i];
    if (r.length >= 3 && r.some((c) => FIELDS.date.test(c) || /date/i.test(c))) return i;
  }
  // No column says "date": the first row of three or more filled cells, whose
  // columns are then chosen by hand.
  return rows.findIndex((r) => r.filter((c) => c !== "").length >= 3);
}

function detectMapping(header) {
  const map = {};
  const used = new Set();
  const take = (field, test) => {
    const idx = header.findIndex((h, i) => !used.has(i) && test(h));
    if (idx >= 0) {
      map[field] = idx;
      used.add(idx);
    }
  };
  take("balance", (h) => FIELDS.balance.test(h));
  take("date", (h) => FIELDS.date.test(h));
  if (map.date === undefined) take("date", (h) => /date/i.test(h));
  take("check_no", (h) => FIELDS.check_no.test(h));
  take("debit", (h) => FIELDS.debit.test(h));
  take("credit", (h) => FIELDS.credit.test(h));
  if (map.debit === undefined || map.credit === undefined) take("amount", (h) => FIELDS.amount.test(h));
  take("reference", (h) => FIELDS.reference.test(h));
  take("description", (h) => FIELDS.description.test(h));
  return map;
}

function parseAmount(v) {
  let s = String(v ?? "").trim();
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) {
    neg = true;
    s = s.slice(1, -1);
  }
  if (/\bDR\b|-$/i.test(s)) neg = true;
  s = s.replace(/\b(DR|CR)\b/gi, "").replace(/[^\d.\-]/g, "");
  if (s.startsWith("-")) {
    neg = !neg;
    s = s.slice(1);
  }
  s = s.replace(/-/g, "");
  if (!s || isNaN(Number(s))) return null;
  return money(neg ? -Number(s) : Number(s));
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n) => String(n).padStart(2, "0");
const ymd = (y, m, d) => {
  y = Number(y) < 100 ? 2000 + Number(y) : Number(y);
  m = Number(m);
  d = Number(d);
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 1990 && y <= 2100)) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
};

// dateFormat: "mdy" or "dmy" for 01/02/2026-style dates; ISO and month-name
// dates read either way.
function parseDate(v, dateFormat = "mdy") {
  const s = String(v ?? "").trim();
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(s);
  if (m) return ymd(m[1], m[2], m[3]);
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/.exec(s);
  if (m) return dateFormat === "dmy" ? ymd(m[3], m[2], m[1]) : ymd(m[3], m[1], m[2]);
  m = /^(\d{1,2})[\s-]([A-Za-z]{3})[A-Za-z]*[\s,-]+(\d{2,4})/.exec(s);
  if (m && MONTHS[m[2].toLowerCase()]) return ymd(m[3], MONTHS[m[2].toLowerCase()], m[1]);
  m = /^([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{1,2}),?\s+(\d{2,4})/.exec(s);
  if (m && MONTHS[m[1].toLowerCase()]) return ymd(m[3], MONTHS[m[1].toLowerCase()], m[2]);
  return null;
}

// "dmy" when a first part is over 12, "mdy" when a second part is, else mdy.
function guessDateFormat(values) {
  for (const v of values) {
    const m = /^(\d{1,2})[-/.](\d{1,2})[-/.]\d{2,4}/.exec(String(v || "").trim());
    if (!m) continue;
    if (Number(m[1]) > 12) return "dmy";
    if (Number(m[2]) > 12) return "mdy";
  }
  return "mdy";
}

// The statement's lines, read with the mapping.
function readStatement(text, { mapping = null, dateFormat = null } = {}) {
  const rows = parseCsv(text);
  const h = findHeader(rows);
  if (h < 0) return { error: "No header row with a date column was found in the file" };
  const header = rows[h];
  const map = mapping && Object.keys(mapping).length ? mapping : detectMapping(header);
  if (map.date === undefined) return { error: "Which column is the date? None was recognised", header, mapping: map };
  if (map.amount === undefined && map.debit === undefined && map.credit === undefined) {
    return { error: "Which columns are the amounts? No debit, credit or amount column was recognised", header, mapping: map };
  }
  const body = rows.slice(h + 1).slice(0, MAX_ROWS);
  const fmt = dateFormat || guessDateFormat(body.map((r) => r[map.date]));
  const lines = [];
  let skipped = 0;
  body.forEach((r) => {
    const date = parseDate(r[map.date], fmt);
    if (!date) {
      skipped++;
      return;
    }
    let inAmt = 0;
    let outAmt = 0;
    if (map.debit !== undefined || map.credit !== undefined) {
      const d = map.debit !== undefined ? parseAmount(r[map.debit]) : null;
      const c = map.credit !== undefined ? parseAmount(r[map.credit]) : null;
      if (d) outAmt = Math.abs(d);
      if (c) inAmt = Math.abs(c);
    } else {
      const a = parseAmount(r[map.amount]);
      if (a > 0) inAmt = a;
      else if (a < 0) outAmt = -a;
    }
    if (!inAmt && !outAmt) {
      skipped++;
      return;
    }
    const checkNo = map.check_no !== undefined ? String(r[map.check_no] || "").replace(/\D/g, "") : "";
    lines.push({
      i: lines.length,
      date,
      description: map.description !== undefined ? String(r[map.description] || "").slice(0, 200) : "",
      reference: map.reference !== undefined ? String(r[map.reference] || "").slice(0, 80) : "",
      check_no: checkNo,
      amount_in: money(inAmt),
      amount_out: money(outAmt),
      balance: map.balance !== undefined ? parseAmount(r[map.balance]) : null,
      matched_key: null,
      how: null,
    });
  });
  if (!lines.length) return { error: "No lines with a date and an amount were found under the header", header, mapping: map };
  const withBal = [...lines].reverse().find((l) => l.balance != null);
  return { header, mapping: map, date_format: fmt, lines, skipped, suggested_balance: withBal ? withBal.balance : null, last_date: lines.reduce((m, l) => (l.date > m ? l.date : m), lines[0].date) };
}

const digits = (s) => String(s || "").replace(/\D/g, "").replace(/^0+/, "");
const norm = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const daysApart = (a, b) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000);

// Matches statement lines to ledger candidates. candidates: [{ key, date,
// amount_in, amount_out, check_no, ref, tickable }], skipping keys in `taken`.
function matchLines(lines, candidates, taken = new Set()) {
  const free = candidates.filter((c) => c.tickable && !taken.has(c.key));
  const used = new Set();
  const same = (l, c) => money(l.amount_in) === money(c.amount_in) && money(l.amount_out) === money(c.amount_out);
  const pick = (l, test, how) => {
    if (l.matched_key) return;
    const hits = free.filter((c) => !used.has(c.key) && same(l, c) && test(c));
    if (!hits.length) return;
    hits.sort((a, b) => Math.abs(daysApart(l.date, a.date)) - Math.abs(daysApart(l.date, b.date)));
    l.matched_key = hits[0].key;
    l.how = how;
    used.add(hits[0].key);
  };
  for (const l of lines) if (l.check_no) pick(l, (c) => c.check_no && digits(c.check_no) === digits(l.check_no), "check number");
  for (const l of lines) {
    const refs = [norm(l.reference), norm(l.description)].filter((x) => x.length >= 4);
    if (refs.length) pick(l, (c) => { const r = norm(c.ref); return r.length >= 4 && refs.some((x) => x.includes(r) || r.includes(x)); }, "reference");
  }
  for (const l of lines) {
    pick(l, (c) => {
      const gap = daysApart(l.date, c.date);
      return c.amount_out ? gap >= -1 && gap <= MATCH_DAYS : Math.abs(gap) <= MATCH_DAYS;
    }, "amount and date");
  }
  return lines;
}

module.exports = { parseCsv, detectMapping, parseAmount, parseDate, guessDateFormat, readStatement, matchLines, MATCH_DAYS, MAX_ROWS };
