import { useEffect, useState } from "react";
import { api } from "../api/client";
import { useAppSettings } from "../context/AppSettingsContext";
import { useAuth } from "../context/AuthContext";
import Funnel from "../components/Funnel";
import ExpenseTrendChart from "../components/ExpenseTrendChart";
import StatTile from "../components/StatTile";
import CardHead from "../components/CardHead";
import { MyAppraisalCard, fmtScore } from "../components/Appraisal";
import { JobDescriptionButton } from "../components/JobDescription";
import AwardBadges from "../components/AwardBadges";
import WaitingForMeTile, { WaitingForMeButton, useWaitingForMe, mergedInTiles } from "../components/WaitingForMeButton";

export default function Dashboard() {
  const { money } = useAppSettings();
  const { user, employee } = useAuth();
  const [stats, setStats] = useState(null);
  const [error, setError] = useState("");
  // The performance review rating, shared by the tile and the card below it.
  const [apr, setApr] = useState(undefined);
  // What waits for this person's approval (null while loading or if they approve nothing).
  const waiting = useWaitingForMe();
  // Admin, HR and Finance: a tile among the figures. Managers: a header button.
  const asTile = Boolean(waiting) && mergedInTiles(waiting, user.role);

  useEffect(() => {
    api
      .get("/dashboard/stats")
      .then(setStats)
      .catch((err) => setError(err.message));
    api.get("/appraisals/my-rating").then(setApr).catch(() => setApr(null));
  }, []);

  if (error) return <div className="error-banner">{error}</div>;
  if (!stats) return <div className="page-loading">Loading…</div>;

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Welcome{employee ? `, ${employee.first_name}` : ""}</h1>
          <p className="subtitle">Here's what's happening today.</p>
          {user.employee_id && <AwardBadges employeeId={user.employee_id} />}
        </div>
        <div className="page-header-actions">
          {!asTile && <WaitingForMeButton data={waiting} />}
          {user.employee_id && <JobDescriptionButton mine />}
        </div>
      </div>

      {user.role === "employee" ? (
        <div className="stack">
        <div className={`grid ${asTile ? "grid-4" : "grid-3"} tiles`}>
          {asTile && <WaitingForMeTile data={waiting} />}
          <StatTile icon="calendar" tone="amber" value={stats.pendingLeave} label={asTile ? "My pending leave requests" : "Pending leave requests"} />
          <StatTile
            icon="clock"
            tone="teal"
            value={stats.todayAttendance ? stats.todayAttendance.status : "—"}
            label="Today's attendance"
          />
          <StatTile
            icon="star"
            tone="violet"
            value={apr?.latest ? `${fmtScore(apr.latest.final_score)}/5` : "—"}
            label={apr?.latest ? `Performance rating · ${apr.latest.rating_band}` : "Latest performance rating"}
          />
        </div>
        <MyAppraisalCard data={apr} />
        </div>
      ) : (
        <div className="stack">
          <MyAppraisalCard data={apr} />
          <div className="grid grid-4 tiles">
            <StatTile icon="users" tone="blue" value={stats.totalEmployees} label="Active employees" />
            <StatTile icon="building" tone="violet" value={stats.totalDepartments} label="Departments" />
            {waiting ? (
              <WaitingForMeTile data={waiting} />
            ) : (
              <StatTile icon="calendar" tone="amber" value={stats.pendingLeaveRequests} label="Pending leave requests" />
            )}
            <StatTile icon="userCheck" tone="green" value={stats.presentToday} label="Present today" />
          </div>

          <div className="card">
            <CardHead icon="users" tone="blue" title="Employees by department" />
            <div className="table-wrap"><table className="sticky-head">
              <thead>
                <tr>
                  <th>Department</th>
                  <th>Employees</th>
                </tr>
              </thead>
              <tbody>
                {stats.byDepartment.map((d) => (
                  <tr key={d.name}>
                    <td>{d.name}</td>
                    <td>{d.count}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          </div>

          <Funnel
            title="Expense report funnel"
            subtitle="How liquidation/expense reports move from creation to reimbursement"
            stages={stats.expenseFunnel?.stages}
            branchLabel="Rejected"
            branchCount={stats.expenseFunnel?.rejected}
            branchUnit="report"
            icon="funnel"
            tone="teal"
          />

          <ExpenseTrendChart />

          <div className="card">
            <CardHead
              icon="receipt"
              tone="amber"
              title="Expense Summary"
              subtitle="Every expense item claimed by each employee, live from Liquidation & Expense Reports"
            />
            {(!stats.expenseSummary || stats.expenseSummary.length === 0) && (
              <div className="empty-state">No expense items recorded yet.</div>
            )}
            {stats.expenseSummary && stats.expenseSummary.length > 0 && (
              <div className="table-wrap"><table className="sticky-head">
                <thead>
                  <tr>
                    <th>Employee</th>
                    <th>Monthly</th>
                    <th>Quarterly</th>
                    <th>Annually</th>
                    <th>Total</th>
                  </tr>
                </thead>
                <tbody>
                  {stats.expenseSummary.map((row) => (
                    <tr key={row.employee_id}>
                      <td>{row.employee_name}</td>
                      <td>{row.monthly_count} · {money(row.monthly_total)}</td>
                      <td>{row.quarterly_count} · {money(row.quarterly_total)}</td>
                      <td>{row.annual_count} · {money(row.annual_total)}</td>
                      <td>{row.total_count} · {money(row.total_total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
