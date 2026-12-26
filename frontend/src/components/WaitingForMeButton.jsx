import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../api/client";

// Overview: "Waiting for me" with a counter, for anyone who approves
// anything (Admin, HR, Finance, managers, a stand-in). The count follows each
// person's own role — the same list the Approvals page shows.
export default function WaitingForMeButton() {
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  useEffect(() => {
    api.get("/approvals/count").then(setData).catch(() => setData(null));
  }, []);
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
