const db = require("../db");

// In-app notifications — the bell in the top bar.
//
// Every e-mail the app sends goes through mailer.sendMail, and sendMail hands
// each one to deliver() here. Anyone among the recipients who has a login gets
// the same message in the app, so nothing depends on the e-mail arriving:
// it works when Resend is not set up, when a mail lands in spam, or when the
// person simply lives in the app. Recipients without a login (customers,
// suppliers) are skipped.
//
// The kind and link are worked out from the subject, so every existing e-mail
// opens the right page without each sender having to say so; a sender may pass
// its own kind and link.

// Checked in order; the first match wins.
const KINDS = [
  { kind: "approval", label: "Approvals", link: "/approvals", re: /approvals? (waiting|ha(s|ve) waited)|you approve for/i },
  { kind: "payment", label: "Payments", link: "/payments", re: /payment request|ready to pay|\bRFP-|post-dated|checks?\b|bank balance|supplier bill|petty cash|withholding|2307/i },
  { kind: "dtr", label: "DTR", link: "/attendance/dtr", re: /\bDTR\b/ },
  { kind: "leave", label: "Leave", link: "/leave", re: /\bleave\b/i },
  { kind: "cash_advance", label: "Cash advances", link: "/cash-advances", re: /cash advance|liquidat/i },
  { kind: "expense", label: "Expenses", link: "/expenses", re: /expense/i },
  { kind: "asset", label: "Assets", link: "/assets", re: /\basset/i },
  { kind: "work_order", label: "Work orders", link: "/work-orders", re: /work order/i },
  { kind: "task", label: "Tasks", link: "/board", re: /\btask\b/i },
  { kind: "stock", label: "Inventory", link: "/inventory", re: /\bstock\b/i },
  { kind: "appraisal", label: "Performance", link: "/appraisals", re: /appraisal|performance review/i },
  { kind: "sales", label: "Sales", link: "/deals", re: /opportunit/i },
  { kind: "invoice", label: "Billing", link: "/billing", re: /invoice|\bINV-/i },
  { kind: "review", label: "Business review", link: "/business-review", re: /business review/i },
  { kind: "birthday", label: "Birthday", link: null, re: /birthday/i },
];
const LABEL = Object.fromEntries(KINDS.map((k) => [k.kind, k.label]));
LABEL.general = "General";

const MAX_BODY = 4000;
const clip = (s, n) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s || null);

function classify(subject, text) {
  return KINDS.find((k) => k.re.test(subject)) || KINDS.find((k) => k.re.test(String(text || "").slice(0, 400))) || { kind: "general", link: null };
}

// A payment request named in the subject opens that request.
async function sharpen(kind, link, subject) {
  if (kind !== "payment") return link;
  const ref = String(subject).match(/\bRFP-\d{4}-\d{3,}\b/);
  if (!ref) return link;
  const row = await db.prepare("SELECT id FROM payment_requests WHERE reference = ?").get(ref[0]).catch(() => null);
  return row ? `/payments?open=${row.id}` : link;
}

// Never throws: a notification must not break the request or the e-mail.
async function deliver({ to, subject, text, kind, link }) {
  try {
    const emails = [...new Set((Array.isArray(to) ? to : [to]).filter(Boolean).map((e) => String(e).trim().toLowerCase()))];
    if (!emails.length || !subject) return 0;
    const found = classify(subject, text);
    const k = kind || found.kind;
    const l = link !== undefined ? link : await sharpen(k, found.link, subject);
    // One statement for everyone on the mail: find who has a login, file it for them.
    const r = await db
      .prepare(
        `INSERT INTO user_notifications (user_id, kind, title, body, link)
         SELECT DISTINCT u.id, ?::text, ?::text, ?::text, ?::text FROM users u LEFT JOIN employees e ON e.id = u.employee_id
          WHERE lower(u.email) = ANY(?::text[]) OR lower(e.email) = ANY(?::text[])`
      )
      .run(k, clip(String(subject), 300), clip(text ? String(text).trim() : null, MAX_BODY), l || null, emails, emails);
    return r.changes || 0;
  } catch (err) {
    console.error("In-app notification failed:", err.message);
    return 0;
  }
}

// Read ones go after 90 days, everything after a year: the bell is for what is
// current, and the audit log keeps the record of what was sent.
async function prune() {
  const r = await db
    .prepare(
      `DELETE FROM user_notifications
        WHERE (read_at IS NOT NULL AND created_at < to_char((now() - interval '90 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
           OR created_at < to_char((now() - interval '365 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')`
    )
    .run();
  return r.changes || 0;
}

function scheduleInboxPrune() {
  const tick = () => prune().catch((err) => console.error("Notification clean-up failed:", err.message));
  setTimeout(tick, 60 * 1000).unref();
  setInterval(tick, 24 * 60 * 60 * 1000).unref();
}

module.exports = { KINDS, LABEL, classify, deliver, prune, scheduleInboxPrune };
