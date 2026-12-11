import { useCallback, useEffect, useState } from "react";
import { api } from "../api/client";
import CardHead from "./CardHead";

// Attendance → selfie clean-up. Admins switch it on, choose how many months
// of clock-in/out selfies to keep, and whether a selfie must have been in a
// backup (the card beside this one) before it can be deleted — on by
// default. HR sees the setting but cannot change it, because switching it on
// deletes photos for good.
//
// Only the photos are deleted. The attendance record — date, times,
// location, status — stays, so payroll and reports are unaffected.
const MONTH_CHOICES = [1, 2, 3, 6, 12, 24, 36, 60, 120];

function sizeLabel(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function monthsLabel(n) {
  if (n % 12 === 0) return `${n / 12} year${n === 12 ? "" : "s"}`;
  return `${n} month${n === 1 ? "" : "s"}`;
}

function records(n) {
  return `${n.toLocaleString()} attendance record${n === 1 ? "" : "s"}`;
}

export default function SelfieCleanupSettings({ isAdmin, refreshKey = 0 }) {
  const [saved, setSaved] = useState(null); // { enabled, months, requireBackup } as stored
  const [enabled, setEnabled] = useState(false);
  const [months, setMonths] = useState(3);
  const [requireBackup, setRequireBackup] = useState(true);
  const [waiting, setWaiting] = useState(null); // past the keep period, not backed up
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    api
      .get("/attendance/settings")
      .then((s) => {
        const stored = {
          enabled: Boolean(s.selfie_cleanup_enabled),
          months: s.selfie_keep_months || 3,
          requireBackup: s.selfie_require_backup !== false,
        };
        setSaved(stored);
        setEnabled(stored.enabled);
        setMonths(stored.months);
        setRequireBackup(stored.requireBackup);
      })
      .catch((err) => setError(err.message));
  }, []);

  // How many selfies are held back for want of a backup, under the saved
  // setting. Refreshed when a backup finishes (refreshKey).
  const loadWaiting = useCallback(() => {
    if (!isAdmin || !saved?.enabled || !saved.requireBackup) {
      setWaiting(null);
      return;
    }
    api
      .get(`/attendance/settings/selfie-cleanup/preview?months=${saved.months}&require_backup=true`)
      .then((p) => setWaiting(p.notBackedUp))
      .catch(() => setWaiting(null));
  }, [isAdmin, saved]);

  useEffect(() => {
    loadWaiting();
  }, [loadWaiting, refreshKey]);

  if (!saved) return null;
  const dirty = enabled !== saved.enabled || months !== saved.months || requireBackup !== saved.requireBackup;
  const choices = MONTH_CHOICES.includes(months) ? MONTH_CHOICES : [...MONTH_CHOICES, months].sort((a, b) => a - b);

  const save = async () => {
    setError("");
    setNotice("");
    setSaving(true);
    try {
      if (enabled) {
        // Show what is about to go before anything is deleted.
        const p = await api.get(
          `/attendance/settings/selfie-cleanup/preview?months=${months}&require_backup=${requireBackup}`
        );
        const now =
          p.photos > 0
            ? `${p.photos} selfie photo${p.photos === 1 ? "" : "s"} from ${records(p.records)} dated before ${p.cutoff} (about ${sizeLabel(p.bytes)}) will be deleted now`
            : `No selfies are ready to delete yet, so nothing is deleted now`;
        const held =
          requireBackup && p.notBackedUp > 0
            ? `\n\n${records(p.notBackedUp)} older than ${monthsLabel(months)} have not been backed up, so they are kept until they are in a backup.`
            : "";
        const unsafe = !requireBackup
          ? "\n\nSelfies will be deleted whether or not they have been backed up."
          : "";
        const ok = window.confirm(
          `Keep selfies for ${monthsLabel(months)}, then delete them automatically?\n\n` +
            `${now}, and from then on each selfie is deleted once it is ${monthsLabel(months)} old` +
            `${requireBackup ? " and has been backed up" : ""}.${held}${unsafe}\n\n` +
            "Deleted photos cannot be recovered. The attendance records themselves (times, location, status) are kept."
        );
        if (!ok) return;
      }
      const r = await api.put("/attendance/settings/selfie-cleanup", {
        enabled,
        keep_months: months,
        require_backup: requireBackup,
      });
      setSaved({ enabled: r.selfie_cleanup_enabled, months: r.selfie_keep_months, requireBackup: r.selfie_require_backup });
      if (!r.selfie_cleanup_enabled) setNotice("Selfie clean-up is off. No photos will be deleted.");
      else if (r.result?.deleted) setNotice(`Saved. Selfies were removed from ${records(r.result.deleted)} dated before ${r.result.cutoff}.`);
      else setNotice(`Saved. Selfies will be deleted once they are ${monthsLabel(r.selfie_keep_months)} old${r.selfie_require_backup ? " and backed up" : ""}.`);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const status = saved.enabled
    ? `On — clock-in/out selfies are deleted once they are ${monthsLabel(saved.months)} old${
        saved.requireBackup ? " and have been backed up" : ", backed up or not"
      }. Attendance records are kept.`
    : "Off — clock-in/out selfies are kept forever. Turn on to delete them automatically after a set time.";

  return (
    <div className="card">
      <CardHead icon="camera" tone="amber" title="Selfie clean-up" subtitle={status} />
      {error && <div className="error-banner">{error}</div>}
      {notice && <div className="success-banner">{notice}</div>}
      {waiting > 0 && (
        <div className="warning-banner">
          {records(waiting)} older than {monthsLabel(saved.months)} are waiting for a backup before their selfies can be
          deleted. Download one from the backup card.
        </div>
      )}
      {isAdmin ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
            <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
              Delete selfies automatically
            </label>
            <div className="form-row" style={{ margin: 0 }}>
              <label htmlFor="selfie-keep">Keep for</label>
              <select id="selfie-keep" value={months} onChange={(e) => setMonths(Number(e.target.value))} disabled={!enabled}>
                {choices.map((m) => (
                  <option key={m} value={m}>
                    {monthsLabel(m)}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input
              type="checkbox"
              checked={requireBackup}
              onChange={(e) => setRequireBackup(e.target.checked)}
              disabled={!enabled}
            />
            Only delete selfies that have been backed up
          </label>
          <div>
            <button type="button" className="btn" onClick={save} disabled={!dirty || saving}>
              {saving ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      ) : (
        <p className="subtitle" style={{ margin: 0 }}>Only an admin can change this.</p>
      )}
    </div>
  );
}
