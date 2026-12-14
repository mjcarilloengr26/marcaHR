const db = require("../db");
const { appTimezone } = require("./timezone");
const F = require("./appraisalForms");

// Leaderboard: each active employee's year, scored on four things, as the
// basis of the year-end awards. Each score is 0–100.
//
// 1. Performance — from Performance Review: the annual review the evaluator
//    has sent (sign-off pending or signed); without one, the average of that
//    year's other reviews. 1–5 becomes 0–100 by score ÷ 5 × 100 (4.30 → 86).
//
// 2. Attendance — worked out from the clock-in records, because nothing marks
//    a day "late" by itself:
//    - Expected days are Monday to Friday — the rule payroll uses — from
//      1 January, the hire date, or the day the portal started recording
//      attendance, whichever is latest, up to yesterday (today is not over).
//    - Not expected: the holidays in the holiday calendar, and any weekday on
//      which nobody in the company clocked in (a shutdown or a holiday nobody
//      entered).
//    - Approved leave is excused: neither present nor absent.
//    - An expected day with no record and no approved leave is an absence.
//    - Late: clocked in after the shift start in payroll settings plus the
//      grace minutes set here.
//    - Score = 70 × attendance rate + 30 × punctuality, where attendance rate
//      = days present ÷ days due (expected less excused leave) and punctuality
//      = on-time days ÷ days clocked in.
//
// 3. Manager's assessment — the person's manager (or HR) rates them 1–5 on
//    the year's criteria (initiative, accuracy, skills, loyalty…). Average ÷ 5
//    × 100.
//
// 4. Extended hours — time given beyond the normal week:
//    - overtime on a working day: hours clocked inside the overtime window in
//      payroll settings (the same window payroll pays);
//    - every hour worked on a rest day (Saturday or Sunday) or a holiday.
//    Hours on a day = clock-out − clock-in, less an hour's break past 5 hours.
//    The person with the most extended hours scores 100; the rest in
//    proportion. Nobody with any: everyone 0.
//
// Overall = the weighted average of the four (40/25/20/15 by default, set per
// year). A part weighted 0 is left out. Someone still missing a part that
// counts (no sent review, not yet rated by their manager) has no overall score
// and is listed below the ranked people, with what is missing.

const DEFAULT_CRITERIA = [
  { key: "initiative", label: "Initiative", hint: "Starts work without being told; suggests and makes improvements." },
  { key: "accuracy", label: "Accuracy & quality", hint: "Work is correct and complete the first time." },
  { key: "skills", label: "Skills & job knowledge", hint: "Knows the work well and keeps learning." },
  { key: "loyalty", label: "Loyalty & commitment", hint: "Stands by the company and looks after its interests." },
  { key: "teamwork", label: "Teamwork", hint: "Helps others and works well with the team." },
  { key: "reliability", label: "Reliability", hint: "Can be counted on to finish what is given, on time." },
  { key: "attitude", label: "Attitude & conduct", hint: "Positive and respectful; follows company rules." },
  { key: "customer", label: "Customer focus", hint: "Treats clients well and represents the company well." },
];

// Sample award categories with their own criteria, added once; HR edits,
// archives or deletes them and makes new ones.
const DEFAULT_CATEGORIES = [
  {
    name: "Safety Champion",
    icon: "🦺",
    description: "Works safely every day and makes the site safer for everyone.",
    criteria: [
      { key: "ppe", label: "Follows safety rules and always wears the right PPE" },
      { key: "hazards", label: "Reports hazards, incidents and near misses promptly" },
      { key: "housekeeping", label: "Keeps tools and the work area safe and orderly" },
      { key: "coaching", label: "Reminds and helps others to work safely" },
    ],
  },
  {
    name: "Customer Service Excellence",
    icon: "🤝",
    description: "Goes out of their way for clients and wins their trust.",
    criteria: [
      { key: "responsive", label: "Responds to clients quickly and follows through" },
      { key: "courtesy", label: "Courteous and professional, even under pressure" },
      { key: "solves", label: "Solves the client's problem, not just the ticket" },
      { key: "feedback", label: "Praise or repeat business from clients" },
    ],
  },
  {
    name: "Innovation Award",
    icon: "💡",
    description: "Found a better, faster, cheaper or safer way of working.",
    criteria: [
      { key: "idea", label: "Came up with a new idea or improvement" },
      { key: "impact", label: "Measurable result: time, cost, quality or safety" },
      { key: "followthrough", label: "Saw it through and helped others adopt it" },
    ],
  },
  {
    name: "Best Team Player",
    icon: "🙌",
    description: "The colleague everyone wants on their team.",
    criteria: [
      { key: "helps", label: "Helps teammates without being asked" },
      { key: "shares", label: "Shares knowledge and trains others" },
      { key: "spirit", label: "Lifts team spirit; handles disagreement well" },
    ],
  },
];

const DEFAULTS = {
  perf_weight: 40,
  att_weight: 25,
  mgr_weight: 20,
  extra_weight: 15,
  grace_minutes: 10,
  show_ranking: false,
  // Months with the company, by 31 December of the award year, before anyone
  // can win an award — so a few good months never outrank a whole year.
  // 0 = off (the default: the portal itself is new); HR switches it on per year.
  min_months: 0,
};
const PARTS = [
  { key: "performance", weight: "perf_weight", label: "Performance review", missing: "performance review" },
  { key: "attendance", weight: "att_weight", label: "Attendance", missing: "attendance days" },
  { key: "manager", weight: "mgr_weight", label: "Manager's assessment", missing: "manager's rating" },
  { key: "extra", weight: "extra_weight", label: "Extended hours", missing: "extended hours" },
];
const MIN_DAYS_FOR_ATTENDANCE_AWARDS = 20;
const BADGE_DAYS = 365;

// The day someone hired on `hire` has `months` months with the company.
function eligibleFrom(hire, months) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(hire || ""))) return null;
  const d = new Date(`${hire}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + Number(months || 0));
  return d.toISOString().slice(0, 10);
}
// Eligible for the year's awards: that many months in by 31 December. No hire
// date on record is taken as eligible rather than shutting someone out.
function awardEligible(hire, year, months) {
  const from = eligibleFrom(hire, months);
  return !from || from <= `${year}-12-31`;
}

const AWARDS = {
  employee_of_year: {
    title: "Employee of the Year",
    icon: "🏆",
    basis: "The company's highest award: the best overall score of the year — performance review, attendance, the manager's assessment and extended hours together.",
  },
  top_performer: { title: "Top Performer", icon: "⭐", basis: "Highest Performance Review score of the year." },
  perfect_attendance: {
    title: "Perfect Attendance",
    icon: "🎯",
    basis: `No absence and no late arrival all year (at least ${MIN_DAYS_FOR_ATTENDANCE_AWARDS} working days on record). Approved leave does not count against it.`,
    many: true,
  },
  most_punctual: {
    title: "Most Punctual",
    icon: "⏰",
    basis: `Highest share of on-time clock-ins (at least ${MIN_DAYS_FOR_ATTENDANCE_AWARDS} days present); fewest late minutes breaks a tie.`,
  },
  most_dedicated: {
    title: "Most Dedicated",
    icon: "💪",
    basis: "Most extended hours: overtime, and work on rest days (Sundays included) and holidays.",
  },
  managers_choice: { title: "Manager's Choice", icon: "👍", basis: "Highest manager's assessment: initiative, accuracy, skills, loyalty and the rest." },
  rising_star: { title: "Rising Star", icon: "🌱", basis: "Highest overall score among those hired this year." },
  department_star: { title: "Department Star", icon: "🏅", basis: "Highest overall score in each department.", many: true },
};

const DAY_MS = 86400000;
const toMs = (d) => Date.parse(`${d}T00:00:00Z`);
const isoOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const weekday = (d) => new Date(toMs(d)).getUTCDay();
const isWeekday = (d) => weekday(d) !== 0 && weekday(d) !== 6;
const minutesOf = (t) => {
  const [h, m, s] = String(t || "").split(":").map(Number);
  return Number.isFinite(h) ? h * 60 + (m || 0) + (s || 0) / 60 : null;
};
const round1 = (n) => Math.round(n * 10) / 10;
const validDate = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) ? d : null);

// Hours inside a window [ws, we) of a same-day shift [a, b), in minutes.
function overlapMinutes(a, b, ws, we) {
  if (b <= a) return 0;
  const segments = we > ws ? [[ws, we]] : [[ws, 24 * 60], [0, we]];
  let total = 0;
  for (const [s, e] of segments) total += Math.max(0, Math.min(b, e) - Math.max(a, s));
  return total;
}

// Clock-out − clock-in, less an hour's break once past five hours.
function hoursWorked(r) {
  const a = minutesOf(r.clock_in);
  const b0 = minutesOf(r.clock_out);
  const b = b0 !== null && r.next_day ? b0 + 24 * 60 : b0; // clock-out after midnight
  if (a === null || b === null || b <= a) return 0;
  const mins = b - a;
  return (mins > 300 ? mins - 60 : mins) / 60;
}

async function todayLocal() {
  const tz = await appTimezone();
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function parseCriteria(text) {
  try {
    const list = JSON.parse(text);
    if (Array.isArray(list) && list.length) return list;
  } catch {
    // fall through
  }
  return DEFAULT_CRITERIA;
}

async function settingsFor(year) {
  const row = await db.prepare("SELECT * FROM award_settings WHERE year = ?").get(year);
  const pick = (k) => (row && row[k] !== null && row[k] !== undefined ? Number(row[k]) : DEFAULTS[k]);
  return {
    year,
    perf_weight: pick("perf_weight"),
    att_weight: pick("att_weight"),
    mgr_weight: pick("mgr_weight"),
    extra_weight: pick("extra_weight"),
    grace_minutes: pick("grace_minutes"),
    min_months: pick("min_months"),
    show_ranking: row ? !!row.show_ranking : DEFAULTS.show_ranking,
    criteria: parseCriteria(row?.criteria),
    saved: !!row,
  };
}

async function holidaysFor(year) {
  return db.prepare("SELECT id, date, name, kind FROM holidays WHERE date BETWEEN ? AND ? ORDER BY date").all(`${year}-01-01`, `${year}-12-31`);
}

// The manager's rating of one person, as a 0–100 score, or null while any
// criterion is still unrated.
function managerScore(ratings, criteria) {
  const values = criteria.map((c) => Number(ratings?.[c.key]));
  if (!values.length || values.some((v) => !Number.isInteger(v) || v < 1 || v > 5)) return null;
  const avg = values.reduce((s, v) => s + v, 0) / values.length;
  return { average: Math.round(avg * 100) / 100, score: round1((avg / 5) * 100) };
}

// Award categories with their criteria and, for one year, the people
// nominated in each and how they were rated.
async function categoriesFor(year, { all = false } = {}) {
  const cats = await db.prepare(`SELECT * FROM award_categories ${all ? "" : "WHERE active = true"} ORDER BY position, name`).all();
  const rated = year
    ? await db
        .prepare(
          `SELECT r.category_id, r.employee_id, r.ratings, r.comment, r.rated_at,
                  e.first_name || ' ' || e.last_name AS name, e.position, d.name AS department, e.manager_id,
                  COALESCE(re.first_name || ' ' || re.last_name, u.email) AS rated_by_name
             FROM award_category_ratings r
             JOIN employees e ON e.id = r.employee_id
             LEFT JOIN departments d ON d.id = e.department_id
             LEFT JOIN users u ON u.id = r.rated_by
             LEFT JOIN employees re ON re.id = u.employee_id
            WHERE r.year = ? AND e.status = 'active'`
        )
        .all(year)
    : [];
  return cats.map((c) => {
    const criteria = safeList(c.criteria);
    const nominees = rated
      .filter((r) => Number(r.category_id) === Number(c.id))
      .map((r) => {
        const ratings = safeJson(r.ratings);
        const sc = managerScore(ratings, criteria);
        return {
          employee_id: r.employee_id,
          name: r.name,
          position: r.position,
          department: r.department,
          manager_id: r.manager_id,
          ratings,
          comment: r.comment,
          rated_by_name: r.rated_by_name,
          rated_at: r.rated_at,
          average: sc ? sc.average : null,
          score: sc ? sc.score : null,
        };
      })
      .sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || a.name.localeCompare(b.name));
    return {
      id: c.id,
      key: `custom:${c.id}`,
      name: c.name,
      icon: c.icon || "🏅",
      description: c.description,
      criteria,
      active: c.active,
      nominees,
    };
  });
}

function safeList(text) {
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

// Everything the page shows for one year.
async function standings(year) {
  const yearStart = `${year}-01-01`;
  const yearEnd = `${year}-12-31`;
  // Independent reads, run together.
  const [settings, payRow, today, firstRow, holidays, people, records, leaves, reviews, ratingRows, categories, justRows] = await Promise.all([
    settingsFor(year),
    db.prepare("SELECT regular_start_time, overtime_start_time, overtime_end_time FROM payroll_settings WHERE id = 1").get(),
    todayLocal(),
    db.prepare("SELECT MIN(date) AS d FROM attendance").get(),
    holidaysFor(year),
    db
      .prepare(
        `SELECT e.id, e.first_name || ' ' || e.last_name AS name, e.position, e.hire_date, e.department_id, e.manager_id,
                d.name AS department, m.first_name || ' ' || m.last_name AS manager_name
           FROM employees e
           LEFT JOIN departments d ON d.id = e.department_id
           LEFT JOIN employees m ON m.id = e.manager_id
          WHERE e.status = 'active'
          ORDER BY e.last_name, e.first_name`
      )
      .all(),
    db.prepare("SELECT employee_id, date, status, clock_in, clock_out FROM attendance WHERE date BETWEEN ? AND ?").all(yearStart, yearEnd),
    db
      .prepare("SELECT employee_id, start_date, end_date FROM leave_requests WHERE status = 'approved' AND start_date <= ? AND end_date >= ?")
      .all(yearEnd, yearStart),
    db
      .prepare(
        `SELECT employee_id, eval_type, final_score, evaluated_at FROM appraisals
          WHERE year = ? AND status IN ('signoff','completed') AND final_score IS NOT NULL
          ORDER BY evaluated_at DESC NULLS LAST`
      )
      .all(year),
    db
      .prepare(
        `SELECT r.employee_id, r.ratings, r.comment, r.rated_at, COALESCE(re.first_name || ' ' || re.last_name, u.email) AS rated_by_name
           FROM award_ratings r
           LEFT JOIN users u ON u.id = r.rated_by
           LEFT JOIN employees re ON re.id = u.employee_id
          WHERE r.year = ?`
      )
      .all(year),
    categoriesFor(year),
    db
      .prepare(
        `SELECT j.employee_id, j.date, j.kind, j.clock_in, j.clock_out, j.next_day, j.reason, j.justified_at,
                COALESCE(je.first_name || ' ' || je.last_name, u.email) AS justified_by_name
           FROM attendance_justifications j
           LEFT JOIN users u ON u.id = j.justified_by
           LEFT JOIN employees je ON je.id = u.employee_id
          WHERE j.date BETWEEN ? AND ?
          ORDER BY j.date`
      )
      .all(yearStart, yearEnd),
  ]);
  const pay = payRow || {};
  const shiftStart = pay.regular_start_time || "08:00";
  const otStart = minutesOf(pay.overtime_start_time || "17:00");
  const otEnd = minutesOf(pay.overtime_end_time || "22:00");
  const lateAfter = minutesOf(shiftStart) + settings.grace_minutes;
  // Days that are over: up to yesterday, or the whole year once it has ended.
  const lastDay = yearEnd < today ? yearEnd : isoOf(toMs(today) - DAY_MS);
  const firstRecord = firstRow?.d || null;
  const trackedFrom = firstRecord && firstRecord > yearStart ? firstRecord : yearStart;
  const holidayOn = new Map(holidays.map((h) => [h.date, h]));
  // A weekday is a working day for the company when anybody clocked in on it.
  const companyDays = new Set(records.filter((r) => r.clock_in || ["present", "late", "half_day"].includes(r.status)).map((r) => r.date));
  const ratingOf = new Map(ratingRows.map((r) => [Number(r.employee_id), r]));

  const byPerson = new Map();
  for (const r of records) {
    if (!byPerson.has(r.employee_id)) byPerson.set(r.employee_id, new Map());
    byPerson.get(r.employee_id).set(r.date, r);
  }
  // Days a manager or HR explained: a missing day counts as present (with the
  // real times when given); a missing clock-out takes the real one, or simply
  // stops counting as missing. The clock records themselves are not changed.
  const justifiedOf = new Map();
  for (const j of justRows) {
    const id = Number(j.employee_id);
    if (!justifiedOf.has(id)) justifiedOf.set(id, []);
    justifiedOf.get(id).push(j);
    if (!byPerson.has(j.employee_id)) byPerson.set(j.employee_id, new Map());
    const day = byPerson.get(j.employee_id);
    const r = day.get(j.date);
    if (r && r.clock_in && !r.clock_out) {
      day.set(j.date, { ...r, clock_out: j.clock_out || null, next_day: !!j.next_day, justified: true });
    } else if (!r || !r.clock_in) {
      day.set(j.date, {
        employee_id: j.employee_id,
        date: j.date,
        status: "present",
        clock_in: j.clock_in || null,
        clock_out: j.clock_in ? j.clock_out || null : null,
        next_day: !!j.next_day,
        justified: true,
      });
    }
  }
  const leaveDays = new Map();
  for (const l of leaves) {
    if (!leaveDays.has(l.employee_id)) leaveDays.set(l.employee_id, new Set());
    const set = leaveDays.get(l.employee_id);
    for (let ms = toMs(l.start_date > yearStart ? l.start_date : yearStart); ms <= toMs(l.end_date < yearEnd ? l.end_date : yearEnd); ms += DAY_MS) {
      set.add(isoOf(ms));
    }
  }

  const rows = people.map((p) => {
    const hire = validDate(p.hire_date);
    const from = [trackedFrom, hire || yearStart].sort().pop();
    const mine = byPerson.get(p.id) || new Map();
    const onLeave = leaveDays.get(p.id) || new Set();

    let expected = 0;
    let present = 0;
    let excused = 0;
    let absent = 0;
    const absentDates = [];
    if (from <= lastDay) {
      for (let ms = toMs(from); ms <= toMs(lastDay); ms += DAY_MS) {
        const d = isoOf(ms);
        if (!isWeekday(d) || holidayOn.has(d) || !companyDays.has(d)) continue;
        expected++;
        const r = mine.get(d);
        if (r && r.status === "leave") excused++;
        else if (r && r.status === "absent") {
          absent++;
          absentDates.push(d);
        }
        else if (r && r.status === "half_day") {
          present += 0.5;
          absent += 0.5;
        } else if (r) present++;
        else if (onLeave.has(d)) excused++;
        else {
          absent++;
          absentDates.push(d);
        }
      }
    }
    // Lateness, clock-outs and extended hours from every day they clocked in
    // this year; today counts once they have clocked in.
    let late = 0;
    let lateMinutes = 0;
    let clockIns = 0;
    let noClockOut = 0;
    const openDates = [];
    let overtimeHours = 0;
    let restDayHours = 0;
    let holidayHours = 0;
    let sundays = 0;
    let saturdays = 0;
    let holidaysWorked = 0;
    for (const r of mine.values()) {
      if (r.date < from || r.date > today) continue;
      const inMin = minutesOf(r.clock_in);
      if (inMin === null && r.status !== "late") continue;
      clockIns++;
      const holiday = holidayOn.has(r.date);
      const restDay = !isWeekday(r.date);
      // Late counts on working days only: a rest day or holiday has no start time to miss.
      if (!holiday && !restDay && (r.status === "late" || (inMin !== null && inMin > lateAfter))) {
        late++;
        if (inMin !== null) lateMinutes += Math.max(0, inMin - minutesOf(shiftStart));
      }
      if (r.clock_in && !r.clock_out && r.date < today && !r.justified) {
        noClockOut++;
        openDates.push(r.date);
      }
      if (!r.clock_in || !r.clock_out) continue;
      if (holiday) {
        holidayHours += hoursWorked(r);
        holidaysWorked++;
      } else if (restDay) {
        restDayHours += hoursWorked(r);
        if (weekday(r.date) === 0) sundays++;
        else saturdays++;
      } else {
        const a = minutesOf(r.clock_in);
        const b = minutesOf(r.clock_out);
        // Past midnight: the evening up to 24:00, then the early hours of the next day.
        overtimeHours += r.next_day
          ? (overlapMinutes(a, 24 * 60, otStart, otEnd) + overlapMinutes(0, b, otStart, otEnd)) / 60
          : overlapMinutes(a, b, otStart, otEnd) / 60;
      }
    }
    const workdayClockIns = [...mine.values()].filter(
      (r) => r.date >= from && r.date <= today && (r.clock_in || r.status === "late") && isWeekday(r.date) && !holidayOn.has(r.date)
    ).length;
    const due = expected - excused;
    const attendanceRate = due > 0 ? present / due : null;
    const punctuality = workdayClockIns > 0 ? (workdayClockIns - late) / workdayClockIns : null;
    const attendance =
      attendanceRate === null ? null : round1(70 * attendanceRate + 30 * (punctuality === null ? attendanceRate : punctuality));

    const mineReviews = reviews.filter((r) => Number(r.employee_id) === Number(p.id));
    const annual = mineReviews.find((r) => r.eval_type === "annual");
    let perfScore = null;
    let perfBasis = null;
    if (annual) {
      perfScore = Number(annual.final_score);
      perfBasis = "Annual review";
    } else if (mineReviews.length) {
      perfScore = Math.round((mineReviews.reduce((s, r) => s + Number(r.final_score), 0) / mineReviews.length) * 100) / 100;
      perfBasis = mineReviews.length === 1 ? `${labelOf(mineReviews[0].eval_type)} review` : `Average of ${mineReviews.length} reviews`;
    }
    const band = perfScore === null ? null : F.bandFor(perfScore);

    const rating = ratingOf.get(Number(p.id));
    const ratings = rating ? safeJson(rating.ratings) : {};
    const mgr = rating ? managerScore(ratings, settings.criteria) : null;

    return {
      employee_id: p.id,
      name: p.name,
      position: p.position,
      department: p.department || null,
      department_id: p.department_id || null,
      manager_id: p.manager_id || null,
      manager_name: p.manager_name || null,
      hire_date: hire,
      new_hire: !!hire && hire >= yearStart && hire <= yearEnd,
      eligible_from: eligibleFrom(hire, settings.min_months),
      // Days still to explain, and the ones a manager or HR already did.
      to_explain: [
        ...absentDates.map((date) => ({ date, kind: "absent" })),
        ...openDates.map((date) => ({ date, kind: "no_clock_out" })),
      ].sort((x, y) => (x.date < y.date ? -1 : 1)),
      justified: (justifiedOf.get(Number(p.id)) || []).map((j) => ({
        date: j.date,
        kind: j.kind,
        clock_in: j.clock_in,
        clock_out: j.clock_out,
        next_day: !!j.next_day,
        reason: j.reason,
        by: j.justified_by_name,
        at: j.justified_at,
      })),
      award_eligible: awardEligible(hire, year, settings.min_months),
      counted_from: from <= lastDay ? from : null,
      overall: null,
      performance: perfScore === null ? null : round1((perfScore / 5) * 100),
      review_score: perfScore,
      review_band: band ? band.label : null,
      review_tone: band ? band.tone : null,
      review_basis: perfBasis,
      attendance,
      days_expected: expected,
      days_present: present,
      days_leave: excused,
      absences: absent,
      lates: late,
      late_minutes: Math.round(lateMinutes),
      no_clock_out: noClockOut,
      attendance_rate: attendanceRate === null ? null : round1(attendanceRate * 100),
      punctuality: punctuality === null ? null : round1(punctuality * 100),
      manager: mgr ? mgr.score : null,
      manager_average: mgr ? mgr.average : null,
      manager_ratings: ratings,
      manager_comment: rating?.comment || null,
      manager_rated_by: rating?.rated_by_name || null,
      manager_rated_at: rating?.rated_at || null,
      extra: null,
      extra_hours: round1(overtimeHours + restDayHours + holidayHours),
      overtime_hours: round1(overtimeHours),
      rest_day_hours: round1(restDayHours),
      holiday_hours: round1(holidayHours),
      sundays_worked: sundays,
      saturdays_worked: saturdays,
      holidays_worked: holidaysWorked,
      missing: [],
    };
  });

  // Extended hours: the most in the company sets 100.
  const topExtra = Math.max(0, ...rows.map((r) => r.extra_hours));
  for (const r of rows) r.extra = topExtra > 0 ? round1((r.extra_hours / topExtra) * 100) : 0;

  const counting = PARTS.filter((p) => settings[p.weight] > 0);
  const totalWeight = counting.reduce((s, p) => s + settings[p.weight], 0);
  for (const r of rows) {
    r.missing = counting.filter((p) => r[p.key] === null).map((p) => p.missing);
    r.overall = r.missing.length || !totalWeight ? null : round1(counting.reduce((s, p) => s + r[p.key] * settings[p.weight], 0) / totalWeight);
  }

  // Ranked: overall, then performance, then attendance. Equal scores share a rank.
  const key = (r) => [r.overall ?? -1, r.performance ?? -1, r.attendance ?? -1];
  rows.sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    for (let i = 0; i < 3; i++) if (ka[i] !== kb[i]) return kb[i] - ka[i];
    return a.name.localeCompare(b.name);
  });
  let rank = 0;
  let prev = null;
  rows.forEach((r, i) => {
    if (r.overall === null) {
      r.rank = null;
      return;
    }
    if (prev === null || r.overall !== prev) rank = i + 1;
    r.rank = rank;
    prev = r.overall;
  });

  return {
    year,
    settings,
    parts: PARTS.map((p) => ({ key: p.key, label: p.label, weight: settings[p.weight] })),
    holidays,
    basis: {
      shift_start: shiftStart,
      late_after: `${String(Math.floor(lateAfter / 60)).padStart(2, "0")}:${String(Math.round(lateAfter % 60)).padStart(2, "0")}`,
      overtime_window: `${pay.overtime_start_time || "17:00"}–${pay.overtime_end_time || "22:00"}`,
      counted_from: trackedFrom,
      counted_to: lastDay,
      company_days: [...companyDays].filter((d) => d >= trackedFrom && d <= lastDay && isWeekday(d) && !holidayOn.has(d)).length,
      holidays: holidays.length,
      top_extra_hours: topExtra,
      min_days: MIN_DAYS_FOR_ATTENDANCE_AWARDS,
      min_months: settings.min_months,
    },
    rows,
    // Only people long enough with the company are suggested for anything.
    suggestions: [
      ...suggest(rows.filter((r) => r.award_eligible)),
      ...suggestCategories(categories, new Set(rows.filter((r) => !r.award_eligible).map((r) => Number(r.employee_id)))),
    ],
  };
}

// A category's winner: the highest average among fully rated nominees.
function suggestCategories(categories, notEligible = new Set()) {
  const out = [];
  for (const c of categories) {
    const done = c.nominees.filter((n) => n.score !== null && !notEligible.has(Number(n.employee_id)));
    if (!done.length) continue;
    const top = Math.max(...done.map((n) => n.score));
    out.push({
      award_key: c.key,
      label: null,
      title: c.name,
      icon: c.icon,
      basis: c.description || "Highest average on this award's criteria.",
      custom: true,
      winners: done
        .filter((n) => n.score === top)
        .map((n) => ({ employee_id: n.employee_id, name: n.name, why: `${n.average} of 5 on ${c.criteria.length} criteria (rated by ${n.rated_by_name || "HR"})` })),
    });
  }
  return out;
}

// What a published award is called and shown with — built in or HR's own.
async function awardInfo(key) {
  if (AWARDS[key]) return { ...AWARDS[key], key };
  const m = /^custom:(\d+)$/.exec(String(key || ""));
  if (!m) return null;
  const c = await db.prepare("SELECT id, name, icon, description, active FROM award_categories WHERE id = ?").get(m[1]);
  return c ? { key, title: c.name, icon: c.icon || "🏅", basis: c.description, many: false, active: c.active, custom: true } : null;
}

function safeJson(text) {
  try {
    return JSON.parse(text) || {};
  } catch {
    return {};
  }
}

function labelOf(type) {
  return { midyear: "Mid-year", probationary: "Probationary", special: "Special", annual: "Annual" }[type] || "Annual";
}

// Who each award would go to on these numbers. HR confirms or changes it
// before anything is published.
function suggest(rows) {
  const ranked = rows.filter((r) => r.overall !== null);
  const best = (list, score) => {
    const top = Math.max(...list.map(score));
    return list.filter((r) => score(r) === top);
  };
  const out = [];
  const add = (key, winners, why, label = null) => {
    if (winners.length) out.push({ award_key: key, label, ...AWARDS[key], winners: winners.map((w) => ({ employee_id: w.employee_id, name: w.name, why: why(w) })) });
  };
  if (ranked.length) add("employee_of_year", best(ranked, (r) => r.overall), (r) => `Overall ${r.overall}`);
  const rated = rows.filter((r) => r.performance !== null);
  if (rated.length) add("top_performer", best(rated, (r) => r.performance), (r) => `Performance ${r.performance} (${r.review_score} — ${r.review_band})`);
  add(
    "perfect_attendance",
    rows.filter((r) => r.days_expected - r.days_leave >= MIN_DAYS_FOR_ATTENDANCE_AWARDS && r.absences === 0 && r.lates === 0),
    (r) => `${r.days_present} of ${r.days_expected - r.days_leave} days present, never late`
  );
  const timed = rows.filter((r) => r.days_present >= MIN_DAYS_FOR_ATTENDANCE_AWARDS && r.punctuality !== null);
  if (timed.length) {
    const top = best(timed, (r) => r.punctuality);
    add("most_punctual", best(top, (r) => -r.late_minutes), (r) => `${r.punctuality}% on time, ${r.lates} late (${r.late_minutes} min in all)`);
  }
  const workers = rows.filter((r) => r.extra_hours > 0);
  if (workers.length) {
    add("most_dedicated", best(workers, (r) => r.extra_hours), (r) => {
      const n = (k, one) => `${k} ${one}${k === 1 ? "" : "s"}`;
      const days = [r.sundays_worked && n(r.sundays_worked, "Sunday"), r.saturdays_worked && n(r.saturdays_worked, "Saturday")].filter(Boolean).join(" and ");
      const bits = [];
      if (r.overtime_hours) bits.push(`${r.overtime_hours} h overtime`);
      if (days) bits.push(`${r.rest_day_hours} h on ${days}`);
      if (r.holidays_worked) bits.push(`${r.holiday_hours} h on ${n(r.holidays_worked, "holiday")}`);
      return `${r.extra_hours} extended hours: ${bits.join(", ")}`;
    });
  }
  const assessed = rows.filter((r) => r.manager !== null);
  if (assessed.length) add("managers_choice", best(assessed, (r) => r.manager), (r) => `Manager's assessment ${r.manager_average} of 5`);
  const fresh = ranked.filter((r) => r.new_hire);
  if (fresh.length) add("rising_star", best(fresh, (r) => r.overall), (r) => `Hired ${r.hire_date}; overall ${r.overall}`);
  const depts = new Map();
  for (const r of ranked) if (r.department) depts.set(r.department, [...(depts.get(r.department) || []), r]);
  for (const [dept, list] of [...depts.entries()].sort()) {
    add("department_star", best(list, (r) => r.overall), (r) => `${dept}: overall ${r.overall}`, dept);
  }
  return out;
}

// Philippine national holidays for a year: the fixed dates, Holy Week from
// Easter, and National Heroes Day (last Monday of August). Eid'l Fitr, Eid'l
// Adha and Chinese New Year move every year and are proclaimed separately, as
// are one-off special days — HR adds those by hand. Each year's proclamation
// can also move a date; the list is a starting point to check, not the law.
function philippineHolidays(year) {
  // Anonymous Gregorian algorithm for Easter Sunday.
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  const easter = Date.UTC(year, month - 1, day);
  const lastMondayAug = (() => {
    const d31 = new Date(Date.UTC(year, 7, 31));
    return isoOf(d31.getTime() - ((d31.getUTCDay() + 6) % 7) * DAY_MS);
  })();
  const md = (mm, dd) => `${year}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
  return [
    { date: md(1, 1), name: "New Year's Day", kind: "regular" },
    { date: isoOf(easter - 3 * DAY_MS), name: "Maundy Thursday", kind: "regular" },
    { date: isoOf(easter - 2 * DAY_MS), name: "Good Friday", kind: "regular" },
    { date: isoOf(easter - 1 * DAY_MS), name: "Black Saturday", kind: "special" },
    { date: md(4, 9), name: "Araw ng Kagitingan", kind: "regular" },
    { date: md(5, 1), name: "Labor Day", kind: "regular" },
    { date: md(6, 12), name: "Independence Day", kind: "regular" },
    { date: md(8, 21), name: "Ninoy Aquino Day", kind: "special" },
    { date: lastMondayAug, name: "National Heroes Day", kind: "regular" },
    { date: md(11, 1), name: "All Saints' Day", kind: "special" },
    { date: md(11, 2), name: "All Souls' Day", kind: "special" },
    { date: md(11, 30), name: "Bonifacio Day", kind: "regular" },
    { date: md(12, 8), name: "Feast of the Immaculate Conception", kind: "special" },
    { date: md(12, 24), name: "Christmas Eve", kind: "special" },
    { date: md(12, 25), name: "Christmas Day", kind: "regular" },
    { date: md(12, 30), name: "Rizal Day", kind: "regular" },
    { date: md(12, 31), name: "Last Day of the Year", kind: "special" },
  ].sort((x, y) => x.date.localeCompare(y.date));
}

module.exports = {
  AWARDS,
  DEFAULT_CATEGORIES,
  categoriesFor,
  awardInfo,
  safeList,
  DEFAULTS,
  DEFAULT_CRITERIA,
  PARTS,
  BADGE_DAYS,
  MIN_DAYS_FOR_ATTENDANCE_AWARDS,
  eligibleFrom,
  awardEligible,
  standings,
  settingsFor,
  holidaysFor,
  managerScore,
  todayLocal,
  philippineHolidays,
};
