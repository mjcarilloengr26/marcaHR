import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { api, downloadFile } from "../api/client";
import { useAuth } from "../context/AuthContext";
import CardHead from "../components/CardHead";
import PageTabs from "../components/PageTabs";
import { RatingPicker } from "../components/Appraisal";
import AwardBadges, { refreshBadges } from "../components/AwardBadges";
import { printCertificate, printCertificates } from "../components/AwardCertificate";
import { useAppSettings } from "../context/AppSettingsContext";

// Leaderboard — the year's standings and the year-end awards.
//
// Every active employee is scored 0–100 on four parts (the weights are HR's,
// per year): the Performance Review score, attendance and punctuality from the
// clock-ins, the manager's assessment (initiative, accuracy, skills, loyalty…)
// and extended hours (overtime, rest days — Sundays included — and holidays).
// The scoring itself is in backend services/leaderboard.js.
//
// HR sees everyone, publishes the awards (from the suggested winners or by
// hand), makes award categories with their own criteria, and sets the
// weights. The holiday calendar the scores rely on is on the Attendance page
// (Attendance → Holidays). Managers rate their people and nominate them
// for the categories. Everyone sees their own scorecard and the published
// awards; the ranking only when HR shows it. A published award is a badge
// beside the winner's name for a year.

const fmt = (n) => (n === null || n === undefined ? "—" : Number(n).toFixed(1));
const hrs = (n) => `${Number(n || 0).toLocaleString(undefined, { maximumFractionDigits: 1 })} h`;
const MEDALS = ["🥇", "🥈", "🥉"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const dayOf = (d) => DAYS[new Date(`${d}T00:00:00Z`).getUTCDay()];
const fmtDate = (d) =>
  d ? new Date(`${String(d).slice(0, 10)}T00:00:00Z`).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" }) : "—";

function Bar({ value }) {
  if (value === null || value === undefined) return <span className="lb-none">—</span>;
  return (
    <span className="lb-score">
      <span className="lb-score-num">{fmt(value)}</span>
      <span className="lb-bar" aria-hidden="true">
        <span style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
      </span>
    </span>
  );
}

export default function Leaderboard() {
  const { user } = useAuth();
  const isHr = user.role === "admin" || user.role === "hr";
  const navigate = useNavigate();
  const params = useParams();
  const [year, setYear] = useState(new Date().getFullYear());
  const [data, setData] = useState(null);
  const [error, setError] = useState("");

  const load = useCallback(() => {
    setError("");
    return api
      .get(`/leaderboard?year=${year}`)
      .then(setData)
      .catch((err) => setError(err.message));
  }, [year]);
  useEffect(() => {
    load();
  }, [load]);
  // The holiday calendar moved to the Attendance page; old links follow it.
  useEffect(() => {
    if (params.tab === "holidays") navigate("/attendance/holidays", { replace: true });
  }, [params.tab, navigate]);

  const tabs = useMemo(() => {
    if (!data) return [];
    const list = [];
    if (data.can_manage) list.push({ key: "standings", label: "🏆 Standings" });
    else list.push({ key: "mine", label: "🙋 My year" });
    // Plain staff are not shown the awards list; HR and managers are.
    if (data.can_manage || data.can_rate) list.push({ key: "awards", label: "🎖️ Awards" });
    if (data.can_rate) list.push({ key: "ratings", label: "📝 Ratings & nominations" });
    if (data.can_manage) list.push({ key: "categories", label: "🗂️ Awards & recognition" });
    if (data.can_manage) list.push({ key: "settings", label: "⚙️ Settings" });
    return list;
  }, [data]);
  const tab = tabs.some((t) => t.key === params.tab) ? params.tab : tabs[0]?.key;
  const years = data?.years?.length ? data.years : [year];

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>Leaderboard</h1>
          <p className="subtitle">
            {isHr
              ? "The year's standings and the year-end awards: performance, attendance, the manager's assessment and extended hours"
              : data && !data.can_rate
                ? "Your score for the year so far"
                : "Your year so far, and the year-end awards"}
          </p>
        </div>
        {data?.can_manage && (
          <div className="apr-head-actions">
            <button
              className="btn btn-secondary"
              onClick={() => downloadFile(`/leaderboard/export?year=${year}`, `Leaderboard ${year}.xlsx`).catch((e) => setError(e.message))}
            >
              Export to Excel
            </button>
          </div>
        )}
      </div>

      {tabs.length > 0 && (
        <PageTabs label="Leaderboard" tabs={tabs} active={tab} onSelect={(k) => navigate(k === tabs[0].key ? "/leaderboard" : `/leaderboard/${k}`)} />
      )}

      <div className="apr-year">
        <label htmlFor="lb-year">Year</label>
        <select id="lb-year" value={year} onChange={(e) => setYear(Number(e.target.value))}>
          {years.map((y) => (
            <option key={y} value={y}>
              {y}
            </option>
          ))}
        </select>
      </div>

      {error && <div className="error-banner">{error}</div>}

      {!data ? (
        <div className="page-loading">Loading…</div>
      ) : tab === "standings" ? (
        <Standings data={data} reload={load} />
      ) : tab === "mine" ? (
        <MyYear data={data} />
      ) : tab === "awards" ? (
        <Awards data={data} year={year} reload={load} />
      ) : tab === "ratings" ? (
        <Ratings data={data} year={year} reload={load} />
      ) : tab === "categories" ? (
        <Categories catalog={data.catalog} reload={load} />
      ) : tab === "settings" ? (
        <Settings key={year} data={data} year={year} reload={load} />
      ) : null}
    </div>
  );
}

// --- how the scores are worked out ------------------------------------------

function Basis({ data }) {
  const b = data.basis;
  return (
    <details className="lb-basis">
      <summary>How the scores are worked out</summary>
      <ul>
        <li>
          <strong>Overall</strong> ={" "}
          {data.parts
            .filter((p) => p.weight > 0)
            .map((p) => `${p.label} ${p.weight}%`)
            .join(" + ")}
          . Someone still waiting for a part that counts is listed after the ranked people.
        </li>
        <li>
          <strong>Performance review</strong>: the annual review once the evaluator has sent it (or the average of the year's other
          reviews), score ÷ 5 × 100.
        </li>
        <li>
          <strong>Attendance</strong>: 70 × days present ÷ days due + 30 × on-time share. Counted {fmtDate(b.counted_from)} to{" "}
          {fmtDate(b.counted_to)}, Monday to Friday on {b.company_days} working days; {b.holidays} holiday{b.holidays === 1 ? "" : "s"} (from the holiday calendar under
          Attendance → Holidays) and days nobody worked are not counted. Approved leave is excused. Late = clocked in after {b.late_after}.
        </li>
        <li>
          <strong>Manager's assessment</strong>: the manager's 1–5 ratings ({data.settings.criteria.map((c) => c.label).join(", ")}),
          average ÷ 5 × 100.
        </li>
        <li>
          <strong>Extended hours</strong>: overtime from {b.overtime_window} on working days, plus every hour worked on a Saturday, Sunday
          or holiday (less an hour's break past five hours). The most in the company scores 100
          {b.top_extra_hours ? ` (${hrs(b.top_extra_hours)} this year)` : ""}; the rest in proportion.
        </li>
        {b.min_months > 0 && (
          <li>
            <strong>Awards</strong>: only people with at least {b.min_months} months with the company by 31 December can win. Newer people are
            scored and ranked, but not suggested or awarded yet.
          </li>
        )}
      </ul>
    </details>
  );
}

// --- HR: everyone's standings -------------------------------------------------

function Standings({ data, reload }) {
  const [open, setOpen] = useState(null);
  const ranked = data.rows.filter((r) => r.rank !== null);
  const weight = Object.fromEntries(data.parts.map((p) => [p.key, p.weight]));
  const head = (key, label) => (
    <th className="num" title={weight[key] ? `${weight[key]}% of the overall score` : "Not counted this year"}>
      {label}
      <span className="lb-weight">{weight[key] ? `${weight[key]}%` : "not counted"}</span>
    </th>
  );
  return (
    <>
      {ranked.length > 0 && (
        <div className="lb-podium">
          {ranked.slice(0, 3).map((r, i) => (
            <div key={r.employee_id} className="card lb-podium-card" data-place={r.rank}>
              <div className="lb-medal" aria-hidden="true">
                {MEDALS[r.rank - 1] || "🏅"}
              </div>
              <div className="lb-podium-name">{r.name}</div>
              <div className="subtitle">{[r.position, r.department].filter(Boolean).join(" · ")}</div>
              <div className="lb-podium-score">
                {fmt(r.overall)}
                <span>overall · rank {r.rank}</span>
              </div>
              <AwardBadges employeeId={r.employee_id} compact />
              {i === 0 && ranked.length > 1 && ranked[1].overall === r.overall && <div className="subtitle">Tied</div>}
            </div>
          ))}
        </div>
      )}

      {/* card-wide: on a narrow desktop the standings table is wider than the
          page, and the card has to grow with it or the Details buttons sit
          outside it. */}
      <div className="card card-wide">
        <CardHead icon="trend" tone="violet" title={`Standings ${data.year}`} subtitle={`${ranked.length} ranked of ${data.rows.length} active employees`} />
        <Basis data={data} />
        {data.rows.length === 0 ? (
          <div className="empty-state">No active employees.</div>
        ) : (
          <div className="table-wrap">
            <table className="lb-table">
              <thead>
                <tr>
                  <th className="num">Rank</th>
                  <th>Employee</th>
                  <th className="num">Overall</th>
                  {head("performance", "Performance")}
                  {head("attendance", "Attendance")}
                  {head("manager", "Manager")}
                  {head("extra", "Extended hours")}
                  <th aria-label="Details" />
                </tr>
              </thead>
              <tbody>
                {data.rows.map((r) => (
                  <RowWithDetail key={r.employee_id} r={r} reload={reload} open={open === r.employee_id} toggle={() => setOpen(open === r.employee_id ? null : r.employee_id)} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <RestDayWork rows={data.rows} subtitle="Who clocked in on a holiday, a Saturday or a Sunday this year" />
    </>
  );
}

function RowWithDetail({ r, reload, open, toggle }) {
  return (
    <>
      <tr data-unranked={r.rank === null ? "1" : undefined}>
        <td className="num lb-rank">{r.rank ? <>{MEDALS[r.rank - 1] || r.rank}</> : "—"}</td>
        <td>
          <div className="lb-name">
            {r.name} <AwardBadges employeeId={r.employee_id} compact />
          </div>
          <div className="subtitle">{[r.position, r.department].filter(Boolean).join(" · ")}</div>
          {r.award_eligible === false && <div className="lb-waiting">Not eligible for awards yet — {fmtDate(r.eligible_from)}</div>}
        </td>
        <td className="num">
          {r.overall !== null ? <strong className="lb-overall">{fmt(r.overall)}</strong> : <span className="lb-waiting">Waiting for {r.missing.join(" and ")}</span>}
        </td>
        <td className="num">
          <Bar value={r.performance} />
        </td>
        <td className="num">
          <Bar value={r.attendance} />
        </td>
        <td className="num">
          <Bar value={r.manager} />
        </td>
        <td className="num">
          <Bar value={r.extra} />
          {r.extra_hours > 0 && <div className="subtitle">{hrs(r.extra_hours)}</div>}
        </td>
        <td>
          <button className="link-btn" onClick={toggle} aria-expanded={open}>
            {open ? "Hide" : "Details"}
          </button>
        </td>
      </tr>
      {open && (
        <tr className="lb-detail-row">
          <td colSpan={8}>
            <Breakdown r={r} />
            <ExplainDays person={r} onSaved={reload} />
          </td>
        </tr>
      )}
    </>
  );
}

// The four parts of one person's score, with what is behind each.
// hideExtra: plain staff are not shown the hours behind their extended-hours score.
function Breakdown({ r, hideExtra = false }) {
  const due = r.days_expected - r.days_leave;
  return (
    <div className="lb-breakdown">
      <div>
        <h4>📈 Performance review</h4>
        {r.review_score !== null ? (
          <p>
            {r.review_score} of 5 — {r.review_band}
            <br />
            <span className="subtitle">{r.review_basis}</span>
          </p>
        ) : (
          <p className="subtitle">No review sent yet this year.</p>
        )}
      </div>
      <div>
        <h4>🕗 Attendance</h4>
        {r.days_expected ? (
          <p>
            {r.days_present} of {due} days present{r.days_leave ? ` (${r.days_leave} on leave)` : ""}
            <br />
            {r.absences} absent · {r.lates} late{r.late_minutes ? ` (${r.late_minutes} min)` : ""} · {fmt(r.punctuality)}% on time
            {r.justified?.length > 0 && (
              <>
                <br />
                <span className="subtitle">{r.justified.length} day{r.justified.length === 1 ? "" : "s"} explained by a manager or HR</span>
              </>
            )}
            {r.no_clock_out ? (
              <>
                <br />
                <span className="subtitle">{r.no_clock_out} day(s) with no clock-out</span>
              </>
            ) : null}
          </p>
        ) : (
          <p className="subtitle">No working days counted yet.</p>
        )}
      </div>
      <div>
        <h4>👍 Manager's assessment</h4>
        {r.manager !== null ? (
          <p>
            {r.manager_average} of 5{r.manager_rated_by ? ` — rated by ${r.manager_rated_by}` : ""}
            {r.manager_comment && (
              <>
                <br />
                <span className="subtitle">“{r.manager_comment}”</span>
              </>
            )}
          </p>
        ) : (
          <p className="subtitle">Not rated yet{r.manager_name ? ` — ${r.manager_name} rates them` : ""}.</p>
        )}
      </div>
      {!hideExtra && (
        <div>
          <h4>💪 Extended hours</h4>
          <p>
            {hrs(r.extra_hours)} in all
            <br />
            Overtime {hrs(r.overtime_hours)}
            <br />
            {r.sundays_worked} Sunday{r.sundays_worked === 1 ? "" : "s"} and {r.saturdays_worked} Saturday{r.saturdays_worked === 1 ? "" : "s"} worked ({hrs(r.rest_day_hours)})
            <br />
            {r.holidays_worked} holiday{r.holidays_worked === 1 ? "" : "s"} worked ({hrs(r.holiday_hours)})
          </p>
        </div>
      )}
    </div>
  );
}

// --- staff: their own year ----------------------------------------------------

function MyYear({ data }) {
  const me = data.me;
  if (!me) return <div className="card empty-state">Your account is not linked to an employee record, so there is no scorecard to show.</div>;
  const mine = data.awards.filter((a) => Number(a.employee_id) === Number(me.employee_id));
  const weight = Object.fromEntries(data.parts.map((p) => [p.key, p.weight]));
  // Plain staff see their own score, not the weights or criteria behind it.
  const staff = !data.can_manage && !data.can_rate;
  const tiles = [
    { key: "performance", label: "Performance review", icon: "📈" },
    { key: "attendance", label: "Attendance", icon: "🕗" },
    { key: "manager", label: "Manager's assessment", icon: "👍" },
    { key: "extra", label: "Extended hours", icon: "💪" },
  ].filter((t) => !(staff && t.key === "extra")); // plain staff are not shown their extended-hours score
  return (
    <>
      <div className="card lb-me">
        <div className="lb-me-overall">
          <div className="lb-me-num">{fmt(me.overall)}</div>
          <div>
            <strong>Your overall score for {data.year}</strong>
            <div className="subtitle">
              {me.overall === null
                ? `Waiting for your ${me.missing.join(" and ")}.`
                : data.ranking
                  ? `Rank ${me.rank} of ${data.ranked_count}.`
                  : "Out of 100. The ranking is shared at year end."}
            </div>
            <AwardBadges employeeId={me.employee_id} />
          </div>
        </div>
        <div className="lb-me-tiles">
          {tiles.map((t) => (
            <div key={t.key} className="lb-me-tile" data-off={weight[t.key] ? undefined : "1"}>
              <div className="lb-me-tile-head">
                <span aria-hidden="true">{t.icon}</span> {t.label}
                {staff ? (
                  !weight[t.key] && <span className="lb-weight">not counted</span>
                ) : (
                  <span className="lb-weight">{weight[t.key] ? `${weight[t.key]}%` : "not counted"}</span>
                )}
              </div>
              <Bar value={me[t.key]} />
            </div>
          ))}
        </div>
        <Breakdown r={me} hideExtra={staff} />
      </div>

      {mine.length > 0 && (
        <div className="card">
          <CardHead icon="star" tone="amber" title="Your awards" />
          <AwardCards awards={mine} />
        </div>
      )}

      {data.ranking && (
        <div className="card">
          <CardHead icon="trend" tone="violet" title={`Ranking ${data.year}`} subtitle="Shared by HR" />
          <div className="table-wrap">
            <table className="lb-table">
              <thead>
                <tr>
                  <th className="num">Rank</th>
                  <th>Employee</th>
                  <th className="num">Overall</th>
                </tr>
              </thead>
              <tbody>
                {data.ranking.map((r) => (
                  <tr key={r.employee_id} data-me={Number(r.employee_id) === Number(me.employee_id) ? "1" : undefined}>
                    <td className="num lb-rank">{MEDALS[r.rank - 1] || r.rank}</td>
                    <td>
                      <div className="lb-name">
                        {r.name} <AwardBadges employeeId={r.employee_id} compact />
                      </div>
                      <div className="subtitle">{[r.position, r.department].filter(Boolean).join(" · ")}</div>
                    </td>
                    <td className="num">
                      <strong>{fmt(r.overall)}</strong>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {!staff && <Basis data={data} />}
    </>
  );
}

// --- awards -------------------------------------------------------------------

// HR and admin only (canManage): print the certificate, or export it as an
// editable Word file. The server refuses anyone else.
function AwardCards({ awards, onWithdraw, canManage = false, onError }) {
  const { timezone } = useAppSettings();
  const [busy, setBusy] = useState(null);
  async function exportWord(a) {
    setBusy(a.id);
    try {
      await downloadFile(`/leaderboard/awards/${a.id}/certificate`, `Certificate-${a.name}-${a.year}.docx`.replace(/\s+/g, "-"));
    } catch (err) {
      onError?.(err.message);
    } finally {
      setBusy(null);
    }
  }
  return (
    <div className="lb-awards">
      {awards.map((a) => (
        <div key={a.id} className="lb-award">
          <div className="lb-award-icon" aria-hidden="true">
            {a.icon}
          </div>
          <div className="lb-award-body">
            <div className="lb-award-title">
              {a.title}
              {a.label ? ` — ${a.label}` : ""} {a.year}
            </div>
            <div className="lb-award-winner">{a.name}</div>
            <div className="subtitle">{[a.position, a.department].filter(Boolean).join(" · ")}</div>
            {a.citation && <p className="lb-citation">“{a.citation}”</p>}
            {canManage && (
              <div className="lb-cert-actions">
                <button type="button" className="link-btn" onClick={() => printCertificate(a, { timezone })} title="Opens the certificate in a new tab to print or save as PDF">
                  🖨 Print / PDF
                </button>
                <button type="button" className="link-btn" onClick={() => exportWord(a)} disabled={busy === a.id} title="Download the certificate as an editable Word file">
                  {busy === a.id ? "Preparing…" : "⬇ Word"}
                </button>
              </div>
            )}
            {onWithdraw && (
              <button className="link-btn lb-withdraw" onClick={() => onWithdraw(a)}>
                Withdraw
              </button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

// HR and admin: the date printed on this year's certificates ("Given this
// 19th day of December 2026"), usually the awarding ceremony. Left blank, each
// certificate shows the day its award was published.
function CertificateDate({ year, value, onSaved, onError }) {
  const [date, setDate] = useState(value || "");
  const [busy, setBusy] = useState(false);
  useEffect(() => setDate(value || ""), [value]);
  async function save(next) {
    setBusy(true);
    try {
      await api.put("/leaderboard/certificate-date", { year, date: next || null });
      onSaved();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }
  const changed = (date || "") !== (value || "");
  return (
    <div className="lb-cert-date">
      <label htmlFor="lb-cert-date">Date on certificates</label>
      <input id="lb-cert-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} disabled={busy} />
      {changed && (
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => save(date)}>
          Save
        </button>
      )}
      {value && !changed && (
        <button type="button" className="link-btn" disabled={busy} onClick={() => save(null)} title="Each certificate then shows the day its award was published">
          Use publish dates
        </button>
      )}
      <span className="muted">{value ? "Printed on every certificate for this year." : "Not set: each certificate shows the day its award was published."}</span>
    </div>
  );
}

function Awards({ data, year, reload }) {
  const { timezone } = useAppSettings();
  const [publishing, setPublishing] = useState(null);
  const [error, setError] = useState("");
  // Each award carries the year's certificate date, for print and Print all.
  const published = data.awards.map((a) => ({ ...a, cert_date: data.cert_date || null }));
  const isPublished = (key, label, id) =>
    published.some((a) => a.award_key === key && (a.label || null) === (label || null) && (id === undefined || Number(a.employee_id) === Number(id)));

  async function withdraw(a) {
    if (!window.confirm(`Withdraw ${a.title}${a.label ? ` — ${a.label}` : ""} ${a.year} from ${a.name}? Their badge goes too.`)) return;
    try {
      await api.delete(`/leaderboard/awards/${a.id}`);
      refreshBadges();
      reload();
    } catch (err) {
      setError(err.message);
    }
  }

  const categories = data.categories || [];
  return (
    <>
      {error && <div className="error-banner">{error}</div>}
      <div className="card">
        <CardHead icon="star" tone="amber" title={`Awards ${year}`} subtitle="Each award shows as a badge beside the winner's name for a year from when it is published">
          {data.can_manage && (
            <>
              {published.length > 0 && (
                <button
                  className="btn btn-secondary"
                  title="Every certificate for this year in one tab, one per page, to print or save as one PDF"
                  onClick={() => printCertificates(published, { timezone })}
                >
                  🖨 Print all ({published.length})
                </button>
              )}
              <button
                className="btn btn-secondary"
                title="A blank certificate in Word, for awards given outside the portal"
                onClick={() => downloadFile("/leaderboard/certificate-template", "MARCA-Award-Certificate-Template.docx").catch((err) => setError(err.message))}
              >
                Blank certificate (Word)
              </button>
              <button className="btn" onClick={() => setPublishing({})}>
                + Publish an award
              </button>
            </>
          )}
        </CardHead>
        {data.can_manage && published.length > 0 && <CertificateDate year={year} value={data.cert_date} onSaved={reload} onError={setError} />}
        {published.length ? (
          <AwardCards awards={published} onWithdraw={data.can_manage ? withdraw : null} canManage={data.can_manage} onError={setError} />
        ) : (
          <div className="empty-state">{data.can_manage ? "Nothing published for this year yet. Pick from the suggested winners below." : "The awards for this year have not been announced yet."}</div>
        )}
      </div>

      {data.can_manage && (
        <div className="card">
          <CardHead icon="target" tone="green" title="Suggested winners" subtitle="On this year's numbers so far. Check them, then publish — with a citation saying why." />
          {data.suggestions.length === 0 ? (
            <div className="empty-state">No suggestions yet: there are no scores or nominations for this year.</div>
          ) : (
            <div className="lb-suggestions">
              {data.suggestions.map((s) => (
                <div key={s.award_key + (s.label || "")} className="lb-suggestion">
                  <div className="lb-suggestion-head">
                    <span className="lb-award-icon" aria-hidden="true">
                      {s.icon}
                    </span>
                    <div>
                      <strong>
                        {s.title}
                        {s.label ? ` — ${s.label}` : ""}
                      </strong>
                      <div className="subtitle">{s.basis}</div>
                    </div>
                  </div>
                  {s.winners.map((w) => {
                    const done = isPublished(s.award_key, s.label, w.employee_id);
                    return (
                      <div key={w.employee_id} className="lb-suggestion-winner">
                        <div>
                          <strong>{w.name}</strong>
                          <div className="subtitle">{w.why}</div>
                        </div>
                        {done ? (
                          <span className="badge badge-approved">Published</span>
                        ) : (
                          <button
                            className="btn btn-secondary"
                            onClick={() => setPublishing({ award_key: s.award_key, label: s.label, employee_id: w.employee_id, citation: w.why })}
                          >
                            Publish
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="card">
        <CardHead icon="clipboard" tone="blue" title="What each award is for" />
        <ul className="lb-catalog">
          {data.catalog.map((a) => (
            <li key={a.key}>
              <span aria-hidden="true">{a.icon}</span> <strong>{a.title}</strong> — {a.basis}
            </li>
          ))}
          {categories.map((c) => (
            <li key={c.key}>
              <span aria-hidden="true">{c.icon}</span> <strong>{c.name}</strong> — {c.description ? `${c.description} ` : ""}
              <span className="subtitle">Rated by managers on: {c.criteria.map((x) => x.label).join("; ")}.</span>
            </li>
          ))}
        </ul>
      </div>

      {publishing && (
        <PublishModal
          data={data}
          year={year}
          start={publishing}
          onClose={() => setPublishing(null)}
          onDone={() => {
            setPublishing(null);
            refreshBadges();
            reload();
          }}
        />
      )}
    </>
  );
}

function PublishModal({ data, year, start, onClose, onDone }) {
  const [form, setForm] = useState({ award_key: start.award_key || "employee_of_year", label: start.label || "", employee_id: start.employee_id || "", citation: start.citation || "" });
  const [error, setError] = useState("");
  const [joint, setJoint] = useState(false);
  const [busy, setBusy] = useState(false);
  const options = [...data.catalog.map((a) => ({ key: a.key, title: `${a.icon} ${a.title}` })), ...(data.categories || []).map((c) => ({ key: c.key, title: `${c.icon} ${c.name}` }))];
  const departments = [...new Set(data.rows.map((r) => r.department).filter(Boolean))].sort();
  const set = (k) => (e) => {
    setForm({ ...form, [k]: e.target.value });
    setJoint(false);
  };

  async function submit(e, addAnother = false) {
    e?.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api.post("/leaderboard/awards", { year, ...form, employee_id: Number(form.employee_id), add_another: addAnother });
      onDone();
    } catch (err) {
      setError(err.message);
      setJoint(/already published/i.test(err.message));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <h2>Publish an award — {year}</h2>
        <div className="form-row">
          <label htmlFor="lb-award">Award</label>
          <select id="lb-award" value={form.award_key} onChange={set("award_key")}>
            {options.map((o) => (
              <option key={o.key} value={o.key}>
                {o.title}
              </option>
            ))}
          </select>
        </div>
        {form.award_key === "department_star" && (
          <div className="form-row">
            <label htmlFor="lb-dept">Department</label>
            <select id="lb-dept" value={form.label} onChange={set("label")} required>
              <option value="">Choose…</option>
              {departments.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="form-row">
          <label htmlFor="lb-winner">Winner</label>
          <select id="lb-winner" value={form.employee_id} onChange={set("employee_id")} required>
            <option value="">Choose…</option>
            {data.rows
              .slice()
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((r) => (
                <option key={r.employee_id} value={r.employee_id} disabled={r.award_eligible === false}>
                  {r.name}
                  {r.position ? ` — ${r.position}` : ""}
                  {r.award_eligible === false ? ` (eligible from ${fmtDate(r.eligible_from)})` : ""}
                </option>
              ))}
          </select>
        </div>
        <div className="form-row">
          <label htmlFor="lb-citation">Citation</label>
          <textarea id="lb-citation" rows={3} maxLength={600} value={form.citation} onChange={set("citation")} placeholder="Why they won — read out at the awarding and shown with the badge." />
        </div>
        {error && <div className="error-banner">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          {joint ? (
            <button type="button" className="btn" disabled={busy} onClick={() => submit(null, true)}>
              Publish as a joint winner
            </button>
          ) : (
            <button className="btn" disabled={busy}>
              Publish
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

// --- manager's ratings and award nominations ----------------------------------

function RatingForm({ criteria, initial, commentLabel, onSave, onCancel }) {
  const [ratings, setRatings] = useState(initial?.ratings || {});
  const [comment, setComment] = useState(initial?.comment || "");
  const [tried, setTried] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const done = criteria.filter((c) => ratings[c.key]).length;
  const avg = done ? criteria.reduce((s, c) => s + (ratings[c.key] || 0), 0) / done : null;

  async function save(e) {
    e.preventDefault();
    setTried(true);
    if (done < criteria.length) return setError(`Rate every criterion (${criteria.length - done} to go).`);
    setBusy(true);
    setError("");
    try {
      await onSave({ ratings, comment });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="lb-rating-form" onSubmit={save}>
      <p className="subtitle">1 = Unsatisfactory · 2 = Needs improvement · 3 = Meets expectations · 4 = Exceeds · 5 = Outstanding</p>
      {criteria.map((c) => (
        <div key={c.key} className="lb-criterion">
          <div>
            <strong>{c.label}</strong>
            {c.hint && <div className="subtitle">{c.hint}</div>}
          </div>
          <RatingPicker label={c.label} value={ratings[c.key] || null} missing={tried && !ratings[c.key]} onChange={(v) => setRatings((now) => ({ ...now, [c.key]: v }))} />
        </div>
      ))}
      <div className="form-row">
        <label>{commentLabel}</label>
        <textarea rows={2} maxLength={1000} value={comment} onChange={(e) => setComment(e.target.value)} />
      </div>
      {error && <div className="error-banner">{error}</div>}
      <div className="lb-form-actions">
        <span className="subtitle">{avg !== null ? `Average so far ${avg.toFixed(2)} of 5` : ""}</span>
        <button type="button" className="btn btn-secondary" onClick={onCancel}>
          Cancel
        </button>
        <button className="btn" disabled={busy}>
          Save
        </button>
      </div>
    </form>
  );
}

function Ratings({ data, year, reload }) {
  const [editing, setEditing] = useState(null); // employee id
  const [nominating, setNominating] = useState(null); // { cat, employee_id }
  const [error, setError] = useState("");
  const people = data.rateable || [];
  const criteria = data.settings.criteria;
  const rated = people.filter((p) => p.average !== null && p.average !== undefined).length;

  return (
    <>
      {error && <div className="error-banner">{error}</div>}
      <div className="card">
        <CardHead
          icon="userCheck"
          tone="teal"
          title={`Manager's assessment ${year}`}
          subtitle={`${data.can_manage ? "HR rates anyone; a manager rates their own people." : "Rate each of the people who report to you."} ${rated} of ${people.length} rated. Counts for ${data.parts.find((p) => p.key === "manager")?.weight ?? 0}% of the overall score.`}
        />
        {people.length === 0 ? (
          <div className="empty-state">Nobody to rate.</div>
        ) : (
          <div className="lb-people">
            {people.map((p) => (
              <div key={p.employee_id} className="lb-person">
                <div className="lb-person-row">
                  <div>
                    <strong>{p.name}</strong>
                    <div className="subtitle">{[p.position, p.department].filter(Boolean).join(" · ")}</div>
                  </div>
                  <div className="lb-person-status">
                    {p.average !== null && p.average !== undefined ? (
                      <span className="badge badge-approved" title={p.rated_by ? `Rated by ${p.rated_by}` : undefined}>
                        {p.average} of 5
                      </span>
                    ) : Object.keys(p.ratings || {}).length ? (
                      <span className="badge badge-pending">New criteria to rate</span>
                    ) : (
                      <span className="badge badge-pending">Not rated</span>
                    )}
                    {editing !== p.employee_id && (
                      <button className="btn btn-secondary" onClick={() => setEditing(p.employee_id)}>
                        {p.average !== null && p.average !== undefined ? "Edit" : "Rate"}
                      </button>
                    )}
                  </div>
                </div>
                {editing === p.employee_id && (
                  <RatingForm
                    criteria={criteria}
                    initial={{ ratings: p.ratings, comment: p.comment }}
                    commentLabel="Comment (optional)"
                    onCancel={() => setEditing(null)}
                    onSave={async (body) => {
                      await api.put(`/leaderboard/ratings/${p.employee_id}`, { year, ...body });
                      setEditing(null);
                      reload();
                    }}
                  />
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="card">
        <CardHead icon="star" tone="amber" title={`Award nominations ${year}`} subtitle="Nominate your people for an award and rate them on that award's own criteria. The best average is HR's suggested winner." />
        {(data.categories || []).length === 0 ? (
          <div className="empty-state">No award categories yet.{data.can_manage ? " Make one under Award categories." : ""}</div>
        ) : (
          <div className="lb-categories">
            {data.categories.map((c) => {
              const free = people.filter((p) => !c.nominees.some((n) => Number(n.employee_id) === Number(p.employee_id)));
              return (
                <div key={c.id} className="lb-category">
                  <div className="lb-suggestion-head">
                    <span className="lb-award-icon" aria-hidden="true">
                      {c.icon}
                    </span>
                    <div>
                      <strong>{c.name}</strong>
                      {c.description && <div className="subtitle">{c.description}</div>}
                      <div className="subtitle">Criteria: {c.criteria.map((x) => x.label).join("; ")}</div>
                    </div>
                  </div>
                  {c.nominees.map((n) => (
                    <div key={n.employee_id} className="lb-nominee">
                      <div className="lb-person-row">
                        <div>
                          <strong>{n.name}</strong>
                          <div className="subtitle">
                            {n.average !== null ? `${n.average} of 5` : "Criteria changed — rate again"}
                            {n.rated_by_name ? ` · by ${n.rated_by_name}` : ""}
                            {n.comment ? ` · “${n.comment}”` : ""}
                          </div>
                        </div>
                        <div className="lb-person-status">
                          <button className="link-btn" onClick={() => setNominating({ cat: c, employee_id: n.employee_id, initial: n })}>
                            Edit
                          </button>
                          <button
                            className="link-btn"
                            onClick={async () => {
                              if (!window.confirm(`Withdraw ${n.name}'s nomination for ${c.name}?`)) return;
                              try {
                                await api.delete(`/leaderboard/categories/${c.id}/nominees/${n.employee_id}?year=${year}`);
                                reload();
                              } catch (err) {
                                setError(err.message);
                              }
                            }}
                          >
                            Withdraw
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                  {nominating?.cat.id === c.id ? (
                    <div className="lb-nominee">
                      {!nominating.initial && (
                        <div className="form-row">
                          <label>Nominee</label>
                          <select value={nominating.employee_id || ""} onChange={(e) => setNominating({ ...nominating, employee_id: Number(e.target.value) || null })}>
                            <option value="">Choose…</option>
                            {free.map((p) => (
                              <option key={p.employee_id} value={p.employee_id} disabled={p.award_eligible === false}>
                                {p.name}
                                {p.award_eligible === false ? ` (eligible from ${fmtDate(p.eligible_from)})` : ""}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}
                      {nominating.employee_id && (
                        <RatingForm
                          criteria={c.criteria}
                          initial={nominating.initial}
                          commentLabel="Why you nominate them"
                          onCancel={() => setNominating(null)}
                          onSave={async (body) => {
                            await api.put(`/leaderboard/categories/${c.id}/nominees/${nominating.employee_id}`, { year, ...body });
                            setNominating(null);
                            reload();
                          }}
                        />
                      )}
                    </div>
                  ) : (
                    free.length > 0 && (
                      <button className="btn btn-secondary lb-nominate" onClick={() => setNominating({ cat: c, employee_id: null })}>
                        + Nominate
                      </button>
                    )
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
      {!data.can_manage && <RestDayWork rows={people} subtitle="Your people who clocked in on a holiday, a Saturday or a Sunday this year" />}
      {!data.can_manage && <TeamAttendance people={people} reload={reload} />}
    </>
  );
}

// --- HR: award categories -----------------------------------------------------

// Criteria rows: label and an optional hint each.
function CriteriaEditor({ value, onChange }) {
  const rows = value.length ? value : [{ label: "", hint: "" }];
  const set = (i, k, v) => onChange(rows.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  return (
    <div className="lb-criteria-edit">
      {rows.map((r, i) => (
        <div key={i} className="lb-criteria-row">
          <input aria-label={`Criterion ${i + 1}`} placeholder="Criterion, e.g. Initiative" value={r.label} maxLength={120} onChange={(e) => set(i, "label", e.target.value)} />
          <input aria-label={`Criterion ${i + 1} hint`} placeholder="What it means (optional)" value={r.hint || ""} maxLength={240} onChange={(e) => set(i, "hint", e.target.value)} />
          <button type="button" className="link-btn" aria-label={`Remove criterion ${i + 1}`} onClick={() => onChange(rows.filter((_, j) => j !== i))} disabled={rows.length === 1}>
            Remove
          </button>
        </div>
      ))}
      {rows.length < 15 && (
        <button type="button" className="btn btn-secondary" onClick={() => onChange([...rows, { label: "", hint: "" }])}>
          + Add criterion
        </button>
      )}
    </div>
  );
}

function Categories({ catalog, reload }) {
  const [list, setList] = useState(null);
  const [editing, setEditing] = useState(null);
  const [error, setError] = useState("");
  const load = useCallback(
    () =>
      api
        .get("/leaderboard/categories")
        .then((r) => setList(r.categories))
        .catch((e) => setError(e.message)),
    []
  );
  useEffect(() => {
    load();
  }, [load]);
  const after = (r) => {
    setList(r.categories);
    reload();
  };

  async function toggle(c) {
    try {
      after(await api.put(`/leaderboard/categories/${c.id}`, { ...c, active: !c.active }));
    } catch (err) {
      setError(err.message);
    }
  }
  async function remove(c) {
    if (!window.confirm(`Delete the award "${c.name}" and its nominations? This cannot be undone.`)) return;
    try {
      after(await api.delete(`/leaderboard/categories/${c.id}`));
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <>
      {error && <div className="error-banner">{error}</div>}
      <div className="card">
        <CardHead icon="star" tone="amber" title="Main awards" subtitle="Given every year and worked out from the scores — the winners are suggested under Awards for you to confirm." />
        <div className="lb-categories">
          {catalog.map((a) => (
            <div key={a.key} className="lb-category">
              <div className="lb-suggestion-head">
                <span className="lb-award-icon" aria-hidden="true">
                  {a.icon}
                </span>
                <div>
                  <strong>{a.title}</strong>
                  {a.many && <span className="subtitle"> · can go to more than one person</span>}
                  <div className="subtitle">{a.basis}</div>
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
      <div className="card">
        <CardHead icon="layers" tone="violet" title="Special recognition awards" subtitle="Your own awards, each with its own criteria. Managers nominate their people and rate them on those criteria; the best average is the suggested winner.">
          <button className="btn" onClick={() => setEditing({ name: "", icon: "🏅", description: "", criteria: [], active: true })}>
            + New award
          </button>
        </CardHead>
        {!list ? (
          <div className="page-loading">Loading…</div>
        ) : list.length === 0 ? (
          <div className="empty-state">No award categories yet.</div>
        ) : (
          <div className="lb-categories">
            {list.map((c) => (
              <div key={c.id} className="lb-category" data-off={c.active ? undefined : "1"}>
                <div className="lb-suggestion-head">
                  <span className="lb-award-icon" aria-hidden="true">
                    {c.icon}
                  </span>
                  <div>
                    <strong>{c.name}</strong> {!c.active && <span className="badge badge-pending">Archived</span>}
                    {c.description && <div className="subtitle">{c.description}</div>}
                  </div>
                </div>
                <ol className="lb-criteria-list">
                  {c.criteria.map((x) => (
                    <li key={x.key}>
                      {x.label}
                      {x.hint ? <span className="subtitle"> — {x.hint}</span> : null}
                    </li>
                  ))}
                </ol>
                <div className="lb-form-actions">
                  <button className="link-btn" onClick={() => setEditing({ ...c })}>
                    Edit
                  </button>
                  <button className="link-btn" onClick={() => toggle(c)}>
                    {c.active ? "Archive" : "Restore"}
                  </button>
                  <button className="link-btn" onClick={() => remove(c)}>
                    Delete
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      {editing && (
        <CategoryModal
          start={editing}
          onClose={() => setEditing(null)}
          onDone={(r) => {
            setEditing(null);
            after(r);
          }}
        />
      )}
    </>
  );
}

function CategoryModal({ start, onClose, onDone }) {
  const [form, setForm] = useState({ ...start, criteria: start.criteria.map((c) => ({ ...c })) });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function save(e) {
    e.preventDefault();
    setBusy(true);
    setError("");
    const body = { ...form, criteria: form.criteria.filter((c) => c.label.trim()) };
    try {
      onDone(start.id ? await api.put(`/leaderboard/categories/${start.id}`, body) : await api.post("/leaderboard/categories", body));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form className="modal modal-wide" onClick={(e) => e.stopPropagation()} onSubmit={save}>
        <h2>{start.id ? `Edit ${start.name}` : "New award"}</h2>
        <div className="lb-cat-name">
          <div className="form-row">
            <label htmlFor="lb-cat-icon">Icon</label>
            <input id="lb-cat-icon" value={form.icon} maxLength={8} onChange={(e) => setForm({ ...form, icon: e.target.value })} />
          </div>
          <div className="form-row">
            <label htmlFor="lb-cat-name">Name</label>
            <input id="lb-cat-name" value={form.name} maxLength={80} required onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Safety Champion" />
          </div>
        </div>
        <div className="form-row">
          <label htmlFor="lb-cat-desc">What it is for</label>
          <input id="lb-cat-desc" value={form.description || ""} maxLength={300} onChange={(e) => setForm({ ...form, description: e.target.value })} />
        </div>
        <div className="form-row">
          <label>Criteria (each rated 1–5 by the manager)</label>
          <CriteriaEditor value={form.criteria} onChange={(criteria) => setForm({ ...form, criteria })} />
        </div>
        {start.id && <p className="subtitle">Changing the criteria asks the managers to rate their nominees again on the new ones.</p>}
        {error && <div className="error-banner">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button className="btn" disabled={busy}>
            Save
          </button>
        </div>
      </form>
    </div>
  );
}

// --- work on holidays and rest days (HR, admin and managers) -----------------

// Folded until asked for. HR and admin see everyone (Standings); a manager
// sees their own people (Ratings & nominations). Plain staff never see it.
function RestDayWork({ rows, subtitle }) {
  const [open, setOpen] = useState(false);
  const worked = (rows || []).filter((r) => r.holidays_worked || r.sundays_worked || r.saturdays_worked);
  return (
    <div className="card">
      <CardHead icon="clock" tone="amber" title="Worked on holidays and rest days" subtitle={subtitle}>
        <button type="button" className="btn btn-secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Hide" : `Show (${worked.length})`}
        </button>
      </CardHead>
      {!open ? null : worked.length === 0 ? (
        <div className="empty-state">Nobody yet.</div>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Employee</th>
                <th className="num">Holidays</th>
                <th className="num">Sundays</th>
                <th className="num">Saturdays</th>
                <th className="num">Hours</th>
              </tr>
            </thead>
            <tbody>
              {[...worked]
                .sort((a, b) => b.holiday_hours + b.rest_day_hours - (a.holiday_hours + a.rest_day_hours))
                .map((r) => (
                  <tr key={r.employee_id}>
                    <td>{r.name}</td>
                    <td className="num">{r.holidays_worked}</td>
                    <td className="num">{r.sundays_worked}</td>
                    <td className="num">{r.saturdays_worked}</td>
                    <td className="num">{hrs(r.holiday_hours + r.rest_day_hours)}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// --- explaining missed clock-ins and clock-outs (HR and managers) ---------------

const EXPLAIN_KIND = { absent: "No clock-in", no_clock_out: "No clock-out" };
const hhmm = (t) => (t ? String(t).slice(0, 5) : "");

// The days the clock missed for one person, and the ones already explained.
// A manager or HR ticks the days, says why (the portal was down, overtime ran
// past midnight…) and, if known, the real times. Counted on the leaderboard
// only; the attendance record, DTRs and payroll stay as clocked.
function ExplainDays({ person, onSaved }) {
  const todo = person.to_explain || [];
  const done = person.justified || [];
  const [picked, setPicked] = useState(() => new Set());
  const [form, setForm] = useState({ reason: "", clock_in: "", clock_out: "", next_day: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!todo.length && !done.length) return null;
  const allPicked = todo.length > 0 && picked.size === todo.length;
  const anyAbsent = todo.some((t) => picked.has(t.date) && t.kind === "absent");
  const toggle = (d) =>
    setPicked((prev) => {
      const next = new Set(prev);
      next.has(d) ? next.delete(d) : next.add(d);
      return next;
    });
  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api.put(`/leaderboard/justifications/${person.employee_id}`, {
        dates: [...picked],
        reason: form.reason,
        clock_in: anyAbsent ? form.clock_in || null : null,
        clock_out: form.clock_out || null,
        next_day: form.next_day,
      });
      setPicked(new Set());
      setForm({ reason: "", clock_in: "", clock_out: "", next_day: false });
      await onSaved?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async (j) => {
    if (!window.confirm(`Remove the explanation for ${fmtDate(j.date)}? The day counts as the clock recorded it again.`)) return;
    try {
      await api.delete(`/leaderboard/justifications/${person.employee_id}/${j.date}`);
      await onSaved?.();
    } catch (err) {
      setError(err.message);
    }
  };
  return (
    <div className="lb-explain">
      {error && <div className="error-banner">{error}</div>}
      {todo.length > 0 && (
        <>
          <h4>
            🕘 Days to explain ({todo.length})
            <span className="subtitle"> — no clock-in, or no clock-out. Tick the days the clock missed, then say why.</span>
          </h4>
          <div className="lb-explain-days">
            <label className="lb-check">
              <input type="checkbox" checked={allPicked} onChange={() => setPicked(allPicked ? new Set() : new Set(todo.map((t) => t.date)))} />
              All {todo.length}
            </label>
            {todo.map((t) => (
              <label key={t.date} className="lb-check lb-explain-day">
                <input type="checkbox" checked={picked.has(t.date)} onChange={() => toggle(t.date)} />
                {dayOf(t.date)} {fmtDate(t.date)} <span className="subtitle">· {EXPLAIN_KIND[t.kind]}</span>
              </label>
            ))}
          </div>
          {picked.size > 0 && (
            <form className="lb-explain-form" onSubmit={save}>
              <div className="form-row" style={{ flex: "2 1 260px" }}>
                <label>Why the clock missed {picked.size === 1 ? "it" : `these ${picked.size} days`}</label>
                <input
                  value={form.reason}
                  required
                  minLength={5}
                  maxLength={500}
                  placeholder="e.g. The portal was down / Overtime ran past 12:00 AM"
                  onChange={(e) => setForm({ ...form, reason: e.target.value })}
                />
              </div>
              {anyAbsent && (
                <div className="form-row">
                  <label>Clock-in (if known)</label>
                  <input type="time" value={form.clock_in} onChange={(e) => setForm({ ...form, clock_in: e.target.value })} />
                </div>
              )}
              <div className="form-row">
                <label>Clock-out (if known)</label>
                <input type="time" value={form.clock_out} onChange={(e) => setForm({ ...form, clock_out: e.target.value })} />
              </div>
              <label className="lb-check" style={{ alignSelf: "flex-end" }}>
                <input type="checkbox" checked={form.next_day} onChange={(e) => setForm({ ...form, next_day: e.target.checked })} />
                Clock-out was after midnight
              </label>
              <button className="btn" disabled={busy} style={{ alignSelf: "flex-end" }}>
                {busy ? "Saving…" : `Explain ${picked.size} day${picked.size === 1 ? "" : "s"}`}
              </button>
            </form>
          )}
        </>
      )}
      {done.length > 0 && (
        <>
          <h4>✅ Explained ({done.length})</h4>
          <div className="table-wrap">
            <table>
              <tbody>
                {done.map((j) => (
                  <tr key={j.date}>
                    <td>
                      {dayOf(j.date)} {fmtDate(j.date)}
                    </td>
                    <td>
                      {j.kind === "present" ? "Counted present" : "Clock-out explained"}
                      {(j.clock_in || j.clock_out) && (
                        <div className="subtitle">
                          {[j.clock_in && `in ${hhmm(j.clock_in)}`, j.clock_out && `out ${hhmm(j.clock_out)}${j.next_day ? " (next day)" : ""}`].filter(Boolean).join(" · ")}
                        </div>
                      )}
                    </td>
                    <td>
                      {j.reason}
                      <div className="subtitle">by {j.by || "—"}</div>
                    </td>
                    <td>
                      <button type="button" className="link-btn" onClick={() => remove(j)}>
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

// A manager's people with days the clock missed, folded until asked for.
function TeamAttendance({ people, reload }) {
  const [open, setOpen] = useState(false);
  const [who, setWho] = useState(null);
  const list = people.filter((p) => (p.to_explain || []).length || (p.justified || []).length);
  const waiting = list.reduce((n, p) => n + (p.to_explain || []).length, 0);
  return (
    <div className="card">
      <CardHead icon="clock" tone="blue" title="Attendance to explain" subtitle="Days your people did not clock in or out. Explain the ones the clock missed — the portal was down, overtime past midnight.">
        <button type="button" className="btn btn-secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Hide" : `Show (${waiting})`}
        </button>
      </CardHead>
      {open &&
        (list.length === 0 ? (
          <div className="empty-state">Nothing to explain.</div>
        ) : (
          list.map((p) => (
            <div key={p.employee_id} className="lb-explain-person">
              <div className="lb-explain-head">
                <strong>{p.name}</strong>
                <span className="subtitle">
                  {(p.to_explain || []).length} to explain · {(p.justified || []).length} explained
                </span>
                <button type="button" className="link-btn" onClick={() => setWho(who === p.employee_id ? null : p.employee_id)}>
                  {who === p.employee_id ? "Close" : "Explain"}
                </button>
              </div>
              {who === p.employee_id && <ExplainDays person={p} onSaved={reload} />}
            </div>
          ))
        ))}
    </div>
  );
}

// --- HR: settings -----------------------------------------------------------------

function Settings({ data, year, reload }) {
  const s = data.settings;
  const [form, setForm] = useState({
    perf_weight: s.perf_weight,
    att_weight: s.att_weight,
    mgr_weight: s.mgr_weight,
    extra_weight: s.extra_weight,
    grace_minutes: s.grace_minutes,
    min_months: s.min_months ?? 0,
    show_ranking: s.show_ranking,
    criteria: s.criteria.map((c) => ({ ...c })),
  });
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const sum = ["perf_weight", "att_weight", "mgr_weight", "extra_weight"].reduce((t, k) => t + (Number(form[k]) || 0), 0);
  const num = (k) => (e) => {
    setSaved(false);
    setForm({ ...form, [k]: e.target.value === "" ? "" : Number(e.target.value) });
  };

  async function save(e) {
    e.preventDefault();
    setError("");
    try {
      await api.put("/leaderboard/settings", { year, ...form, criteria: form.criteria.filter((c) => c.label.trim()) });
      setSaved(true);
      reload();
    } catch (err) {
      setError(err.message);
    }
  }

  const weights = [
    ["perf_weight", "Performance review"],
    ["att_weight", "Attendance"],
    ["mgr_weight", "Manager's assessment"],
    ["extra_weight", "Extended hours"],
  ];
  return (
    <form className="card" onSubmit={save}>
      <CardHead icon="settings" tone="blue" title={`Settings for ${year}`} subtitle="Each year keeps its own settings, so changing next year's leaves this year's standings alone." />
      <h3 className="lb-h">Weights</h3>
      <div className="lb-weights">
        {weights.map(([k, label]) => (
          <div className="form-row" key={k}>
            <label htmlFor={`lb-${k}`}>{label} (%)</label>
            <input id={`lb-${k}`} type="number" min="0" max="100" step="1" value={form[k]} onChange={num(k)} />
          </div>
        ))}
      </div>
      <p className="subtitle" data-bad={sum !== 100 ? "1" : undefined}>
        Total {sum}% {sum !== 100 ? "— the four must add up to 100." : "✓"} A part set to 0 is left out, so nobody waits for it.
      </p>
      <h3 className="lb-h">Attendance</h3>
      <div className="form-row lb-narrow">
        <label htmlFor="lb-grace">Grace minutes before an arrival counts as late</label>
        <input id="lb-grace" type="number" min="0" max="120" value={form.grace_minutes} onChange={num("grace_minutes")} />
      </div>
      <h3 className="lb-h">Who can win</h3>
      <label className="lb-check">
        <input type="checkbox" checked={Number(form.min_months) > 0} onChange={(e) => setForm({ ...form, min_months: e.target.checked ? 6 : 0 })} />
        Only people with enough months with the company can win an award
      </label>
      {Number(form.min_months) > 0 && (
        <div className="form-row lb-narrow">
          <label htmlFor="lb-min-months">Months with the company, by 31 December {year}</label>
          <input id="lb-min-months" type="number" min="1" max="24" value={form.min_months} onChange={num("min_months")} />
        </div>
      )}
      <p className="subtitle">
        Off by default. When on, a few good months cannot outrank a whole year: newer people are still scored and ranked, but are not suggested or
        awarded until they have the months. Set for each year.
      </p>
      <h3 className="lb-h">Manager's assessment criteria</h3>
      <p className="subtitle">Each is rated 1–5 by the person's manager. Adding a criterion asks managers to rate everyone again on it.</p>
      <CriteriaEditor value={form.criteria} onChange={(criteria) => setForm({ ...form, criteria })} />
      <h3 className="lb-h">Sharing</h3>
      <label className="lb-check">
        <input type="checkbox" checked={!!form.show_ranking} onChange={(e) => setForm({ ...form, show_ranking: e.target.checked })} />
        Show the ranking to all employees (name, position and overall score only — never the breakdown)
      </label>
      {error && <div className="error-banner">{error}</div>}
      <div className="lb-form-actions">
        {saved && <span className="subtitle">Saved.</span>}
        <button className="btn" disabled={sum !== 100}>
          Save settings
        </button>
      </div>
    </form>
  );
}
