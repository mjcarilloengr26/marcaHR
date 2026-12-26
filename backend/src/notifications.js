const db = require("./db");
const { companyName } = require("./services/branding");
const { sendMail } = require("./mailer");

async function getEmployee(employeeId) {
  if (!employeeId) return null;
  return (await db.prepare("SELECT id, first_name, last_name, email FROM employees WHERE id = ?").get(employeeId)) || null;
}

async function getHrEmails() {
  const rows = await db.prepare("SELECT email FROM users WHERE role IN ('admin','hr')").all();
  return rows.map((r) => r.email);
}

// The person this employee reports to, when there is one. An asset request is
// usually theirs to judge before HR sees it, so they are copied in rather than
// finding out once the kit has already been handed over.
async function getManagerEmail(employeeId) {
  if (!employeeId) return null;
  const row = await db
    .prepare("SELECT m.email FROM employees e JOIN employees m ON m.id = e.manager_id WHERE e.id = ?")
    .get(employeeId);
  return (row && row.email) || null;
}

function fullName(emp) {
  return `${emp.first_name} ${emp.last_name}`;
}

// These are called fire-and-forget from route handlers (never awaited), so every
// notifier swallows its own errors — a DB hiccup or SMTP failure here must never
// surface as an unhandled rejection or break the request that triggered it.
function guarded(fn) {
  return async (...args) => {
    try {
      await fn(...args);
    } catch (err) {
      console.error("Notification failed:", err);
    }
  };
}

// A half day is worded as one, not as "0.5 day(s) ... 2026-12-22 to 2026-12-22".
const HALF_LABEL = { am: "morning", pm: "afternoon" };
function leaveWhen(start_date, end_date, day_part) {
  if (HALF_LABEL[day_part]) return `${start_date}, ${HALF_LABEL[day_part]} only`;
  return `${start_date} to ${end_date}`;
}

const notifyLeaveSubmitted = guarded(async ({ employee_id, leave_type_name, start_date, end_date, days, day_part }) => {
  const emp = await getEmployee(employee_id);
  if (!emp) return;
  const amount = HALF_LABEL[day_part] ? `a half day (${HALF_LABEL[day_part]})` : `${days} day(s)`;
  sendMail({
    to: await getHrEmails(),
    subject: `New leave request — ${fullName(emp)}`,
    text: `${fullName(emp)} requested ${amount} of ${leave_type_name} leave, ${leaveWhen(start_date, end_date, day_part)}.\n\nReview it in ${await companyName()}.`,
  });
});

const notifyLeaveStatusChanged = guarded(async ({ employee_id, leave_type_name, start_date, end_date, status, day_part }) => {
  const emp = await getEmployee(employee_id);
  if (!emp) return;
  sendMail({
    to: emp.email,
    subject: `Your leave request was ${status}`,
    text: `Hi ${emp.first_name},\n\nYour ${leave_type_name} leave request (${leaveWhen(start_date, end_date, day_part)}) was ${status}.`,
  });
});

// Somebody needs time off and has nothing left to take it as — not the paid
// allowance, and not the unpaid one either. At that point the app can only
// refuse, so the refusal is worth more than a message on a screen: HR is the
// only party who can unblock it, and they cannot act on a rejection they never
// saw.
//
// Throttled to one message per person, per leave type, per day. Somebody who
// really needs the time will try more than once, and turning that into a
// mailbox full of identical requests is how a notification stops being read.
const exhaustedSent = new Map();
function alreadyToldToday(key) {
  const today = new Date().toISOString().slice(0, 10);
  if (exhaustedSent.get(key) === today) return true;
  // Bounded: one entry per person per type, cleared out when the day turns.
  if (exhaustedSent.size > 500) exhaustedSent.clear();
  exhaustedSent.set(key, today);
  return false;
}

const notifyLeaveAllowanceExhausted = guarded(
  async ({ employee_id, leave_type_name, year, days, position, unpaid_type_name, unpaid_remaining }) => {
    const emp = await getEmployee(employee_id);
    if (!emp) return;
    if (alreadyToldToday(`${employee_id}:${leave_type_name}:${year}`)) return;

    const company = await companyName();
    const unpaid = unpaid_type_name
      ? `${unpaid_type_name} is also spent — ${unpaid_remaining} day(s) left of what was allocated.`
      : "There is no unpaid leave type set up to fall back on.";

    // To HR, because they are the only ones who can raise it.
    sendMail({
      to: await getHrEmails(),
      subject: `Leave allocation exhausted — ${fullName(emp)}`,
      text:
        `${fullName(emp)} tried to file ${days} day(s) of ${leave_type_name} for ${year} and was refused: ` +
        `${position.allocated} day(s) allocated, ${position.used} used` +
        (position.pending > 0 ? `, ${position.pending} awaiting approval` : "") +
        `.\n\n${unpaid}\n\n` +
        `They cannot file this leave at all until an allocation is raised. If the time off is genuine, ` +
        `increase their ${unpaid_type_name || "unpaid leave"} allocation for ${year} in ${company} — ` +
        `Leave > Leave Balances — and ask them to file it again.\n\n` +
        `This is sent once per person per leave type per day.`,
    });

    // And to the employee, so they know the ball is with HR rather than
    // assuming the app is broken.
    sendMail({
      to: emp.email,
      subject: `Your ${leave_type_name} request could not be filed`,
      text:
        `Hi ${emp.first_name},\n\n` +
        `Your request for ${days} day(s) of ${leave_type_name} could not be filed: the ${year} allocation is used up ` +
        `and there is no unpaid leave left to take it as either.\n\n` +
        `HR has been notified and can raise your allocation. Please contact them directly if the time off is urgent.\n\n` +
        `${company}`,
    });
  }
);

const notifyExpenseSubmitted = guarded(async ({ employee_id, title }) => {
  const emp = await getEmployee(employee_id);
  if (!emp) return;
  sendMail({
    to: await getHrEmails(),
    subject: `New expense report submitted — ${fullName(emp)}`,
    text: `${fullName(emp)} submitted an expense report: "${title}".\n\nReview it in ${await companyName()}.`,
  });
});

const notifyExpenseStatusChanged = guarded(async ({ employee_id, title, status }) => {
  const emp = await getEmployee(employee_id);
  if (!emp) return;
  sendMail({
    to: emp.email,
    subject: `Your expense report was ${status}`,
    text: `Hi ${emp.first_name},\n\nYour expense report "${title}" was ${status}.`,
  });
});

const notifyCardAssigned = guarded(async ({ employee_id, title }) => {
  const emp = await getEmployee(employee_id);
  if (!emp) return;
  sendMail({
    to: emp.email,
    subject: `You were assigned a task: ${title}`,
    text: `Hi ${emp.first_name},\n\nYou were assigned to the task "${title}" on the HR task board.`,
  });
});

const notifyWorkOrderAssigned = guarded(async ({ employee_id, title }) => {
  const emp = await getEmployee(employee_id);
  if (!emp) return;
  sendMail({
    to: emp.email,
    subject: `You were assigned a work order: ${title}`,
    text: `Hi ${emp.first_name},\n\nYou were assigned to the work order "${title}".`,
  });
});

const notifyLowStockAlarm = guarded(async ({ sku, name, quantity_on_hand, unit, reorder_level }) => {
  sendMail({
    to: await getHrEmails(),
    subject: `Low stock alarm — ${name}`,
    text: `${name} (SKU ${sku}) has dropped into the alarm zone: ${quantity_on_hand} ${unit} on hand (reorder level ${reorder_level} ${unit}).\n\nReview it in ${await companyName()} Inventory.`,
  });
});

const notifyAssetRequested = guarded(async ({ employee_id, asset_type, quantity, reason, needed_by }) => {
  const emp = await getEmployee(employee_id);
  if (!emp) return;
  const managerEmail = await getManagerEmail(employee_id);
  // One address may be both HR and somebody's manager; sending twice would just
  // look like the system stuttering.
  const to = [...new Set([...(await getHrEmails()), managerEmail].filter(Boolean))];
  if (to.length === 0) return;

  const lines = [
    `${fullName(emp)} requested ${quantity} × ${asset_type}.`,
    reason ? `Reason: ${reason}` : null,
    needed_by ? `Needed by: ${needed_by}` : null,
    "",
    `Approve or turn it down in ${await companyName()} under Company Assets.`,
  ].filter((l) => l !== null);

  sendMail({
    to,
    subject: `New asset request — ${fullName(emp)}`,
    text: lines.join("\n"),
  });
});

const notifyAssetRequestDecision = guarded(async ({ employee_id, asset_type, status, review_note }) => {
  const emp = await getEmployee(employee_id);
  if (!emp) return;
  sendMail({
    to: emp.email,
    subject: `Your asset request was ${status}`,
    text:
      `Hi ${emp.first_name},\n\nYour request for ${asset_type} was ${status}.` +
      (review_note ? `\n\nNote: ${review_note}` : ""),
  });
});

// Filing a return does not return anything — it asks someone to accept it —
// so this has to reach whoever can accept it, not just acknowledge the filing.
const notifyAssetReturnFiled = guarded(async (ret) => {
  const managerEmail = await getManagerEmail(ret.employee_id);
  const to = [...new Set([...(await getHrEmails()), managerEmail].filter(Boolean))];
  if (to.length === 0) return;

  const item = [ret.brand, ret.model, ret.asset_type].filter(Boolean).join(" ");
  const lines = [
    `${ret.employee_name} is returning ${ret.quantity} × ${item}` +
      `${ret.serial_number ? ` (serial ${ret.serial_number})` : ""}.`,
    ret.asset_outstanding_quantity > ret.quantity
      ? `${ret.asset_outstanding_quantity - ret.quantity} would remain on their record afterwards.`
      : "That is everything still out on this record.",
    `Return date: ${ret.return_date}`,
    ret.employee_note ? `Their note: ${ret.employee_note}` : null,
    ret.has_photo ? "A photo of the item is attached to the return." : "No photo was attached.",
    "",
    `The asset stays on ${ret.employee_name}'s record until this is accepted.`,
    `Accept or reject it in ${await companyName()} under Company Assets.`,
  ].filter((l) => l !== null);

  sendMail({ to, subject: `Asset return filed — ${item}`, text: lines.join("\n") });
});

const notifyAssetReturnDecision = guarded(async (ret) => {
  const emp = await getEmployee(ret.employee_id);
  if (!emp) return;
  const item = [ret.brand, ret.model, ret.asset_type].filter(Boolean).join(" ");
  const body =
    ret.status === "accepted"
      ? `Your return of ${ret.quantity} × ${item} was accepted, recorded in ${ret.asset_condition} condition.` +
        (ret.asset_outstanding_quantity > 0
          ? ` ${ret.asset_outstanding_quantity} still on your record.`
          : " Nothing further is on your record for this item.")
      : `Your return of ${ret.quantity} × ${item} was not accepted, so the ${ret.quantity === 1 ? "item is" : "items are"} still on your record.`;

  sendMail({
    to: emp.email,
    subject: `Asset return ${ret.status} — ${item}`,
    text: `Hi ${emp.first_name},\n\n${body}` + (ret.review_note ? `\n\nNote: ${ret.review_note}` : ""),
  });
});

const money = (n) => Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// The currency the app is configured in, so an amount in an email is never
// ambiguous about what it is denominated in.
async function currencyCode() {
  try {
    const row = await db.prepare("SELECT currency_code FROM app_settings WHERE id = 1").get();
    return row?.currency_code || "PHP";
  } catch {
    return "PHP";
  }
}

const amountText = async (n) => `${await currencyCode()} ${money(n)}`;

// Cash advances move real money before anyone has spent it, and a request that
// nobody sees is a request nobody answers. Every other queue in the app tells
// HR when something lands in it; this one did not, so requests simply sat
// there until somebody happened to open the page.
const notifyCashAdvanceRequested = guarded(async ({ employee_id, reference, amount, purpose, date_released }) => {
  const emp = await getEmployee(employee_id);
  if (!emp) return;
  const shown = await amountText(amount);
  sendMail({
    to: await getHrEmails(),
    subject: `Cash advance request — ${fullName(emp)} (${shown})`,
    text:
      `${fullName(emp)} has requested a cash advance.\n\n` +
      `Reference: ${reference}\n` +
      `Amount: ${shown}\n` +
      `Needed by: ${date_released || "not stated"}\n` +
      `Purpose: ${purpose || "not stated"}\n\n` +
      `It is waiting for a decision in ${await companyName()} — Cash Advances. ` +
      `Nothing is released until somebody approves it.`,
  });
});

// HR raising one directly is the handover actually happening: money is out,
// recorded against this person, and they are the one who will have to
// liquidate it. They are told because it is their liability, not because they
// asked for it.
const notifyCashAdvanceReleased = guarded(async ({ employee_id, reference, amount, purpose, released_by_name }) => {
  const emp = await getEmployee(employee_id);
  if (!emp) return;
  const shown = await amountText(amount);
  sendMail({
    to: emp.email,
    subject: `Cash advance released to you — ${reference}`,
    text:
      `Hi ${emp.first_name},\n\n` +
      `A cash advance of ${shown} has been released to you` +
      (released_by_name ? ` by ${released_by_name}` : "") +
      `.\n\n` +
      `Reference: ${reference}\n` +
      `Purpose: ${purpose || "not stated"}\n\n` +
      `File your expenses against this reference so it can be liquidated. Anything unspent is returned.\n\n` +
      `${await companyName()}`,
  });
});

// The answer to a request, which is the other half that was missing: somebody
// could approve an advance and the person who asked would never hear.
const notifyCashAdvanceDecision = guarded(
  async ({ employee_id, reference, amount, decision, decision_note, decided_by_name }) => {
    const emp = await getEmployee(employee_id);
    if (!emp) return;
    const approved = decision === "approved";
    const shown = await amountText(amount);
    sendMail({
      to: emp.email,
      subject: `Your cash advance request was ${approved ? "approved" : "declined"} — ${reference}`,
      text:
        `Hi ${emp.first_name},\n\n` +
        `Your cash advance request for ${shown} (${reference}) was ${approved ? "approved" : "declined"}` +
        (decided_by_name ? ` by ${decided_by_name}` : "") +
        `.\n\n` +
        (decision_note ? `Note: ${decision_note}\n\n` : "") +
        (approved
          ? `Finance will now prepare the payment (payment request filed under Payments); you will be e-mailed when it is released. File your expenses against ${reference} so it can be liquidated, and return anything unspent.`
          : `Nothing has been released. Speak to HR if you need this reconsidered.`) +
        `\n\n${await companyName()}`,
    });
  }
);


// One line per opportunity, ordered worst-first by the caller.
function dealLines(deals) {
  return deals.map((d) => {
    const bits = [`${d.days_in_stage}d in ${d.stage}`];
    if (d.days_past_close !== null && d.days_past_close > 0) bits.push(`${d.days_past_close}d past close`);
    return `  - ${d.title} (${d.customer_name}) - ${money(d.value)} - ${bits.join(", ")}`;
  });
}

// The daily stale-pipeline digest. Sales managers get everything; each owner
// gets only their own, because a list someone cannot act on is a list they
// learn to ignore.
const notifyStaleDeals = guarded(async ({ deals, thresholdDays, companyLabel }) => {
  if (!deals || deals.length === 0) return;
  const label = companyLabel || (await companyName());

  const hrTo = await getHrEmails();
  if (hrTo.length > 0) {
    const totalValue = deals.reduce((sum, d) => sum + Number(d.value || 0), 0);
    sendMail({
      to: hrTo,
      subject: `${deals.length} opportunit${deals.length === 1 ? "y has" : "ies have"} gone quiet`,
      text: [
        `${deals.length} open opportunit${deals.length === 1 ? "y has" : "ies have"} sat in the same stage for ${thresholdDays}+ days, or run past the close date it was given. Together they are worth ${money(totalValue)}.`,
        "",
        ...dealLines(deals),
        "",
        `Review them in ${label} under Sales.`,
      ].join("\n"),
    });
  }

  // Group by owner so each rep gets one email, not one per opportunity.
  const byOwner = new Map();
  for (const d of deals) {
    if (!d.owner_email) continue;
    if (!byOwner.has(d.owner_email)) byOwner.set(d.owner_email, []);
    byOwner.get(d.owner_email).push(d);
  }
  for (const [email, own] of byOwner) {
    sendMail({
      to: email,
      subject: `${own.length} of your opportunit${own.length === 1 ? "y needs" : "ies need"} an update`,
      text: [
        `These have not moved for ${thresholdDays}+ days, or are past their expected close date:`,
        "",
        ...dealLines(own),
        "",
        `Update the stage or push the close date in ${label} so the pipeline reflects where they really are.`,
      ].join("\n"),
    });
  }
});

// Asking an employee to explain lines that look like the same receipt twice.
//
// Deliberately NOT wrapped in guarded(). Every other notification here is
// fire-and-forget — nobody is waiting to hear whether the leave email went.
// This one is sent because somebody pressed a button and is standing there, so
// a failure has to reach them rather than being logged and swallowed.
//
// The tone matters. At this point nothing is proven: it is two lines that look
// alike, and the commonest answer is a good one. So the message asks rather
// than accuses, shows exactly which lines are in question so the employee can
// actually answer, and says plainly that nothing has been rejected.
async function askAboutDuplicateExpenses({ employee, items, asker, replyTo }) {
  if (!employee?.email) throw new Error(`${fullName(employee)} has no email address on file`);

  const company = await companyName();
  const lines = items.map(
    (i) =>
      `  • ${i.expense_date}  ${i.supplier_name || "—"}  ${i.description || i.category || ""}` +
      `  ${Number(i.amount).toLocaleString("en-PH", { minimumFractionDigits: 2 })}` +
      `${i.receipt_ref ? `  (receipt ${i.receipt_ref})` : "  (no receipt number)"}` +
      `  — on "${i.title}", ${i.status}`
  );

  const text = [
    `Hi ${employee.first_name},`,
    "",
    "These expense lines look alike, and we want to check whether they are two separate purchases or the same receipt entered twice:",
    "",
    ...lines,
    "",
    "Could you reply and let us know? If they are genuinely separate — two trips on the same day, or a charge and a fee from the same supplier — just say so and we will note it and close it off.",
    "",
    "Nothing has been rejected and no action is needed beyond your reply.",
    "",
    `Asked by ${asker || "the finance team"} · ${company}`,
  ].join("\n");

  await sendMail({
    to: employee.email,
    // The person who asked gets a copy, so the question and the answer sit in
    // the same place for whoever reviews this later.
    subject: `Quick question about an expense claim — ${items[0]?.supplier_name || "duplicate check"}`,
    text,
    replyTo: replyTo || undefined,
  });

  return employee.email;
}

module.exports = {
  askAboutDuplicateExpenses,
  notifyLeaveSubmitted,
  notifyLeaveStatusChanged,
  notifyLeaveAllowanceExhausted,
  notifyExpenseSubmitted,
  notifyExpenseStatusChanged,
  notifyCardAssigned,
  notifyWorkOrderAssigned,
  notifyLowStockAlarm,
  notifyAssetRequested,
  notifyAssetRequestDecision,
  notifyAssetReturnFiled,
  notifyAssetReturnDecision,
  notifyStaleDeals,
  notifyCashAdvanceRequested,
  notifyCashAdvanceReleased,
  notifyCashAdvanceDecision,
};
