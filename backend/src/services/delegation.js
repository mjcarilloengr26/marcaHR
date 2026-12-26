const db = require("../db");
const { appTimezone } = require("./timezone");

// Approval delegation: "while I am away, X approves for me".
//
// Only the steps that wait on one named person can be handed on: the manager
// step of a payment request (petty cash replenishments included) and of a DTR.
// Every other approval is already shared by a role (HR, Admin, Finance), so
// anyone else in that role covers it.
//
// A delegation runs from starts_on to ends_on inclusive, in the app's own
// timezone. It is never passed along: if X is away too, X's own delegate does
// not inherit Mara's approvals. The person away keeps their own rights; the
// delegate adds to them.

async function today() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: await appTimezone(), year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

const ACTIVE = "d.cancelled_at IS NULL AND d.starts_on <= ? AND d.ends_on >= ?";

// The employees this person is standing in for today.
async function actsFor(employeeId) {
  if (!employeeId) return [];
  const t = await today();
  const rows = await db.prepare(`SELECT d.employee_id FROM approval_delegations d WHERE d.delegate_employee_id = ? AND ${ACTIVE}`).all(employeeId, t, t);
  return rows.map((r) => Number(r.employee_id));
}

// The manager ids whose manager steps this person may sign: their own, and
// anyone they stand in for today.
async function managerIds(employeeId) {
  if (!employeeId) return [];
  return [Number(employeeId), ...(await actsFor(employeeId))];
}

// Who is standing in for this person today: [{ employee_id, user_id, name, email, ends_on }].
async function delegatesOf(employeeId) {
  if (!employeeId) return [];
  const t = await today();
  return db
    .prepare(
      `SELECT d.delegate_employee_id AS employee_id, u.id AS user_id, e.first_name || ' ' || e.last_name AS name,
              COALESCE(u.email, e.email) AS email, d.ends_on
         FROM approval_delegations d
         JOIN employees e ON e.id = d.delegate_employee_id
         LEFT JOIN users u ON u.employee_id = e.id
        WHERE d.employee_id = ? AND ${ACTIVE}`
    )
    .all(employeeId, t, t);
}

// Everyone away today and who covers them, in one query: Map(employee_id -> [delegate names]).
async function awayToday() {
  const t = await today();
  const rows = await db
    .prepare(
      `SELECT d.employee_id, e.first_name || ' ' || e.last_name AS name, d.ends_on
         FROM approval_delegations d JOIN employees e ON e.id = d.delegate_employee_id
        WHERE ${ACTIVE}`
    )
    .all(t, t);
  const map = new Map();
  for (const r of rows) {
    if (!map.has(Number(r.employee_id))) map.set(Number(r.employee_id), []);
    map.get(Number(r.employee_id)).push({ name: r.name, ends_on: r.ends_on });
  }
  return map;
}

// For a step signed by someone other than the named manager: whose behalf.
// Returns the manager's employee id when the signer is standing in for them,
// otherwise null (the manager signed, or an Admin did in their own right).
// An Admin who is also the delegate is recorded as signing for the manager.
function onBehalfOf({ routeManagerId, signerEmployeeId, actsForIds }) {
  if (!routeManagerId || Number(routeManagerId) === Number(signerEmployeeId)) return null;
  return (actsForIds || []).includes(Number(routeManagerId)) ? Number(routeManagerId) : null;
}

module.exports = { today, actsFor, managerIds, delegatesOf, awayToday, onBehalfOf };
