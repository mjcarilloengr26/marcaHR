import { useCallback, useEffect, useState } from "react";
import { api, downloadFile } from "../api/client";
import { useAppSettings } from "../context/AppSettingsContext";
import CardHead from "./CardHead";

// "Back up to this computer" for clock-in/out selfies (Attendance) and
// expense receipts (Expenses). Downloads one ZIP — photos in a folder per
// month, named by date and person, plus index.csv listing every file
// against its record — through the browser's normal download, so it lands
// in the Downloads folder or wherever the admin chooses to save it.
//
// "What's new" picks up everything since the last backup, which is the
// one to run before the selfie clean-up: with "only delete what is backed
// up" on, a selfie is never deleted until it has been in one of these.
const TEXT = {
  selfies: {
    title: "Back up selfies to this computer",
    what: "clock-in/out selfies",
    unit: "photo",
  },
  receipts: {
    title: "Back up receipts to this computer",
    what: "expense receipts",
    unit: "receipt",
  },
  dtr: {
    title: "Back up DTRs to this computer",
    what: "DTR pages",
    unit: "page",
  },
};

function sizeLabel(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function plural(n, word) {
  return `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;
}

export default function PhotoBackupCard({ kind, onBackedUp }) {
  const { formatDateTime } = useAppSettings();
  const text = TEXT[kind];
  const today = new Date().toLocaleDateString("en-CA");
  const [scope, setScope] = useState("new");
  const [from, setFrom] = useState(`${today.slice(0, 4)}-01-01`);
  const [to, setTo] = useState(today);
  const [summary, setSummary] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const query = scope === "new" ? "scope=new" : `scope=range&from=${from}&to=${to}`;

  const loadSummary = useCallback(() => {
    if (scope === "range" && (!from || !to || from > to)) {
      setSummary(null);
      return;
    }
    api
      .get(`/backups/${kind}/summary?${query}`)
      .then(setSummary)
      .catch((err) => setError(err.message));
  }, [kind, query, scope, from, to]);

  useEffect(() => {
    loadSummary();
  }, [loadSummary]);

  const download = async () => {
    setError("");
    setNotice("");
    setBusy(true);
    try {
      await downloadFile(`/backups/${kind}?${query}`, `marca-${kind}-backup-${today}.zip`);
      setNotice(
        `Downloaded ${plural(summary?.files || 0, text.unit)} as a ZIP. Keep it somewhere safe — an external drive or a shared folder, not only this computer.`
      );
      loadSummary();
      onBackedUp?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const last = summary?.lastBackupAt ? `Last backup: ${formatDateTime(summary.lastBackupAt)}.` : "No backup taken yet.";

  return (
    <div className="card">
      <CardHead
        icon="inbox"
        tone="teal"
        title={text.title}
        subtitle={`Downloads the ${text.what} as one ZIP file — a folder per month, plus an index spreadsheet. ${last}`}
      />
      {error && <div className="error-banner">{error}</div>}
      {notice && <div className="success-banner">{notice}</div>}

      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <input type="radio" name={`backup-${kind}`} checked={scope === "new"} onChange={() => setScope("new")} />
          Everything not backed up yet
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <input type="radio" name={`backup-${kind}`} checked={scope === "range"} onChange={() => setScope("range")} />
          Dated from
          <input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} disabled={scope !== "range"} aria-label="From date" />
          to
          <input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} disabled={scope !== "range"} aria-label="To date" />
        </label>

        <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <button type="button" className="btn" onClick={download} disabled={busy || !summary || summary.files === 0}>
            {busy ? "Preparing download…" : "Download backup"}
          </button>
          <span className="subtitle" style={{ margin: 0 }}>
            {!summary
              ? scope === "range" && from > to
                ? "The from date is after the to date."
                : "Counting…"
              : summary.files === 0
                ? scope === "new"
                  ? `Everything is already backed up.`
                  : `No ${text.what} in that range.`
                : `${plural(summary.files, text.unit)}, about ${sizeLabel(summary.bytes)}${
                    summary.oldest ? ` · ${summary.oldest} to ${summary.newest}` : ""
                  }`}
          </span>
        </div>
      </div>
    </div>
  );
}
