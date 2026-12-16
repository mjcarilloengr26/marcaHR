const db = require("../db");
const { sendMail } = require("../mailer");
const { appTimezone } = require("./timezone");
const { companyName } = require("./branding");

// Birthday greetings by e-mail: on the morning of each active employee's
// birthday, one e-mail to their own address. The portal shows its own card
// with confetti after sign-in; this reaches people who do not sign in that day.
//
// Sent from SEND_HOUR (app time) onwards rather than only during that hour, so
// an instance that was asleep or restarting at 8:00 still sends later that day.
// The audit log records each send, so nobody gets two.

const ACTION = "birthday_email";
const SEND_HOUR = Number(process.env.BIRTHDAY_EMAIL_HOUR ?? 8);

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function localParts() {
  const tz = await appTimezone();
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false });
  const p = Object.fromEntries(fmt.formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24, tz };
}

const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

// Month-days greeted today: today's own, plus 29 February on 28 February of a
// year without one.
function birthdayKeys(localDate) {
  const md = localDate.slice(5);
  const keys = [md];
  if (md === "02-28" && !isLeap(Number(localDate.slice(0, 4)))) keys.push("02-29");
  return keys;
}

function birthdayEmail({ firstName, company }) {
  const subject = `Happy birthday, ${firstName}! 🎂`;
  const text = [
    `Happy birthday, ${firstName}!`,
    "",
    "Wishing you a wonderful year ahead, full of good health, happiness and success.",
    "",
    `With love from all of us at ${company} 🎉`,
  ].join("\n");
  // Tables and inline styles only: the same rules as every other e-mail here.
  const dots = ["#f94144", "#f3722c", "#f9c74f", "#90be6d", "#43aa8b", "#4d96ff", "#9b5de5", "#f15bb5"];
  const confetti = dots
    .concat(dots)
    .map((c, i) => `<span style="display:inline-block;width:${i % 3 ? 8 : 10}px;height:${i % 2 ? 8 : 12}px;margin:0 5px;background:${c};border-radius:${i % 4 ? 2 : 6}px;transform:rotate(${(i * 37) % 90}deg);"></span>`)
    .join("");
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f4f5f7;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:24px 12px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:14px;overflow:hidden;font-family:Segoe UI,Helvetica,Arial,sans-serif;">
<tr><td style="height:8px;line-height:8px;font-size:0;background:#f94144;background-image:linear-gradient(90deg,#f94144,#f9c74f,#43aa8b,#4d96ff,#9b5de5);">&nbsp;</td></tr>
<tr><td align="center" style="padding:22px 20px 0;">${confetti}</td></tr>
<tr><td align="center" style="padding:18px 28px 0;font-size:64px;line-height:1;">🎂</td></tr>
<tr><td align="center" style="padding:16px 28px 0;color:#111827;font-size:28px;font-weight:700;">Happy birthday, ${esc(firstName)}!</td></tr>
<tr><td align="center" style="padding:14px 36px 0;color:#111827;font-size:16px;line-height:1.6;">Wishing you a wonderful year ahead, full of good health, happiness and success.</td></tr>
<tr><td align="center" style="padding:16px 36px 6px;color:#6b7280;font-size:14px;">With love from all of us at ${esc(company)} 🎉</td></tr>
<tr><td align="center" style="padding:14px 20px 24px;">${confetti}</td></tr>
</table>
</td></tr></table></body></html>`;
  return { subject, text, html };
}

async function alreadySent(key) {
  const row = await db.prepare(`SELECT id FROM audit_logs WHERE action = ? AND details LIKE ? LIMIT 1`).get(ACTION, `%"key":"${key}"%`);
  return !!row;
}

async function record(key, emp, result) {
  await db
    .prepare(
      `INSERT INTO audit_logs (user_id, user_email, action, entity_type, entity_id, details, ip_address)
       VALUES (NULL, ?, ?, 'employee', ?, ?, NULL)`
    )
    .run("system", ACTION, emp.id, JSON.stringify({ key, name: `${emp.first_name} ${emp.last_name}`, result }));
}

async function runBirthdayEmails({ force = false } = {}) {
  const { date, hour } = await localParts();
  if (!force && hour < SEND_HOUR) return { skipped: "before the send hour", hour };
  const keys = birthdayKeys(date);
  const people = await db
    .prepare(
      `SELECT id, first_name, last_name, email FROM employees
       WHERE status = 'active' AND birth_date IS NOT NULL AND email IS NOT NULL AND email <> ''
         AND substr(birth_date, 6, 5) IN (${keys.map(() => "?").join(", ")})`
    )
    .all(...keys);
  if (!people.length) return { sent: 0, localDate: date };
  const company = await companyName();
  let sent = 0;
  for (const emp of people) {
    const key = `${date}:${emp.id}`;
    if (await alreadySent(key)) continue;
    const mail = birthdayEmail({ firstName: emp.first_name, company });
    const r = await sendMail({ to: emp.email, ...mail });
    // Recorded whether it went, failed or was skipped (no mail key): one try a
    // day, never a retry every quarter-hour into someone's inbox.
    const result = r.sent.length ? "sent" : r.skipped ? "skipped" : "failed";
    await record(key, emp, result);
    if (result === "sent") sent++;
  }
  return { sent, localDate: date };
}

function scheduleBirthdayEmails() {
  if (process.env.BIRTHDAY_EMAIL_ENABLED === "false") {
    console.log("Birthday e-mails disabled (BIRTHDAY_EMAIL_ENABLED=false)");
    return;
  }
  const CHECK_EVERY_MS = 15 * 60 * 1000;
  console.log(`Birthday e-mails armed from ${String(SEND_HOUR).padStart(2, "0")}:00 app time`);
  const tick = () =>
    runBirthdayEmails()
      .then((r) => {
        if (r && r.sent) console.log(`Birthday e-mails sent: ${r.sent}`);
      })
      .catch((err) => console.error("Birthday e-mails failed:", err.message));
  tick();
  setInterval(tick, CHECK_EVERY_MS).unref();
}

module.exports = { runBirthdayEmails, scheduleBirthdayEmails, birthdayEmail, birthdayKeys, ACTION };
