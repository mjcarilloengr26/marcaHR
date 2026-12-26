import { useState } from "react";
import { downloadFile } from "../api/client";
import { useAuth } from "../context/AuthContext";
import CardHead from "../components/CardHead";

const MONTH_NAMES = ["", "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export default function Reports() {
  const { user, employee } = useAuth();
  const now = new Date();

  const [periodType, setPeriodType] = useState("monthly");
  const [periodIndex, setPeriodIndex] = useState(now.getMonth() + 1);
  const [year, setYear] = useState(now.getFullYear());
  const [exportingSalesFinance, setExportingSalesFinance] = useState(false);

  const [poPeriodType, setPoPeriodType] = useState("monthly");
  const [poPeriodIndex, setPoPeriodIndex] = useState(now.getMonth() + 1);
  const [poYear, setPoYear] = useState(now.getFullYear());
  const [exportingPurchaseOrders, setExportingPurchaseOrders] = useState(false);

  const [payrollMonth, setPayrollMonth] = useState(now.getMonth() + 1);
  const [payrollYear, setPayrollYear] = useState(now.getFullYear());
  const [payrollHalf, setPayrollHalf] = useState(""); // "" = both halves
  const [exportingPayroll, setExportingPayroll] = useState(false);
  const [exportingProjects, setExportingProjects] = useState(false);
  const [projectsIncludeClosed, setProjectsIncludeClosed] = useState(false);
  const [spendIncludeClosed, setSpendIncludeClosed] = useState(false);
  const [exportingSpend, setExportingSpend] = useState(false);
  const [exportingCustomers, setExportingCustomers] = useState(false);

  const [expPeriodType, setExpPeriodType] = useState("monthly");
  const [expPeriodIndex, setExpPeriodIndex] = useState(now.getMonth() + 1);
  const [expYear, setExpYear] = useState(now.getFullYear());
  const [exportingExpenses, setExportingExpenses] = useState(false);

  const [invPeriodType, setInvPeriodType] = useState("monthly");
  const [invPeriodIndex, setInvPeriodIndex] = useState(now.getMonth() + 1);
  const [invYear, setInvYear] = useState(now.getFullYear());
  const [exportingInventory, setExportingInventory] = useState(false);
  const [assetPeriodType, setAssetPeriodType] = useState("monthly");
  const [assetPeriodIndex, setAssetPeriodIndex] = useState(now.getMonth() + 1);
  const [assetYear, setAssetYear] = useState(now.getFullYear());
  const [exportingAssets, setExportingAssets] = useState(false);

  const [payPeriodType, setPayPeriodType] = useState("monthly");
  const [payPeriodIndex, setPayPeriodIndex] = useState(now.getMonth() + 1);
  const [payYear, setPayYear] = useState(now.getFullYear());
  const [exportingPayments, setExportingPayments] = useState(false);

  const [error, setError] = useState("");

  // Client-side checks just control what's shown here — the backend enforces
  // the equivalent rule independently on every request, so this page being
  // reachable at all doesn't grant access to the underlying data.
  // Department or position, the same test the server makes.
  const isFinance = [employee?.department_name, employee?.position].some((v) => (v || "").toLowerCase().includes("finance"));
  const canExportSalesFinance = user?.role === "admin" || isFinance;
  const canExportPurchaseOrders = user?.role === "admin" || isFinance;
  const canExportPayroll = ["admin", "hr"].includes(user?.role) || isFinance;
  const canExportExpenses = ["admin", "hr"].includes(user?.role) || isFinance;
  const canExportInventory = ["admin", "hr"].includes(user?.role) || isFinance;
  const canExportAssets = ["admin", "hr"].includes(user?.role) || isFinance;
  const canExportCustomers = ["admin", "hr"].includes(user?.role) || isFinance;
  const canExportPayments = ["admin", "hr"].includes(user?.role) || isFinance;
  const canSeePage =
    canExportSalesFinance || canExportPurchaseOrders || canExportPayroll || canExportExpenses || canExportInventory || canExportAssets || canExportCustomers || canExportPayments;

  const changePeriodType = (type) => {
    setPeriodType(type);
    if (type === "monthly") setPeriodIndex(now.getMonth() + 1);
    else if (type === "quarterly") setPeriodIndex(Math.floor(now.getMonth() / 3) + 1);
    else setPeriodIndex(0);
  };

  const changePoPeriodType = (type) => {
    setPoPeriodType(type);
    if (type === "monthly") setPoPeriodIndex(now.getMonth() + 1);
    else if (type === "quarterly") setPoPeriodIndex(Math.floor(now.getMonth() / 3) + 1);
    else setPoPeriodIndex(0);
  };

  const changeExpPeriodType = (type) => {
    setExpPeriodType(type);
    if (type === "monthly") setExpPeriodIndex(now.getMonth() + 1);
    else if (type === "quarterly") setExpPeriodIndex(Math.floor(now.getMonth() / 3) + 1);
    else setExpPeriodIndex(0);
  };

  const exportSalesFinance = async () => {
    setExportingSalesFinance(true);
    setError("");
    try {
      await downloadFile(
        `/reports/sales-finance-export?period_type=${periodType}&year=${year}&index=${periodIndex}`,
        "marca-group-sales-finance-report.xlsx"
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setExportingSalesFinance(false);
    }
  };

  const exportPurchaseOrders = async () => {
    setExportingPurchaseOrders(true);
    setError("");
    try {
      await downloadFile(
        `/reports/purchase-orders-export?period_type=${poPeriodType}&year=${poYear}&index=${poPeriodIndex}`,
        "marca-group-purchase-orders-report.xlsx"
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setExportingPurchaseOrders(false);
    }
  };

  const exportProjects = async () => {
    setExportingProjects(true);
    setError("");
    try {
      await downloadFile(
        `/reports/projects-export?include_closed=${projectsIncludeClosed ? 1 : 0}`,
        "marca-group-projects-gantt.xlsx"
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setExportingProjects(false);
    }
  };

  const exportCustomers = async () => {
    setExportingCustomers(true);
    setError("");
    try {
      await downloadFile("/reports/customers-export", "marca-group-customers.xlsx");
    } catch (err) {
      setError(err.message);
    } finally {
      setExportingCustomers(false);
    }
  };

  const exportProjectSpend = async () => {
    setExportingSpend(true);
    setError("");
    try {
      await downloadFile(
        `/reports/project-spend-export?include_closed=${spendIncludeClosed ? 1 : 0}`,
        "marca-group-project-spend.xlsx"
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setExportingSpend(false);
    }
  };

  const exportPayroll = async () => {
    setExportingPayroll(true);
    setError("");
    try {
      const half = payrollHalf ? `&period_half=${payrollHalf}` : "";
      await downloadFile(
        `/reports/payroll-export?period_month=${payrollMonth}&period_year=${payrollYear}${half}`,
        "marca-group-payroll-report.xlsx"
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setExportingPayroll(false);
    }
  };

  const changeInvPeriodType = (type) => {
    setInvPeriodType(type);
    if (type === "monthly") setInvPeriodIndex(now.getMonth() + 1);
    else if (type === "quarterly") setInvPeriodIndex(Math.floor(now.getMonth() / 3) + 1);
    else setInvPeriodIndex(0);
  };

  const exportInventory = async () => {
    setExportingInventory(true);
    setError("");
    try {
      await downloadFile(
        `/reports/inventory-export?period_type=${invPeriodType}&year=${invYear}&index=${invPeriodIndex}`,
        "marca-group-inventory-report.xlsx"
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setExportingInventory(false);
    }
  };

  const changeAssetPeriodType = (type) => {
    setAssetPeriodType(type);
    if (type === "monthly") setAssetPeriodIndex(now.getMonth() + 1);
    else if (type === "quarterly") setAssetPeriodIndex(Math.floor(now.getMonth() / 3) + 1);
    else setAssetPeriodIndex(0);
  };

  const exportAssets = async () => {
    setExportingAssets(true);
    setError("");
    try {
      await downloadFile(
        `/reports/assets-export?period_type=${assetPeriodType}&year=${assetYear}&index=${assetPeriodIndex}`,
        "marca-group-company-assets-report.xlsx"
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setExportingAssets(false);
    }
  };

  const exportPayments = async () => {
    setExportingPayments(true);
    setError("");
    try {
      await downloadFile(
        `/reports/payments-export?period_type=${payPeriodType}&year=${payYear}&index=${payPeriodIndex}`,
        "marca-group-payments-report.xlsx"
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setExportingPayments(false);
    }
  };

  const exportExpenses = async () => {
    setExportingExpenses(true);
    setError("");
    try {
      await downloadFile(
        `/reports/expenses-export?period_type=${expPeriodType}&year=${expYear}&index=${expPeriodIndex}`,
        "marca-group-expense-report.xlsx"
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setExportingExpenses(false);
    }
  };

  if (!canSeePage) {
    return (
      <div>
        <div className="page-header">
          <div>
            <h1>Reports</h1>
            <p className="subtitle">Export sales, finance, purchase orders, payroll, payments, and expense data to Excel</p>
          </div>
        </div>
        <div className="empty-state">This page is available to Admin, HR, and Finance only.</div>
      </div>
    );
  }

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Reports</h1>
          <p className="subtitle">Export sales, finance, purchase orders, payroll, payments, and expense data to Excel</p>
        </div>
      </div>

      {error && <div className="error-banner">{error}</div>}

      {canExportSalesFinance && (
        <div className="card">
          <CardHead
            icon="trend"
            tone="green"
            title="Sales & Finance Report"
            subtitle="Downloads one Excel workbook with Sales Lead Summary, Sales Targets, Orders, Sales Opportunities (per employee), and Expense Summary as separate sheets."
          />
          <div className="form-inline" style={{ marginBottom: 16 }}>
            <div className="form-row">
              <label>Period</label>
              <select value={periodType} onChange={(e) => changePeriodType(e.target.value)}>
                <option value="monthly">Monthly</option>
                <option value="quarterly">Quarterly</option>
                <option value="yearly">Yearly</option>
              </select>
            </div>
            {periodType === "monthly" && (
              <div className="form-row">
                <label>Month</label>
                <select value={periodIndex} onChange={(e) => setPeriodIndex(Number(e.target.value))}>
                  {MONTH_NAMES.slice(1).map((name, i) => (
                    <option key={name} value={i + 1}>{name}</option>
                  ))}
                </select>
              </div>
            )}
            {periodType === "quarterly" && (
              <div className="form-row">
                <label>Quarter</label>
                <select value={periodIndex} onChange={(e) => setPeriodIndex(Number(e.target.value))}>
                  <option value={1}>Q1</option>
                  <option value={2}>Q2</option>
                  <option value={3}>Q3</option>
                  <option value={4}>Q4</option>
                </select>
              </div>
            )}
            <div className="form-row">
              <label>Year</label>
              <input type="number" value={year} onChange={(e) => setYear(Number(e.target.value))} />
            </div>
          </div>
          <button type="button" className="btn" onClick={exportSalesFinance} disabled={exportingSalesFinance}>
            {exportingSalesFinance ? "Exporting…" : "Export to Excel"}
          </button>
        </div>
      )}

      {canExportPurchaseOrders && (
        <div className="card">
          <CardHead
            icon="cart"
            tone="teal"
            title="Purchase Orders Report"
            subtitle="Downloads an Excel workbook of purchase orders for the selected period, separate from the reports above and below."
          />
          <div className="form-inline" style={{ marginBottom: 16 }}>
            <div className="form-row">
              <label>Period</label>
              <select value={poPeriodType} onChange={(e) => changePoPeriodType(e.target.value)}>
                <option value="monthly">Monthly</option>
                <option value="quarterly">Quarterly</option>
                <option value="yearly">Yearly</option>
              </select>
            </div>
            {poPeriodType === "monthly" && (
              <div className="form-row">
                <label>Month</label>
                <select value={poPeriodIndex} onChange={(e) => setPoPeriodIndex(Number(e.target.value))}>
                  {MONTH_NAMES.slice(1).map((name, i) => (
                    <option key={name} value={i + 1}>{name}</option>
                  ))}
                </select>
              </div>
            )}
            {poPeriodType === "quarterly" && (
              <div className="form-row">
                <label>Quarter</label>
                <select value={poPeriodIndex} onChange={(e) => setPoPeriodIndex(Number(e.target.value))}>
                  <option value={1}>Q1</option>
                  <option value={2}>Q2</option>
                  <option value={3}>Q3</option>
                  <option value={4}>Q4</option>
                </select>
              </div>
            )}
            <div className="form-row">
              <label>Year</label>
              <input type="number" value={poYear} onChange={(e) => setPoYear(Number(e.target.value))} />
            </div>
          </div>
          <button type="button" className="btn" onClick={exportPurchaseOrders} disabled={exportingPurchaseOrders}>
            {exportingPurchaseOrders ? "Exporting…" : "Export to Excel"}
          </button>
        </div>
      )}

      {canExportCustomers && (
        <div className="card">
          <CardHead
            icon="users"
            tone="blue"
            title="Customers"
            subtitle="Every customer record with its contact and billing details, and what has been billed against each — a file that stands on its own, so the information survives independently of the app. Three sheets: the customers themselves, every statement raised with its VAT broken out, and any recurring billing set up. Customers with no email address are marked in red, since nothing can be sent to them until one is added."
          />
          <button className="btn" onClick={exportCustomers} disabled={exportingCustomers}>
            {exportingCustomers ? "Building…" : "Download Excel"}
          </button>
        </div>
      )}

      {canExportPayroll && (
        <div className="card">
          <CardHead
            icon="gantt"
            tone="teal"
            title="Projects & Gantt"
            subtitle="The plan: the project register, the Gantt drawn as a week-by-week grid that prints in landscape, and the same tasks as flat rows to sort and filter. No money on it — contract values and margins are in Project Spend below, so this one can be handed to anybody doing the work. No period to choose: a project runs across months, so it is exported as it stands today."
          />
          <div className="form-inline" style={{ marginBottom: 16 }}>
            <div className="form-row">
              <label>&nbsp;</label>
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "calc(13px * var(--font-scale))", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={projectsIncludeClosed}
                  onChange={(e) => setProjectsIncludeClosed(e.target.checked)}
                  style={{ width: "auto" }}
                />
                Include completed and cancelled projects
              </label>
            </div>
          </div>
          <button className="btn" onClick={exportProjects} disabled={exportingProjects}>
            {exportingProjects ? "Building…" : "Download Excel"}
          </button>
        </div>
      )}

      {canExportPayroll && (
        <div className="card">
          <CardHead
            icon="wallet"
            tone="amber"
            title="Project Spend"
            subtitle="What every job was sold for against what it has actually cost — the Projects page as a sheet, then every expense line and every purchase order behind those totals so a figure can be taken apart without opening the app. Counted on exactly the rules the app uses, so the detail adds up to the summary rather than to something near it."
          />
          <div className="form-inline" style={{ marginBottom: 16 }}>
            <div className="form-row">
              <label>&nbsp;</label>
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "calc(13px * var(--font-scale))", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={spendIncludeClosed}
                  onChange={(e) => setSpendIncludeClosed(e.target.checked)}
                  style={{ width: "auto" }}
                />
                Include completed and cancelled projects
              </label>
            </div>
          </div>
          <button className="btn" onClick={exportProjectSpend} disabled={exportingSpend}>
            {exportingSpend ? "Building…" : "Download Excel"}
          </button>
        </div>
      )}

      {canExportPayroll && (
        <div className="card">
          <CardHead
            icon="banknote"
            tone="green"
            title="Payroll Report"
            subtitle="Downloads an Excel workbook of payroll records for the selected period, separate from the reports above and below."
          />
          <div className="form-inline" style={{ marginBottom: 16 }}>
            <div className="form-row">
              <label>Month</label>
              <select value={payrollMonth} onChange={(e) => setPayrollMonth(Number(e.target.value))}>
                {MONTH_NAMES.slice(1).map((name, i) => (
                  <option key={name} value={i + 1}>{name}</option>
                ))}
              </select>
            </div>
            <div className="form-row">
              <label>Year</label>
              <input type="number" value={payrollYear} onChange={(e) => setPayrollYear(Number(e.target.value))} />
            </div>
            <div className="form-row">
              <label>Cut-off</label>
              <select value={payrollHalf} onChange={(e) => setPayrollHalf(e.target.value)}>
                <option value="">Both halves</option>
                <option value="1">1st half (1–15)</option>
                <option value="2">2nd half (16–end)</option>
              </select>
            </div>
          </div>
          <button type="button" className="btn" onClick={exportPayroll} disabled={exportingPayroll}>
            {exportingPayroll ? "Exporting…" : "Export to Excel"}
          </button>
        </div>
      )}

      {canExportExpenses && (
        <div className="card">
          <CardHead
            icon="receipt"
            tone="amber"
            title="Expense Report"
            subtitle="Downloads an Excel workbook of liquidation/expense reports for the selected period, broken down by Expenses Type and by Title/Purpose, separate from the reports above."
          />
          <div className="form-inline" style={{ marginBottom: 16 }}>
            <div className="form-row">
              <label>Period</label>
              <select value={expPeriodType} onChange={(e) => changeExpPeriodType(e.target.value)}>
                <option value="monthly">Monthly</option>
                <option value="quarterly">Quarterly</option>
                <option value="yearly">Yearly</option>
              </select>
            </div>
            {expPeriodType === "monthly" && (
              <div className="form-row">
                <label>Month</label>
                <select value={expPeriodIndex} onChange={(e) => setExpPeriodIndex(Number(e.target.value))}>
                  {MONTH_NAMES.slice(1).map((name, i) => (
                    <option key={name} value={i + 1}>{name}</option>
                  ))}
                </select>
              </div>
            )}
            {expPeriodType === "quarterly" && (
              <div className="form-row">
                <label>Quarter</label>
                <select value={expPeriodIndex} onChange={(e) => setExpPeriodIndex(Number(e.target.value))}>
                  <option value={1}>Q1</option>
                  <option value={2}>Q2</option>
                  <option value={3}>Q3</option>
                  <option value={4}>Q4</option>
                </select>
              </div>
            )}
            <div className="form-row">
              <label>Year</label>
              <input type="number" value={expYear} onChange={(e) => setExpYear(Number(e.target.value))} />
            </div>
          </div>
          <button type="button" className="btn" onClick={exportExpenses} disabled={exportingExpenses}>
            {exportingExpenses ? "Exporting…" : "Export to Excel"}
          </button>
        </div>
      )}

      {canExportInventory && (
        <div className="card">
          <CardHead
            icon="box"
            tone="teal"
            title="Inventory Report"
            subtitle="Two sheets: current stock on hand for every item with its value and reorder status, plus all stock movements recorded during the selected period. Stock levels are always as of today — the period only filters the movements."
          />
          <div className="form-inline" style={{ marginBottom: 16 }}>
            <div className="form-row">
              <label>Period</label>
              <select value={invPeriodType} onChange={(e) => changeInvPeriodType(e.target.value)}>
                <option value="monthly">Monthly</option>
                <option value="quarterly">Quarterly</option>
                <option value="yearly">Yearly</option>
              </select>
            </div>
            {invPeriodType === "monthly" && (
              <div className="form-row">
                <label>Month</label>
                <select value={invPeriodIndex} onChange={(e) => setInvPeriodIndex(Number(e.target.value))}>
                  {MONTH_NAMES.slice(1).map((name, i) => (
                    <option key={name} value={i + 1}>{name}</option>
                  ))}
                </select>
              </div>
            )}
            {invPeriodType === "quarterly" && (
              <div className="form-row">
                <label>Quarter</label>
                <select value={invPeriodIndex} onChange={(e) => setInvPeriodIndex(Number(e.target.value))}>
                  <option value={1}>Q1</option>
                  <option value={2}>Q2</option>
                  <option value={3}>Q3</option>
                  <option value={4}>Q4</option>
                </select>
              </div>
            )}
            <div className="form-row">
              <label>Year</label>
              <input type="number" value={invYear} onChange={(e) => setInvYear(Number(e.target.value))} />
            </div>
          </div>
          <button type="button" className="btn" onClick={exportInventory} disabled={exportingInventory}>
            {exportingInventory ? "Exporting…" : "Export to Excel"}
          </button>
        </div>
      )}

      {canExportAssets && (
        <div className="card">
          <CardHead
            icon="briefcase"
            tone="blue"
            title="Company Assets Report"
            subtitle="Three sheets: everything still issued to staff as of today, every asset issued or returned during the selected period, and a one-line-per-employee summary for handover checks. Like inventory, current holdings are always as of today — the period only filters the movements."
          />
          <div className="form-inline" style={{ marginBottom: 16 }}>
            <div className="form-row">
              <label>Period</label>
              <select value={assetPeriodType} onChange={(e) => changeAssetPeriodType(e.target.value)}>
                <option value="monthly">Monthly</option>
                <option value="quarterly">Quarterly</option>
                <option value="yearly">Yearly</option>
              </select>
            </div>
            {assetPeriodType === "monthly" && (
              <div className="form-row">
                <label>Month</label>
                <select value={assetPeriodIndex} onChange={(e) => setAssetPeriodIndex(Number(e.target.value))}>
                  {MONTH_NAMES.slice(1).map((name, i) => (
                    <option key={name} value={i + 1}>{name}</option>
                  ))}
                </select>
              </div>
            )}
            {assetPeriodType === "quarterly" && (
              <div className="form-row">
                <label>Quarter</label>
                <select value={assetPeriodIndex} onChange={(e) => setAssetPeriodIndex(Number(e.target.value))}>
                  <option value={1}>Q1</option>
                  <option value={2}>Q2</option>
                  <option value={3}>Q3</option>
                  <option value={4}>Q4</option>
                </select>
              </div>
            )}
            <div className="form-row">
              <label>Year</label>
              <input type="number" value={assetYear} onChange={(e) => setAssetYear(Number(e.target.value))} />
            </div>
          </div>
          <button type="button" className="btn" onClick={exportAssets} disabled={exportingAssets}>
            {exportingAssets ? "Exporting…" : "Export to Excel"}
          </button>
        </div>
      )}

      {canExportPayments && (
        <div className="card">
          <CardHead
            icon="banknote"
            tone="blue"
            title="Payments & Disbursements Report"
            subtitle="Every peso out: payment requests with who approved each step and when, vouchers (check, transfer, cash) with proof of payment, missing voucher numbers, post-dated checks, check booklets and who holds them, supplier totals, and how much of each PO has been paid. Requests and vouchers follow the period; post-dated checks, booklets and suppliers are as of today."
          />
          <div className="form-inline" style={{ marginBottom: 16 }}>
            <div className="form-row">
              <label>Period</label>
              <select
                value={payPeriodType}
                onChange={(e) => {
                  setPayPeriodType(e.target.value);
                  setPayPeriodIndex(e.target.value === "quarterly" ? Math.floor(now.getMonth() / 3) + 1 : now.getMonth() + 1);
                }}
              >
                <option value="monthly">Monthly</option>
                <option value="quarterly">Quarterly</option>
                <option value="yearly">Yearly</option>
              </select>
            </div>
            {payPeriodType === "monthly" && (
              <div className="form-row">
                <label>Month</label>
                <select value={payPeriodIndex} onChange={(e) => setPayPeriodIndex(Number(e.target.value))}>
                  {MONTH_NAMES.slice(1).map((name, i) => (
                    <option key={name} value={i + 1}>{name}</option>
                  ))}
                </select>
              </div>
            )}
            {payPeriodType === "quarterly" && (
              <div className="form-row">
                <label>Quarter</label>
                <select value={payPeriodIndex} onChange={(e) => setPayPeriodIndex(Number(e.target.value))}>
                  <option value={1}>Q1</option>
                  <option value={2}>Q2</option>
                  <option value={3}>Q3</option>
                  <option value={4}>Q4</option>
                </select>
              </div>
            )}
            <div className="form-row">
              <label>Year</label>
              <input type="number" value={payYear} onChange={(e) => setPayYear(Number(e.target.value))} />
            </div>
          </div>
          <button type="button" className="btn" onClick={exportPayments} disabled={exportingPayments}>
            {exportingPayments ? "Exporting…" : "Export to Excel"}
          </button>
        </div>
      )}
    </div>
  );
}
