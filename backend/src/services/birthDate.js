// Birth dates: one check shared by HR's employee form and the employee's own
// "When's your birthday?" prompt after sign-in.
//
// Returns { value } with a clean YYYY-MM-DD (or null to clear it), or
// { error } with a message for the person. The age window (15 to 100) is
// what catches a wrong year picked in a date field, e.g. this year's date.

const MIN_AGE = 15;
const MAX_AGE = 100;

function checkBirthDate(input) {
  if (input === null || input === undefined || String(input).trim() === "") return { value: null };
  const s = String(input).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return { error: "Enter the birthday as a full date (year, month and day)." };
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) return { error: "That date does not exist. Check the day and month." };
  const now = new Date();
  const ageOn = (years) => {
    const t = new Date(Date.UTC(now.getUTCFullYear() - years, now.getUTCMonth(), now.getUTCDate()));
    return t.toISOString().slice(0, 10);
  };
  if (s > ageOn(MIN_AGE)) return { error: `Check the year: that makes them younger than ${MIN_AGE}.` };
  if (s < ageOn(MAX_AGE)) return { error: `Check the year: that makes them older than ${MAX_AGE}.` };
  return { value: s };
}

module.exports = { checkBirthDate, MIN_AGE, MAX_AGE };
