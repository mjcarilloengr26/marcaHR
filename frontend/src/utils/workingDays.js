// The working-week arithmetic the server uses (backend/src/services/workingWeek.js),
// for drawing a schedule before it is saved. `days` is the list the server
// sends as workingWeek.days — 0 is Sunday, 6 is Saturday. The server checks
// again on save, so this only has to agree with it for the preview.

const toUTC = (date) => {
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
};
const fromUTC = (ms) => new Date(ms).toISOString().slice(0, 10);
export const addCalendarDays = (date, n) => fromUTC(toUTC(date) + n * 86_400_000);

export function calendarFor(days) {
  const working = new Set(Array.isArray(days) && days.length ? days : [0, 1, 2, 3, 4, 5, 6]);
  const isWorking = (date) => working.has(new Date(toUTC(date)).getUTCDay());
  const nextWorkingDay = (date) => {
    let d = date;
    for (let i = 0; i < 7 && !isWorking(d); i += 1) d = addCalendarDays(d, 1);
    return d;
  };
  const endAfterWorkingDays = (start, n) => {
    const from = nextWorkingDay(start);
    let remaining = Math.max(1, Math.round(Number(n) || 1)) - 1;
    let d = from;
    for (let guard = 0; remaining > 0 && guard < 4000; guard += 1) {
      d = addCalendarDays(d, 1);
      if (isWorking(d)) remaining -= 1;
    }
    return d;
  };
  const workingDaysBetween = (start, end) => {
    if (!start || !end || end < start) return 0;
    let count = 0;
    for (let d = start, g = 0; d <= end && g < 4000; d = addCalendarDays(d, 1), g += 1) if (isWorking(d)) count += 1;
    return count;
  };
  return { isWorking, nextWorkingDay, endAfterWorkingDays, workingDaysBetween };
}

export const isoToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

// A drafted schedule — tasks keyed "n1", "n2"…, phases and links pointing at
// "nN" (another drafted task) or "tN" (task N already in the project) — turned
// into what GanttChart draws. New tasks get negative ids so they can never
// collide with real ones.
export function scheduleForChart({ code, name, startDate, targetEndDate, existing = [], existingDependencies = [], tasks, cal }) {
  const idOf = (ref) => (!ref ? null : ref.startsWith("t") ? Number(ref.slice(1)) : -Number(ref.slice(1)));
  const drawn = tasks
    .filter((t) => String(t.name || "").trim() && t.start_date)
    .map((t) => {
      const start = cal.nextWorkingDay(t.start_date);
      const end = t.is_milestone ? start : cal.endAfterWorkingDays(start, t.duration_days);
      return {
        id: idOf(t.key),
        project_id: 1,
        parent_id: idOf(t.parent),
        name: t.name.trim(),
        start_date: start,
        end_date: end,
        is_milestone: Boolean(t.is_milestone),
        percent_complete: Number(t.percent_complete) || 0,
      };
    });
  const all = [...existing.map((t) => ({ ...t, project_id: 1, percent_complete: t.percent_complete ?? 0 })), ...drawn];
  const ids = new Set(all.map((t) => t.id));
  // Links between tasks already on the chart, unless a drafted row now speaks
  // for that task (a correction brings its own set).
  const drafted = new Set(tasks.map((t) => idOf(t.key)));
  const dependencies = existingDependencies.filter((d) => !drafted.has(d.task_id) && ids.has(d.task_id) && ids.has(d.depends_on_id));
  for (const t of tasks) {
    for (const p of t.predecessors || []) {
      const from = idOf(p.ref);
      const to = idOf(t.key);
      if (ids.has(from) && ids.has(to)) dependencies.push({ task_id: to, depends_on_id: from, lag_days: Number(p.lag_days) || 0 });
    }
  }
  const starts = all.map((t) => t.start_date).sort();
  const ends = all.map((t) => t.end_date).sort();
  const project = {
    id: 1,
    code: code || "NEW",
    name: name || "New project",
    start_date: startDate || null,
    target_end_date: targetEndDate || null,
    actual_end_date: null,
    tasks: { firstStart: starts[0] || null, lastEnd: ends[ends.length - 1] || null },
    schedule: { key: "proposed", tone: "ok", label: "Proposed" },
    progressPercent: null,
  };
  return { projects: all.length || startDate ? [project] : [], tasks: all, dependencies };
}

// A view link's starting point: the project's tasks as they stand, in the
// same shape as a drafted row, keyed "tN" so a correction can point at them.
export const rowsFromProject = (project, cal) =>
  (project?.tasks || []).map((t) => ({
    key: `t${t.id}`,
    name: t.name,
    start_date: t.start_date,
    duration_days: t.is_milestone ? 1 : cal.workingDaysBetween(t.start_date, t.end_date),
    is_milestone: Boolean(t.is_milestone),
    parent: t.parent_id ? `t${t.parent_id}` : "",
    predecessors: (project.dependencies || [])
      .filter((d) => d.task_id === t.id)
      .map((d) => ({ ref: `t${d.depends_on_id}`, lag_days: d.lag_days })),
    notes: "",
    percent_complete: t.percent_complete ?? 0,
  }));

