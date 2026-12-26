import { lazy, Suspense } from "react";
import { Navigate, Routes, Route, useLocation } from "react-router-dom";
import { useAuth } from "./context/AuthContext";
import ProtectedRoute from "./components/ProtectedRoute";
import Layout from "./components/Layout";
import QuickGuide from "./components/QuickGuide";

// Route-level code splitting: each page (and whatever it imports — notably
// Attendance's face-api.js/TensorFlow dependency, several hundred KB on its
// own) becomes its own chunk, fetched only when that route is actually
// visited, instead of every page's code loading upfront in one bundle on
// every first paint regardless of which page someone lands on.
const Login = lazy(() => import("./pages/Login"));
const Dashboard = lazy(() => import("./pages/Dashboard"));
const Employees = lazy(() => import("./pages/Employees"));
const EmployeeDetail = lazy(() => import("./pages/EmployeeDetail"));
const Departments = lazy(() => import("./pages/Departments"));
const Locations = lazy(() => import("./pages/Locations"));
const Leave = lazy(() => import("./pages/Leave"));
const Attendance = lazy(() => import("./pages/Attendance"));
const Payroll = lazy(() => import("./pages/Payroll"));
const Board = lazy(() => import("./pages/Board"));
const Expenses = lazy(() => import("./pages/Expenses"));
const Assets = lazy(() => import("./pages/Assets"));
const Snapshot = lazy(() => import("./pages/Snapshot"));
const SalesDashboard = lazy(() => import("./pages/SalesDashboard"));
const Deals = lazy(() => import("./pages/Deals"));
const Orders = lazy(() => import("./pages/Orders"));
const WorkOrders = lazy(() => import("./pages/WorkOrders"));
const Customers = lazy(() => import("./pages/Customers"));
const Billing = lazy(() => import("./pages/Billing"));
const PurchaseOrders = lazy(() => import("./pages/PurchaseOrders"));
const Inventory = lazy(() => import("./pages/Inventory"));
const Users = lazy(() => import("./pages/Users"));
const Reports = lazy(() => import("./pages/Reports"));
const BusinessReview = lazy(() => import("./pages/BusinessReview"));
const Events = lazy(() => import("./pages/Events"));
const Revisions = lazy(() => import("./pages/Revisions"));
const Appraisals = lazy(() => import("./pages/Appraisals"));
const Leaderboard = lazy(() => import("./pages/Leaderboard"));
const Commission = lazy(() => import("./pages/Commission"));
const MyCommission = lazy(() => import("./pages/MyCommission"));
const Approvals = lazy(() => import("./pages/Approvals"));
const Notifications = lazy(() => import("./pages/Notifications"));
const Appraisal = lazy(() => import("./pages/Appraisal"));
import UpdatePrompt from "./components/UpdatePrompt";
const TermsSettings = lazy(() => import("./pages/TermsSettings"));
const SecuritySettings = lazy(() => import("./pages/SecuritySettings"));
const BrandingSettings = lazy(() => import("./pages/BrandingSettings"));
const PageAccess = lazy(() => import("./pages/PageAccess"));
const MenuOrder = lazy(() => import("./pages/MenuOrder"));
const CashAdvances = lazy(() => import("./pages/CashAdvances"));
const Payments = lazy(() => import("./pages/Payments"));
const CostCenters = lazy(() => import("./pages/CostCenters"));
const ExpenseCategories = lazy(() => import("./pages/ExpenseCategories"));
const Projects = lazy(() => import("./pages/Projects"));
const Gantt = lazy(() => import("./pages/Gantt"));
const GanttLink = lazy(() => import("./pages/GanttLink"));
const InventoryLink = lazy(() => import("./pages/InventoryLink"));
const LocalizationSettings = lazy(() => import("./pages/LocalizationSettings"));
const ReviewSchedule = lazy(() => import("./pages/ReviewSchedule"));

// pageKey marks a route as eligible for a temporary access grant — it must
// match a key in backend/src/services/pageAccess.js GRANTABLE_PAGES.
// A signed-out employee opening an inventory link is sent to sign in; this
// remembers the link so Login brings them back to it instead of the home page.
function ReturnAfterSignIn({ children }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (!loading && !user) {
    try {
      sessionStorage.setItem("hr_app_after_login", location.pathname);
    } catch {
      /* storage blocked — they land on the home page instead */
    }
  }
  return children;
}

function Protected({ children, roles, pageKey }) {
  return (
    <ProtectedRoute roles={roles} pageKey={pageKey}>
      <Layout>{children}</Layout>
    </ProtectedRoute>
  );
}

export default function App() {
  return (
    <Suspense fallback={<div className="page-loading">Loading…</div>}>
      {/* Outside the routes, and outside Layout, because the first tour runs on
          the sign-in page — which has no sidebar and no Layout around it. */}
      <QuickGuide />
      {/* Every page, signed in or not: a portal left open learns of a newer release. */}
      <UpdatePrompt />
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/" element={<Protected><Dashboard /></Protected>} />
        <Route path="/employees" element={<Protected roles={["admin", "hr"]} pageKey="employees"><Employees /></Protected>} />
        <Route path="/employees/:id" element={<Protected roles={["admin", "hr"]} pageKey="employees"><EmployeeDetail /></Protected>} />
        <Route path="/departments" element={<Protected roles={["admin", "hr"]} pageKey="departments"><Departments /></Protected>} />
        <Route path="/locations" element={<Protected roles={["admin", "hr"]} pageKey="locations"><Locations /></Protected>} />
        <Route path="/leave" element={<Protected><Leave /></Protected>} />
        <Route path="/attendance" element={<Protected><Attendance /></Protected>} />
        <Route path="/attendance/:section" element={<Protected><Attendance /></Protected>} />
        <Route path="/payroll" element={<Protected><Payroll /></Protected>} />
        {/* The old Performance page is now part of Performance Review. */}
        <Route path="/performance" element={<Navigate to="/appraisals" replace />} />
        <Route path="/appraisals" element={<Protected><Appraisals /></Protected>} />
        <Route path="/appraisals/forms" element={<Protected roles={["admin", "hr"]}><Appraisals /></Protected>} />
        <Route path="/commission" element={<Protected roles={["admin"]}><Commission /></Protected>} />
        <Route path="/my-commission" element={<Protected><MyCommission /></Protected>} />
        <Route path="/approvals" element={<Protected><Approvals /></Protected>} />
        <Route path="/notifications" element={<Protected><Notifications /></Protected>} />
        <Route path="/leaderboard" element={<Protected><Leaderboard /></Protected>} />
        <Route path="/leaderboard/:tab" element={<Protected><Leaderboard /></Protected>} />
        <Route path="/appraisals/:id" element={<Protected><Appraisal /></Protected>} />
        <Route path="/assets" element={<Protected><Assets /></Protected>} />
        <Route path="/board" element={<Protected><Board /></Protected>} />
        <Route path="/cash-advances" element={<Protected><CashAdvances /></Protected>} />
        <Route path="/payments" element={<Protected><Payments /></Protected>} />
        <Route path="/payments/:section" element={<Protected><Payments /></Protected>} />
        <Route path="/expenses" element={<Protected pageKey="expenses"><Expenses /></Protected>} />
        <Route path="/expenses/:section" element={<Protected pageKey="expenses"><Expenses /></Protected>} />
        <Route path="/snapshot" element={<Protected roles={["admin", "hr"]}><Snapshot /></Protected>} />
        <Route path="/sales" element={<Protected roles={["admin", "hr"]} pageKey="sales"><SalesDashboard /></Protected>} />
        <Route path="/deals" element={<Protected roles={["admin", "hr", "employee"]} pageKey="deals"><Deals /></Protected>} />
        <Route path="/orders" element={<Protected roles={["admin", "hr"]} pageKey="orders"><Orders /></Protected>} />
        <Route path="/projects" element={<Protected roles={["admin", "hr"]} pageKey="projects"><Projects /></Protected>} />
        {/* The chart is open to everyone: it carries no money, and the people
            who keep a plan current are the ones the work is assigned to. */}
        <Route path="/gantt" element={<Protected><Gantt /></Protected>} />
        <Route path="/gantt/:section" element={<Protected><Gantt /></Protected>} />
        {/* No sign-in: a subcontractor drafting a schedule through a create link. */}
        <Route path="/gantt-link/:token" element={<GanttLink />} />
        <Route path="/work-orders" element={<Protected pageKey="work-orders"><WorkOrders /></Protected>} />
        <Route path="/customers" element={<Protected roles={["admin", "hr"]} pageKey="customers"><Customers /></Protected>} />
        <Route path="/billing" element={<Protected roles={["admin", "hr"]} pageKey="billing"><Billing /></Protected>} />
        <Route path="/purchase-orders" element={<Protected roles={["admin", "hr"]} pageKey="purchase-orders"><PurchaseOrders /></Protected>} />
        <Route path="/inventory" element={<Protected roles={["admin", "hr"]} pageKey="inventory"><Inventory /></Protected>} />
        <Route path="/inventory/:section" element={<Protected roles={["admin", "hr"]} pageKey="inventory"><Inventory /></Protected>} />
        {/* Any signed-in employee holding the link; sign-in returns here. */}
        <Route path="/inventory-link/:token" element={<ReturnAfterSignIn><Protected><InventoryLink /></Protected></ReturnAfterSignIn>} />
        <Route path="/users" element={<Protected roles={["admin"]}><Users /></Protected>} />
        <Route path="/events" element={<Protected roles={["admin"]}><Events /></Protected>} />
        <Route path="/revisions" element={<Protected roles={["admin"]}><Revisions /></Protected>} />
        <Route path="/terms-settings" element={<Protected roles={["admin"]}><TermsSettings /></Protected>} />
        <Route path="/security-settings" element={<Protected roles={["admin"]}><SecuritySettings /></Protected>} />
        <Route path="/branding-settings" element={<Protected roles={["admin"]}><BrandingSettings /></Protected>} />
        <Route path="/page-access" element={<Protected roles={["admin"]}><PageAccess /></Protected>} />
        <Route path="/menu-order" element={<Protected roles={["admin"]}><MenuOrder /></Protected>} />
        <Route path="/cost-centers" element={<Protected roles={["admin", "hr"]}><CostCenters /></Protected>} />
        <Route path="/expense-categories" element={<Protected roles={["admin"]}><ExpenseCategories /></Protected>} />
        <Route path="/localization" element={<Protected roles={["admin"]}><LocalizationSettings /></Protected>} />
        <Route path="/review-schedule" element={<Protected roles={["admin"]}><ReviewSchedule /></Protected>} />
        <Route path="/business-review" element={<Protected roles={["admin"]}><BusinessReview /></Protected>} />
        <Route path="/reports" element={<Protected pageKey="reports"><Reports /></Protected>} />
      </Routes>
    </Suspense>
  );
}
