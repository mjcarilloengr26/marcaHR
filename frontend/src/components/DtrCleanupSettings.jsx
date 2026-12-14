import { useCallback, useEffect, useState } from "react";
import { api } from "../api/client";
import CardHead from "./CardHead";

// Attendance → DTR clean-up. Admins choose how long DTR pictures are kept
// after their cut-off ends (6 months by default, on by default) and whether
// a page must have been in a backup first. HR sees it read-only. Only the
// pictures are deleted; the record that the DTR was sent and approved stays.

function sizeLabel(bytes) {
  if (!bytes) return "0 KB";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function monthsLabel(n) {
  if (n % 12 === 0) return `${n / 12} year${n === 12 ? "" : "s"}`;
  return `${n} month${n === 1 ? "" : "s"}`;
}

export default function DtrCleanupSettings({ isAdmin, refreshKey = 0 }) {
  const [saved, setSaved] = useState(null);
  const [enabled, setEnabled] = useState(true);
  const [months, setMonths] = useState(6);
  const [requireBackup, setRequireBackup] = useState(false);
  const [waiting, setWaiting] = useState(0);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(() => {
    api
      .get("/dtr/settings")
      .then((s) => {
        const stored = { enabled: s.enabled, months: s.keepMonths, requireBackup: s.requireBackup };
        setSaved(stored);
        setEnabled(stored.enabled);
        setMonths(stored.months);
        setRequireBackup(stored.requireBackup);
        setWaiting(s.requireBackup ? s.preview?.notBackedUp || 0 : 0);
      })
      .catch((err) => setError(err.message));
  }, []);
  useEffect(() => {
    load();
  }, [load, refreshKey]);

  if (!saved) return error ? <div className="card"><div className="error-banner" style={{ margin: 0 }}>{error}</div></div> : null;
  const CHOICES = [1, 2, 3, 6, 12, 24, 36, 60, 120];
  const choices = CHOICES.includes(months) ? CHOICES : [...CHOICES, months].sort((a, b) => a - b);
  const dirty = enabled !== saved.enabled || months !== saved.months || requireBackup !== saved.requireBackup;

  const save = async () => {
    setError("");
    setNotice("");
    setSaving(true);
    try {
      if (enabled) {
        const p = await api.get(`/dtr/settings/preview?months=${months}&require_backup=${requireBackup}`);
        const now =
          p.pages > 0
            ? `${p.pages} DTR page${p.pages === 1 ? "" : "s"} from ${p.submissions} DTR${p.submissions === 1 ? "" : "s"} for cut-offs that ended before ${p.cutoff} (about ${sizeLabel(p.bytes)}) will be deleted now`
            : "No DTRs are old enough to delete yet, so nothing is deleted now";
        const ok = window.confirm(
          `Keep DTR pictures for ${monthsLabel(months)} after their cut-off, then delete them automatically?\n\n` +
            `${now}.${requireBackup ? " Pages that have not been in a backup are kept until they are." : ""}\n\n` +
            "Deleted pictures cannot be recovered. The record that each DTR was sent and approved is kept."
        );
        if (!ok) return;
      }
      const r = await api.put("/dtr/settings", { enabled, keep_months: months, require_backup: requireBackup });
      if (!r.enabled) setNotice("DTR clean-up is off. No DTR pictures will be deleted.");
      else if (r.result?.deleted) setNotice(`Saved. ${r.result.deleted} DTR page${r.result.deleted === 1 ? " was" : "s were"} deleted.`);
      else setNotice(`Saved. DTR pictures will be deleted ${monthsLabel(r.keepMonths)} after their cut-off ends.`);
      load();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const status = saved.enabled
    ? `On — DTR pictures are deleted ${monthsLabel(saved.months)} after their cut-off ends${
        saved.requireBackup ? ", once they have been backed up" : ""
      }. The record that each DTR was sent and approved is kept.`
    : "Off — DTR pictures are kept forever.";

  return (
    <div className="card">
      <CardHead icon="clipboard" tone="amber" title="DTR clean-up" subtitle={status} />
      {error && <div className="error-banner">{error}</div>}
      {notice && <div className="success-banner">{notice}</div>}
      {waiting > 0 && (
        <div className="warning-banner">
          {waiting} DTR page{waiting === 1 ? " is" : "s are"} past {monthsLabel(saved.months)} and waiting for a backup before
          {waiting === 1 ? " it" : " they"} can be deleted.
        </div>
      )}
      {isAdmin ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
            <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
              Delete DTR pictures automatically
            </label>
            <div className="form-row" style={{ margin: 0 }}>
              <label htmlFor="dtr-keep">Keep for</label>
              <select id="dtr-keep" value={months} onChange={(e) => setMonths(Number(e.target.value))} disabled={!enabled}>
                {choices.map((m) => (
                  <option key={m} value={m}>
                    {monthsLabel(m)}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input type="checkbox" checked={requireBackup} onChange={(e) => setRequireBackup(e.target.checked)} disabled={!enabled} />
            Only delete DTRs that have been backed up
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
