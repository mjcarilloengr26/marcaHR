import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { api } from "../api/client";
import CardHead from "../components/CardHead";
import { useAppSettings } from "../context/AppSettingsContext";
import { useAuth } from "../context/AuthContext";
import SelfieCleanupSettings from "../components/SelfieCleanupSettings";
import PhotoBackupCard from "../components/PhotoBackupCard";
// Loaded after the attendance table, so they never hold the page up.
const DtrSection = lazy(() => import("../components/Dtr"));
const DtrCleanupSettings = lazy(() => import("../components/DtrCleanupSettings"));
import ErrorBoundary from "../components/ErrorBoundary";
import PastRecords from "../components/PastRecords";
import ToolsDisclosure from "../components/ToolsDisclosure";
import PageTabs from "../components/PageTabs";
import HolidayCalendar from "../components/HolidayCalendar";
import { compressImageFile } from "../utils/image";
import { useSort } from "../hooks/useSort";
import SortTh from "../components/SortTh";

// Wraps browser geolocation in a promise; resolves null if unavailable/denied/slow.
function getPosition() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      (pos) =>
        resolve({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracy: Math.round(pos.coords.accuracy),
        }),
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
    );
  });
}

// Must match the backend's date anchoring so "today" here is the same calendar
// day the server just recorded a clock-in against — otherwise the Clock in/out
// buttons could enable or disable on the wrong side of midnight for a device
// set to a different zone from the company's.
function todayIn(timezone) {
  return new Date().toLocaleDateString("en-CA", { timeZone: timezone });
}

function formatDistance(m) {
  if (m === null || m === undefined) return null;
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`;
}

function LocationCell({ lat, lng, distance }) {
  if (lat === null || lat === undefined) return <span>—</span>;
  const dist = formatDistance(distance);
  return (
    <a
      className="location-link"
      href={`https://www.google.com/maps?q=${lat},${lng}`}
      target="_blank"
      rel="noreferrer"
      title={`${lat.toFixed(5)}, ${lng.toFixed(5)}`}
    >
      📍{dist ? ` ${dist}` : " map"}
    </a>
  );
}

// The list endpoint only ever sends a has-photo boolean (see backend), not
// the photo bytes — this fetches the actual image lazily, only when someone
// clicks to actually view it, instead of every row's photo loading upfront.
function PhotoCell({ recordId, hasPhoto, which, onOpen, onError }) {
  const [loading, setLoading] = useState(false);
  if (!hasPhoto) return <span>—</span>;

  const handleClick = async () => {
    setLoading(true);
    try {
      const data = await api.get(`/attendance/${recordId}/photo`);
      const src = which === "in" ? data.clock_in_photo : data.clock_out_photo;
      if (src) onOpen(src);
    } catch (err) {
      onError(err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <button
      type="button"
      className="link-btn"
      onClick={handleClick}
      disabled={loading}
      title="View photo"
      style={{
        width: 32,
        height: 32,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        border: "1px solid var(--border)",
        borderRadius: 4,
        background: "var(--surface)",
        cursor: loading ? "default" : "pointer",
      }}
    >
      {loading ? "…" : "📷"}
    </button>
  );
}

export default function Attendance() {
  const { timezone } = useAppSettings();
  const { user, employee } = useAuth();
  const isHr = user.role === "admin" || user.role === "hr";
  const [records, setRecords] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState("");
  const [search, setSearch] = useState("");
  const [pendingPhoto, setPendingPhoto] = useState(null);
  const [pendingPhotoName, setPendingPhotoName] = useState("");
  const [lightbox, setLightbox] = useState(null);
  const [faceRecognitionEnabled, setFaceRecognitionEnabled] = useState(false);
  // Bumped after a selfie backup so the clean-up card recounts what is waiting.
  const [backupCount, setBackupCount] = useState(0);
  const [dtrBackupCount, setDtrBackupCount] = useState(0);
  const [savingFaceSetting, setSavingFaceSetting] = useState(false);
  // Sub-pages, one at a time: /attendance (default), /attendance/dtr,
  // /attendance/holidays (the holiday calendar) and, for admin,
  // /attendance/settings. Each has its own address, so a
  // reload, the back button or a shared link lands on the same one.
  const navigate = useNavigate();
  const { section } = useParams();
  const tabs = [
    { key: "attendance", label: "🕘 Attendance", path: "/attendance" },
    { key: "dtr", label: "📄 DTRs", path: "/attendance/dtr" },
    { key: "holidays", label: "📅 Holidays", path: "/attendance/holidays" },
    ...(user.role === "admin" ? [{ key: "settings", label: "⚙️ Settings", path: "/attendance/settings" }] : []),
  ];
  const tab = tabs.some((t) => t.key === section) ? section : "attendance";
  // DTRs waiting on this user, for the badge on the DTRs tab. A small call of
  // its own, so the DTR cards still load only when that tab is opened.
  const [dtrWaiting, setDtrWaiting] = useState(0);
  useEffect(() => {
    api
      .get("/dtr/waiting")
      .then((r) => setDtrWaiting(Number(r?.waiting) || 0))
      .catch(() => {});
  }, []);
  // An address this user has no sub-page for (e.g. HR on /settings) goes to
  // the default one, so the address and the page always agree.
  useEffect(() => {
    if (section && !tabs.some((t) => t.key === section)) navigate("/attendance", { replace: true });
  }, [section]);
  const showTab = (key) => navigate(tabs.find((t) => t.key === key).path);
  const fileInputRef = useRef(null);

  const load = () =>
    api
      .get("/attendance")
      .then(setRecords)
      .catch((err) => setError(err.message))
      .finally(() => setLoaded(true));
  const loadSettings = () =>
    api.get("/attendance/settings").then((s) => setFaceRecognitionEnabled(s.face_recognition_enabled)).catch(() => {});

  useEffect(() => {
    load();
    loadSettings();
  }, []);

  const toggleFaceRecognition = async () => {
    setSavingFaceSetting(true);
    setError("");
    try {
      const updated = await api.put("/attendance/settings", { face_recognition_enabled: !faceRecognitionEnabled });
      setFaceRecognitionEnabled(updated.face_recognition_enabled);
    } catch (err) {
      setError(err.message);
    } finally {
      setSavingFaceSetting(false);
    }
  };

  const today = todayIn(timezone);
  const todayRecord = records.find((r) => r.date === today && r.employee_id === user.employee_id);

  let filtered = records;
  if (isHr && search.trim()) {
    const q = search.trim().toLowerCase();
    filtered = filtered.filter((r) => (r.employee_name || "").toLowerCase().includes(q));
  }
  const { sorted: displayed, toggleSort, arrow } = useSort(filtered, "date", "desc");

  // Same split as Expenses → Closed reports: this cut-off (the 1st–15th or the
  // 16th–end) is what people work with; earlier days move to "Past
  // attendance", closed until opened.
  const cutoffStart = today.slice(0, 8) + (Number(today.slice(8, 10)) <= 15 ? "01" : "16");
  const cutoffLabel = (() => {
    const d = new Date(`${cutoffStart}T00:00:00`);
    const month = d.toLocaleDateString("en-US", { month: "short" });
    const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    return cutoffStart.endsWith("01") ? `${month} 1–15` : `${month} 16–${lastDay}`;
  })();
  const currentRows = displayed.filter((r) => r.date >= cutoffStart);
  const pastRows = displayed.filter((r) => r.date < cutoffStart);

  const settingsCards = (
    <>
      <div className="card">
        <CardHead
          icon="userCheck"
          tone="violet"
          title="Facial recognition"
          subtitle={
            faceRecognitionEnabled
              ? "On — employees must attach a selfie that matches their profile photo to clock in or out."
              : "Off — employees can clock in and out without a matching selfie."
          }
        >
          <button
            type="button"
            className={`btn btn-sm${faceRecognitionEnabled ? " btn-secondary" : ""}`}
            onClick={toggleFaceRecognition}
            disabled={savingFaceSetting}
          >
            {savingFaceSetting ? "Saving…" : faceRecognitionEnabled ? "Turn off" : "Turn on"}
          </button>
        </CardHead>
      </div>
      {user.role === "admin" && <PhotoBackupCard kind="selfies" onBackedUp={() => setBackupCount((n) => n + 1)} />}
      <SelfieCleanupSettings isAdmin={user.role === "admin"} refreshKey={backupCount} />
      {user.role === "admin" && <PhotoBackupCard kind="dtr" onBackedUp={() => setDtrBackupCount((n) => n + 1)} />}
      <ErrorBoundary label="DTR clean-up settings">
        <Suspense fallback={null}>
          <DtrCleanupSettings isAdmin={user.role === "admin"} refreshKey={dtrBackupCount} />
        </Suspense>
      </ErrorBoundary>
    </>
  );

  const attendanceTable = (rows) => (
    <div className="table-wrap"><table className="sticky-head">
      <thead>
        <tr>
          {isHr && <SortTh label="Employee" sortKey="employee_name" toggleSort={toggleSort} arrow={arrow} />}
          <SortTh label="Date" sortKey="date" toggleSort={toggleSort} arrow={arrow} />
          <SortTh label="Status" sortKey="status" toggleSort={toggleSort} arrow={arrow} />
          <th>Clock in</th>
          <th>In location</th>
          <th>In photo</th>
          <th>Clock out</th>
          <th>Out location</th>
          <th>Out photo</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id}>
            {isHr && <td>{r.employee_name}</td>}
            <td>{r.date}</td>
            <td><span className={`badge badge-${r.status}`}>{r.status}</span></td>
            <td>{r.clock_in || "—"}</td>
            <td><LocationCell lat={r.clock_in_lat} lng={r.clock_in_lng} distance={r.clock_in_distance_m} /></td>
            <td><PhotoCell recordId={r.id} hasPhoto={r.has_clock_in_photo} which="in" onOpen={setLightbox} onError={setError} /></td>
            <td>{r.clock_out || "—"}</td>
            <td><LocationCell lat={r.clock_out_lat} lng={r.clock_out_lng} distance={r.clock_out_distance_m} /></td>
            <td><PhotoCell recordId={r.id} hasPhoto={r.has_clock_out_photo} which="out" onOpen={setLightbox} onError={setError} /></td>
          </tr>
        ))}
      </tbody>
    </table></div>
  );

  const handlePhotoPick = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setError("");
    try {
      const dataUrl = await compressImageFile(file);
      setPendingPhoto(dataUrl);
      setPendingPhotoName(file.name);
    } catch (err) {
      setError(err.message);
    }
  };

  const clearPendingPhoto = () => {
    setPendingPhoto(null);
    setPendingPhotoName("");
  };

  const punch = async (endpoint) => {
    setBusy(true);
    setBusyLabel("Working…");
    setError("");
    try {
      if (faceRecognitionEnabled) {
        if (!employee?.photo) {
          setError("Facial verification is on, but you have no profile photo on file yet — ask HR to add one before you can clock in/out.");
          return;
        }
        if (!pendingPhoto) {
          setError("Facial verification is on — attach a photo of yourself before clocking in/out.");
          return;
        }
        setBusyLabel("Verifying face…");
        // face-api.js is large: fetch it only when a selfie is actually checked.
        const { compareFaces } = await import("../faceRecognition");
        const result = await compareFaces(employee.photo, pendingPhoto);
        if (!result.match) {
          setError(result.reason || "Your attached photo doesn't match your profile photo — clock-in/out denied.");
          return;
        }
      }

      setBusyLabel("Working…");
      const loc = await getPosition();
      if (!loc) {
        const proceed = confirm(
          "Couldn't get your location (GPS denied or unavailable). Continue without recording location?"
        );
        if (!proceed) return;
      }
      await api.post(`/attendance/${endpoint}`, { ...(loc || {}), photo: pendingPhoto || undefined });
      clearPendingPhoto();
      load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Attendance</h1>
          <p className="subtitle">
            {isHr ? "Team attendance records with clock-in/out locations" : "Clock in and out — your GPS location is recorded"} (times in GMT+8, Philippine time)
          </p>
        </div>
        {!isHr && (
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              capture="user"
              onChange={handlePhotoPick}
              style={{ display: "none" }}
            />
            {pendingPhoto ? (
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <img
                  src={pendingPhoto}
                  alt="Attached proof"
                  style={{ width: 32, height: 32, objectFit: "cover", borderRadius: 4, border: "1px solid var(--border)" }}
                />
                <span className="subtitle" style={{ maxWidth: 120, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {pendingPhotoName}
                </span>
                <button type="button" className="btn btn-sm btn-secondary" onClick={clearPendingPhoto}>
                  ✕
                </button>
              </div>
            ) : (
              <button type="button" className="btn btn-secondary" onClick={() => fileInputRef.current?.click()}>
                📎 {faceRecognitionEnabled ? "Attach selfie (required)" : "Attach photo"}
              </button>
            )}
            <button className="btn" data-tour="clock-in" onClick={() => punch("clock-in")} disabled={busy || (todayRecord && todayRecord.clock_in)}>
              {busy ? busyLabel : "Clock in"}
            </button>
            <button
              className="btn btn-secondary"
              onClick={() => punch("clock-out")}
              disabled={busy || !todayRecord || todayRecord.clock_out}
            >
              {busy ? busyLabel : "Clock out"}
            </button>
          </div>
        )}
      </div>

      {/* The page holds separate things; show one at a time. Attendance first. */}
      <PageTabs
        label="Attendance page sections"
        tabs={tabs.map((t) => (t.key === "dtr" ? { ...t, count: dtrWaiting } : t))}
        active={tab}
        onSelect={showTab}
      />

      {error && <div className="error-banner">{error}</div>}
      {!isHr && faceRecognitionEnabled && (
        <div className="card" style={{ borderColor: "var(--warning)", color: "var(--warning)" }}>
          🔒 Facial verification is on — your attached photo must match your profile photo to clock in/out.
        </div>
      )}

      {tab === "dtr" && (
        <ErrorBoundary label="DTR">
          <Suspense fallback={<div className="card"><div className="empty-state">Loading…</div></div>}>
            <DtrSection onWaiting={(n) => setDtrWaiting(Number(n) || 0)} />
          </Suspense>
        </ErrorBoundary>
      )}

      {tab === "holidays" && <HolidayCalendar />}

      {tab === "attendance" && (
      <>
      {isHr && (
        <div className="card form-inline">
          <div className="form-row">
            <label>Filter by employee</label>
            <input
              type="text"
              placeholder="Search by name…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        </div>
      )}

      <div className="card">
        <h3 style={{ margin: "0 0 8px", fontSize: "calc(14px * var(--font-scale))" }}>
          This cut-off{" "}
          <span className="subtitle" style={{ fontWeight: 400, fontSize: "calc(12px * var(--font-scale))" }}>· {cutoffLabel}</span>
        </h3>
        {currentRows.length > 0 && attendanceTable(currentRows)}
        {!loaded && <div className="empty-state">Loading…</div>}
        {loaded && records.length === 0 && <div className="empty-state">No attendance records yet.</div>}
        {loaded && records.length > 0 && displayed.length === 0 && <div className="empty-state">No employees match your search.</div>}
        {loaded && displayed.length > 0 && currentRows.length === 0 && (
          <div className="empty-state">Nothing yet this cut-off — earlier days are under Past attendance below.</div>
        )}
      </div>

      <PastRecords
        title="Past attendance"
        count={pastRows.length}
        hint="Earlier cut-offs, kept for reference."
      >
        {() => attendanceTable(pastRows)}
      </PastRecords>

      {user.role === "hr" && (
        <ToolsDisclosure
          title="Settings"
          hint="Facial recognition, and how long selfies and DTR pages are kept."
        >
          {settingsCards}
        </ToolsDisclosure>
      )}
      </>
      )}

      {tab === "settings" && settingsCards}

      {lightbox && (
        <div className="modal-backdrop" onClick={() => setLightbox(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ textAlign: "center" }}>
            <img src={lightbox} alt="Clock-in/out proof" style={{ maxWidth: "100%", maxHeight: "70vh", borderRadius: 6 }} />
            <div className="modal-actions" style={{ justifyContent: "center", marginTop: 12 }}>
              <button type="button" className="btn btn-secondary" onClick={() => setLightbox(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
