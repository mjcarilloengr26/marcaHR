const db = require("../db");
const { appTimezone } = require("./timezone");
const { pdcMonitor, emailPdcReminder, emailLowBalanceReminder } = require("./payments");

const ACTION = "pdc_reminder";
const LOW_ACTION = "bank_low_balance_reminder";
const BILLS_ACTION = "supplier_bills_due_reminder";

// The hour, in the app's own timezone, the post-dated check reminder goes out:
// at the start of the day, so there is time to fund the account.
const SEND_HOUR = Number(process.env.PDC_REMIND_HOUR ?? 8);

async function localParts() {
  const tz = await appTimezone();
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false });
  const parts = Object.fromEntries(fmt.formatToParts(new Date()).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) % 24 };
}

// The audit log records each day's run, so a restart never sends twice.
async function alreadyRanToday(localDate, action = ACTION) {
  return !!(await db.prepare("SELECT id FROM audit_logs WHERE action = ? AND details LIKE ? LIMIT 1").get(action, `%"localDate":"${localDate}"%`));
}

async function runPdcReminder({ force = false } = {}) {
  const { date, hour } = await localParts();
  if (!force) {
    // At or after the hour, not only during it: Render's free plan sleeps,
    // and a server woken at 10:00 should still send that day's reminder.
    if (hour < SEND_HOUR) return { skipped: "before the send hour" };
    if (await alreadyRanToday(date)) return { skipped: "already ran today" };
  }
  const monitor = await pdcMonitor();
  const listed = await emailPdcReminder(monitor);
  await db
    .prepare(
      `INSERT INTO audit_logs (user_id, user_email, action, entity_type, entity_id, details, ip_address)
       VALUES (NULL, 'system', ?, 'disbursement', NULL, ?, NULL)`
    )
    .run(ACTION, JSON.stringify({ localDate: date, listed, remindDays: monitor.remind_days }));
  return { listed, localDate: date };
}

// Low bank balances: same morning hour, same once-a-day rule, its own log line.
async function runLowBalanceReminder({ force = false } = {}) {
  const { date, hour } = await localParts();
  if (!force) {
    if (hour < SEND_HOUR) return { skipped: "before the send hour" };
    if (await alreadyRanToday(date, LOW_ACTION)) return { skipped: "already ran today" };
  }
  const listed = await emailLowBalanceReminder();
  await db
    .prepare(
      `INSERT INTO audit_logs (user_id, user_email, action, entity_type, entity_id, details, ip_address)
       VALUES (NULL, 'system', ?, 'bank_accounts', NULL, ?, NULL)`
    )
    .run(LOW_ACTION, JSON.stringify({ localDate: date, listed }));
  return { listed, localDate: date };
}

// Supplier bills overdue or due within the week with no payment asked for.
async function runBillsDueReminder({ force = false } = {}) {
  const { date, hour } = await localParts();
  if (!force) {
    if (hour < SEND_HOUR) return { skipped: "before the send hour" };
    if (await alreadyRanToday(date, BILLS_ACTION)) return { skipped: "already ran today" };
  }
  const listed = await require("./apBills").emailDueReminder(7);
  await db
    .prepare(
      `INSERT INTO audit_logs (user_id, user_email, action, entity_type, entity_id, details, ip_address)
       VALUES (NULL, 'system', ?, 'supplier_bills', NULL, ?, NULL)`
    )
    .run(BILLS_ACTION, JSON.stringify({ localDate: date, listed }));
  return { listed, localDate: date };
}

// Checked every 15 minutes so the send hour is found again after a restart.
function schedulePdcReminder() {
  if (process.env.PDC_REMIND_ENABLED === "false") {
    console.log("Post-dated check reminder disabled (PDC_REMIND_ENABLED=false)");
    return;
  }
  console.log(`Post-dated check and low bank balance reminders armed for ${String(SEND_HOUR).padStart(2, "0")}:00 app time`);
  const tick = () => {
    runPdcReminder()
      .then((r) => r && r.listed && console.log(`Post-dated check reminder sent for ${r.listed} checks`))
      .catch((err) => console.error("Post-dated check reminder failed:", err.message));
    runLowBalanceReminder()
      .then((r) => r && r.listed && console.log(`Low bank balance reminder sent for ${r.listed} accounts`))
      .catch((err) => console.error("Low bank balance reminder failed:", err.message));
    runBillsDueReminder()
      .then((r) => r && r.listed && console.log(`Supplier bills reminder sent for ${r.listed} bills`))
      .catch((err) => console.error("Supplier bills reminder failed:", err.message));
  };
  tick();
  setInterval(tick, 15 * 60 * 1000).unref();
}

module.exports = { runPdcReminder, runLowBalanceReminder, runBillsDueReminder, schedulePdcReminder, ACTION, LOW_ACTION, BILLS_ACTION };
