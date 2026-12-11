// The year lists on the dashboards. They used to offer only the last four
// years, so anything older could not be looked at again however long the
// data was kept. Now they run from the first year the company has records
// for (orders and invoices go back to 2024) up to this year, and gain a year
// every January on their own — in 2076 the list simply runs 2076 to 2024.
export const FIRST_YEAR = 2024;

export function yearOptions({ ahead = 0, now = new Date() } = {}) {
  const top = now.getFullYear() + ahead;
  const years = [];
  for (let y = top; y >= Math.min(FIRST_YEAR, top); y -= 1) years.push(y);
  return years;
}
