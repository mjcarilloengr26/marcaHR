const db = require("../db");
const { appTimezone } = require("./timezone");

// DTR (daily time record) uploads: the rules that the route, the clean-up
// and the e-mails share.
//
// A DTR covers one pay cut-off, the same halves payroll uses: the 1st to the
// 15th, and the 16th to the month's last day. An employee sends it to any of
// these (all of them by default):
//   admin    users with the Admin role
//   hr       users with the HR role
//   finance  users whose employee record is in a Finance department or has
//            "finance" in the position — the same test the Reports page uses
//            to decide who counts as Finance, since Finance is a department
//            here and not a role.
//   manager  the employee's own manager (employees.manager_id). For a DTR
//            sent for someone not in the system — subcontractor labor —
//            the manager of whoever uploaded it. Fixed on the DTR when it is
//            sent (route_manager_id).
// A DTR is sent "for me" or "for others": for another employee, or for an
// outside worker by name. Neither the person it is for nor the person who
// uploaded it can approve it.
// The approval route (buildRoute) follows from that list: the manager
// approves first, then any one of the Admin/HR/Finance people it was sent to
// gives the final approval. Whoever is at the current step is e-mailed the
// pages; everyone on the list can see it and follow its progress. A
// rejection at any step ends the route. Admins see every DTR and can act at
// any step — for a manager who has no login, for instance.

// In route order: the manager first, then the final approvers.
const GROUPS = {
  manager: "Manager",
  hr: "HR",
  finance: "Finance",
  admin: "Admin",
};

const MAX_PAGES = 6;
// Per page, after the phone has compressed it. A compressed DTR page is
// ~150–350 KB, so 1 MB is room for a sharp photo of a dense sheet while
// still refusing an uncompressed camera original.
const MAX_PAGE_BYTES = 1024 * 1024;
const IMAGE_DATA_URL = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/;

// How many cut-offs back an employee can still send. Three months covers a
// late or replaced DTR without letting the picker run on for years.
const PERIODS_BACK = 6;

function pad(n) {
  return String(n).padStart(2, "0");
}

function lastDayOfMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// "2026-12-01" -> { start: "2026-12-01", end: "2026-12-15" }; null when the
// date is not the first day of a cut-off.
function periodFromStart(start) {
  const m = /^(\d{4})-(\d{2})-(01|16)$/.exec(String(start || ""));
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (month < 1 || month > 12) return null;
  const end = m[3] === "01" ? 15 : lastDayOfMonth(year, month);
  return { start, end: `${m[1]}-${m[2]}-${pad(end)}` };
}

function periodContaining(dateStr) {
  const [y, mo, d] = dateStr.split("-");
  return periodFromStart(`${y}-${mo}-${Number(d) <= 15 ? "01" : "16"}`);
}

function previousPeriod(period) {
  const [y, mo, d] = period.start.split("-").map(Number);
  if (d === 16) return periodFromStart(`${y}-${pad(mo)}-01`);
  const prevY = mo === 1 ? y - 1 : y;
  const prevM = mo === 1 ? 12 : mo - 1;
  return periodFromStart(`${prevY}-${pad(prevM)}-16`);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function periodLabel(period) {
  const [y, mo, d1] = period.start.split("-");
  const d2 = period.end.slice(8);
  return `${MONTHS[Number(mo) - 1]} ${Number(d1)}–${Number(d2)}, ${y}`;
}

async function todayInAppTz() {
  const tz = await appTimezone();
  return new Date().toLocaleDateString("en-CA", { timeZone: tz });
}

// The cut-offs an employee can send, newest first. The default is the cut-off
// a DTR is normally due for: the current one once it is within three days of
// closing (people hand it in on the 14th or the 30th), otherwise the one that
// just closed.
async function periodChoices() {
  const today = await todayInAppTz();
  const current = periodContaining(today);
  const list = [current];
  while (list.length < PERIODS_BACK) list.push(previousPeriod(list[list.length - 1]));
  const daysLeft = Math.round((Date.parse(current.end) - Date.parse(today)) / 86400000);
  const defaultStart = daysLeft <= 3 ? current.start : list[1].start;
  return {
    today,
    defaultStart,
    periods: list.map((p) => ({ ...p, label: periodLabel(p) })),
  };
}

// The employee's manager, when one is set: who they are and where to e-mail
// them. A manager without a login is still e-mailed (at their employee
// address) but cannot open the DTR in the app.
async function managerOf(employeeId) {
  if (!employeeId) return null;
  const row = await db
    .prepare(
      `SELECT m.id, m.first_name || ' ' || m.last_name AS name, COALESCE(u.email, m.email) AS email,
              (u.id IS NOT NULL) AS has_login
         FROM employees e JOIN employees m ON m.id = e.manager_id
         LEFT JOIN users u ON u.employee_id = m.id
        WHERE e.id = ? LIMIT 1`
    )
    .get(employeeId);
  return row || null;
}

// A manager by their employee id, for the e-mail and the form.
async function managerById(managerId) {
  if (!managerId) return null;
  const row = await db
    .prepare(
      `SELECT m.id, m.first_name || ' ' || m.last_name AS name, COALESCE(u.email, m.email) AS email,
              (u.id IS NOT NULL) AS has_login
         FROM employees m LEFT JOIN users u ON u.employee_id = m.id
        WHERE m.id = ? LIMIT 1`
    )
    .get(managerId);
  return row || null;
}

// What this user may review. Admin: everything. Others: the groups they
// belong to, plus DTRs from the people they manage when "Manager" was ticked.
async function reviewerOf(user) {
  if (!user) return { all: false, groups: [], employeeId: null, manages: false };
  const groups = [];
  if (user.role === "admin") groups.push("admin");
  if (user.role === "hr") groups.push("hr");
  let manages = false;
  if (user.employee_id) {
    // Finance membership and "manages someone" in one round trip.
    const r = await db
      .prepare(
        `SELECT
           EXISTS (SELECT 1 FROM employees e LEFT JOIN departments d ON d.id = e.department_id
                    WHERE e.id = ? AND lower(COALESCE(d.name, '') || ' ' || COALESCE(e.position, '')) LIKE '%finance%') AS finance,
           (EXISTS (SELECT 1 FROM employees WHERE manager_id = ?)
            OR EXISTS (SELECT 1 FROM dtr_submissions WHERE route_manager_id = ?)) AS manages`
      )
      .get(user.employee_id, user.employee_id, user.employee_id);
    if (r?.finance) groups.push("finance");
    manages = Boolean(r?.manages);
  }
  // Approval delegation: the managers this user stands in for today.
  const actsFor = await require("./delegation").actsFor(user.employee_id);
  const managerIds = user.employee_id ? [Number(user.employee_id), ...actsFor] : [];
  return { all: user.role === "admin", groups, employeeId: user.employee_id || null, manages: manages || actsFor.length > 0, actsFor, managerIds };
}

// Labels for the inbox heading: the groups this user reviews for.
function reviewLabels(ctx) {
  const keys = ctx.all ? ["admin", "hr", "finance", "manager"] : [...ctx.groups, ...(ctx.manages ? ["manager"] : [])];
  return [...new Set(keys)];
}

// The approval route for a send-to list: the manager first when ticked,
// then one final step shared by the Admin/HR/Finance groups that are.
function buildRoute(sendTo) {
  const steps = [];
  if (sendTo.includes("manager")) steps.push({ step_key: "manager", approver_groups: ["manager"] });
  const finals = sendTo.filter((g) => g !== "manager");
  if (finals.length) steps.push({ step_key: "final", approver_groups: finals });
  return steps.map((st, i) => ({ ...st, step_no: i + 1 }));
}

// Can this reviewer act at this step of this DTR (row needs route_manager_id)?
function canActOnStep(ctx, row, step) {
  if (!step) return false;
  if (ctx.all) return true;
  if (step.step_key === "manager") return (ctx.managerIds || []).includes(Number(row.route_manager_id));
  return (step.approver_groups || []).some((g) => ctx.groups.includes(g));
}

// Can this reviewer open a DTR row (needs send_to and route_manager_id)? Everyone on its route can, at any step.
function canReview(ctx, row) {
  if (ctx.all) return true;
  const to = row.send_to || [];
  if (to.some((g) => g !== "manager" && ctx.groups.includes(g))) return true;
  return to.includes("manager") && (ctx.managerIds || []).includes(Number(row.route_manager_id));
}

// The people in a group, by name (their employee name, or their login
// e-mail when the login has no employee record) — so a DTR can say who it
// is waiting for.
async function groupMembers(group) {
  const name = `COALESCE(NULLIF(TRIM(COALESCE(e.first_name, '') || ' ' || COALESCE(e.last_name, '')), ''), u.email) AS name`;
  if (group === "finance") {
    return db
      .prepare(
        `SELECT DISTINCT u.id, u.email, ${name} FROM users u
           JOIN employees e ON e.id = u.employee_id
           LEFT JOIN departments d ON d.id = e.department_id
          WHERE lower(COALESCE(d.name, '') || ' ' || COALESCE(e.position, '')) LIKE '%finance%'
          ORDER BY name`
      )
      .all();
  }
  return db
    .prepare(`SELECT u.id, u.email, ${name} FROM users u LEFT JOIN employees e ON e.id = u.employee_id WHERE u.role = ? ORDER BY name`)
    .all(group);
}

// Everyone in HR, Finance and Admin in one query: { hr: [...], finance: [...], admin: [...] }.
async function allGroupMembers() {
  const name = `COALESCE(NULLIF(TRIM(COALESCE(e.first_name, '') || ' ' || COALESCE(e.last_name, '')), ''), u.email) AS name`;
  const rows = await db
    .prepare(
      `SELECT u.role AS grp, u.id, u.email, ${name} FROM users u LEFT JOIN employees e ON e.id = u.employee_id
        WHERE u.role IN ('hr', 'admin')
       UNION ALL
       SELECT 'finance' AS grp, u.id, u.email, ${name} FROM users u
         JOIN employees e ON e.id = u.employee_id
         LEFT JOIN departments d ON d.id = e.department_id
        WHERE lower(COALESCE(d.name, '') || ' ' || COALESCE(e.position, '')) LIKE '%finance%'
       ORDER BY name`
    )
    .all();
  const out = { hr: [], finance: [], admin: [] };
  for (const r of rows) out[r.grp]?.push({ id: r.id, email: r.email, name: r.name });
  return out;
}

async function groupEmails(group) {
  return (await groupMembers(group)).map((r) => r.email).filter(Boolean);
}

// Who is e-mailed for one group; for "manager", the DTR's route manager.
async function recipientEmails(group, routeManagerId) {
  if (group === "manager") {
    const m = await managerById(routeManagerId);
    // Whoever stands in for the manager today is told as well.
    const stand = (await require("./delegation").delegatesOf(routeManagerId)).map((d) => d.email).filter(Boolean);
    return [...(m?.email ? [m.email] : []), ...stand];
  }
  return groupEmails(group);
}

// Everyone for a list of groups, each address once.
async function recipientsFor(groups, routeManagerId) {
  const all = [];
  for (const g of groups) all.push(...(await recipientEmails(g, routeManagerId)));
  return [...new Set(all.map((e) => e.toLowerCase()))];
}

// "HR, Finance and Admin" — always in the GROUPS order, whatever order
// they were stored in.
function groupList(list) {
  const order = Object.keys(GROUPS);
  const names = [...list].sort((x, y) => order.indexOf(x) - order.indexOf(y)).map((g) => GROUPS[g] || g);
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

// Checks and decodes the pages sent by the phone. Returns { pages } with
// buffers' sizes, or { error }.
function checkPages(pages) {
  if (!Array.isArray(pages) || pages.length === 0) return { error: "Add a photo of the DTR" };
  if (pages.length > MAX_PAGES) return { error: `Up to ${MAX_PAGES} pages per DTR` };
  const out = [];
  for (let i = 0; i < pages.length; i++) {
    const m = IMAGE_DATA_URL.exec(String(pages[i] || ""));
    if (!m) return { error: `Page ${i + 1} is not a picture` };
    const bytes = Buffer.byteLength(m[2], "base64");
    if (bytes > MAX_PAGE_BYTES) {
      return { error: `Page ${i + 1} is ${(bytes / 1024 / 1024).toFixed(1)} MB after compression — retake it a little further away` };
    }
    out.push({ data: pages[i], bytes, type: m[1] });
  }
  return { pages: out };
}

// ---- Automatic clean-up ---------------------------------------------------
//
// Deletes the pictures of DTRs whose cut-off ended longer ago than the keep
// period (6 months by default; Attendance → DTR settings). The submission —
// who sent it, for which cut-off, to whom, whether it was approved — stays, so
// the history still shows the DTR was handed in. On by default because the
// owner asked for it; "only delete backed-up DTRs" holds back any page that
// has not been in a backup ZIP yet, for an admin who wants a copy first.

const ACTION = "dtr_cleanup";
const KEEP_MIN = 1;
const KEEP_MAX = 120;

async function cleanupSettings() {
  const row = await db
    .prepare("SELECT dtr_cleanup_enabled, dtr_keep_months, dtr_require_backup FROM attendance_settings WHERE id = 1")
    .get();
  return {
    enabled: row?.dtr_cleanup_enabled === undefined || row?.dtr_cleanup_enabled === null ? true : Boolean(row.dtr_cleanup_enabled),
    keepMonths: Number(row?.dtr_keep_months) || 6,
    requireBackup: Boolean(row?.dtr_require_backup),
  };
}

function validKeepMonths(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= KEEP_MIN && n <= KEEP_MAX ? n : null;
}

// DTRs whose cut-off ended before this day lose their pictures.
async function cutoffFor(keepMonths) {
  const row = await db
    .prepare(
      `SELECT to_char(((now() AT TIME ZONE COALESCE((SELECT timezone FROM app_settings LIMIT 1), 'Asia/Manila'))::date
                       - make_interval(months => ?::int))::date, 'YYYY-MM-DD') AS cutoff`
    )
    .get(keepMonths);
  return row.cutoff;
}

async function previewDtrCleanup(keepMonths, requireBackup) {
  const cutoff = await cutoffFor(keepMonths);
  const row = await db
    .prepare(
      `SELECT COUNT(DISTINCT p.submission_id) FILTER (WHERE NOT ?::boolean OR p.backed_up_at IS NOT NULL)::int AS submissions,
              COUNT(*) FILTER (WHERE NOT ?::boolean OR p.backed_up_at IS NOT NULL)::int AS pages,
              COALESCE(SUM(p.bytes) FILTER (WHERE NOT ?::boolean OR p.backed_up_at IS NOT NULL), 0)::bigint AS bytes,
              COUNT(*) FILTER (WHERE p.backed_up_at IS NULL)::int AS not_backed_up
         FROM dtr_pages p JOIN dtr_submissions s ON s.id = p.submission_id
        WHERE s.period_end < ? AND p.image_data IS NOT NULL`
    )
    .get(requireBackup, requireBackup, requireBackup, cutoff);
  return {
    cutoff,
    keepMonths,
    requireBackup,
    submissions: row.submissions,
    pages: row.pages,
    bytes: Number(row.bytes),
    notBackedUp: row.not_backed_up,
  };
}

async function runDtrCleanup({ trigger = "schedule" } = {}) {
  const { enabled, keepMonths, requireBackup } = await cleanupSettings();
  if (!enabled) return { skipped: true };
  const before = await previewDtrCleanup(keepMonths, requireBackup);
  if (before.pages === 0) return { ...before, deleted: 0 };

  const rows = await db
    .prepare(
      `UPDATE dtr_pages p SET image_data = NULL
         FROM dtr_submissions s
        WHERE s.id = p.submission_id AND s.period_end < ? AND p.image_data IS NOT NULL
          AND (NOT ?::boolean OR p.backed_up_at IS NOT NULL)
        RETURNING p.submission_id`
    )
    .all(before.cutoff, requireBackup);
  const ids = [...new Set(rows.map((r) => r.submission_id))];
  // A submission is marked once none of its pages has a picture left.
  await db
    .prepare(
      `UPDATE dtr_submissions s SET images_deleted_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
        WHERE s.id = ANY(?::int[]) AND s.images_deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM dtr_pages p WHERE p.submission_id = s.id AND p.image_data IS NOT NULL)`
    )
    .run(ids);

  await db
    .prepare(
      `INSERT INTO audit_logs (user_id, user_email, action, entity_type, entity_id, details, ip_address)
       VALUES (NULL, ?, ?, 'dtr_submissions', NULL, ?, NULL)`
    )
    .run(
      "system",
      ACTION,
      JSON.stringify({
        trigger,
        keep_months: keepMonths,
        backed_up_only: requireBackup,
        waiting_for_backup: requireBackup ? before.notBackedUp : 0,
        deleted_before: before.cutoff,
        submissions: ids.length,
        pages: rows.length,
        bytes: before.bytes,
      })
    );
  return { ...before, deleted: rows.length, submissionsTouched: ids.length };
}

// Every six hours and once at boot, like the selfie clean-up.
function scheduleDtrCleanup() {
  const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
  const tick = () =>
    runDtrCleanup()
      .then((r) => {
        if (r && r.deleted) console.log(`DTR clean-up removed ${r.deleted} pages from DTRs before ${r.cutoff}`);
      })
      .catch((err) => console.error("DTR clean-up failed:", err.message));
  tick();
  setInterval(tick, CHECK_EVERY_MS).unref();
}

module.exports = {
  GROUPS,
  MAX_PAGES,
  MAX_PAGE_BYTES,
  KEEP_MIN,
  KEEP_MAX,
  periodFromStart,
  periodLabel,
  periodChoices,
  managerOf,
  managerById,
  reviewerOf,
  reviewLabels,
  canReview,
  buildRoute,
  canActOnStep,
  groupMembers,
  allGroupMembers,
  recipientEmails,
  recipientsFor,
  groupList,
  checkPages,
  cleanupSettings,
  validKeepMonths,
  previewDtrCleanup,
  runDtrCleanup,
  scheduleDtrCleanup,
};
