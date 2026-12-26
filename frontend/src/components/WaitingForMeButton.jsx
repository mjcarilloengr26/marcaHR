import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api } from "../api/client";
import StatTile from "./StatTile";

// Overview: "Waiting for me". Admin, HR and Finance get it as a tile — everything this person can approve
// now, across the app, by their own role. For Admin and HR it replaced the
// company-wide "Pending leave requests" tile — leave is one of the things it
// counts. Managers and stand-ins get it as a button in the page header
// instead, beside their own tiles. Both open Approvals.
//
// mergedInTiles: who gets the tile rather than the button (owner's call).
export const mergedInTiles = (data, role) => ["admin", "hr"].includes(role) || Boolean(data?.roles?.includes("finance"));

// "2 leave · 3 payment requests · 1 DTR"
// Three kinds at most, so the tile stays the height of its neighbours.
export function whatIsWaiting(byType = []) {
  const rest = byType.slice(3).reduce((n, t) => n + t.n, 0);
  return byType
    .slice(0, 3)
    .map(({ label, n }) => {
      const word = label === "DTR" ? `DTR${n === 1 ? "" : "s"}` : label === "Leave" ? "leave" : `${label.toLowerCase()}${n === 1 ? "" : "s"}`;
      return `${n} ${word}`;
    })
    .join(" · ") + (rest ? ` · +${rest} more` : "");
}

export function useWaitingForMe() {
  const [data, setData] = useState(null);
  useEffect(() => {
    api.get("/approvals/count").then(setData).catch(() => setData(null));
  }, []);
  return data;
}

export default function WaitingForMeTile({ data }) {
  if (!data || (!data.approver && !data.count)) return null;
  const hint = data.count ? whatIsWaiting(data.by_type) : "Nothing waiting for your approval";
  return (
    <Link
      to="/approvals"
      className="stat-tile-link"
      aria-label={`Waiting for me: ${data.count} item${data.count === 1 ? "" : "s"}${data.count ? `, ${hint}` : ""}. Open Approvals.`}
      title={data.overdue ? `${data.overdue} waiting longer than the reminder limit` : "Open Approvals"}
    >
      <StatTile
        icon="inbox"
        tone="rose"
        value={data.count}
        label="Waiting for me"
        hint={hint}
        alert={data.overdue ? "danger" : undefined}
      />
    </Link>
  );
}

// Managers and stand-ins: the header button, with a counter.
export function WaitingForMeButton({ data }) {
  const navigate = useNavigate();
  if (!data || (!data.approver && !data.count)) return null;
  return (
    <button
      type="button"
      className={`btn ${data.count ? "" : "btn-secondary "}waiting-btn`}
      onClick={() => navigate("/approvals")}
      aria-label={`Waiting for me, ${data.count} item${data.count === 1 ? "" : "s"}`}
      title={data.overdue ? `${data.overdue} waiting longer than the reminder limit` : "Everything waiting for your approval"}
    >
      Waiting for me
      <span className={`tab-count${data.count ? "" : " tab-count-zero"}`}>{data.count > 99 ? "99+" : data.count}</span>
    </button>
  );
}
