const express = require("express");
const ExcelJS = require("exceljs");
const db = require("../db");
const { advancePositions, outstandingOf } = require("../services/advancePosition");
const { SUMMARY_SQL } = require("../services/invoiceSettlement");
const { OTHER, knownCategories } = require("../services/expenseOptions");
const { COUNTED_SQL } = require("../services/expenseScope");
const { requireAuth } = require("../middleware/auth");
const asyncHandler = require("../middleware/asyncHandler");
const { getSalesTargetsReport, parsePeriod, periodDateRange } = require("../services/salesTargets");
const { getExpenseSummary } = require("../services/expenseSummary");
const { companyName } = require("../services/branding");
const { AGING_COLUMNS, staleDealDays } = require("../services/dealAging");
const { logRequestEvent } = require("../services/auditLog");
const { withRollup } = require("../services/projectRollup");
const { appTimezone } = require("../services/timezone");

const router = express.Router();

const MONTH_NAMES = ["", "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function periodLabel(periodType, year, index) {
  if (periodType === "yearly") return `${year}`;
  if (periodType === "quarterly") return `Q${index} ${year}`;
  return `${MONTH_NAMES[index]} ${year}`;
}

// Excel export is Finance/Admin territory — gated on the employee actually being
// in Finance (by department or job title), not just any employee, mirroring the
// isSalesEmployee pattern in deals.routes.js. HR is deliberately excluded here
// unless they're also in Finance, since this report's audience is admin + finance.
async function isFinanceOrAdmin(req) {
  if (req.user.role === "admin") return true;
  if (!req.user.employee_id) return false;
  const emp = await db
    .prepare(
      `SELECT e.position, d.name AS department_name FROM employees e
       LEFT JOIN departments d ON d.id = e.department_id WHERE e.id = ?`
    )
    .get(req.user.employee_id);
  if (!emp) return false;
  const dept = (emp.department_name || "").toLowerCase();
  const pos = (emp.position || "").toLowerCase();
  return dept.includes("finance") || pos.includes("finance");
}

// Payroll export has a broader audience than the sales/finance one — HR runs
// payroll day to day, so unlike isFinanceOrAdmin above, HR gets blanket access
// here alongside admin, not just employees who happen to be in Finance.
async function isAdminHrOrFinance(req) {
  if (["admin", "hr"].includes(req.user.role)) return true;
  return isFinanceOrAdmin(req);
}

router.get(
  "/payroll-export",
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!(await isAdminHrOrFinance(req))) {
      return res.status(403).json({ error: "Insufficient permissions" });
    }

    const period_month = Number(req.query.period_month) || new Date().getMonth() + 1;
    const period_year = Number(req.query.period_year) || new Date().getFullYear();
    const period_half = req.query.period_half !== undefined ? Number(req.query.period_half) : undefined;

    let sql = `SELECT p.*, (e.first_name || ' ' || e.last_name) AS employee_name, e.position, d.name AS department_name
               FROM payroll_records p
               JOIN employees e ON e.id = p.employee_id
               LEFT JOIN departments d ON d.id = e.department_id
               WHERE p.period_month = ? AND p.period_year = ?`;
    const params = [period_month, period_year];
    if (period_half !== undefined) {
      sql += " AND p.period_half = ?";
      params.push(period_half);
    }
    sql += " ORDER BY e.last_name, e.first_name, p.period_half";
    const rows = await db.prepare(sql).all(...params);

    const workbook = new ExcelJS.Workbook();
    workbook.creator = await companyName();
    workbook.created = new Date();
    const sheet = workbook.addWorksheet("Payroll");
    sheet.columns = [
      { header: "Employee", key: "employee_name", width: 24 },
      { header: "Position", key: "position", width: 20 },
      { header: "Department", key: "department_name", width: 18 },
      { header: "Period", key: "period_label", width: 18 },
      { header: "Base Pay", key: "base_salary", width: 14 },
      { header: "Bonuses", key: "bonuses", width: 12 },
      { header: "Overtime Pay", key: "overtime_pay", width: 14 },
      { header: "Deductions", key: "deductions", width: 12 },
      { header: "Net Pay", key: "net_pay", width: 14 },
      { header: "Status", key: "status", width: 12 },
    ];
    sheet.addRows(
      rows.map((r) => ({
        ...r,
        period_label: `${MONTH_NAMES[r.period_month]} ${r.period_year}${r.period_half === 1 ? " (1st half)" : r.period_half === 2 ? " (2nd half)" : ""}`,
      }))
    );
    sheet.getRow(1).font = { bold: true };

    await logRequestEvent(req, "export_excel", {
      entityType: "report",
      details: { report: "payroll", period_month, period_year, period_half },
    });

    const filename = `marca-group-payroll-report-${period_year}-${period_month}${period_half ? `-half${period_half}` : ""}.xlsx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    await workbook.xlsx.write(res);
    res.end();
  })
);

router.get(
  "/sales-finance-export",
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!(await isFinanceOrAdmin(req))) {
      return res.status(403).json({ error: "Insufficient permissions" });
    }

    const { period_type, period_year, period_index } = parsePeriod(req.query);
    const salesRows = await getSalesTargetsReport({ period_type, period_year, period_index });
    const orders = await db
      .prepare(
        `SELECT o.order_number, o.customer_name, o.amount, o.status, o.order_date,
                (e.first_name || ' ' || e.last_name) AS owner_name, d.title AS deal_title
         FROM orders o LEFT JOIN employees e ON e.id = o.owner_id LEFT JOIN deals d ON d.id = o.deal_id
         ORDER BY o.created_at DESC`
      )
      .all();
    const staleAfter = await staleDealDays();
    const opportunities = await db
      .prepare(
        `SELECT d.title, d.customer_name, d.value, d.stage, d.expected_close_date, d.competitor,
                substr(d.created_at, 1, 10) AS opened_on,
                (e.first_name || ' ' || e.last_name) AS owner_name, o.order_number AS linked_order_number,
                ${AGING_COLUMNS}
         FROM deals d LEFT JOIN employees e ON e.id = d.owner_id LEFT JOIN orders o ON o.deal_id = d.id
         ORDER BY e.last_name, e.first_name, d.created_at DESC`
      )
      .all();
    const expenseSummary = await getExpenseSummary();
    const period = periodLabel(period_type, period_year, period_index);

    const workbook = new ExcelJS.Workbook();
    workbook.creator = await companyName();
    workbook.created = new Date();

    const addSheet = (name, columns, rows) => {
      const sheet = workbook.addWorksheet(name);
      sheet.columns = columns;
      sheet.addRows(rows);
      sheet.getRow(1).font = { bold: true };
    };

    addSheet(
      "Sales Lead Summary",
      [
        { header: "Employee", key: "employee_name", width: 24 },
        { header: "Monthly Leads", key: "monthly_leads", width: 14 },
        { header: "Monthly Value", key: "monthly_lead_value", width: 16 },
        { header: "Quarterly Leads", key: "quarterly_leads", width: 15 },
        { header: "Quarterly Value", key: "quarterly_lead_value", width: 16 },
        { header: "Annual Leads", key: "annual_leads", width: 13 },
        { header: "Annual Value", key: "annual_lead_value", width: 15 },
        { header: "Total Leads", key: "total_leads", width: 12 },
        { header: "Total Value", key: "total_lead_value", width: 14 },
      ],
      salesRows
    );

    addSheet(
      "Sales Targets",
      [
        { header: "Employee", key: "employee_name", width: 24 },
        { header: "Period", key: "period", width: 14 },
        { header: "Target Amount", key: "target_amount", width: 16 },
        { header: "Actual Amount", key: "actual_amount", width: 16 },
        { header: "Percent", key: "percent", width: 10 },
      ],
      salesRows.map((r) => ({ ...r, period }))
    );

    addSheet(
      "Orders",
      [
        { header: "Order #", key: "order_number", width: 14 },
        { header: "Customer", key: "customer_name", width: 22 },
        { header: "Amount", key: "amount", width: 14 },
        { header: "Owner", key: "owner_name", width: 20 },
        { header: "From Opportunity", key: "deal_title", width: 26 },
        { header: "Order Date", key: "order_date", width: 14 },
        { header: "Status", key: "status", width: 12 },
      ],
      orders
    );

    addSheet(
      "Sales Opportunities",
      [
        { header: "Owner", key: "owner_name", width: 24 },
        { header: "Title", key: "title", width: 26 },
        { header: "Customer", key: "customer_name", width: 22 },
        { header: "Competitor", key: "competitor", width: 18 },
        { header: "Value", key: "value", width: 14 },
        { header: "Opened", key: "opened_on", width: 12 },
        { header: "Age (days)", key: "age_days", width: 11 },
        { header: "Days In Stage", key: "days_in_stage", width: 13 },
        { header: "Expected Close", key: "expected_close_date", width: 16 },
        { header: "Days Past Close", key: "days_past_close", width: 15 },
        { header: "Ageing Flag", key: "aging_flag", width: 16 },
        { header: "Order #", key: "linked_order_number", width: 14 },
        { header: "Stage", key: "stage", width: 14 },
      ],
      opportunities.map((r) => {
        const open = !["won", "lost"].includes(r.stage);
        // Spelled out rather than left as a number, so the spreadsheet can be
        // filtered on the flag without anyone rebuilding the rule in Excel.
        const flags = [];
        if (open && r.days_in_stage >= staleAfter) flags.push(`STALLED ${staleAfter}d+`);
        if (open && r.days_past_close !== null && r.days_past_close > 0) flags.push("PAST CLOSE");
        if (open && (r.expected_close_date === null || r.expected_close_date === "")) flags.push("NO CLOSE DATE");
        return {
          ...r,
          owner_name: r.owner_name || "Unassigned",
          competitor: r.competitor || "—",
          expected_close_date: r.expected_close_date || "—",
          days_past_close: r.days_past_close === null ? "—" : r.days_past_close,
          aging_flag: flags.length ? flags.join(" + ") : open ? "OK" : "—",
        };
      })
    );

    addSheet(
      "Expense Summary",
      [
        { header: "Employee", key: "employee_name", width: 24 },
        { header: "Monthly Count", key: "monthly_count", width: 14 },
        { header: "Monthly Total", key: "monthly_total", width: 14 },
        { header: "Quarterly Count", key: "quarterly_count", width: 15 },
        { header: "Quarterly Total", key: "quarterly_total", width: 15 },
        { header: "Annual Count", key: "annual_count", width: 13 },
        { header: "Annual Total", key: "annual_total", width: 13 },
        { header: "Total Count", key: "total_count", width: 12 },
        { header: "Total Total", key: "total_total", width: 12 },
      ],
      expenseSummary
    );

    await logRequestEvent(req, "export_excel", {
      entityType: "report",
      details: { report: "sales-finance", period_type, period_year, period_index },
    });

    const filename = `marca-group-sales-finance-report-${period_year}-${period_type}-${period_index}.xlsx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    await workbook.xlsx.write(res);
    res.end();
  })
);

// Purchase Orders export lives on the same Finance/Admin audience as the sales/
// finance report it sits next to on the Reports page — procurement spend is
// financial data, not day-to-day HR territory, so this deliberately doesn't
// widen to isAdminHrOrFinance the way the payroll export does.
// The Gantt, as a spreadsheet.
//
// Three sheets rather than one, because they answer different questions and
// one sheet cannot be good at all three:
//   Projects — the register and its P&L, one row per job;
//   Gantt    — the chart itself, drawn as filled cells across a week-by-week
//              grid, so it prints and can be read away from the app;
//   Tasks    — the same tasks as flat rows, which is the sheet you can sort,
//              filter and pivot. The chart sheet deliberately cannot be.
//
// The grid is weekly. Monthly columns would be less to scroll, but a fortnight
// of work and a five-week phase would then fill exactly the same one cell,
// which is not a schedule — it is a list with colour.
const GANTT_FILL = {
  done: "FF1E8E5A",
  overdue: "FFD64545",
  active: "FF3454D1",
  planned: "FFB9BFCC",
  summary: "FF2A41A8",
  summaryLate: "FFD64545",
};

const DAY_MS = 86400000;
const toUTC = (iso) => Date.parse(`${iso}T00:00:00Z`);
const addDays = (iso, n) => new Date(toUTC(iso) + n * DAY_MS).toISOString().slice(0, 10);
const dayGap = (a, b) => Math.round((toUTC(b) - toUTC(a)) / DAY_MS);
const EXPORT_MONTHS = ["", "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function taskState(task, today) {
  if (task.percent_complete >= 100) return "done";
  if (task.end_date < today) return "overdue";
  if (task.start_date > today) return "planned";
  return "active";
}

// Monday-aligned so the columns line up with how people actually talk about a
// schedule ("week of the 12th"), rather than starting on whatever weekday the
// earliest task happens to fall on.
function weekStart(iso) {
  const d = new Date(toUTC(iso));
  const back = (d.getUTCDay() + 6) % 7;
  return addDays(iso, -back);
}

// The plan, and nothing about money.
//
// Anyone who can read the chart can export it: the people keeping a schedule
// current are the ones doing the work, and a plan they cannot take away with
// them is a plan they update from memory. What they must not carry off is the
// contract value and the margin, so those are not on this workbook at all —
// for anybody. Withholding them by role would leave one export whose contents
// depend on who asked, which is the kind of thing nobody notices has leaked
// until it has. The commercial figures live in their own report instead, at
// /project-spend-export.
router.get(
  "/projects-export",
  requireAuth,
  asyncHandler(async (req, res) => {
    const today = new Date().toLocaleDateString("en-CA", { timeZone: await appTimezone() });
    const includeClosed = String(req.query.include_closed || "") === "1";

    const all = await withRollup(today);
    // One project, when the chart was narrowed to one. The Gantt page has
    // always had a project picker, but the export ignored it and wrote every
    // project regardless — so sending a client their own schedule meant
    // deleting everybody else's out of the file first.
    //
    // Filtered out of the same list the rest of this builds from, so naming a
    // project id can only ever narrow what would have been exported anyway.
    const onlyId = Number(req.query.project_id);
    const one = Number.isInteger(onlyId) && onlyId > 0 ? all.find((p) => p.id === onlyId) : null;
    if (req.query.project_id && !one) return res.status(404).json({ error: "No such project" });
    const projects = one
      ? [one]
      : includeClosed
        ? all
        : all.filter((p) => p.status !== "completed" && p.status !== "cancelled");
    const ids = projects.map((p) => p.id);
    const tasks = ids.length
      ? await db
          .prepare(
            `SELECT t.*, (e.first_name || ' ' || e.last_name) AS assignee_name
             FROM project_tasks t
             LEFT JOIN employees e ON e.id = t.assignee_id
             WHERE t.project_id IN (${ids.map(() => "?").join(",")})
             ORDER BY t.project_id, t.position, t.start_date, t.id`
          )
          .all(...ids)
      : [];

    const workbook = new ExcelJS.Workbook();
    workbook.creator = await companyName();
    workbook.created = new Date();

    /* ------------------------------------------------------- Projects --- */
    const reg = workbook.addWorksheet("Projects");
    reg.columns = [
      { header: "Project #", key: "code", width: 16 },
      { header: "Name", key: "name", width: 30 },
      { header: "Client", key: "client_name", width: 24 },
      { header: "Status", key: "status", width: 12 },
      { header: "Project Manager", key: "owner_name", width: 22 },
      { header: "Cost Center", key: "cost_center_name", width: 18 },
      { header: "Start", key: "start_date", width: 12 },
      { header: "Target End", key: "target_end_date", width: 12 },
      { header: "Actual End", key: "actual_end_date", width: 12 },
      { header: "Progress %", key: "progress", width: 11 },
      { header: "Tasks Done", key: "tasks_done", width: 12 },
      { header: "Tasks Total", key: "tasks_total", width: 12 },
      { header: "Schedule", key: "schedule", width: 26 },
    ];
    reg.addRows(
      projects.map((p) => ({
        code: p.code,
        name: p.name,
        client_name: p.client_name || "—",
        status: p.status,
        owner_name: p.owner_name || "UNASSIGNED",
        cost_center_name: p.cost_center_name || "—",
        start_date: p.start_date || "—",
        target_end_date: p.target_end_date || "—",
        actual_end_date: p.actual_end_date || "—",
        // Spelled out rather than left blank: an empty cell in a percentage
        // column reads as zero, and "no tasks scheduled" is not zero progress.
        progress: p.progressPercent === null ? "NOT SCHEDULED" : p.progressPercent,
        tasks_done: p.tasks.done,
        tasks_total: p.tasks.total,
        schedule: p.schedule.label,
      }))
    );
    reg.getRow(1).font = { bold: true };

    /* ---------------------------------------------------------- Tasks --- */
    const list = workbook.addWorksheet("Tasks");
    list.columns = [
      { header: "Project #", key: "code", width: 16 },
      { header: "Project", key: "project", width: 28 },
      { header: "Task", key: "name", width: 34 },
      { header: "Phase", key: "phase", width: 24 },
      { header: "Type", key: "type", width: 11 },
      { header: "Assigned To", key: "assignee_name", width: 22 },
      { header: "Start", key: "start_date", width: 12 },
      { header: "End", key: "end_date", width: 12 },
      { header: "Days", key: "days", width: 8 },
      { header: "Progress %", key: "percent_complete", width: 11 },
      { header: "State", key: "state", width: 12 },
      { header: "Notes", key: "notes", width: 30 },
    ];
    const projectById = new Map(projects.map((p) => [p.id, p]));
    const taskById = new Map(tasks.map((t) => [t.id, t]));
    list.addRows(
      tasks.map((t) => ({
        code: projectById.get(t.project_id)?.code || "—",
        project: projectById.get(t.project_id)?.name || "—",
        name: t.name,
        phase: t.parent_id ? taskById.get(t.parent_id)?.name || "—" : "—",
        type: t.is_milestone ? "Milestone" : "Task",
        assignee_name: t.assignee_name || "UNASSIGNED",
        start_date: t.start_date,
        end_date: t.end_date,
        days: dayGap(t.start_date, t.end_date) + 1,
        percent_complete: t.percent_complete,
        state: taskState(t, today),
        notes: t.notes || "—",
      }))
    );
    list.getRow(1).font = { bold: true };

    /* ---------------------------------------------------------- Gantt --- */
    const chart = workbook.addWorksheet("Gantt", {
      views: [{ state: "frozen", xSplit: 5, ySplit: 2 }],
      pageSetup: { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
    });

    const dates = [today];
    for (const p of projects) {
      if (p.start_date) dates.push(p.start_date);
      if (p.target_end_date) dates.push(p.target_end_date);
      if (p.actual_end_date) dates.push(p.actual_end_date);
    }
    for (const t of tasks) dates.push(t.start_date, t.end_date);

    const first = weekStart(dates.reduce((a, d) => (d < a ? d : a), dates[0]));
    const last = dates.reduce((a, d) => (d > a ? d : a), dates[0]);
    const weeks = [];
    for (let w = first; w <= last && weeks.length < 400; w = addDays(w, 7)) weeks.push(w);

    const FIXED = [
      { header: "Project #", width: 15 },
      { header: "Task", width: 32 },
      { header: "Owner", width: 20 },
      { header: "Start", width: 11 },
      { header: "End", width: 11 },
    ];
    chart.columns = [
      ...FIXED.map((c) => ({ width: c.width })),
      ...weeks.map(() => ({ width: 3.2 })),
    ];

    // Two header rows: the month across the top, the week's starting day under
    // it. One row of 57 dates is unreadable; the month band is what makes the
    // grid navigable.
    const monthRow = chart.getRow(1);
    const weekRow = chart.getRow(2);
    FIXED.forEach((c, i) => {
      weekRow.getCell(i + 1).value = c.header;
    });
    weeks.forEach((w, i) => {
      const col = FIXED.length + 1 + i;
      const [, m, d] = w.split("-").map(Number);
      const prev = i === 0 ? null : weeks[i - 1].slice(0, 7);
      if (prev !== w.slice(0, 7)) monthRow.getCell(col).value = `${EXPORT_MONTHS[m]} ${w.slice(2, 4)}`;
      weekRow.getCell(col).value = d;
      weekRow.getCell(col).alignment = { horizontal: "center" };
      // The week the reader is standing in, so "are we behind?" is answerable
      // without counting columns.
      if (today >= w && today < addDays(w, 7)) {
        for (const cell of [monthRow.getCell(col), weekRow.getCell(col)]) {
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFB8860B" } };
          cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
        }
      }
    });
    monthRow.font = { bold: true };
    weekRow.font = { bold: true };

    const paint = (rowNumber, from, to, argb, label) => {
      const startIdx = Math.max(0, Math.floor(dayGap(first, from) / 7));
      const endIdx = Math.min(weeks.length - 1, Math.floor(dayGap(first, to) / 7));
      for (let i = startIdx; i <= endIdx; i += 1) {
        const cell = chart.getRow(rowNumber).getCell(FIXED.length + 1 + i);
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb } };
        if (label && i === startIdx) {
          cell.value = label;
          cell.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 9 };
        }
      }
    };

    const byProject = new Map();
    for (const t of tasks) {
      const l = byProject.get(t.project_id) || [];
      l.push(t);
      byProject.set(t.project_id, l);
    }

    let rowNumber = 2;
    for (const p of projects) {
      rowNumber += 1;
      const row = chart.getRow(rowNumber);
      row.getCell(1).value = p.code;
      row.getCell(2).value = p.name;
      row.getCell(3).value = p.owner_name || "—";
      row.getCell(4).value = p.start_date || "—";
      row.getCell(5).value = p.actual_end_date || p.target_end_date || "—";
      row.font = { bold: true };
      const from = p.start_date || p.tasks.firstStart;
      const to = p.actual_end_date || p.target_end_date || p.tasks.lastEnd;
      if (from && to) {
        paint(rowNumber, from, to, p.schedule.tone === "bad" ? GANTT_FILL.summaryLate : GANTT_FILL.summary);
      }

      for (const t of byProject.get(p.id) || []) {
        rowNumber += 1;
        const r = chart.getRow(rowNumber);
        r.getCell(1).value = "";
        r.getCell(2).value = `   ${t.is_milestone ? "◆ " : ""}${t.name}`;
        r.getCell(3).value = t.assignee_name || "—";
        r.getCell(4).value = t.start_date;
        r.getCell(5).value = t.is_milestone ? "" : t.end_date;
        paint(
          rowNumber,
          t.start_date,
          t.end_date,
          GANTT_FILL[taskState(t, today)],
          t.is_milestone ? "◆" : `${t.percent_complete}%`
        );
      }
    }

    // A key, under the grid — a spreadsheet has no legend of its own, and a
    // sheet of coloured cells with nothing explaining them is a puzzle.
    const keyRow = rowNumber + 2;
    chart.getRow(keyRow).getCell(1).value = "Key";
    chart.getRow(keyRow).getCell(1).font = { bold: true };
    [
      ["Project span", GANTT_FILL.summary],
      ["In progress", GANTT_FILL.active],
      ["Planned", GANTT_FILL.planned],
      ["Complete", GANTT_FILL.done],
      ["Past its end date", GANTT_FILL.overdue],
      ["This week", "FFB8860B"],
    ].forEach(([label, argb], i) => {
      const r = chart.getRow(keyRow + 1 + i);
      r.getCell(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb } };
      r.getCell(2).value = label;
    });

    await logRequestEvent(req, "export_excel", {
      entityType: "report",
      details: { report: "projects-gantt", projects: projects.length, tasks: tasks.length, project: one ? one.code : "all" },
    });

    // Named for the project when it is one, so a file sent to a client says
    // whose schedule it is without being opened.
    const slug = one ? String(one.code).replace(/[^A-Za-z0-9._-]+/g, "-") : "projects";
    const filename = `marca-group-gantt-${slug}-${today}.xlsx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    await workbook.xlsx.write(res);
    res.end();
  })
);

// The commercial half of a project: what it was sold for, what it has cost, and
// every line behind those two figures.
//
// A separate report rather than more sheets on the schedule export, because the
// two have different audiences. The plan is for whoever is doing the work; the
// contract value and the margin are not. Splitting them means the schedule
// export can be handed to anybody without a role check deciding which columns
// they get — a workbook whose contents vary by who downloaded it is a leak
// waiting to happen the first time someone forwards one.
router.get(
  "/project-spend-export",
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!(await isAdminHrOrFinance(req))) {
      return res.status(403).json({ error: "Insufficient permissions" });
    }

    const today = new Date().toLocaleDateString("en-CA", { timeZone: await appTimezone() });
    const includeClosed = String(req.query.include_closed || "") === "1";

    const all = await withRollup(today);
    const projects = includeClosed
      ? all
      : all.filter((p) => p.status !== "completed" && p.status !== "cancelled");
    const ids = projects.map((p) => p.id);

    // Every line of spend behind the register's totals, so a figure on the
    // Projects sheet can be taken apart without opening the app. Filtered by
    // exactly the rules the rollup uses — the counted expense statuses, and
    // purchase orders that are neither draft nor cancelled — so the detail
    // sheets add up to the summary rather than to something near it.
    const spendRows = ids.length
      ? await db
          .prepare(
            `SELECT pr.code AS project_code, pr.name AS project_name,
                    er.id AS report_id, er.status, er.cost_center, er.expense_type,
                    (e.first_name || ' ' || e.last_name) AS employee_name,
                    ei.expense_date, ei.category, ei.description, ei.amount,
                    ei.supplier_name, ei.supplier_tin, ei.receipt_ref,
                    (ei.receipt_data IS NOT NULL) AS has_receipt
             FROM expense_items ei
             JOIN expense_reports er ON er.id = ei.report_id
             JOIN projects pr ON pr.id = er.project_id
             JOIN employees e ON e.id = er.employee_id
             WHERE er.project_id IN (${ids.map(() => "?").join(",")})
               AND er.status IN ${COUNTED_SQL}
             ORDER BY pr.code, ei.expense_date, er.id`
          )
          .all(...ids)
      : [];

    const purchaseRows = ids.length
      ? await db
          .prepare(
            `SELECT pr.code AS project_code, po.po_number, po.vendor_name, po.description,
                    po.amount, po.status, po.order_date, po.expected_delivery_date, po.received_date,
                    (rq.first_name || ' ' || rq.last_name) AS requested_by_name,
                    (ap.first_name || ' ' || ap.last_name) AS approved_by_name,
                    w.work_order_number
             FROM purchase_orders po
             JOIN projects pr ON pr.id = po.project_id
             LEFT JOIN employees rq ON rq.id = po.requested_by
             LEFT JOIN employees ap ON ap.id = po.approved_by
             LEFT JOIN work_orders w ON w.id = po.work_order_id
             WHERE po.project_id IN (${ids.map(() => "?").join(",")})
               AND po.status NOT IN ('cancelled', 'draft')
             ORDER BY pr.code, po.order_date, po.id`
          )
          .all(...ids)
      : [];

    const workbook = new ExcelJS.Workbook();
    workbook.creator = await companyName();
    workbook.created = new Date();

    /* --------------------------------------------------------- Summary --- */
    // The Projects page, as a sheet — the same columns in the same order, so a
    // figure queried here can be found on screen without translation.
    const sum = workbook.addWorksheet("Project Summary");
    sum.columns = [
      { header: "Project #", key: "code", width: 16 },
      { header: "Name", key: "name", width: 30 },
      { header: "Client", key: "client_name", width: 24 },
      { header: "Status", key: "status", width: 12 },
      { header: "Project Manager", key: "owner_name", width: 22 },
      { header: "Cost Center", key: "cost_center_name", width: 18 },
      { header: "Start", key: "start_date", width: 12 },
      { header: "Target End", key: "target_end_date", width: 12 },
      { header: "Contract Value", key: "contract_value", width: 16 },
      { header: "Ordered", key: "ordered", width: 15 },
      { header: "Orders", key: "orders", width: 8 },
      { header: "Spend — Expenses", key: "spend_expenses", width: 17 },
      { header: "Spend — Purchasing", key: "spend_procurement", width: 18 },
      { header: "Spend — Total", key: "spend_total", width: 15 },
      { header: "Margin", key: "margin", width: 15 },
      { header: "Margin %", key: "margin_percent", width: 10 },
      { header: "Invoiced", key: "invoiced", width: 15 },
      // Cash, 2307 and what is still owed side by side, so the three visibly
      // add back up to what was invoiced (less any agreed adjustment).
      { header: "Collected (cash)", key: "collected", width: 16 },
      { header: "2307 Withheld", key: "withheld", width: 14 },
      { header: "Outstanding", key: "outstanding", width: 15 },
      { header: "Uninvoiced", key: "uninvoiced", width: 15 },
      { header: "Reports", key: "reports", width: 9 },
      { header: "POs", key: "pos", width: 8 },
      { header: "Progress %", key: "progress", width: 11 },
      { header: "Schedule", key: "schedule", width: 26 },
    ];
    sum.addRows(
      projects.map((p) => ({
        code: p.code,
        name: p.name,
        client_name: p.client_name || "—",
        status: p.status,
        owner_name: p.owner_name || "UNASSIGNED",
        cost_center_name: p.cost_center_name || "—",
        start_date: p.start_date || "—",
        target_end_date: p.target_end_date || "—",
        contract_value: p.contract_value,
        // Shown beside the contract rather than reconciled into it: a signed
        // contract is not always the sum of the order records, and a gap
        // between the two is the thing worth seeing.
        ordered: p.orders.count > 0 ? p.orders.value : "NO ORDERS",
        orders: p.orders.count,
        spend_expenses: p.spend.expenses,
        spend_procurement: p.spend.procurement,
        spend_total: p.spend.total,
        margin: p.contract_value > 0 ? p.margin : "NO CONTRACT VALUE",
        // Spelled out rather than left blank: an empty cell in a percentage
        // column reads as zero, and unknown is not zero.
        margin_percent: p.marginPercent === null ? "—" : p.marginPercent,
        invoiced: p.billing.invoiced,
        collected: p.billing.collected,
        withheld: p.billing.withheld,
        outstanding: p.billing.outstanding,
        uninvoiced: p.contract_value > 0 ? p.billing.uninvoiced : "—",
        reports: p.reports,
        pos: p.purchaseOrders,
        progress: p.progressPercent === null ? "NOT SCHEDULED" : p.progressPercent,
        schedule: p.schedule.label,
      }))
    );
    sum.getRow(1).font = { bold: true };

    // The totals the Projects page shows above the table, on the row beneath
    // so a filter or a sort cannot separate them from what they total.
    const totalRow = sum.addRow({
      code: "TOTAL",
      contract_value: projects.reduce((n, p) => n + p.contract_value, 0),
      spend_expenses: projects.reduce((n, p) => n + p.spend.expenses, 0),
      spend_procurement: projects.reduce((n, p) => n + p.spend.procurement, 0),
      spend_total: projects.reduce((n, p) => n + p.spend.total, 0),
      margin: projects.reduce((n, p) => n + p.margin, 0),
      invoiced: projects.reduce((n, p) => n + p.billing.invoiced, 0),
      collected: projects.reduce((n, p) => n + p.billing.collected, 0),
      withheld: projects.reduce((n, p) => n + p.billing.withheld, 0),
      outstanding: projects.reduce((n, p) => n + p.billing.outstanding, 0),
    });
    totalRow.font = { bold: true };
    /* ------------------------------------------------ Project Expenses --- */
    // One row per expense line, not per report: a report covering fuel, meals
    // and a permit is three different things charged to the job, and rolling
    // them into one row is what makes a cost impossible to query later.
    const spend = workbook.addWorksheet("Project Expenses");
    spend.columns = [
      { header: "Project #", key: "project_code", width: 16 },
      { header: "Project", key: "project_name", width: 28 },
      { header: "Expense Date", key: "expense_date", width: 14 },
      { header: "Report #", key: "report_id", width: 10 },
      { header: "Employee", key: "employee_name", width: 24 },
      { header: "Expenses Type", key: "expense_type", width: 18 },
      { header: "Cost Center", key: "cost_center", width: 16 },
      { header: "Category", key: "category", width: 18 },
      { header: "Description", key: "description", width: 34 },
      { header: "Supplier", key: "supplier_name", width: 26 },
      { header: "Supplier TIN", key: "supplier_tin", width: 16 },
      { header: "Receipt #", key: "receipt_ref", width: 14 },
      { header: "Proof Attached", key: "has_receipt", width: 15 },
      { header: "Amount", key: "amount", width: 14 },
      { header: "Report Status", key: "status", width: 14 },
    ];
    spend.addRows(
      spendRows.map((r) => ({
        ...r,
        expense_type: r.expense_type || "Unspecified",
        cost_center: r.cost_center || "—",
        category: r.category || "—",
        description: r.description || "—",
        supplier_name: r.supplier_name || "—",
        supplier_tin: r.supplier_tin || "—",
        receipt_ref: r.receipt_ref || "—",
        has_receipt: r.has_receipt ? "YES" : "NO",
      }))
    );
    spend.getRow(1).font = { bold: true };
    if (spendRows.length === 0) {
      spend.addRow({ project_code: "No expenses have been booked to a project yet" });
    }

    /* ----------------------------------------------- Project Purchases --- */
    const buys = workbook.addWorksheet("Project Purchases");
    buys.columns = [
      { header: "Project #", key: "project_code", width: 16 },
      { header: "PO #", key: "po_number", width: 18 },
      { header: "Vendor", key: "vendor_name", width: 28 },
      { header: "Description", key: "description", width: 36 },
      { header: "Work Order", key: "work_order_number", width: 18 },
      { header: "Order Date", key: "order_date", width: 13 },
      { header: "Expected", key: "expected_delivery_date", width: 13 },
      { header: "Received", key: "received_date", width: 13 },
      { header: "Amount", key: "amount", width: 14 },
      { header: "Status", key: "status", width: 12 },
      { header: "Raised By", key: "requested_by_name", width: 22 },
      { header: "Approved By", key: "approved_by_name", width: 22 },
    ];
    buys.addRows(
      purchaseRows.map((r) => ({
        ...r,
        description: r.description || "—",
        work_order_number: r.work_order_number || "—",
        expected_delivery_date: r.expected_delivery_date || "—",
        received_date: r.received_date || "NOT RECEIVED",
        requested_by_name: r.requested_by_name || "—",
        approved_by_name: r.approved_by_name || "NOT APPROVED",
      }))
    );
    buys.getRow(1).font = { bold: true };
    if (purchaseRows.length === 0) {
      buys.addRow({ project_code: "No purchase orders have been booked to a project yet" });
    }


    await logRequestEvent(req, "export_excel", {
      entityType: "report",
      details: {
        report: "project-spend",
        projects: projects.length,
        expenseLines: spendRows.length,
        purchaseOrders: purchaseRows.length,
      },
    });

    const filename = `marca-group-project-spend-${today}.xlsx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    await workbook.xlsx.write(res);
    res.end();
  })
);

router.get(
  "/purchase-orders-export",
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!(await isFinanceOrAdmin(req))) {
      return res.status(403).json({ error: "Insufficient permissions" });
    }

    const { period_type, period_year, period_index } = parsePeriod(req.query);
    const { start, end } = periodDateRange(period_type, period_year, period_index);

    const rows = await db
      .prepare(
        `SELECT po.po_number, po.vendor_name, po.quote_reference, po.description, po.amount, po.status,
                po.order_date, po.expected_delivery_date, po.received_date,
                po.approved_at,
                (e.first_name || ' ' || e.last_name) AS requested_by_name,
                (a.first_name || ' ' || a.last_name) AS approved_by_name,
                w.work_order_number, w.title AS work_order_title, w.customer_name AS work_order_customer
         FROM purchase_orders po
         LEFT JOIN employees e ON e.id = po.requested_by
         LEFT JOIN employees a ON a.id = po.approved_by
         LEFT JOIN work_orders w ON w.id = po.work_order_id
         WHERE po.order_date BETWEEN ? AND ?
         ORDER BY po.order_date DESC`
      )
      .all(start, end);

    const workbook = new ExcelJS.Workbook();
    workbook.creator = await companyName();
    workbook.created = new Date();
    const sheet = workbook.addWorksheet("Purchase Orders");
    sheet.columns = [
      { header: "PO #", key: "po_number", width: 14 },
      { header: "Vendor", key: "vendor_name", width: 22 },
      { header: "Vendor Quote Ref.", key: "quote_reference", width: 20 },
      { header: "Description", key: "description", width: 28 },
      { header: "Amount", key: "amount", width: 14 },
      { header: "Work Order", key: "work_order_number", width: 16 },
      { header: "Work Order Title", key: "work_order_title", width: 30 },
      { header: "Job Customer", key: "work_order_customer", width: 24 },
      { header: "Status", key: "status", width: 12 },
      { header: "Raised By", key: "requested_by_name", width: 20 },
      { header: "Approved By", key: "approved_by_name", width: 20 },
      { header: "Approved On", key: "approved_at", width: 20 },
      { header: "Order Date", key: "order_date", width: 14 },
      { header: "Expected Delivery", key: "expected_delivery_date", width: 16 },
      { header: "Received Date", key: "received_date", width: 14 },
    ];
    sheet.addRows(
      rows.map((r) => ({
        ...r,
        requested_by_name: r.requested_by_name || "—",
        approved_by_name: r.approved_by_name || "NOT APPROVED",
        approved_at: r.approved_at || "—",
        // Spelled out rather than blank, so a filter on the column separates
        // job-attributable spend from general overheads.
        work_order_number: r.work_order_number || "UNLINKED",
        work_order_title: r.work_order_title || "—",
        work_order_customer: r.work_order_customer || "—",
      }))
    );
    sheet.getRow(1).font = { bold: true };

    await logRequestEvent(req, "export_excel", {
      entityType: "report",
      details: { report: "purchase-orders", period_type, period_year, period_index },
    });

    const filename = `marca-group-purchase-orders-report-${period_year}-${period_type}-${period_index}.xlsx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    await workbook.xlsx.write(res);
    res.end();
  })
);

// Expense reports are HR/day-to-day territory (employees submit them, HR
// approves them) rather than pure finance data, so this uses the broader
// isAdminHrOrFinance gate like the payroll export, not the finance-only one
// purchase orders/sales-finance use.
router.get(
  "/expenses-export",
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!(await isAdminHrOrFinance(req))) {
      return res.status(403).json({ error: "Insufficient permissions" });
    }

    const { period_type, period_year, period_index } = parsePeriod(req.query);
    const { start, end } = periodDateRange(period_type, period_year, period_index);

    const rows = await db
      .prepare(
        `SELECT er.id, er.title, er.expense_type, er.cost_center, er.cash_advance_amount, er.status, er.cash_advance_id,
                er.created_at, er.submitted_at,
                (e.first_name || ' ' || e.last_name) AS employee_name,
                ca.reference AS advance_reference, ca.amount AS advance_amount,
                pr.code AS project_code, pr.name AS project_name,
                COALESCE((SELECT SUM(ei.amount) FROM expense_items ei WHERE ei.report_id = er.id), 0) AS total_expenses
         FROM expense_reports er
         JOIN employees e ON e.id = er.employee_id
         LEFT JOIN cash_advances ca ON ca.id = er.cash_advance_id
         LEFT JOIN projects pr ON pr.id = er.project_id
         WHERE er.created_at::date BETWEEN ? AND ?
         ORDER BY er.created_at DESC`
      )
      .all(start, end);

    const positions = await advancePositions(rows.map((r) => r.cash_advance_id));

    // Every individual expense behind those reports, with the date it was
    // actually incurred. The report's own created_at says when the claim was
    // raised, which is often a different month from the spending itself — so
    // a report that only carries the created date cannot be reconciled
    // against a bank or fuel statement.
    const items = await db
      .prepare(
        `SELECT ei.expense_date, ei.category, ei.description, ei.amount,
                ei.supplier_name, ei.supplier_address, ei.supplier_tin, ei.receipt_ref,
                (ei.receipt_data IS NOT NULL) AS has_receipt,
                er.id AS report_id, er.title, er.expense_type, er.cost_center, er.status,
                pr.code AS project_code, pr.name AS project_name,
                (e.first_name || ' ' || e.last_name) AS employee_name
         FROM expense_items ei
         JOIN expense_reports er ON er.id = ei.report_id
         JOIN employees e ON e.id = er.employee_id
         LEFT JOIN projects pr ON pr.id = er.project_id
         WHERE er.created_at::date BETWEEN ? AND ?
         ORDER BY ei.expense_date, er.id`
      )
      .all(start, end);

    // Earliest and latest spend per report, so the summary sheet carries the
    // dates too without having to cross-reference the item sheet.
    const span = new Map();
    for (const it of items) {
      const cur = span.get(it.report_id) || { first: it.expense_date, last: it.expense_date };
      if (it.expense_date < cur.first) cur.first = it.expense_date;
      if (it.expense_date > cur.last) cur.last = it.expense_date;
      span.set(it.report_id, cur);
    }

    const withBalance = rows.map((r) => ({
      ...r,
      expense_type: r.expense_type || "Unspecified",
      advance_reference: r.advance_reference || "—",
      // Spelled out rather than blank. An empty cell in this column reads as
      // "somebody forgot", and overhead genuinely belonging to no project is
      // the ordinary case, not an omission.
      project_code: r.project_code || "Not project work",
      // A funded report settles nothing on its own: the cash left the company
      // when the advance was released. An earlier attempt at this balanced
      // each report against the whole advance, which counted one release once
      // per report — three of Laiza's claims against a single 2,000 advance
      // came out as 4,102 owed. The position belongs to the advance and gets
      // its own column, identical for every report drawing on it.
      balance: r.cash_advance_id ? 0 : Number((r.cash_advance_amount - r.total_expenses).toFixed(2)),
      advance_outstanding: r.cash_advance_id
        ? (positions.get(r.cash_advance_id)?.advance_outstanding ?? "")
        : "",
      first_expense_date: span.get(r.id)?.first || "",
      last_expense_date: span.get(r.id)?.last || "",
    }));

    const workbook = new ExcelJS.Workbook();
    workbook.creator = await companyName();
    workbook.created = new Date();

    const addSheet = (name, columns, sheetRows) => {
      const sheet = workbook.addWorksheet(name);
      sheet.columns = columns;
      sheet.addRows(sheetRows);
      sheet.getRow(1).font = { bold: true };
      return sheet;
    };

    addSheet(
      "Detail",
      [
        // The report id, not its title. Title is derived from the line
        // categories now, so it only restated the Category column — and it was
        // the one thing identifying a report on these sheets while not
        // actually identifying one: three of Admin_Derson2's reports are all
        // "Utilities", which on this sheet were three rows nobody could tell
        // apart. An id also lets the line items below be grouped back to the
        // report they belong to.
        { header: "Report #", key: "id", width: 10 },
        { header: "Employee", key: "employee_name", width: 24 },
        { header: "Expenses Type", key: "expense_type", width: 18 },
        { header: "Cost Center", key: "cost_center", width: 18 },
        { header: "Project", key: "project_code", width: 16 },
        { header: "Cash Advance", key: "cash_advance_amount", width: 14 },
        { header: "Drawn On Advance", key: "advance_reference", width: 16 },
        { header: "Total Expenses", key: "total_expenses", width: 15 },
        { header: "Balance", key: "balance", width: 14 },
        { header: "Unspent On Advance", key: "advance_outstanding", width: 18 },
        { header: "Status", key: "status", width: 12 },
        { header: "First Expense", key: "first_expense_date", width: 14 },
        { header: "Last Expense", key: "last_expense_date", width: 14 },
        { header: "Date Created", key: "created_at", width: 18 },
      ],
      withBalance.map((r) => ({ ...r, cost_center: r.cost_center || "—" }))
    );

    addSheet(
      "Expense Items",
      [
        { header: "Expense Date", key: "expense_date", width: 14 },
        { header: "Report #", key: "report_id", width: 10 },
        { header: "Employee", key: "employee_name", width: 24 },
        { header: "Expenses Type", key: "expense_type", width: 18 },
        { header: "Cost Center", key: "cost_center", width: 16 },
        { header: "Project", key: "project_code", width: 16 },
        { header: "Category", key: "category", width: 18 },
        { header: "Description", key: "description", width: 34 },
        { header: "Supplier", key: "supplier_name", width: 26 },
        { header: "Supplier Address", key: "supplier_address", width: 32 },
        { header: "Supplier TIN", key: "supplier_tin", width: 16 },
        { header: "Receipt #", key: "receipt_ref", width: 14 },
        // Whether a photo or PDF is actually attached, which the receipt
        // number alone does not say — a number can be typed from memory.
        { header: "Proof Attached", key: "has_receipt", width: 15 },
        { header: "Amount", key: "amount", width: 14 },
        { header: "Report Status", key: "status", width: 13 },
      ],
      items.map((it) => ({
        ...it,
        expense_type: it.expense_type || "Unspecified",
        cost_center: it.cost_center || "—",
        project_code: it.project_code || "Not project work",
        category: it.category || "—",
        description: it.description || "—",
        // Blank only survives on rows filed before supplier details were
        // required; anything entered since says either the supplier or an
        // explicit N/A.
        supplier_name: it.supplier_name || "—",
        supplier_address: it.supplier_address || "—",
        supplier_tin: it.supplier_tin || "—",
        receipt_ref: it.receipt_ref || "—",
        has_receipt: it.has_receipt ? "Yes" : "No",
      }))
    );

    // Two independent breakdowns of the same rows, one per "type" grouping the
    // Reports page dropdowns support: the broad Operating/Project classification,
    // and the specific per-title purpose (Fuel, Parking, Meals, ...).
    // Rejected reports stay on the Detail and Expense Items sheets, because
    // those are the record and the Status column says what happened. They are
    // left out of every summary below: a refused claim is not spend, and a
    // total that includes it cannot be reconciled against the dashboard.
    const counted = withBalance.filter((r) => r.status !== "rejected");
    const countedItems = items.filter((it) => it.status !== "rejected");

    const sumBy = (keyFn) => {
      const totals = new Map();
      for (const r of counted) {
        const key = keyFn(r);
        totals.set(key, (totals.get(key) || 0) + r.total_expenses);
      }
      return Array.from(totals.entries()).map(([label, total]) => ({ label, total }));
    };

    addSheet(
      "By Expenses Type",
      [
        { header: "Expenses Type", key: "label", width: 20 },
        { header: "Total Expenses", key: "total", width: 16 },
      ],
      sumBy((r) => r.expense_type)
    );

    // There was a "By Title-Purpose" sheet here. It is gone for the same reason
    // its pie and bar left the dashboard: it was not a second view of the same
    // money, it was the same view. The six figures matched By Category exactly
    // and only two labels differed, because one report was titled "Maintenance"
    // while its items were categorised "Car Maintenance". The title is derived
    // from the categories now, so summing by it can only ever restate them —
    // and it restates them wrongly whenever a report spans more than one.

    // By category, from the line items rather than the report title — the same
    // distinction the dashboard draws. A report titled "Allowance per diem"
    // holds meals and transport, and summing by title alone reported Meals at
    // a fraction of what was actually spent on it.
    //
    // Folded case-insensitively and labelled with the spelling used most
    // often, matching the dashboard exactly so the two cannot disagree.
    const known = await knownCategories();
    const categoryTotals = new Map();
    const categorySpellings = new Map();
    for (const it of countedItems) {
      // Folded the same way the dashboard folds it — a category the configured
      // list does not contain came through the old free-text box and reads as
      // "Others". This sheet exists to agree with that chart, so the rule has
      // to be the same one.
      const raw = String(it.category || "").trim();
      const label = !raw ? "Uncategorised" : known.includes(raw) ? raw : OTHER;
      const key = label.toLowerCase();
      categoryTotals.set(key, (categoryTotals.get(key) || 0) + Number(it.amount || 0));
      const seen = categorySpellings.get(key) || new Map();
      seen.set(label, (seen.get(label) || 0) + 1);
      categorySpellings.set(key, seen);
    }
    const byCategory = [...categoryTotals.entries()]
      .map(([key, total]) => ({
        label: [...categorySpellings.get(key).entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0],
        total: Number(total.toFixed(2)),
      }))
      .sort((a, b) => b.total - a.total);

    addSheet(
      "By Category",
      [
        { header: "Category", key: "label", width: 24 },
        { header: "Total Expenses", key: "total", width: 16 },
      ],
      byCategory
    );

    // Cash advances released in the period, whether or not anything has been
    // liquidated against them yet. Without this an advance sitting entirely
    // unspent appears nowhere in the export, which is exactly the money most
    // worth chasing.
    const advances = await db
      .prepare(
        `SELECT ca.reference, ca.date_released, ca.amount, ca.returned_amount, ca.reimbursed_amount, ca.status,
                ca.purpose, ca.cost_center,
                (e.first_name || ' ' || e.last_name) AS employee_name,
                COALESCE((
                  SELECT SUM(i.amount) FROM expense_reports r
                  JOIN expense_items i ON i.report_id = r.id
                  -- The shared scope, not "anything but rejected". That older
                  -- wording counted drafts, so a half-typed report would have
                  -- shown as liquidated here while the dashboard, the Snapshot
                  -- and the advance's own balance all left it out. No advance
                  -- happens to have a draft against it today, which is exactly
                  -- how a difference like this survives unnoticed.
                  WHERE r.cash_advance_id = ca.id AND r.status IN ${COUNTED_SQL}
                ), 0) AS liquidated
         FROM cash_advances ca
         JOIN employees e ON e.id = ca.employee_id
         WHERE ca.date_released BETWEEN ? AND ?
         ORDER BY ca.date_released, ca.reference`
      )
      .all(start, end);

    addSheet(
      "Cash Advances",
      [
        { header: "Reference", key: "reference", width: 16 },
        { header: "Employee", key: "employee_name", width: 24 },
        { header: "Released", key: "date_released", width: 14 },
        { header: "Purpose", key: "purpose", width: 26 },
        { header: "Cost Center", key: "cost_center", width: 18 },
        { header: "Amount", key: "amount", width: 14 },
        { header: "Liquidated", key: "liquidated", width: 14 },
        { header: "Cash Returned", key: "returned_amount", width: 14 },
        { header: "Due To Company", key: "due_to_company", width: 16 },
        { header: "Due To Employee", key: "due_to_employee", width: 16 },
        { header: "Status", key: "status", width: 12 },
      ],
      advances.map((a) => {
        // The same sum the two pages show, so an export never contradicts
        // the screen it was taken from. A reimbursed overspend is paid and
        // owed to nobody; leaving the term out put it in Due To Employee.
        const outstanding = outstandingOf({
          amount: a.amount,
          returned: a.returned_amount,
          reimbursed: a.reimbursed_amount,
          liquidated: a.liquidated,
        });
        return {
          ...a,
          purpose: a.purpose || "—",
          cost_center: a.cost_center || "—",
          liquidated: Number(Number(a.liquidated).toFixed(2)),
          // Split across two columns rather than one signed figure: a
          // spreadsheet gets summed, and a column mixing what is owed each way
          // sums to something that means nothing.
          due_to_company: outstanding > 0 ? outstanding : 0,
          due_to_employee: outstanding < 0 ? Math.abs(outstanding) : 0,
        };
      })
    );

    await logRequestEvent(req, "export_excel", {
      entityType: "report",
      details: { report: "expenses", period_type, period_year, period_index },
    });

    const filename = `marca-group-expense-report-${period_year}-${period_type}-${period_index}.xlsx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    await workbook.xlsx.write(res);
    res.end();
  })
);

// Payments & disbursements: every peso out for the period, in one workbook.
// Requests and vouchers follow the period; post-dated checks, booklets and the
// supplier balances are as of today (a holder or an unused leaf has no "last
// March"), the same split the inventory report makes.
router.get(
  "/payments-export",
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!(await isAdminHrOrFinance(req))) {
      return res.status(403).json({ error: "Insufficient permissions" });
    }
    const P = require("../services/payments");
    const { period_type, period_year, period_index } = parsePeriod(req.query);
    const { start, end } = periodDateRange(period_type, period_year, period_index);
    const NAME = (e, u) => `COALESCE(NULLIF(btrim(COALESCE(${e}.first_name, '') || ' ' || COALESCE(${e}.last_name, '')), ''), ${u}.email)`;
    const num = (v) => (v == null ? null : Number(Number(v).toFixed(2)));
    const STATUS = { pending: "Awaiting approval", approved: "Ready to pay", rejected: "Returned", issued: "Check issued", paid: "Paid", cancelled: "Cancelled" };
    const DSTATUS = { issued: "Issued, not released", released: "Released", cleared: "Cleared", voided: "Voided" };

    const requests = await db
      .prepare(
        `SELECT r.*, ${NAME("re", "ru")} AS filed_by, po.po_number, s.name AS supplier_record, sb.bill_no
           FROM payment_requests r
           LEFT JOIN supplier_bills sb ON sb.id = r.supplier_bill_id
           LEFT JOIN users ru ON ru.id = r.requested_by LEFT JOIN employees re ON re.id = ru.employee_id
           LEFT JOIN purchase_orders po ON po.id = r.purchase_order_id
           LEFT JOIN suppliers s ON s.id = r.payee_supplier_id
          WHERE substr(r.submitted_at, 1, 10) BETWEEN ? AND ?
          ORDER BY r.id`
      )
      .all(start, end);
    const steps = requests.length
      ? await db
          .prepare(
            `SELECT st.request_id, st.step_key, st.status, st.decided_at, st.note, ${NAME("e", "u")} AS signer
               FROM payment_request_steps st LEFT JOIN users u ON u.id = st.decided_by LEFT JOIN employees e ON e.id = u.employee_id
              WHERE st.request_id = ANY(?::int[])`
          )
          .all(requests.map((r) => r.id))
      : [];
    const stepOf = (id, key) => steps.find((st) => st.request_id === id && st.step_key === key);
    const vouchersOf = new Map();
    for (const d of await db.prepare("SELECT request_id, voucher_no, status FROM disbursements ORDER BY id").all()) {
      vouchersOf.set(d.request_id, [...(vouchersOf.get(d.request_id) || []), `${d.voucher_no}${d.status === "voided" ? " (voided)" : ""}`]);
    }

    // The payment's date the way the Payments register reads it: when it was
    // released, else the date on the check, else the day it was issued. Same
    // rule both places, so a month's register and this sheet add up the same.
    const PAY_DATE = "COALESCE(d.released_on, d.check_date, substr(d.issued_at, 1, 10))";
    const vouchers = await db
      .prepare(
        `SELECT d.*, ${PAY_DATE} AS pay_date, r.reference, r.payee, r.purpose, r.invoice_ref, po.po_number, b.bank_name, b.account_number, cbk.booklet_ref,
                ${NAME("ie", "iu")} AS issued_by_name,
                (SELECT COUNT(*)::int FROM payment_files f WHERE f.disbursement_id = d.id AND f.kind = 'proof') AS proof_count
           FROM disbursements d JOIN payment_requests r ON r.id = d.request_id
           LEFT JOIN purchase_orders po ON po.id = r.purchase_order_id
           LEFT JOIN bank_accounts b ON b.id = d.bank_account_id
           LEFT JOIN check_booklets cbk ON cbk.id = d.booklet_id
           LEFT JOIN users iu ON iu.id = d.issued_by LEFT JOIN employees ie ON ie.id = iu.employee_id
          WHERE ${PAY_DATE} BETWEEN ? AND ?
          ORDER BY split_part(d.voucher_no, '-', 2), split_part(d.voucher_no, '-', 3)::int`
      )
      .all(start, end);

    // Gaps in the voucher sequence for every year the period touches.
    const gaps = [];
    for (let y = Number(start.slice(0, 4)); y <= Number(end.slice(0, 4)); y++) {
      const seqs = (await db.prepare("SELECT split_part(voucher_no, '-', 3)::int AS n FROM disbursements WHERE voucher_no LIKE ?").all(`CV-${y}-%`)).map((r) => r.n);
      const have = new Set(seqs);
      const last = seqs.length ? Math.max(...seqs) : 0;
      for (let n = 1; n <= last; n++) if (!have.has(n)) gaps.push({ voucher_no: `CV-${y}-${String(n).padStart(4, "0")}`, year: y, note: "Missing — voided vouchers keep their number, so this was removed outside the app" });
    }

    const pdc = await P.pdcMonitor();
    const booklets = await db
      .prepare(
        `SELECT cb.*, b.bank_name, b.account_number FROM check_booklets cb JOIN bank_accounts b ON b.id = cb.bank_account_id ORDER BY b.bank_name, cb.first_no::numeric`
      )
      .all();
    for (const b of booklets) b.counts = P.leafCounts(await P.leavesOf(b));
    const moves = await db
      .prepare(
        `SELECT cb.booklet_ref, m.moved_on, m.from_holder, m.to_holder, m.note, ${NAME("e", "u")} AS recorded_by_name, m.recorded_at
           FROM check_booklet_moves m JOIN check_booklets cb ON cb.id = m.booklet_id
           LEFT JOIN users u ON u.id = m.recorded_by LEFT JOIN employees e ON e.id = u.employee_id
          ORDER BY cb.booklet_ref, m.moved_on, m.id`
      )
      .all();
    const suppliers = await db
      .prepare(
        `SELECT s.name, s.tin, s.address, s.contact_person, s.phone, s.email, s.bank_name, s.bank_account_no, s.status,
                (SELECT COALESCE(SUM(r.amount), 0) FROM payment_requests r WHERE r.payee_supplier_id = s.id AND r.status = 'paid' AND substr(r.paid_at, 1, 10) BETWEEN ? AND ?) AS paid_period,
                (SELECT COALESCE(SUM(r.amount), 0) FROM payment_requests r WHERE r.payee_supplier_id = s.id AND r.status = 'paid') AS paid_total,
                (SELECT COALESCE(SUM(r.amount), 0) FROM payment_requests r WHERE r.payee_supplier_id = s.id AND r.status IN ('pending','approved','issued')) AS open_total,
                (SELECT MAX(r.paid_at) FROM payment_requests r WHERE r.payee_supplier_id = s.id AND r.status = 'paid') AS last_paid_at
           FROM suppliers s ORDER BY lower(s.name)`
      )
      .all(start, end);
    const poRows = await db
      .prepare(
        `SELECT po.po_number, po.vendor_name, po.status, po.amount,
                COALESCE(SUM(r.amount) FILTER (WHERE r.status NOT IN ('cancelled','rejected')), 0) AS requested,
                COALESCE(SUM(r.amount) FILTER (WHERE r.status = 'paid'), 0) AS paid,
                string_agg(r.reference, ', ' ORDER BY r.id) FILTER (WHERE r.status NOT IN ('cancelled','rejected')) AS requests
           FROM purchase_orders po JOIN payment_requests r ON r.purchase_order_id = po.id
          GROUP BY po.id ORDER BY po.po_number`
      )
      .all();

    const AP = require("../services/apBills");
    const EWT = require("../services/ewt");
    const apAging = await AP.aging();
    const apBills = (await AP.list({ status: "all" })).bills.filter((b) => (b.bill_date >= start && b.bill_date <= end) || (b.status === "open" && b.balance > 0.005));
    const ewtLines = await EWT.linesBetween(start, end);

    const workbook = new ExcelJS.Workbook();
    workbook.creator = await companyName();
    workbook.created = new Date();
    const addSheet = (name, columns, sheetRows) => {
      const sheet = workbook.addWorksheet(name);
      sheet.columns = columns;
      sheet.addRows(sheetRows);
      sheet.getRow(1).font = { bold: true };
      sheet.views = [{ state: "frozen", ySplit: 1 }];
      for (const c of columns) if (c.money) sheet.getColumn(c.key).numFmt = "#,##0.00";
      return sheet;
    };
    const live = vouchers.filter((d) => d.status !== "voided");
    // Post-dated the way the monitor reads it: check date after the day it was
    // issued, in the company's own time zone.
    const tz = await require("../services/timezone").appTimezone();
    const issuedLocal = (d) => P.localDate(new Date(`${String(d.issued_at).replace(" ", "T")}Z`), tz);
    const sum = (list, k = "amount") => num(list.reduce((t, x) => t + Number(x[k] || 0), 0));
    const paidOut = live.filter((d) => d.status === "released" || d.status === "cleared");

    addSheet(
      "Summary",
      [
        { header: "Item", key: "item", width: 44 },
        { header: "Count", key: "count", width: 10 },
        { header: "Amount", key: "amount", width: 18, money: true },
      ],
      [
        { item: `Period: ${periodLabel(period_type, period_year, period_index)} (${start} to ${end})` },
        { item: "Requests filed", count: requests.length, amount: sum(requests) },
        { item: "  awaiting approval", count: requests.filter((r) => r.status === "pending").length, amount: sum(requests.filter((r) => r.status === "pending")) },
        { item: "  ready to pay / check issued", count: requests.filter((r) => ["approved", "issued"].includes(r.status)).length, amount: sum(requests.filter((r) => ["approved", "issued"].includes(r.status))) },
        { item: "  paid", count: requests.filter((r) => r.status === "paid").length, amount: sum(requests.filter((r) => r.status === "paid")) },
        { item: "  returned / cancelled", count: requests.filter((r) => ["rejected", "cancelled"].includes(r.status)).length, amount: sum(requests.filter((r) => ["rejected", "cancelled"].includes(r.status))) },
        { item: "Vouchers dated in the period, as in the Payments register (not voided)", count: live.length, amount: sum(live) },
        { item: "  paid out (released or cleared)", count: paidOut.length, amount: sum(paidOut) },
        ...["check", "bank_transfer", "cash"].map((m) => ({ item: `    by ${P.METHOD_LABEL[m].toLowerCase()}`, count: paidOut.filter((d) => d.method === m).length, amount: sum(paidOut.filter((d) => d.method === m)) })),
        { item: "  checks issued, not yet released", count: live.filter((d) => d.status === "issued").length, amount: sum(live.filter((d) => d.status === "issued")) },
        { item: "  voided", count: vouchers.length - live.length, amount: sum(vouchers.filter((d) => d.status === "voided")) },
        { item: "  paid without proof of payment", count: paidOut.filter((d) => !d.proof_count).length, amount: sum(paidOut.filter((d) => !d.proof_count)) },
        { item: "Voucher numbers missing from the sequence", count: gaps.length },
        { item: `Post-dated checks outstanding (as of ${pdc.today})`, count: pdc.counts.outstanding, amount: num(pdc.counts.outstanding_amount) },
        { item: `  due within ${pdc.remind_days} days`, count: pdc.counts.due_soon, amount: num(pdc.counts.due_soon_amount) },
        { item: "  dated, not yet cleared", count: pdc.counts.matured, amount: num(pdc.counts.matured_amount) },
        { item: "Bank accounts below the low-balance alert (today)", count: (await P.bankBalances()).filter((b) => b.active && b.low).length },
        { item: `Supplier bills owed (as of ${apAging.as_of})`, count: apAging.totals.bills, amount: apAging.totals.total },
        { item: "  overdue", count: apAging.overdue.count, amount: apAging.overdue.amount },
        { item: "  due within 7 days", count: apAging.due_this_week.count, amount: apAging.due_this_week.amount },
        { item: "Tax withheld on payments in the period", count: ewtLines.length, amount: sum(ewtLines, "ewt_amount") },
      ]
    );

    addSheet(
      "Payment Requests",
      [
        { header: "RFP", key: "reference", width: 15 },
        { header: "Filed (UTC)", key: "submitted_at", width: 19 },
        { header: "Filed by", key: "filed_by", width: 22 },
        { header: "Category", key: "category", width: 16 },
        { header: "Payee", key: "payee", width: 28 },
        { header: "Supplier record", key: "supplier_record", width: 24 },
        { header: "PO no.", key: "po_number", width: 14 },
        { header: "Invoice no.", key: "invoice_ref", width: 16 },
        { header: "Invoice date", key: "invoice_date", width: 12 },
        { header: "Invoice amount", key: "invoice_amount", width: 15, money: true },
        { header: "For", key: "purpose", width: 34 },
        { header: "Cost center", key: "cost_center", width: 16 },
        { header: "Amount", key: "amount", width: 15, money: true },
        { header: "Tax code (ATC)", key: "ewt_atc", width: 10 },
        { header: "Tax withheld", key: "ewt_amount", width: 13, money: true },
        { header: "Net paid out", key: "net_amount", width: 15, money: true },
        { header: "Supplier bill", key: "bill_no", width: 16 },
        { header: "Status", key: "status", width: 18 },
        { header: "Manager approved by", key: "mgr_by", width: 22 },
        { header: "Manager approved at (UTC)", key: "mgr_at", width: 19 },
        { header: "Finance approved by", key: "fin_by", width: 22 },
        { header: "Finance approved at (UTC)", key: "fin_at", width: 19 },
        { header: "Admin approved by", key: "adm_by", width: 22 },
        { header: "Admin approved at (UTC)", key: "adm_at", width: 19 },
        { header: "Returned / cancelled note", key: "note", width: 30 },
        { header: "Paid at (UTC)", key: "paid_at", width: 19 },
        { header: "Vouchers", key: "vouchers", width: 24 },
      ],
      requests.map((r) => {
        const sig = (k) => {
          const st = stepOf(r.id, k);
          if (!st) return [null, null];
          if (st.status === "approved") return [st.signer || "—", st.decided_at];
          if (st.status === "rejected") return [`Returned by ${st.signer || "—"}`, st.decided_at];
          return [st.status === "pending" ? "waiting" : "—", null];
        };
        const [mgr_by, mgr_at] = sig("manager");
        const [fin_by, fin_at] = sig("finance");
        const [adm_by, adm_at] = sig("admin");
        return {
          ...r,
          category: P.CATEGORY_LABEL[r.category] || r.category,
          amount: num(r.amount),
          invoice_amount: num(r.invoice_amount),
          ewt_amount: Number(r.ewt_amount) ? num(r.ewt_amount) : null,
          net_amount: num(Number(r.amount) - Number(r.ewt_amount || 0)),
          bill_no: r.bill_no || null,
          status: STATUS[r.status] || r.status,
          mgr_by, mgr_at, fin_by, fin_at, adm_by, adm_at,
          note: r.cancel_reason || r.decision_note || null,
          vouchers: (vouchersOf.get(r.id) || []).join(", ") || null,
        };
      })
    );

    addSheet(
      "Vouchers",
      [
        { header: "Voucher", key: "voucher_no", width: 15 },
        { header: "Payment date", key: "pay_date", width: 12 },
        { header: "Issued (UTC)", key: "issued_at", width: 19 },
        { header: "Issued by", key: "issued_by_name", width: 22 },
        { header: "RFP", key: "reference", width: 15 },
        { header: "Payee", key: "payee", width: 28 },
        { header: "PO no.", key: "po_number", width: 14 },
        { header: "Invoice no.", key: "invoice_ref", width: 16 },
        { header: "Method", key: "method", width: 14 },
        { header: "Bank", key: "bank_name", width: 14 },
        { header: "Account no.", key: "account_number", width: 16 },
        { header: "Check no.", key: "check_no", width: 12 },
        { header: "Check date", key: "check_date", width: 12 },
        { header: "Post-dated", key: "post_dated", width: 11 },
        { header: "Booklet", key: "booklet_ref", width: 14 },
        { header: "Transfer ref.", key: "ref", width: 16 },
        { header: "Amount", key: "amount", width: 15, money: true },
        { header: "Status", key: "status", width: 18 },
        { header: "Released to", key: "released_to", width: 22 },
        { header: "Released on", key: "released_on", width: 12 },
        { header: "Cleared on", key: "cleared_on", width: 12 },
        { header: "Void reason", key: "void_reason", width: 26 },
        { header: "Proof files", key: "proof_count", width: 11 },
      ],
      vouchers.map((d) => ({
        ...d,
        method: P.METHOD_LABEL[d.method],
        post_dated: d.method === "check" && d.check_date && d.check_date > issuedLocal(d) ? "Yes" : null,
        ref: d.reference,
        amount: num(d.amount),
        status: DSTATUS[d.status] || d.status,
      }))
    );

    addSheet(
      "Voucher Gaps",
      [
        { header: "Voucher", key: "voucher_no", width: 15 },
        { header: "Year", key: "year", width: 8 },
        { header: "Note", key: "note", width: 70 },
      ],
      gaps.length ? gaps : [{ voucher_no: "None", note: "Every voucher number is accounted for." }]
    );

    const PDC = { matured: "Dated, not cleared", due_today: "Due today", due_soon: "Due soon", later: "Post-dated" };
    addSheet(
      "Post-Dated Checks",
      [
        { header: "Check date", key: "check_date", width: 12 },
        { header: "Days", key: "days", width: 8 },
        { header: "State", key: "state", width: 18 },
        { header: "Check no.", key: "check_no", width: 12 },
        { header: "Bank", key: "bank_name", width: 14 },
        { header: "Account no.", key: "account_number", width: 16 },
        { header: "Booklet", key: "booklet_ref", width: 14 },
        { header: "Payee", key: "payee", width: 28 },
        { header: "Voucher", key: "voucher_no", width: 15 },
        { header: "RFP", key: "request_reference", width: 15 },
        { header: "Issued on", key: "issued_on", width: 12 },
        { header: "Released", key: "released", width: 24 },
        { header: "Amount", key: "amount", width: 15, money: true },
      ],
      pdc.rows.map((d) => ({ ...d, state: PDC[d.state], amount: num(d.amount), released: d.status === "issued" ? "not yet" : `${d.released_to || "—"}, ${d.released_on || ""}` }))
    );

    addSheet(
      "Check Booklets",
      [
        { header: "Booklet", key: "booklet_ref", width: 14 },
        { header: "Bank", key: "bank_name", width: 14 },
        { header: "Account no.", key: "account_number", width: 16 },
        { header: "First no.", key: "first_no", width: 11 },
        { header: "Last no.", key: "last_no", width: 11 },
        { header: "Received on", key: "received_on", width: 12 },
        { header: "Received from", key: "received_from", width: 20 },
        { header: "Now with", key: "holder", width: 24 },
        { header: "Checks", key: "total", width: 8 },
        { header: "Used", key: "used", width: 8 },
        { header: "Unused", key: "available", width: 8 },
        { header: "Issued", key: "issued", width: 8 },
        { header: "Released", key: "released", width: 9 },
        { header: "Cleared", key: "cleared", width: 8 },
        { header: "Voided", key: "voided", width: 8 },
        { header: "Spoiled", key: "spoiled", width: 8 },
        { header: "Next unused", key: "next_available", width: 12 },
        { header: "Status", key: "status", width: 10 },
      ],
      booklets.map((b) => ({ ...b, ...b.counts, status: b.status }))
    );

    addSheet(
      "Booklet Custody",
      [
        { header: "Booklet", key: "booklet_ref", width: 14 },
        { header: "Date", key: "moved_on", width: 12 },
        { header: "From", key: "from_holder", width: 24 },
        { header: "To", key: "to_holder", width: 24 },
        { header: "Note", key: "note", width: 30 },
        { header: "Recorded by", key: "recorded_by_name", width: 22 },
        { header: "Recorded at (UTC)", key: "recorded_at", width: 19 },
      ],
      moves
    );

    addSheet(
      "Suppliers",
      [
        { header: "Supplier", key: "name", width: 30 },
        { header: "TIN", key: "tin", width: 18 },
        { header: "Address", key: "address", width: 30 },
        { header: "Contact", key: "contact_person", width: 20 },
        { header: "Phone", key: "phone", width: 14 },
        { header: "E-mail", key: "email", width: 22 },
        { header: "Bank", key: "bank_name", width: 14 },
        { header: "Account no.", key: "bank_account_no", width: 16 },
        { header: "Paid in period", key: "paid_period", width: 15, money: true },
        { header: "Paid, all time", key: "paid_total", width: 15, money: true },
        { header: "Open requests", key: "open_total", width: 15, money: true },
        { header: "Last paid (UTC)", key: "last_paid_at", width: 19 },
        { header: "Status", key: "status", width: 10 },
      ],
      suppliers.map((x) => ({ ...x, paid_period: num(x.paid_period), paid_total: num(x.paid_total), open_total: num(x.open_total) }))
    );

    addSheet(
      "PO Payments",
      [
        { header: "PO no.", key: "po_number", width: 14 },
        { header: "Supplier", key: "vendor_name", width: 28 },
        { header: "PO status", key: "status", width: 12 },
        { header: "PO amount", key: "amount", width: 15, money: true },
        { header: "Requested", key: "requested", width: 15, money: true },
        { header: "Paid", key: "paid", width: 15, money: true },
        { header: "Left on PO", key: "left", width: 15, money: true },
        { header: "Requests", key: "requests", width: 40 },
      ],
      poRows.map((x) => ({ ...x, amount: num(x.amount), requested: num(x.requested), paid: num(x.paid), left: num(Number(x.amount) - Number(x.requested)) }))
    );

    // Balances as they stand today (not as of the period's end), the same
    // figures as Payments → Settings → Bank accounts.
    const balances = await P.bankBalances();
    addSheet(
      "Bank Balances",
      [
        { header: "Bank", key: "bank_name", width: 16 },
        { header: "Account name", key: "account_name", width: 28 },
        { header: "Account no.", key: "account_number", width: 18 },
        { header: "Status", key: "state", width: 10 },
        { header: "Balance forwarded", key: "balance_forwarded", width: 17, money: true },
        { header: "As of", key: "balance_as_of", width: 12 },
        { header: "Money in", key: "money_in", width: 15, money: true },
        { header: "Paid out (checks, transfers)", key: "paid_out", width: 17, money: true },
        { header: "Other money out", key: "money_out", width: 15, money: true },
        { header: "Balance today", key: "balance", width: 16, money: true },
        { header: "Checks not yet cleared", key: "uncleared", width: 17, money: true },
        { header: "Low-balance alert", key: "low_balance_alert", width: 16, money: true },
        { header: "Below alert", key: "low_text", width: 11 },
      ],
      balances.map((b) => ({
        ...b,
        state: b.active ? "Active" : "Closed",
        balance_as_of: b.tracked ? b.balance_as_of : "not tracked",
        money_in: b.tracked ? b.money_in : null,
        paid_out: b.tracked ? b.paid_out : null,
        money_out: b.tracked ? b.money_out : null,
        uncleared: b.tracked ? b.uncleared : null,
        low_text: !b.tracked ? "" : b.balance < 0 ? "Overdrawn" : b.low ? "Yes" : "No",
      }))
    );

    // Statements reconciled in the period (by statement date).
    const recs = await db
      .prepare(
        `SELECT b.bank_name, b.account_name, b.account_number, r.statement_date, r.statement_balance, r.deposits_in_transit, r.outstanding_out,
                r.book_balance, r.opening_balance, r.cleared_in, r.cleared_out, r.completed_at, r.statement_name IS NOT NULL AS has_statement,
                ${P.NAME_SQL("e", "u")} AS completed_by_name
           FROM bank_reconciliations r JOIN bank_accounts b ON b.id = r.bank_account_id
           LEFT JOIN users u ON u.id = r.completed_by LEFT JOIN employees e ON e.id = u.employee_id
          WHERE r.status = 'completed' AND r.statement_date BETWEEN ? AND ?
          ORDER BY b.bank_name, b.account_name, r.statement_date`
      )
      .all(start, end);
    addSheet(
      "Bank Reconciliations",
      [
        { header: "Bank", key: "bank_name", width: 16 },
        { header: "Account name", key: "account_name", width: 28 },
        { header: "Account no.", key: "account_number", width: 18 },
        { header: "Statement date", key: "statement_date", width: 14 },
        { header: "Statement balance", key: "statement_balance", width: 17, money: true },
        { header: "Deposits in transit", key: "deposits_in_transit", width: 17, money: true },
        { header: "Outstanding checks / transfers", key: "outstanding_out", width: 19, money: true },
        { header: "Adjusted bank balance", key: "adjusted", width: 18, money: true },
        { header: "Book balance", key: "book_balance", width: 16, money: true },
        { header: "Difference", key: "difference", width: 12, money: true },
        { header: "Statement attached", key: "attached", width: 11 },
        { header: "Reconciled by", key: "completed_by_name", width: 22 },
        { header: "Reconciled at (UTC)", key: "completed_at", width: 19 },
      ],
      recs.map((r) => {
        const adjusted = num(Number(r.statement_balance) + Number(r.deposits_in_transit) - Number(r.outstanding_out));
        return {
          ...r,
          statement_balance: num(r.statement_balance), deposits_in_transit: num(r.deposits_in_transit), outstanding_out: num(r.outstanding_out),
          book_balance: num(r.book_balance), adjusted, difference: num(adjusted - Number(r.book_balance)), attached: r.has_statement ? "Yes" : "No",
        };
      })
    );

    const BILL_STATE = { open: "Open", overdue: "Overdue", requested: "Payment requested", part_paid: "Part paid", paid: "Paid", cancelled: "Cancelled" };
    addSheet(
      "Supplier Bills",
      [
        { header: "Supplier", key: "supplier_name", width: 28 },
        { header: "Supplier TIN", key: "supplier_tin", width: 16 },
        { header: "Bill no.", key: "bill_no", width: 16 },
        { header: "Bill date", key: "bill_date", width: 12 },
        { header: "Due date", key: "due_date", width: 12 },
        { header: "Amount", key: "amount", width: 15, money: true },
        { header: "Requested (not yet paid)", key: "requested", width: 16, money: true },
        { header: "Paid", key: "paid", width: 15, money: true },
        { header: "Balance owed", key: "balance", width: 15, money: true },
        { header: "Days overdue", key: "days_overdue", width: 10 },
        { header: "Status", key: "state", width: 16 },
        { header: "PO no.", key: "po_number", width: 14 },
        { header: "Cost center", key: "cost_center", width: 16 },
        { header: "For", key: "description", width: 30 },
        { header: "Recorded by", key: "created_by_name", width: 22 },
        { header: "Cancel reason", key: "cancel_reason", width: 24 },
      ],
      apBills.map((b) => ({ ...b, state: BILL_STATE[b.state] || b.state, days_overdue: b.days_overdue || null }))
    );
    addSheet(
      `AP Aging ${apAging.as_of}`,
      [
        { header: "Supplier", key: "name", width: 30 },
        { header: "Bills", key: "bills", width: 8 },
        ...apAging.buckets.map((x) => ({ header: x.label, key: x.key, width: 16, money: true })),
        { header: "Total owed", key: "total", width: 16, money: true },
      ],
      [...apAging.suppliers, { name: "Total", bills: apAging.totals.bills, ...Object.fromEntries(apAging.buckets.map((x) => [x.key, apAging.totals[x.key]])), total: apAging.totals.total }]
    );
    addSheet(
      "Withholding Tax",
      [
        { header: "Paid on", key: "paid_on", width: 12 },
        { header: "Voucher", key: "voucher_no", width: 15 },
        { header: "RFP", key: "reference", width: 15 },
        { header: "Payee", key: "payee_name", width: 28 },
        { header: "Payee TIN", key: "tin", width: 16 },
        { header: "Payee address", key: "address", width: 30 },
        { header: "ATC", key: "ewt_atc", width: 9 },
        { header: "Nature of payment", key: "atc_description", width: 34 },
        { header: "Rate %", key: "ewt_rate", width: 8 },
        { header: "Gross amount", key: "amount", width: 15, money: true },
        { header: "Amount subject to tax", key: "ewt_base", width: 16, money: true },
        { header: "Tax withheld", key: "ewt_amount", width: 14, money: true },
      ],
      ewtLines
    );

    await logRequestEvent(req, "export_excel", { entityType: "report", details: { report: "payments", period_type, period_year, period_index } });
    const filename = `marca-group-payments-report-${period_year}-${period_type}-${period_index}.xlsx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    await workbook.xlsx.write(res);
    res.end();
  })
);

// Inventory sits with procurement/operations rather than finance, so it uses
// the same admin/HR-or-finance gate as payroll and expenses.
//
// Two sheets, because the two halves answer different questions and only one
// of them is period-bound: "Stock On Hand" is a snapshot of every item as it
// stands right now (a stock level has no meaning "for last March"), while
// "Stock Movements" covers what actually moved during the chosen period.
router.get(
  "/customers-export",
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!(await isAdminHrOrFinance(req))) {
      return res.status(403).json({ error: "Insufficient permissions" });
    }

    // Everything held about a customer, so the file stands on its own as a
    // record rather than a summary that has to be read next to the app.
    const customers = await db
      .prepare(
        `SELECT c.*,
                (SELECT COUNT(*) FROM invoices i WHERE i.customer_id = c.id AND i.status <> 'cancelled')::int AS invoice_count,
                -- Same definitions as the dashboard and the Customers page:
                -- billed leaves out unsent drafts; collected is cash actually
                -- recorded, with 2307 tax kept apart; outstanding is billed
                -- less everything that settled it. "Paid" used to be the full
                -- face value of each statement marked paid.
                (SELECT COALESCE(SUM(i.amount), 0) FROM invoices i
                  WHERE i.customer_id = c.id AND i.status NOT IN ('draft', 'cancelled')) AS total_billed,
                (SELECT COALESCE(SUM(GREATEST(i.amount - COALESCE(s.settled, 0), 0)), 0)
                   FROM invoices i LEFT JOIN (${SUMMARY_SQL}) s ON s.invoice_id = i.id
                  WHERE i.customer_id = c.id AND i.status NOT IN ('draft', 'cancelled')) AS outstanding,
                (SELECT COALESCE(SUM(s.paid_cash), 0)
                   FROM invoices i JOIN (${SUMMARY_SQL}) s ON s.invoice_id = i.id
                  WHERE i.customer_id = c.id AND i.status <> 'cancelled') AS total_paid,
                (SELECT COALESCE(SUM(s.withheld), 0)
                   FROM invoices i JOIN (${SUMMARY_SQL}) s ON s.invoice_id = i.id
                  WHERE i.customer_id = c.id AND i.status <> 'cancelled') AS total_withheld,
                (SELECT MAX(i.issue_date) FROM invoices i WHERE i.customer_id = c.id) AS last_billed,
                (SELECT COUNT(*) FROM orders o WHERE o.customer_id = c.id)::int AS order_count,
                (SELECT COUNT(*) FROM projects p WHERE p.customer_id = c.id)::int AS project_count,
                (SELECT COUNT(*) FROM work_orders w WHERE w.customer_id = c.id)::int AS work_order_count,
                (SELECT COUNT(*) FROM deals d WHERE d.customer_id = c.id)::int AS deal_count,
                (e.first_name || ' ' || e.last_name) AS created_by_name
         FROM customers c
         LEFT JOIN employees e ON e.id = c.created_by
         ORDER BY c.name`
      )
      .all();

    const statements = await db
      .prepare(
        `SELECT c.name AS customer_name, i.invoice_number, i.issue_date, i.due_date, i.currency,
                i.amount, i.vat_rate, i.status, i.paid_date, i.sent_to, i.sent_at,
                o.order_number, pr.code AS project_code,
                COALESCE(s.paid_cash, 0) AS cash_received, COALESCE(s.withheld, 0) AS withheld,
                COALESCE(s.adjusted, 0) AS adjusted, COALESCE(s.settled, 0) AS settled,
                s.last_received_on
         FROM invoices i
         JOIN customers c ON c.id = i.customer_id
         LEFT JOIN orders o ON o.id = i.order_id
         LEFT JOIN projects pr ON pr.id = i.project_id
         LEFT JOIN (${SUMMARY_SQL}) s ON s.invoice_id = i.id
         ORDER BY c.name, i.issue_date DESC, i.id DESC`
      )
      .all();

    const schedules = await db
      .prepare(
        `SELECT c.name AS customer_name, s.description, s.cadence, s.next_run_date, s.end_date,
                s.active, s.last_run_at, last.invoice_number AS last_statement
         FROM billing_schedules s
         JOIN customers c ON c.id = s.customer_id
         LEFT JOIN invoices last ON last.id = s.last_invoice_id
         ORDER BY c.name`
      )
      .all();

    const workbook = new ExcelJS.Workbook();
    workbook.creator = await companyName();
    workbook.created = new Date();

    const sheet = workbook.addWorksheet("Customers");
    sheet.columns = [
      { header: "Customer", key: "name", width: 38 },
      { header: "Status", key: "status", width: 10 },
      { header: "Contact Person", key: "contact_person", width: 22 },
      { header: "Email", key: "email", width: 30 },
      { header: "Copy To", key: "cc", width: 34 },
      { header: "Phone", key: "phone", width: 18 },
      { header: "TIN", key: "tin", width: 18 },
      { header: "Billing Address", key: "billing_address", width: 40 },
      { header: "Payment Terms (days)", key: "payment_terms_days", width: 20 },
      { header: "Statements", key: "invoice_count", width: 12 },
      { header: "Total Billed", key: "total_billed", width: 16 },
      { header: "Collected (cash)", key: "total_paid", width: 16 },
      { header: "2307 Withheld", key: "total_withheld", width: 15 },
      { header: "Outstanding", key: "outstanding", width: 16 },
      { header: "Last Billed", key: "last_billed", width: 14 },
      { header: "Orders", key: "order_count", width: 10 },
      { header: "Projects", key: "project_count", width: 10 },
      { header: "Work Orders", key: "work_order_count", width: 13 },
      { header: "Opportunities", key: "deal_count", width: 14 },
      { header: "Notes", key: "notes", width: 40 },
      { header: "Added By", key: "created_by_name", width: 22 },
      { header: "Added On", key: "created_at", width: 20 },
    ];
    sheet.addRows(
      customers.map((c) => ({
        ...c,
        cc: (c.cc_emails || []).join(", ") || "—",
        email: c.email || "—",
        contact_person: c.contact_person || "—",
        phone: c.phone || "—",
        tin: c.tin || "—",
        billing_address: c.billing_address || "—",
        last_billed: c.last_billed || "—",
        notes: c.notes || "—",
        created_by_name: c.created_by_name || "—",
      }))
    );
    sheet.getRow(1).font = { bold: true };

    // A customer with no email cannot be sent anything, which is the one gap
    // in this file worth spotting at a glance rather than by reading down.
    sheet.eachRow((row, n) => {
      if (n === 1) return;
      if (row.getCell("email").value === "—") {
        row.getCell("email").font = { bold: true, color: { argb: "FF9C4221" } };
      }
    });

    const stSheet = workbook.addWorksheet("Statements");
    stSheet.columns = [
      { header: "Customer", key: "customer_name", width: 38 },
      { header: "Statement #", key: "invoice_number", width: 26 },
      { header: "Issued", key: "issue_date", width: 13 },
      { header: "Due", key: "due_date", width: 13 },
      { header: "Currency", key: "currency", width: 10 },
      { header: "Amount", key: "amount", width: 16 },
      { header: "VAT %", key: "vat_rate", width: 9 },
      { header: "VATable Sales", key: "vatable", width: 16 },
      { header: "VAT", key: "vat", width: 14 },
      { header: "Status", key: "status", width: 12 },
      // What actually settled it, next to what it asked for. Before, a report
      // reader could see that a statement was "paid" but not how much arrived,
      // or that part of it was a 2307.
      { header: "Cash Received", key: "cash_received", width: 15 },
      { header: "2307 Withheld", key: "withheld", width: 14 },
      { header: "Adjusted", key: "adjusted", width: 12 },
      { header: "Balance", key: "balance", width: 15 },
      { header: "Last Payment", key: "last_received_on", width: 13 },
      { header: "Paid On", key: "paid_date", width: 13 },
      { header: "Sent To", key: "sent_to", width: 34 },
      { header: "Sent On", key: "sent_at", width: 20 },
      { header: "Order", key: "order_number", width: 18 },
      { header: "Project", key: "project_code", width: 16 },
    ];
    stSheet.addRows(
      statements.map((i) => {
        // Backed out of the total the same way the statement itself does, so
        // the spreadsheet and the document a customer holds always agree.
        const gross = Math.round((Number(i.amount) || 0) * 100) / 100;
        const rate = Number(i.vat_rate) || 0;
        const vatable = rate > 0 ? Math.round((gross / (1 + rate / 100)) * 100) / 100 : gross;
        // A draft or cancelled statement is owed by nobody, so its balance is
        // shown as a dash rather than as its full amount.
        const owed = !["draft", "cancelled"].includes(i.status);
        return {
          ...i,
          vatable,
          vat: Math.round((gross - vatable) * 100) / 100,
          cash_received: Number(i.cash_received) || 0,
          withheld: Number(i.withheld) || 0,
          adjusted: Number(i.adjusted) || 0,
          balance: owed ? Math.round((gross - (Number(i.settled) || 0)) * 100) / 100 : "—",
          last_received_on: i.last_received_on || "—",
          due_date: i.due_date || "—",
          paid_date: i.paid_date || "—",
          sent_to: i.sent_to || "—",
          sent_at: i.sent_at || "—",
          order_number: i.order_number || "—",
          project_code: i.project_code || "—",
        };
      })
    );
    stSheet.getRow(1).font = { bold: true };

    const schSheet = workbook.addWorksheet("Recurring Billing");
    schSheet.columns = [
      { header: "Customer", key: "customer_name", width: 38 },
      { header: "Description", key: "description", width: 36 },
      { header: "Cadence", key: "cadence", width: 14 },
      { header: "Next Run", key: "next_run_date", width: 14 },
      { header: "Ends", key: "end_date", width: 14 },
      { header: "Active", key: "active", width: 10 },
      { header: "Last Run", key: "last_run_at", width: 20 },
      { header: "Last Statement", key: "last_statement", width: 26 },
    ];
    schSheet.addRows(
      schedules.map((s) => ({
        ...s,
        end_date: s.end_date || "—",
        active: s.active ? "yes" : "no",
        last_run_at: s.last_run_at || "—",
        last_statement: s.last_statement || "—",
      }))
    );
    schSheet.getRow(1).font = { bold: true };
    if (schedules.length === 0) schSheet.addRow({ customer_name: "No recurring billing set up." });

    await logRequestEvent(req, "export_excel", {
      entityType: "report",
      details: { report: "customers", customers: customers.length, statements: statements.length },
    });

    const filename = `marca-group-customers-${new Date().toISOString().slice(0, 10)}.xlsx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    await workbook.xlsx.write(res);
    res.end();
  })
);

router.get(
  "/inventory-export",
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!(await isAdminHrOrFinance(req))) {
      return res.status(403).json({ error: "Insufficient permissions" });
    }

    const { period_type, period_year, period_index } = parsePeriod(req.query);
    const { start, end } = periodDateRange(period_type, period_year, period_index);

    const items = await db
      .prepare(
        `SELECT i.sku, i.name, i.category, i.unit, i.quantity_on_hand, i.reorder_level,
                i.unit_cost, i.unit_price, i.notes, l.name AS location_name
         FROM inventory_items i LEFT JOIN locations l ON l.id = i.location_id
         ORDER BY i.name`
      )
      .all();

    const movements = await db
      .prepare(
        `SELECT t.created_at, i.sku, i.name AS item_name, i.unit, t.type, t.quantity,
                t.reason, t.reference, (e.first_name || ' ' || e.last_name) AS created_by_name
         FROM inventory_transactions t
         JOIN inventory_items i ON i.id = t.item_id
         LEFT JOIN employees e ON e.id = t.created_by
         WHERE t.created_at BETWEEN ? AND ?
         ORDER BY t.created_at DESC`
      )
      .all(`${start} 00:00:00`, `${end} 23:59:59`);

    const workbook = new ExcelJS.Workbook();
    workbook.creator = await companyName();
    workbook.created = new Date();

    const stockSheet = workbook.addWorksheet("Stock On Hand");
    stockSheet.columns = [
      { header: "SKU", key: "sku", width: 22 },
      { header: "Item", key: "name", width: 34 },
      { header: "Category", key: "category", width: 18 },
      { header: "Unit", key: "unit", width: 10 },
      { header: "On Hand", key: "quantity_on_hand", width: 12 },
      { header: "Reorder Level", key: "reorder_level", width: 14 },
      { header: "Status", key: "status", width: 12 },
      { header: "Unit Cost", key: "unit_cost", width: 12 },
      { header: "Stock Value", key: "stock_value", width: 14 },
      { header: "Unit Price", key: "unit_price", width: 12 },
      { header: "Location", key: "location_name", width: 18 },
      { header: "Notes", key: "notes", width: 30 },
    ];
    stockSheet.addRows(
      items.map((i) => ({
        ...i,
        // Mirrors the same reorder-level rule the Inventory page shows on
        // screen, so the spreadsheet and the app never disagree about what
        // counts as low.
        status:
          i.reorder_level > 0 && i.quantity_on_hand <= i.reorder_level
            ? "REORDER"
            : i.quantity_on_hand === 0
              ? "OUT OF STOCK"
              : "OK",
        stock_value: Number(((i.quantity_on_hand || 0) * (i.unit_cost || 0)).toFixed(2)),
        location_name: i.location_name || "—",
        category: i.category || "—",
        notes: i.notes || "",
      }))
    );
    stockSheet.getRow(1).font = { bold: true };

    const totalValue = items.reduce((s, i) => s + (i.quantity_on_hand || 0) * (i.unit_cost || 0), 0);
    const totalRow = stockSheet.addRow({
      name: `TOTAL — ${items.length} items`,
      stock_value: Number(totalValue.toFixed(2)),
    });
    totalRow.font = { bold: true };

    const moveSheet = workbook.addWorksheet("Stock Movements");
    moveSheet.columns = [
      { header: "Date", key: "created_at", width: 20 },
      { header: "SKU", key: "sku", width: 22 },
      { header: "Item", key: "item_name", width: 34 },
      { header: "Type", key: "type", width: 12 },
      { header: "Quantity", key: "quantity", width: 12 },
      { header: "Unit", key: "unit", width: 10 },
      { header: "Reason", key: "reason", width: 26 },
      { header: "Reference", key: "reference", width: 18 },
      { header: "Recorded By", key: "created_by_name", width: 22 },
    ];
    moveSheet.addRows(
      movements.map((m) => ({
        ...m,
        reason: m.reason || "—",
        reference: m.reference || "—",
        created_by_name: m.created_by_name || "—",
      }))
    );
    moveSheet.getRow(1).font = { bold: true };

    await logRequestEvent(req, "export_excel", {
      entityType: "report",
      details: { report: "inventory", period_type, period_year, period_index },
    });

    const filename = `marca-group-inventory-report-${period_year}-${period_type}-${period_index}.xlsx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    await workbook.xlsx.write(res);
    res.end();
  })
);

router.get(
  "/assets-export",
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!(await isAdminHrOrFinance(req))) {
      return res.status(403).json({ error: "Insufficient permissions" });
    }

    const { period_type, period_year, period_index } = parsePeriod(req.query);
    const { start, end } = periodDateRange(period_type, period_year, period_index);

    const SELECT = `SELECT a.*, (e.first_name || ' ' || e.last_name) AS employee_name,
                           e.status AS employee_status, d.name AS department_name
                    FROM employee_assets a
                    JOIN employees e ON e.id = a.employee_id
                    LEFT JOIN departments d ON d.id = e.department_id`;

    // Everything still out, as of today — the question an asset register is
    // actually asked. Deliberately not period-filtered, the same way the
    // inventory report's stock-on-hand sheet is a snapshot.
    const onIssue = await db
      .prepare(`${SELECT} WHERE a.status = 'active' ORDER BY e.last_name, e.first_name, a.asset_type`)
      .all();

    // Anything that changed hands during the period, issued or given back.
    const movements = await db
      .prepare(
        `${SELECT} WHERE (a.date_issued BETWEEN ? AND ?) OR (a.date_returned BETWEEN ? AND ?)
         ORDER BY COALESCE(a.date_returned, a.date_issued) DESC`
      )
      .all(start, end, start, end);

    const workbook = new ExcelJS.Workbook();
    workbook.creator = await companyName();
    workbook.created = new Date();

    const COLUMNS = [
      { header: "Employee", key: "employee_name", width: 26 },
      { header: "Department", key: "department_name", width: 18 },
      { header: "Asset", key: "asset_type", width: 18 },
      { header: "Brand", key: "brand", width: 16 },
      { header: "Model", key: "model", width: 24 },
      { header: "Serial Number", key: "serial_number", width: 24 },
      { header: "Asset Tag", key: "asset_tag", width: 14 },
      { header: "Date Issued", key: "date_issued", width: 14 },
      { header: "Date Returned", key: "date_returned", width: 14 },
      { header: "Status", key: "status", width: 12 },
      { header: "Condition", key: "condition_note", width: 22 },
      { header: "Market Value", key: "market_value", width: 14 },
      { header: "Notes", key: "notes", width: 30 },
    ];
    const shape = (rows) =>
      rows.map((a) => ({
        ...a,
        department_name: a.department_name || "—",
        brand: a.brand || "—",
        model: a.model || "—",
        serial_number: a.serial_number || "—",
        asset_tag: a.asset_tag || "—",
        date_returned: a.date_returned || "—",
        condition_note: a.condition_note || "—",
        market_value: a.market_value == null ? "—" : Number(a.market_value),
        notes: a.notes || "",
      }));

    const issuedSheet = workbook.addWorksheet("Assets On Issue");
    issuedSheet.columns = COLUMNS;
    issuedSheet.addRows(shape(onIssue));
    issuedSheet.getRow(1).font = { bold: true };
    const issuedTotal = issuedSheet.addRow({
      employee_name: `TOTAL — ${onIssue.length} assets still issued`,
      market_value: Number(onIssue.reduce((sum, a) => sum + (a.market_value || 0), 0).toFixed(2)),
    });
    issuedTotal.font = { bold: true };

    const movementSheet = workbook.addWorksheet("Issued & Returned");
    movementSheet.columns = COLUMNS;
    movementSheet.addRows(shape(movements));
    movementSheet.getRow(1).font = { bold: true };

    // One line per employee, for the handover check when somebody leaves.
    const byEmployee = new Map();
    for (const a of onIssue) {
      const key = a.employee_name;
      if (!byEmployee.has(key)) {
        byEmployee.set(key, { employee_name: key, department_name: a.department_name || "—", count: 0, value: 0, assets: [] });
      }
      const row = byEmployee.get(key);
      row.count += 1;
      row.value = Number((row.value + (a.market_value || 0)).toFixed(2));
      row.assets.push([a.asset_type, a.brand, a.model].filter(Boolean).join(" "));
    }
    const summarySheet = workbook.addWorksheet("Holdings By Employee");
    summarySheet.columns = [
      { header: "Employee", key: "employee_name", width: 26 },
      { header: "Department", key: "department_name", width: 18 },
      { header: "Assets Held", key: "count", width: 12 },
      { header: "Total Value", key: "value", width: 14 },
      { header: "Items", key: "items", width: 70 },
    ];
    summarySheet.addRows(
      [...byEmployee.values()].map((r) => ({ ...r, items: r.assets.join("; ") }))
    );
    summarySheet.getRow(1).font = { bold: true };

    // Requests raised in the period, so the sheet shows what was asked for
    // alongside what was actually handed out.
    const requests = await db
      .prepare(
        `SELECT r.*, (e.first_name || ' ' || e.last_name) AS employee_name, d.name AS department_name,
                (rv.first_name || ' ' || rv.last_name) AS reviewed_by_name,
                a.serial_number AS issued_serial
         FROM asset_requests r
         JOIN employees e ON e.id = r.employee_id
         LEFT JOIN departments d ON d.id = e.department_id
         LEFT JOIN employees rv ON rv.id = r.reviewed_by
         LEFT JOIN employee_assets a ON a.id = r.asset_id
         WHERE substr(r.created_at, 1, 10) BETWEEN ? AND ?
         ORDER BY r.created_at DESC`
      )
      .all(start, end);

    const requestSheet = workbook.addWorksheet("Asset Requests");
    requestSheet.columns = [
      { header: "Requested", key: "created_at", width: 20 },
      { header: "Employee", key: "employee_name", width: 26 },
      { header: "Department", key: "department_name", width: 18 },
      { header: "Asset Requested", key: "asset_type", width: 22 },
      { header: "Qty", key: "quantity", width: 8 },
      { header: "Reason", key: "reason", width: 34 },
      { header: "Needed By", key: "needed_by", width: 14 },
      { header: "Status", key: "status", width: 12 },
      { header: "Decided By", key: "reviewed_by_name", width: 22 },
      { header: "Decided On", key: "reviewed_at", width: 20 },
      { header: "Note", key: "review_note", width: 30 },
      { header: "Issued Serial", key: "issued_serial", width: 24 },
    ];
    requestSheet.addRows(
      requests.map((r) => ({
        ...r,
        department_name: r.department_name || "—",
        reason: r.reason || "—",
        needed_by: r.needed_by || "—",
        reviewed_by_name: r.reviewed_by_name || "—",
        reviewed_at: r.reviewed_at || "—",
        review_note: r.review_note || "—",
        issued_serial: r.issued_serial || "—",
      }))
    );
    requestSheet.getRow(1).font = { bold: true };
    const pending = requests.filter((r) => r.status === "pending").length;
    const pendingRow = requestSheet.addRow({
      employee_name: `TOTAL — ${requests.length} requests, ${pending} still awaiting a decision`,
    });
    pendingRow.font = { bold: true };

    await logRequestEvent(req, "export_excel", {
      entityType: "report",
      details: { report: "assets", period_type, period_year, period_index },
    });

    const filename = `marca-group-company-assets-report-${period_year}-${period_type}-${period_index}.xlsx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    await workbook.xlsx.write(res);
    res.end();
  })
);

module.exports = router;
