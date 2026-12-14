import { useCallback, useEffect, useState } from "react";
import { api } from "../api/client";
import CardHead from "./CardHead";

// The company's holiday calendar, on the Attendance page (Attendance →
// Holidays). Holidays are not working days: attendance does not expect anyone
// on them, and work on one counts as extended hours on the leaderboard.
//
// The list starts folded for everyone and opens with a button, so it is there
// when wanted without being something people watch. Admin and HR get their
// tools (the Philippine preset, adding one, removing one) in the same fold.

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const dayOf = (d) => DAYS[new Date(`${d}T00:00:00Z`).getUTCDay()];
const fmtDate = (d) =>
  d ? new Date(`${String(d).slice(0, 10)}T00:00:00Z`).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" }) : "—";

export default function HolidayCalendar() {
  const [year, setYear] = useState(new Date().getFullYear());
  const [data, setData] = useState(null);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ date: "", name: "", kind: "regular" });
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    () =>
      api
        .get(`/holidays?year=${year}`)
        .then(setData)
        .catch((err) => setError(err.message)),
    [year]
  );
  useEffect(() => {
    load();
  }, [load]);

  const list = data?.holidays || [];
  const years = data?.years?.length ? data.years : [year];
  const manage = data?.can_manage && open;

  async function run(fn) {
    setError("");
    setNote("");
    setBusy(true);
    try {
      await fn();
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {error && <div className="error-banner">{error}</div>}
      {note && <div className="lb-note">{note}</div>}
      <div className="card">
        <CardHead
          icon="calendar"
          tone="rose"
          title={`Holiday calendar ${year}`}
          subtitle="Holidays are not counted as working days, and work on a holiday counts as extended hours."
        >
          <select aria-label="Year" value={year} onChange={(e) => setYear(Number(e.target.value))}>
            {years.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
          <button type="button" className="btn btn-secondary" aria-expanded={open} aria-controls="holiday-list" onClick={() => setOpen(!open)} disabled={!data}>
            {open ? "Hide holidays" : `Show holidays${data ? ` (${list.length})` : ""}`}
          </button>
          {manage && (
            <button
              className="btn btn-secondary"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  const r = await api.post("/holidays/preset", { year });
                  setNote(
                    r.added
                      ? `Added ${r.added} Philippine national holiday${r.added === 1 ? "" : "s"} for ${year}. Check them against this year's proclamation, and add Eid'l Fitr, Eid'l Adha and any special days declared.`
                      : `The Philippine national holidays for ${year} are already in the calendar.`
                  );
                })
              }
            >
              {busy ? "Working…" : `Add Philippine holidays for ${year}`}
            </button>
          )}
        </CardHead>
        {manage && (
          <form
            className="lb-holiday-add"
            onSubmit={(e) => {
              e.preventDefault();
              run(async () => {
                await api.post("/holidays", form);
                setForm({ date: "", name: "", kind: form.kind });
              });
            }}
          >
            <input type="date" aria-label="Date" value={form.date} required onChange={(e) => setForm({ ...form, date: e.target.value })} />
            <input aria-label="Holiday name" placeholder="Name, e.g. Eid'l Fitr" value={form.name} required maxLength={120} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <select aria-label="Kind" value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
              <option value="regular">Regular holiday</option>
              <option value="special">Special non-working day</option>
            </select>
            <button className="btn" disabled={busy}>
              Add
            </button>
          </form>
        )}
        {!open ? null : list.length === 0 ? (
          <div className="empty-state" id="holiday-list">
            No holidays in the calendar for {year} yet.
          </div>
        ) : (
          <div className="table-wrap" id="holiday-list">
            <table>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Holiday</th>
                  <th>Kind</th>
                  {manage && <th aria-label="Remove" />}
                </tr>
              </thead>
              <tbody>
                {list.map((h) => (
                  <tr key={h.id}>
                    <td>
                      {dayOf(h.date)} {fmtDate(h.date)}
                    </td>
                    <td>{h.name}</td>
                    <td>{h.kind === "special" ? "Special non-working" : "Regular"}</td>
                    {manage && (
                      <td>
                        <button
                          className="link-btn"
                          onClick={() => window.confirm(`Remove ${h.name} (${fmtDate(h.date)}) from the calendar?`) && run(() => api.delete(`/holidays/${h.id}`))}
                        >
                          Remove
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
