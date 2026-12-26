const db = require("../db");
const A = require("./approvals");
const P = require("./payments");
const { appTimezone } = require("./timezone");
const { companyName } = require("./branding");

// Morning reminder of overdue approvals.
//
// Each person gets one e-mail listing what has waited for them longer than
// the Admin's "remind after" days. Anything that has waited past "tell Admins
// after" goes to every Admin as well, with who it is waiting for — so an
// approval nobody is acting on does not stay invisible.
//
// Same rules as the other morning reminders: at or after the send hour (a
// sleeping server woken late still sends), once a day, recorded in the audit
// log so a restart never sends twice.

const ACTION = "approval_reminder";
const SEND_HOUR = Number(process.env.APPROVAL_REMIND_HOUR ?? 8);

async function localParts() {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: await appTimezone(), year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false });
  const parts = Object.fromEntries(fmt.formatToParts(new Date()).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) % 24 };
}

const line = async (x) =>
  `- ${x.type_label}${x.ref ? ` ${x.ref}` : ""}: ${x.title}${x.who ? ` — ${x.who}` : ""}${x.amount != null ? `, ${await P.amountText(x.amount)}` : ""} (waiting ${x.days} day${x.days === 1 ? "" : "s"})`;

// Works out who is owed a reminder. Returns { people: [{ email, name, items }], escalated: [{ item, approvers }] }.
async function collect(settings) {
  const users = await db
    .prepare(
      `SELECT u.id, u.email, u.role, u.employee_id,
              COALESCE(NULLIF(TRIM(COALESCE(e.first_name, '') || ' ' || COALESCE(e.last_name, '')), ''), u.email) AS name
         FROM users u LEFT JOIN employees e ON e.id = u.employee_id
        WHERE e.id IS NULL OR e.status = 'active'`
    )
    .all();
  const people = [];
  const byItem = new Map();
  for (const u of users) {
    const items = await A.waitingFor(u);
    const overdue = items.filter((x) => x.days >= settings.remind_after_days);
    if (overdue.length && u.email) people.push({ email: u.email, name: u.name, items: overdue });
    for (const x of items.filter((y) => y.days >= settings.escalate_after_days)) {
      if (!byItem.has(x.key)) byItem.set(x.key, { item: x, approvers: [] });
      byItem.get(x.key).approvers.push(u.name);
    }
  }
  const escalated = [...byItem.values()].sort((a, b) => b.item.days - a.item.days);
  return { people, escalated, admins: users.filter((u) => u.role === "admin" && u.email).map((u) => u.email) };
}

async function runApprovalReminder({ force = false } = {}) {
  const settings = await A.settings();
  const { date, hour } = await localParts();
  if (!force) {
    if (!settings.remind_enabled) return { skipped: "switched off" };
    if (hour < SEND_HOUR) return { skipped: "before the send hour" };
    const ran = await db.prepare("SELECT id FROM audit_logs WHERE action = ? AND details LIKE ? LIMIT 1").get(ACTION, `%"localDate":"${date}"%`);
    if (ran) return { skipped: "already ran today" };
  }
  const { people, escalated, admins } = await collect(settings);
  const company = await companyName();
  for (const p of people) {
    const lines = [];
    for (const x of p.items) lines.push(await line(x));
    P.guardedMail({
      to: [p.email],
      subject: `${p.items.length} approval${p.items.length === 1 ? "" : "s"} waiting for you over ${settings.remind_after_days} day${settings.remind_after_days === 1 ? "" : "s"}`,
      text: `Good morning ${p.name},\n\nThese are waiting for your approval:\n\n${lines.join("\n")}\n\nOpen Approvals → Waiting for me in ${company} to act on them. If you are away, set who approves for you on the same page.\n\n${company}`,
    });
  }
  if (escalated.length && admins.length) {
    const lines = [];
    for (const e of escalated) lines.push(`${await line(e.item)}\n    waiting for: ${[...new Set(e.approvers)].join(", ")}`);
    P.guardedMail({
      to: [...new Set(admins.map((x) => x.toLowerCase()))],
      subject: `${escalated.length} approval${escalated.length === 1 ? " has" : "s have"} waited ${settings.escalate_after_days}+ days`,
      text: `These approvals have waited ${settings.escalate_after_days} days or more:\n\n${lines.join("\n")}\n\nAn Admin can approve any of them, or follow up with the approver.\n\n${company}`,
    });
  }
  await db
    .prepare(
      `INSERT INTO audit_logs (user_id, user_email, action, entity_type, entity_id, details, ip_address)
       VALUES (NULL, 'system', ?, 'approvals', NULL, ?, NULL)`
    )
    .run(ACTION, JSON.stringify({ localDate: date, reminded: people.length, items: people.reduce((n, p) => n + p.items.length, 0), escalated: escalated.length }));
  return { localDate: date, reminded: people.length, escalated: escalated.length };
}

function scheduleApprovalReminder() {
  if (process.env.APPROVAL_REMIND_ENABLED === "false") {
    console.log("Overdue-approval reminder disabled (APPROVAL_REMIND_ENABLED=false)");
    return;
  }
  console.log(`Overdue-approval reminder armed for ${String(SEND_HOUR).padStart(2, "0")}:00 app time`);
  const tick = () =>
    runApprovalReminder()
      .then((r) => r && r.reminded && console.log(`Overdue-approval reminder sent to ${r.reminded} people (${r.escalated} escalated)`))
      .catch((err) => console.error("Overdue-approval reminder failed:", err.message));
  tick();
  setInterval(tick, 15 * 60 * 1000).unref();
}

module.exports = { ACTION, runApprovalReminder, scheduleApprovalReminder, collect };
