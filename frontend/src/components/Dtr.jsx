import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import { useAppSettings } from "../context/AppSettingsContext";
import CardHead from "./CardHead";
import PastRecords from "./PastRecords";
import { compressDocumentImage } from "../utils/image";

// DTR (daily time record) uploads, on the Attendance page.
//
//   My DTR            photograph a DTR for a cut-off and send it for approval —
//                     "For me", or "For others": another employee, or someone
//                     not in the system such as subcontractor labor.
//   DTR submissions   the approvers: open a DTR, approve or reject its step.
//
// The approval route: the employee ticks who approves (all by default) —
// their manager first, then any one of the Admin, HR or Finance people
// ticked for the final approval. Each DTR shows its route as milestones:
// Sent → Manager → HR/Finance/Admin → Approved, with who decided each step
// and when. Each step works like leave, expense reports and cash advances:
// an optional note, never by the person who sent it, and a rejection at any
// step ends the route. A rejected DTR is fixed by sending it again for the
// same cut-off, which starts the route over; an approved one is final.
//
// Photos are compressed on the phone before they are sent — greyscale, the
// long side at most 1600px, stepped down until a page is ~300 KB — so a
// 4 MB camera picture goes up as a fraction of that and the writing stays
// readable.


// "Hana Ramos for Mara Cruz" when a stand-in signed the manager step.
const signedBy = (st) => (st.decided_by_name ? `${st.decided_by_name}${st.on_behalf_of_name ? ` for ${st.on_behalf_of_name}` : ""}` : null);
function sizeLabel(bytes) {
  if (!bytes) return "0 KB";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

const GROUP_LABEL = { manager: "Manager", admin: "Admin", hr: "HR", finance: "Finance" };
const STATUS_LABEL = { pending: "Pending", approved: "Approved", rejected: "Rejected" };
const FINAL_GROUPS = ["hr", "finance", "admin"];

function joinNames(list) {
  return list.length <= 1 ? list.join("") : `${list.slice(0, -1).join(", ")} or ${list[list.length - 1]}`;
}

function StatusBadge({ status }) {
  return <span className={`badge badge-${status}`}>{STATUS_LABEL[status] || status}</span>;
}

// The approval route as milestones, the way GLIDO shows a request's approval
// chain: numbered stages joined by a line — done ones filled with a check,
// the current one ringed, a rejection in red — then "Verified and approved
// by" stamps saying who signed off each stage and when, the note if it was
// sent back, and how long it has waited at its current stage.
// `dtr` is a saved DTR (with steps); for the form's preview pass
// `preview` steps ({ label, sub }) instead — the stages only.
function stageName(st) {
  if (st.step_key === "manager") return "Manager";
  return FINAL_GROUPS.filter((g) => (st.approver_groups || []).includes(g)).map((g) => GROUP_LABEL[g]).join(" / ");
}

function daysSince(when) {
  if (!when) return 0;
  const t = Date.parse(String(when).replace(" ", "T") + "Z");
  return Number.isFinite(t) ? Math.floor((Date.now() - t) / 86400000) : 0;
}

// "Manager: Mara Cruz" / "HR: … · Finance: Fina Reyes · Admin: Ada Santos".
// Who a pending DTR is waiting for, from the API's waiting_on.
function WaitingFor({ waiting, compact }) {
  if (!waiting || waiting.length === 0) return null;
  const parts = waiting.map((w) => ({ ...w, who: w.names.length ? w.names.slice(0, 3).join(", ") + (w.names.length > 3 ? ` +${w.names.length - 3}` : "") : "nobody set up yet" }));
  if (compact) {
    return (
      <span className="dtr-waiting-for compact">
        Waiting for{" "}
        {parts.map((p, i) => (
          <span key={p.group}>
            {i > 0 && (i === parts.length - 1 ? " or " : ", ")}
            <strong>{p.label}</strong>
            {parts.length === 1 && p.names.length ? ` — ${p.who}` : ""}
          </span>
        ))}
      </span>
    );
  }
  return (
    <div className="dtr-waiting-for" role="status">
      <span className="dtr-waiting-pill">Waiting for approval</span>
      <span className="dtr-waiting-who">
        {parts.map((p) => (
          <span key={p.group} className="dtr-waiting-group">
            <strong>{p.label}</strong> · {p.who}
          </span>
        ))}
        {parts.length > 1 && <small>Any one of them can approve it.</small>}
      </span>
    </div>
  );
}

function Stamp({ tone = "ok", label, who, at }) {
  const { formatDateTime } = useAppSettings();
  if (!at) return null;
  return (
    <p className="dtr-stamp" data-tone={tone}>
      <span className="dtr-stamp-icon" aria-hidden="true">{tone === "no" ? "✕" : "✓"}</span>
      <span>
        {label} <strong>{who || "—"}</strong> · {formatDateTime(at)}
      </span>
    </p>
  );
}

export function DtrRoute({ dtr, preview }) {
  const steps = preview || dtr?.steps || [];
  // Stages: Sent, each approval step, Approved.
  const stages = [
    { key: "sent", label: "Sent", sub: preview ? null : null },
    ...steps.map((st, i) => ({
      key: `s${st.step_no || i}`,
      label: preview ? st.label : stageName(st),
      sub: preview
        ? st.sub
        : st.step_key === "manager"
          ? dtr.manager_name
          : st.status === "pending"
            ? (dtr.waiting_on || []).flatMap((w) => w.names).slice(0, 3).join(", ") || null
            : st.status === "approved" || st.status === "rejected"
              ? signedBy(st)
              : null,
      step: st,
    })),
    { key: "approved", label: "Approved" },
  ];
  // Index of the current stage: the pending step; the last one once approved;
  // where it stopped when rejected. A preview has not started.
  let current = -1;
  if (!preview) {
    if (dtr.status === "approved") current = stages.length - 1;
    else {
      const i = stages.findIndex((x) => x.step && (x.step.status === "pending" || x.step.status === "rejected"));
      current = i < 0 ? 1 : i;
    }
  }
  const approved = !preview && dtr.status === "approved";
  const rejected = !preview && dtr.status === "rejected";

  const stepper = (
    <ol className="dtr-steps" aria-label="Approval progress">
      {stages.map((s, i) => {
        const done = !preview && (i < current || approved);
        const here = !preview && i === current && !approved;
        const failed = here && rejected;
        const state = done ? "done" : failed ? "rejected" : here ? "current" : "todo";
        return (
          <li key={s.key} className="dtr-step" data-state={state} aria-current={here ? "step" : undefined}>
            <span className="dtr-step-track">
              <span className="dtr-step-line" data-on={i > 0 && (done || here) ? "1" : "0"} data-hide={i === 0 ? "1" : "0"} />
              <span className="dtr-step-dot">{done ? "✓" : failed ? "✕" : i + 1}</span>
              <span className="dtr-step-line" data-on={done && i < stages.length - 1 ? "1" : "0"} data-hide={i === stages.length - 1 ? "1" : "0"} />
            </span>
            <span className="dtr-step-label">{s.label}</span>
            {here && !failed && <span className="dtr-step-now">Waiting</span>}
            {s.sub && <span className="dtr-step-sub">{s.sub}</span>}
          </li>
        );
      })}
    </ol>
  );
  if (preview) return stepper;

  // Sign-offs since it was last sent.
  const last = steps.length - 1;
  const signOffs = [
    { key: "sent", tone: "ok", label: "Sent by", who: dtr.submitted_by_name || dtr.employee_name, at: dtr.submitted_at },
    ...steps
      .filter((st) => st.status === "approved" || st.status === "rejected")
      .map((st, i) => {
        const office = st.step_key === "manager" ? "Manager" : stageName(st);
        const isLast = steps.indexOf(st) === last;
        return {
          key: st.step_no || i,
          tone: st.status === "rejected" ? "no" : "ok",
          label: st.status === "rejected" ? `Rejected by ${office}` : isLast ? `Approved by ${office}` : `Verified by ${office}`,
          who: signedBy(st),
          at: st.decided_at,
        };
      }),
  ];
  const rejectedStep = steps.find((st) => st.status === "rejected");
  const pendingStep = steps.find((st) => st.status === "pending");
  // How long it has sat at the current stage: since the step before it was
  // approved, or since it was sent.
  const prev = pendingStep ? steps.filter((st) => st.step_no < pendingStep.step_no && st.decided_at).pop() : null;
  const waiting = dtr.status === "pending" ? daysSince(prev?.decided_at || dtr.submitted_at) : null;

  return (
    <div className="dtr-approval">
      {dtr.status === "pending" && <WaitingFor waiting={dtr.waiting_on} />}
      {stepper}
      <section className="dtr-signoffs" aria-label="Verified and approved by">
        <h4>Verified and approved by</h4>
        {signOffs.map((x) => (
          <Stamp key={x.key} tone={x.tone} label={x.label} who={x.who} at={x.at} />
        ))}
        {pendingStep && (
          <p className="dtr-stamp" data-tone="wait">
            <span className="dtr-stamp-icon" aria-hidden="true">…</span>
            <span>
              Waiting for <strong>{pendingStep.step_key === "manager" ? `Manager — ${dtr.manager_name || ""}` : stageName(pendingStep)}</strong>
            </span>
          </p>
        )}
      </section>
      {rejected && rejectedStep?.note && (
        <div className="dtr-returned">
          <p>Returned for changes</p>
          <q>{rejectedStep.note}</q>
        </div>
      )}
      {steps
        .filter((st) => st.status === "approved" && st.note)
        .map((st) => (
          <p key={st.step_no} className="dtr-step-note">
            <strong>{st.step_key === "manager" ? "Manager" : stageName(st)}:</strong> “{st.note}”
          </p>
        ))}
      {waiting !== null && waiting >= 3 && (
        <p className="dtr-waiting" data-level={waiting >= 7 ? "late" : "slow"}>
          Waiting {waiting} day{waiting === 1 ? "" : "s"} at this stage.
        </p>
      )}
    </div>
  );
}

// A small progress line for table rows: one dot per milestone, the current
// one highlighted, with the step names under the dots and a one-line status.
// `dots={false}` gives the status line only — for My DTR, whose milestones
// are already shown once in the Approval progress panel above the list.
export function DtrProgress({ dtr, dots = true }) {
  const { formatDateTime } = useAppSettings();
  const steps = dtr.steps || [];
  const short = (st) => (st.step_key === "manager" ? "Manager" : FINAL_GROUPS.filter((g) => (st.approver_groups || []).includes(g)).map((g) => GROUP_LABEL[g]).join("/\u200b"));
  const stateOf = (st) =>
    st.status === "approved" ? "done" : st.status === "rejected" ? "rejected" : st.status === "pending" ? "current" : "waiting";
  const marks = [
    { key: "sent", label: "Sent", state: "done", title: `Sent ${formatDateTime(dtr.submitted_at)}` },
    ...steps.map((st) => ({
      key: st.step_no,
      label: short(st),
      state: stateOf(st),
      title:
        st.status === "approved" || st.status === "rejected"
          ? `${st.label}: ${st.status} by ${signedBy(st) || "—"}, ${formatDateTime(st.decided_at)}${st.note ? ` — “${st.note}”` : ""}`
          : `${st.label}: ${st.status === "pending" ? "waiting for approval" : "next"}`,
    })),
    {
      key: "done",
      label: "Approved",
      state: dtr.status === "approved" ? "done" : dtr.status === "rejected" ? "stopped" : "waiting",
      title: dtr.status === "approved" ? `Approved ${formatDateTime(dtr.decided_at)}` : "Final approval",
    },
  ];
  const doneCount = steps.filter((st) => st.status === "approved").length;
  const current = steps.find((st) => st.status === "pending");
  const rejected = steps.find((st) => st.status === "rejected");
  const text =
    dtr.status === "approved"
      ? `Approved${dtr.decided_by_name ? ` by ${dtr.decided_by_name}` : ""}`
      : dtr.status === "rejected"
        ? `Rejected at ${rejected ? short(rejected) : "approval"}${dtr.decided_by_name ? ` by ${dtr.decided_by_name}` : ""}${dtr.decision_note ? ` — “${dtr.decision_note}”` : ""}`
        : null;
  return (
    <div className="dtr-progress">
      <StatusBadge status={dtr.status} />
      {dots && (
      <ol aria-label={`Approval progress: ${text || `step ${doneCount + 1} of ${steps.length}, waiting for ${current ? current.label : "approval"}`}`}>
        {marks.map((m) => (
          <li key={m.key} data-state={m.state} title={m.title}>
            <span className="dtr-progress-dot" aria-hidden="true">
              {m.state === "done" ? "✓" : m.state === "rejected" ? "✕" : ""}
            </span>
            <span className="dtr-progress-label">{m.label}</span>
          </li>
        ))}
      </ol>
      )}
      <span className="dtr-progress-text" data-status={dtr.status}>
        {text ?? (
          <>
            Step {doneCount + 1} of {steps.length} · <WaitingFor waiting={dtr.waiting_on} compact />
          </>
        )}
      </span>
    </div>
  );
}

// onWaiting(n): tells the page how many DTRs wait on this user, each time the
// inbox loads (after every approve or reject too), for the DTRs tab badge.
export default function DtrSection({ onWaiting }) {
  const [options, setOptions] = useState(null);
  const [error, setError] = useState("");
  const [viewing, setViewing] = useState(null);
  const [mineKey, setMineKey] = useState(0);
  const [inboxKey, setInboxKey] = useState(0);

  useEffect(() => {
    api
      .get("/dtr/options")
      .then(setOptions)
      .catch((err) => setError(err.message));
  }, []);

  if (error) {
    return (
      <div className="card">
        <div className="error-banner" style={{ margin: 0 }}>DTR: {error}</div>
      </div>
    );
  }
  if (!options) return null;
  const refreshBoth = () => {
    setMineKey((k) => k + 1);
    setInboxKey((k) => k + 1);
  };

  return (
    <>
      {options.reviewGroups.length > 0 && <DtrInboxCard options={options} refreshKey={inboxKey} onView={setViewing} onWaiting={onWaiting} />}
      {options.canSubmit && <MyDtrCard options={options} refreshKey={mineKey} onView={setViewing} onChanged={refreshBoth} />}
      {viewing && <DtrViewer id={viewing} onClose={() => setViewing(null)} onDecided={refreshBoth} />}
    </>
  );
}

function MyDtrCard({ options, refreshKey, onView, onChanged }) {
  const { formatDateTime } = useAppSettings();
  const myManager = options.groups.find((g) => g.key === "manager")?.manager || null;
  const [mine, setMine] = useState([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [people, setPeople] = useState(null);
  // Who the DTR is for: "me", or for others — "employee" (someone in the
  // system) or "outside" (e.g. subcontractor labor, by name).
  const [forWhom, setForWhom] = useState(options.canSubmitForMe ? "me" : "employee");
  const [employeeId, setEmployeeId] = useState("");
  const [workerName, setWorkerName] = useState("");
  const [workerCompany, setWorkerCompany] = useState("");
  const [period, setPeriod] = useState(options.defaultStart);
  const [sendTo, setSendTo] = useState(["manager", "admin", "hr", "finance"]);
  const [pages, setPages] = useState([]); // { key, dataUrl, bytes, original, name }
  const [note, setNote] = useState("");
  const [working, setWorking] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const fileRef = useRef(null);

  const load = useCallback(() => {
    api
      .get("/dtr/mine")
      .then((r) => {
        // Accept the older plain-list answer too: right after a deploy the
        // page can be new while the API is still the previous version.
        setMine(Array.isArray(r) ? r : Array.isArray(r?.rows) ? r.rows : []);
        setHasMore(Boolean(r?.hasMore));
      })
      .catch((err) => setError(err.message));
  }, []);
  // The next batch, after the last row loaded.
  const loadMore = async () => {
    const last = mine[mine.length - 1];
    if (!last) return;
    setLoadingMore(true);
    try {
      const r = await api.get(`/dtr/mine?before_period=${last.period_start}&before_id=${last.id}`);
      const more = Array.isArray(r) ? r : Array.isArray(r?.rows) ? r.rows : [];
      setMine((list) => [...list, ...more.filter((x) => !list.some((y) => y.id === x.id))]);
      setHasMore(Boolean(r?.hasMore));
    } catch (err) {
      setError(err.message);
    } finally {
      setLoadingMore(false);
    }
  };
  useEffect(() => {
    load();
  }, [load, refreshKey]);
  useEffect(() => {
    if (forWhom === "employee" && people === null) {
      api
        .get("/dtr/people")
        .then(setPeople)
        .catch((err) => setError(err.message));
    }
  }, [forWhom, people]);

  const person = forWhom === "employee" ? (people || []).find((p) => String(p.id) === String(employeeId)) : null;
  // The manager who approves first depends on who it is for: the employee's
  // own manager; for you or an outside worker, your manager.
  const manager =
    forWhom === "employee"
      ? person?.manager_id
        ? { id: person.manager_id, name: person.manager_name, hasLogin: person.manager_has_login }
        : null
      : myManager;
  const youAreManager = Boolean(manager && options.myEmployeeId && Number(manager.id) === Number(options.myEmployeeId));
  const managerOk = Boolean(manager) && !youAreManager;
  const subjectReady =
    forWhom === "me" || (forWhom === "employee" ? Boolean(person) : workerName.trim().length >= 2);

  // All ticked by default; Manager only when there is one who can approve.
  useEffect(() => {
    setSendTo((list) => {
      const base = ["admin", "hr", "finance"];
      return managerOk ? ["manager", ...base] : list.filter((k) => k !== "manager").length ? list.filter((k) => k !== "manager") : base;
    });
  }, [managerOk, forWhom, employeeId]);

  const matches = (m, start) => {
    if (m.period_start !== start) return false;
    if (forWhom === "me") return m.mine;
    if (forWhom === "employee") return !m.is_outside && String(m.employee_id) === String(employeeId);
    return m.is_outside && m.worker_name.toLowerCase() === workerName.trim().replace(/\s+/g, " ").toLowerCase();
  };
  const existing = subjectReady ? mine.find((m) => matches(m, period)) : null;
  const locked = existing?.status === "approved";
  const totalBytes = pages.reduce((a, p) => a + p.bytes, 0);
  const totalOriginal = pages.reduce((a, p) => a + p.original, 0);
  const finals = FINAL_GROUPS.filter((g) => sendTo.includes(g));
  const whoseLabel = forWhom === "me" ? "your" : forWhom === "employee" ? (person ? `${person.name}'s` : "their") : workerName.trim() ? `${workerName.trim()}'s` : "their";

  const previewRoute = [
    ...(sendTo.includes("manager") && managerOk ? [{ label: "Manager", sub: manager.name }] : []),
    ...(finals.length
      ? [
          {
            label: finals.map((g) => GROUP_LABEL[g]).join(" / "),
            sub: finals.length > 1 ? "any one of them" : (options.groups.find((x) => x.key === finals[0])?.names || []).slice(0, 2).join(", ") || null,
          },
        ]
      : []),
  ];

  const toggle = (key) => setSendTo((list) => (list.includes(key) ? list.filter((k) => k !== key) : [...list, key]));

  const addFiles = async (fileList) => {
    const files = [...(fileList || [])];
    if (fileRef.current) fileRef.current.value = "";
    if (files.length === 0) return;
    setError("");
    setNotice("");
    const room = options.maxPages - pages.length;
    if (files.length > room) setError(`Up to ${options.maxPages} pages per DTR — the first ${Math.max(0, room)} were added.`);
    setWorking("Compressing…");
    try {
      const added = [];
      for (const f of files.slice(0, Math.max(0, room))) {
        const c = await compressDocumentImage(f);
        added.push({ key: `${Date.now()}-${added.length}-${f.name}`, dataUrl: c.dataUrl, bytes: c.bytes, original: f.size, name: f.name });
      }
      setPages((p) => [...p, ...added]);
    } catch (err) {
      setError(err.message);
    } finally {
      setWorking("");
    }
  };

  const send = async () => {
    setError("");
    setNotice("");
    setWorking("Sending…");
    try {
      const r = await api.post("/dtr", {
        for: forWhom,
        ...(forWhom === "employee" ? { employee_id: Number(employeeId) } : {}),
        ...(forWhom === "outside" ? { worker_name: workerName, worker_company: workerCompany } : {}),
        period_start: period,
        send_to: sendTo.filter((k) => k !== "manager" || managerOk),
        note,
        pages: pages.map((p) => p.dataUrl),
        original_bytes: totalOriginal,
      });
      const whose = forWhom === "me" ? "" : ` ${r.employee_name}'s DTR`;
      setNotice(
        `${r.replaced ? "New version of" : "Sent"}${whose || " your DTR"} for ${r.period_label}${r.replaced ? " sent" : ""}. It goes first to ${r.first_step_label}` +
          (r.recipients > 0
            ? `, who ${r.recipients === 1 ? "was" : "were"} e-mailed a copy.`
            : " — nobody there has an e-mail address yet, so an admin can approve it instead.")
      );
      setPages([]);
      setNote("");
      load();
      onChanged();
    } catch (err) {
      setError(err.message);
    } finally {
      setWorking("");
    }
  };

  const withdraw = async (row) => {
    const whose = row.mine ? "your DTR" : `the DTR of ${row.employee_name}`;
    if (!window.confirm(`Withdraw ${whose} for ${row.period_label}? It is taken off the approvers' list.`)) return;
    setError("");
    setNotice("");
    try {
      await api.del(`/dtr/${row.id}`);
      setNotice(`${row.mine ? "Your DTR" : `The DTR of ${row.employee_name}`} for ${row.period_label} was withdrawn.`);
      load();
      onChanged();
    } catch (err) {
      setError(err.message);
    }
  };

  // Same split as Expenses → Closed reports: what still needs something
  // (waiting, or returned for changes) stays here; approved DTRs are done and
  // move to the "Approved DTRs" card below, closed until opened.
  const liveRows = mine.filter((m) => m.status !== "approved");
  const approvedRows = mine.filter((m) => m.status === "approved");

  const statusFor = (start) => {
    if (!subjectReady) return "";
    const m = mine.find((x) => matches(x, start));
    return m ? ` — ${STATUS_LABEL[m.status].toLowerCase()}` : "";
  };

  const sentTable = (rows) => (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Cut-off</th>
            <th>Status</th>
            <th>For</th>
            <th>Sent</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((m) => (
            <tr key={m.id}>
              <td>{m.period_label}</td>
              <td>
                <DtrProgress dtr={m} dots={false} />
              </td>
              <td>
                {m.mine ? "You" : m.employee_name}
                {!m.mine && (
                  <span className="subtitle" style={{ display: "block", fontSize: "calc(12px * var(--font-scale))", margin: 0 }}>
                    {m.is_outside ? m.department_name : m.submitted_by_self ? "Sent by them" : `Sent by ${m.submitted_by_name}`}
                  </span>
                )}
                {m.mine && !m.submitted_by_self && m.submitted_by_name && (
                  <span className="subtitle" style={{ display: "block", fontSize: "calc(12px * var(--font-scale))", margin: 0 }}>
                    Sent by {m.submitted_by_name}
                  </span>
                )}
              </td>
              <td>{formatDateTime(m.submitted_at)}</td>
              <td>
                <div className="col-actions">
                  <button type="button" className="btn btn-sm btn-secondary" onClick={() => onView(m.id)}>
                    View
                  </button>
                  {m.status !== "approved" && (
                    <button type="button" className="btn btn-sm btn-secondary" onClick={() => withdraw(m)}>
                      Withdraw
                    </button>
                  )}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  return (
    <>
    <div className="card">
      <CardHead
        icon="clipboard"
        tone="blue"
        title="My DTR"
        subtitle="Send a photo of a daily time record for each cut-off (1st–15th, and 16th to month-end) — yours, or for others such as subcontractor labor. Photos are made smaller before they are sent."
      />
      {error && <div className="error-banner">{error}</div>}
      {notice && <div className="success-banner">{notice}</div>}

      <div className="dtr-for" role="radiogroup" aria-label="Who the DTR is for">
        {options.canSubmitForMe && (
          <label className={forWhom === "me" ? "active" : ""}>
            <input type="radio" name="dtr-for" checked={forWhom === "me"} onChange={() => setForWhom("me")} />
            For me
          </label>
        )}
        <label className={forWhom !== "me" ? "active" : ""}>
          <input type="radio" name="dtr-for" checked={forWhom !== "me"} onChange={() => setForWhom("employee")} />
          For others
        </label>
      </div>

      {forWhom !== "me" && (
        <div className="dtr-others">
          <div className="dtr-for-kind">
            <label>
              <input type="radio" name="dtr-kind" checked={forWhom === "employee"} onChange={() => setForWhom("employee")} />
              An employee
            </label>
            <label>
              <input type="radio" name="dtr-kind" checked={forWhom === "outside"} onChange={() => setForWhom("outside")} />
              Not in the system — e.g. subcontractor labor
            </label>
          </div>
          {forWhom === "employee" ? (
            <div className="form-row" style={{ margin: 0, maxWidth: 360 }}>
              <label htmlFor="dtr-employee">Employee</label>
              <select id="dtr-employee" value={employeeId} onChange={(e) => setEmployeeId(e.target.value)}>
                <option value="">{people ? "Choose…" : "Loading…"}</option>
                {(people || []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.department_name ? ` — ${p.department_name}` : ""}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
              <div className="form-row" style={{ margin: 0, flex: "1 1 220px" }}>
                <label htmlFor="dtr-worker">Worker's full name</label>
                <input id="dtr-worker" value={workerName} maxLength={120} onChange={(e) => setWorkerName(e.target.value)} placeholder="e.g. Pedro Santos" />
              </div>
              <div className="form-row" style={{ margin: 0, flex: "1 1 220px" }}>
                <label htmlFor="dtr-company">Subcontractor / agency (optional)</label>
                <input id="dtr-company" value={workerCompany} maxLength={120} onChange={(e) => setWorkerCompany(e.target.value)} placeholder="e.g. JRS Manpower" />
              </div>
            </div>
          )}
        </div>
      )}

      {/* Approval progress first: where this DTR is, or the route it will take. */}
      {subjectReady && (
        <section className="dtr-progress-panel" aria-label="Approval progress">
          <h3>
            Approval progress <span>· {options.periods.find((p) => p.start === period)?.label}{forWhom !== "me" && whoseLabel !== "their" ? ` · ${whoseLabel.replace(/'s$/, "")}` : ""}</span>
          </h3>
          {existing ? (
            <>
              <p className="dtr-progress-lead">
                <StatusBadge status={existing.status} />{" "}
                {existing.status === "pending" && (
                  <>
                    Sent {formatDateTime(existing.submitted_at)}
                    {!existing.submitted_by_self && existing.submitted_by_name ? ` by ${existing.submitted_by_name}` : ""}. Sending again
                    replaces it and starts the route over.
                  </>
                )}
                {existing.status === "rejected" && <>Fix what is noted and send it again below — it starts the route over.</>}
                {existing.status === "approved" && (
                  <>Approved — this cut-off is done. An approved DTR is final; ask whoever approved it if something needs correcting.</>
                )}
              </p>
              <DtrRoute dtr={existing} />
            </>
          ) : previewRoute.length > 0 ? (
            <>
              <p className="dtr-progress-lead">Not sent yet. Once sent it goes through these steps:</p>
              <DtrRoute preview={previewRoute} />
            </>
          ) : (
            <p className="dtr-progress-lead" style={{ color: "var(--danger)" }}>Tick at least one approver below.</p>
          )}
        </section>
      )}

      <div className="form-row" style={{ margin: "12px 0 0", maxWidth: 360 }}>
        <label htmlFor="dtr-period">Cut-off</label>
        <select id="dtr-period" value={period} onChange={(e) => setPeriod(e.target.value)}>
          {options.periods.map((p) => (
            <option key={p.start} value={p.start}>
              {p.label}
              {statusFor(p.start)}
            </option>
          ))}
        </select>
      </div>

      {!locked && subjectReady && (
        <>
          <fieldset className="dtr-send-to">
            <legend>Who approves {whoseLabel} DTR</legend>
            <label className={managerOk ? "" : "dtr-disabled"}>
              <input type="checkbox" checked={managerOk && sendTo.includes("manager")} onChange={() => toggle("manager")} disabled={!managerOk} />
              <span>
                <strong>Manager{manager?.name ? ` — ${manager.name}` : ""}</strong> approves first
                {!manager && <small>No manager is set{forWhom === "employee" ? " for them" : " on your employee record"}.</small>}
                {youAreManager && <small>You are their manager, and you cannot approve a DTR you send — it goes straight to the final approval.</small>}
                {managerOk && !manager.hasLogin && <small>{manager.name} has no login, so an admin approves this step for them.</small>}
                {managerOk && forWhom === "outside" && <small>Your manager, since you are sending it for them.</small>}
              </span>
            </label>
            <div className="dtr-send-to-finals">
              <span className="subtitle" style={{ margin: 0, fontSize: "calc(12px * var(--font-scale))" }}>
                {managerOk && sendTo.includes("manager") ? "Then the final approval, by any one of:" : "Approval by any one of:"}
              </span>
              {FINAL_GROUPS.map((key) => {
                const g = options.groups.find((x) => x.key === key);
                return (
                  <label key={key}>
                    <input type="checkbox" checked={sendTo.includes(key)} onChange={() => toggle(key)} />
                    <span>
                      <strong>{g.label}</strong>
                      {g.names?.length > 0 ? (
                        <small>
                          {g.names.slice(0, 3).join(", ")}
                          {g.names.length > 3 ? ` +${g.names.length - 3}` : ""}
                        </small>
                      ) : (
                        <small>nobody set up yet</small>
                      )}
                    </span>
                  </label>
                );
              })}
            </div>
            {previewRoute.length === 0 && <p style={{ color: "var(--danger)", fontSize: "calc(13px * var(--font-scale))", margin: "8px 0 0" }}>Tick at least one approver.</p>}
          </fieldset>

          <div className="dtr-pages">
            {pages.map((p, i) => (
              <figure key={p.key} className="dtr-page-thumb">
                <img src={p.dataUrl} alt={`DTR page ${i + 1}`} />
                <figcaption>
                  Page {i + 1} · {sizeLabel(p.bytes)}
                  <button
                    type="button"
                    className="btn btn-sm btn-secondary"
                    onClick={() => setPages((list) => list.filter((x) => x.key !== p.key))}
                    aria-label={`Remove page ${i + 1}`}
                  >
                    Remove
                  </button>
                </figcaption>
              </figure>
            ))}
            {pages.length < options.maxPages && (
              <label className="dtr-add-page">
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/*"
                  multiple
                  style={{ display: "none" }}
                  onChange={(e) => addFiles(e.target.files)}
                  disabled={Boolean(working)}
                />
                <span aria-hidden="true">📷</span>
                {pages.length === 0 ? `Take or choose a photo of ${whoseLabel} DTR` : "Add another page"}
              </label>
            )}
          </div>
          {pages.length > 0 && (
            <p className="subtitle" style={{ margin: "6px 0 0", fontSize: "calc(12px * var(--font-scale))" }}>
              {pages.length} page{pages.length === 1 ? "" : "s"} · {sizeLabel(totalOriginal)} made smaller to {sizeLabel(totalBytes)}
            </p>
          )}

          <div className="form-row" style={{ marginTop: 12 }}>
            <label htmlFor="dtr-note">Note (optional)</label>
            <textarea id="dtr-note" rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Anything they should know — e.g. a missed punch on the 8th" />
          </div>
          <button type="button" className="btn" onClick={send} disabled={pages.length === 0 || previewRoute.length === 0 || Boolean(working)}>
            {working || (existing ? "Send new version for approval" : "Send for approval")}
          </button>
        </>
      )}

      {mine.length > 0 && (
        <>
          <h3 style={{ margin: "20px 0 8px", fontSize: "calc(14px * var(--font-scale))" }}>
            Sent DTRs{" "}
            <span className="subtitle" style={{ fontWeight: 400, fontSize: "calc(12px * var(--font-scale))" }}>· in progress</span>
          </h3>
          {liveRows.length > 0 ? (
            sentTable(liveRows)
          ) : (
            <p className="subtitle" style={{ fontSize: "calc(13px * var(--font-scale))" }}>Nothing waiting — your approved DTRs are under Approved DTRs below.</p>
          )}
        </>
      )}
    </div>

    <PastRecords
      title="Approved DTRs"
      count={approvedRows.length ? `${approvedRows.length}${hasMore ? "+" : ""}` : 0}
      hint="Approved by everyone on the route. Nothing here is waiting on anybody."
    >
      {() => (
        <>
          {sentTable(approvedRows)}
          {hasMore && (
            <div className="dtr-older">
              <button type="button" className="btn btn-sm btn-secondary" onClick={loadMore} disabled={loadingMore}>
                {loadingMore ? "Loading…" : "Show more"}
              </button>
            </div>
          )}
        </>
      )}
    </PastRecords>
    </>
  );
}

function DtrInboxCard({ options, refreshKey, onView, onWaiting }) {
  const { formatDateTime } = useAppSettings();
  const [status, setStatus] = useState("mine");
  const [period, setPeriod] = useState("");
  const [data, setData] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    // One load for both lists: in progress here, decided in the card below.
    const q = new URLSearchParams();
    q.set("status", "all");
    if (period) q.set("period_start", period);
    api
      .get(`/dtr/inbox?${q}`)
      .then((d) => {
        setData(d);
        onWaiting?.(d.waiting);
        setError("");
      })
      .catch((err) => setError(err.message));
  }, [period, refreshKey]);

  const roles = options.reviewGroups.map((g) => (g === "manager" ? "the people you manage" : GROUP_LABEL[g]));
  const subtitle = data
    ? `DTRs for ${joinNames(roles).replace(/ or /, " and ")}. ${
        data.waiting > 0 ? `${data.waiting} waiting for your approval.` : "Nothing is waiting for your approval."
      }`
    : "Loading…";

  const rows = data?.rows || [];
  const liveRows = rows.filter((r) => r.status === "pending" && (status !== "mine" || r.canAct));
  const decidedRows = rows.filter((r) => r.status !== "pending");
  const inboxTable = (rows) => (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Employee</th>
            <th>Cut-off</th>
            <th>Approval progress</th>
            <th>Pages</th>
            <th>Sent</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td>
                {r.employee_name}
                {r.department_name && (
                  <span className="subtitle" style={{ display: "block", fontSize: "calc(12px * var(--font-scale))", margin: 0 }}>
                    {r.department_name}
                  </span>
                )}
              </td>
              <td>{r.period_label}</td>
              <td>
                <DtrProgress dtr={r} />
              </td>
              <td>{r.images_deleted_at ? "deleted" : r.pages}</td>
              <td>{formatDateTime(r.submitted_at)}</td>
              <td>
                <button type="button" className={`btn btn-sm${r.canAct ? "" : " btn-secondary"}`} onClick={() => onView(r.id)}>
                  {r.canAct ? "Review" : "View"}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  return (
    <>
    <div className="card">
      <CardHead icon="inbox" tone="violet" title="DTR submissions" subtitle={subtitle} />
      {error && <div className="error-banner">{error}</div>}
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 12 }}>
        <div className="form-row" style={{ margin: 0 }}>
          <label htmlFor="dtr-inbox-status">Show</label>
          <select id="dtr-inbox-status" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="mine">Waiting for my approval</option>
            <option value="pending">Everything in progress</option>
          </select>
        </div>
        <div className="form-row" style={{ margin: 0 }}>
          <label htmlFor="dtr-inbox-period">Cut-off</label>
          <select id="dtr-inbox-period" value={period} onChange={(e) => setPeriod(e.target.value)}>
            <option value="">All cut-offs</option>
            {options.periods.map((p) => (
              <option key={p.start} value={p.start}>
                {p.label}
              </option>
            ))}
          </select>
        </div>
      </div>
      {data && liveRows.length === 0 && (
        <div className="empty-state">
          {status === "mine" ? "No DTRs are waiting for your approval." : "Nothing in progress."}
          {decidedRows.length > 0 && " Approved and rejected DTRs are under Decided DTRs below."}
        </div>
      )}
      {liveRows.length > 0 && inboxTable(liveRows)}
    </div>

    <PastRecords
      title="Decided DTRs"
      count={decidedRows.length}
      hint="Approved or rejected. Nothing here is waiting on anybody."
    >
      {() => inboxTable(decidedRows)}
    </PastRecords>
    </>
  );
}

// Turns a page picture by deg (90, 180, 270) for viewing — a phone photo of a
// DTR often comes out sideways. Only the copy on screen changes; the DTR that
// was sent stays as it is.
async function rotatePicture(src, deg) {
  if (!deg) return src;
  const img = await new Promise((resolve, reject) => {
    const i = new Image();
    i.onload = () => resolve(i);
    i.onerror = () => reject(new Error("Could not load the page to turn it"));
    i.src = src;
  });
  const sideways = deg === 90 || deg === 270;
  const canvas = document.createElement("canvas");
  canvas.width = sideways ? img.naturalHeight : img.naturalWidth;
  canvas.height = sideways ? img.naturalWidth : img.naturalHeight;
  const ctx = canvas.getContext("2d");
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((deg * Math.PI) / 180);
  ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
  return canvas.toDataURL("image/jpeg", 0.92);
}

function DtrViewer({ id, onClose, onDecided }) {
  const { formatDateTime } = useAppSettings();
  const [dtr, setDtr] = useState(null);
  // Per page: how far it is turned, and the turned picture to show.
  const [turns, setTurns] = useState({});
  const [turned, setTurned] = useState({});
  const turn = (p, step) => {
    const deg = (((turns[p.page_no] || 0) + step) % 360 + 360) % 360;
    setTurns((t) => ({ ...t, [p.page_no]: deg }));
    rotatePicture(p.data, deg)
      .then((url) => setTurned((t) => ({ ...t, [p.page_no]: { deg, url } })))
      .catch((err) => setError(err.message));
  };
  const shown = (p) => {
    const deg = turns[p.page_no] || 0;
    const t = turned[p.page_no];
    return deg && t && t.deg === deg ? t.url : p.data;
  };
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(() => {
    api
      .get(`/dtr/${id}`)
      .then(setDtr)
      .catch((err) => setError(err.message));
  }, [id]);
  useEffect(() => {
    load();
  }, [load]);

  const current = dtr?.steps?.find((st) => st.step_no === dtr.current_step);
  const next = dtr?.steps?.find((st) => st.step_no === (dtr?.current_step || 0) + 1);

  const decide = async (decision) => {
    if (decision === "rejected" && !note.trim()) {
      const ok = window.confirm("Reject without a note? Tell them what to fix so the next version is right.");
      if (!ok) return;
    }
    setBusy(true);
    setError("");
    try {
      await api.put(`/dtr/${id}/decision`, { decision, decision_note: note });
      onDecided();
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const fileBase = dtr ? `DTR ${dtr.period_start} to ${dtr.period_end} - ${dtr.employee_name}` : "DTR";

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal dtr-viewer" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="DTR">
        {!dtr && !error && <p>Loading…</p>}
        {error && <div className="error-banner">{error}</div>}
        {dtr && (
          <>
            <h2 style={{ marginTop: 0 }}>
              {dtr.employee_name} — {dtr.period_label}
            </h2>
            <p className="subtitle" style={{ marginTop: 0 }}>
              <StatusBadge status={dtr.status} /> {dtr.pages} page{dtr.pages === 1 ? "" : "s"}, {sizeLabel(dtr.bytes)}
              {dtr.original_bytes ? ` (from ${sizeLabel(dtr.original_bytes)})` : ""}
            </p>
            {(dtr.is_outside || !dtr.submitted_by_self) && (
              <p className="subtitle" style={{ margin: "0 0 8px", fontSize: "calc(13px * var(--font-scale))" }}>
                {dtr.is_outside ? `${dtr.department_name}. ` : ""}
                {dtr.submitted_by_name ? `Sent by ${dtr.submitted_by_name}.` : ""}
              </p>
            )}
            <DtrRoute dtr={dtr} />
            {dtr.note && (
              <p style={{ margin: "12px 0" }}>
                <strong>Note from {dtr.submitted_by_self ? dtr.employee_name.split(" ")[0] : dtr.submitted_by_name || dtr.employee_name}:</strong> {dtr.note}
              </p>
            )}
            {dtr.images_deleted_at ? (
              <div className="warning-banner">
                The pictures were deleted on {formatDateTime(dtr.images_deleted_at)} after the keep period. This record of the DTR
                stays.
              </div>
            ) : (
              <div className="dtr-viewer-pages">
                {(dtr.page_images || []).map((p) =>
                  p.data ? (
                    <figure key={p.page_no}>
                      <a href={shown(p)} target="_blank" rel="noreferrer" title="Open full size">
                        <img src={shown(p)} alt={`Page ${p.page_no}`} />
                      </a>
                      <figcaption>
                        <span>
                          Page {p.page_no} ·{" "}
                          <a href={shown(p)} download={`${fileBase} - page ${p.page_no}.jpg`}>
                            Download
                          </a>
                        </span>
                        <span className="dtr-rotate">
                          <button type="button" className="btn btn-sm btn-secondary" onClick={() => turn(p, -90)} aria-label={`Rotate page ${p.page_no} left`} title="Rotate left">
                            ⟲
                          </button>
                          <button type="button" className="btn btn-sm btn-secondary" onClick={() => turn(p, 90)} aria-label={`Rotate page ${p.page_no} right`} title="Rotate right">
                            ⟳
                          </button>
                        </span>
                      </figcaption>
                    </figure>
                  ) : (
                    <p key={p.page_no} className="subtitle">
                      Page {p.page_no} was deleted.
                    </p>
                  )
                )}
              </div>
            )}

            {dtr.canDecide && (
              <div className="form-row" style={{ marginTop: 12 }}>
                <label htmlFor="dtr-decision-note">
                  {current?.label}: note to {dtr.employee_name.split(" ")[0]} (optional)
                </label>
                <textarea
                  id="dtr-decision-note"
                  rows={2}
                  maxLength={500}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="If you reject it, say what to fix — e.g. page 2 is blurry, missing signature"
                />
              </div>
            )}

          </>
        )}
        <div className="modal-actions">
          {dtr?.canDecide && (
            <>
              <button type="button" className="btn btn-danger" onClick={() => decide("rejected")} disabled={busy}>
                Reject
              </button>
              <button type="button" className="btn" onClick={() => decide("approved")} disabled={busy}>
                {next ? `Approve — send to ${next.label}` : "Approve"}
              </button>
            </>
          )}
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
