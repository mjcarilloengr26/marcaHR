import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import CardHead from "./CardHead";
import PastRecords from "./PastRecords";

// Inventory > Links. Admin and HR choose items and send a link to employees,
// who must be signed in to use it (pages/InventoryLink.jsx). What they send
// waits here: approve it (stock and details change, counts logged as
// adjustments) or send it back with a note. Rules: backend/src/routes/inventoryLinks.routes.js.

const nice = (stamp, withTime = true) => {
  if (!stamp) return "—";
  const d = new Date(`${stamp.replace(" ", "T")}Z`);
  if (Number.isNaN(d.getTime())) return stamp;
  return withTime ? d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : d.toLocaleDateString(undefined, { dateStyle: "medium" });
};
const SUB = {
  pending: { badge: "badge-pending", text: "Waiting for review" },
  returned: { badge: "badge-rejected", text: "Sent back" },
  approved: { badge: "badge-approved", text: "Approved" },
};
const LINK = {
  open: { badge: "badge-active", text: "Open" },
  off: { badge: "badge-cancelled", text: "Turned off" },
  expired: { badge: "badge-cancelled", text: "Expired" },
};

export default function InventoryLinks({ onWaiting }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [creating, setCreating] = useState(false);
  const [reviewing, setReviewing] = useState(null);

  const load = useCallback(async () => {
    try {
      const d = await api.get("/inventory-links");
      setData(d);
      onWaiting?.(d.waiting);
    } catch (e) {
      setError(e.message);
    }
  }, [onWaiting]);
  useEffect(() => {
    load();
  }, [load]);

  const turnOff = async (l) => {
    if (!window.confirm(`Turn off the link "${l.label}"? It stops working straight away. Anything already sent stays here.`)) return;
    try {
      await api.post(`/inventory-links/${l.id}/revoke`);
      setNotice(`"${l.label}" is off.`);
      load();
    } catch (e) {
      setError(e.message);
    }
  };

  if (!data) return error ? <div className="error-banner">{error}</div> : <div className="page-loading">Loading…</div>;

  const openSubs = data.submissions.filter((s) => s.status !== "approved");
  const doneSubs = data.submissions.filter((s) => s.status === "approved");
  const openLinks = data.links.filter((l) => l.state === "open");
  const closedLinks = data.links.filter((l) => l.state !== "open");

  const subTable = (rows) => (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th>From</th>
            <th>Link</th>
            <th>Changes</th>
            <th>Status</th>
            <th>Sent</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((s) => (
            <tr key={s.id}>
              <td><strong>{s.submitted_by_name || s.submitted_by_email}</strong></td>
              <td>{s.link_label}</td>
              <td>
                {s.line_count} item{Number(s.line_count) === 1 ? "" : "s"} changed · {s.new_count} new
              </td>
              <td>
                <span className={`badge ${SUB[s.status].badge}`}>{SUB[s.status].text}</span>
                {s.revision > 1 && <span className="subtitle" style={{ margin: "0 0 0 6px" }}>v{s.revision}</span>}
              </td>
              <td>{nice(s.submitted_at)}</td>
              <td className="col-actions">
                <button className={`btn btn-sm${s.status === "pending" ? "" : " btn-secondary"}`} onClick={() => setReviewing(s.id)}>
                  {s.status === "pending" ? "Review" : "View"}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  const linkTable = (rows) => (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th>Link</th>
            <th>For</th>
            <th>Items</th>
            <th>New items</th>
            <th>Status</th>
            <th>Works until</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((l) => (
            <tr key={l.id}>
              <td><strong>{l.label}</strong></td>
              <td>{l.employee_name || "Any signed-in employee"}</td>
              <td>{l.item_count}</td>
              <td>{l.allow_new ? "Allowed" : "No"}</td>
              <td><span className={`badge ${LINK[l.state].badge}`}>{LINK[l.state].text}</span></td>
              <td>{nice(l.expires_at, false)}</td>
              <td className="col-actions">
                {l.state === "open" && <button className="btn btn-secondary btn-sm" onClick={() => turnOff(l)}>Turn off</button>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  return (
    <>
      {error && <div className="error-banner">{error}</div>}
      {notice && <div className="success-banner">{notice}</div>}

      <div className="card">
        <CardHead
          icon="box"
          tone="teal"
          title="Updates waiting"
          subtitle="Counts, corrections and new items sent through inventory links. Stock changes only when you approve."
        />
        {openSubs.length === 0 ? <p className="subtitle" style={{ margin: 0 }}>Nothing waiting.</p> : subTable(openSubs)}
      </div>

      <div className="card">
        <CardHead
          icon="layers"
          tone="violet"
          title="Inventory links"
          subtitle="Pick the items someone may update and send them the link. They must be signed in to the portal to use it; costs and prices are never shown."
        >
          <button className="btn" onClick={() => setCreating(true)}>+ New link</button>
        </CardHead>
        {openLinks.length === 0 ? <p className="subtitle" style={{ margin: 0 }}>No open links.</p> : linkTable(openLinks)}
      </div>

      <PastRecords title="Approved updates" count={doneSubs.length} hint="Already applied to stock.">
        {() => subTable(doneSubs)}
      </PastRecords>
      <PastRecords title="Closed links" count={closedLinks.length} hint="Turned off or expired.">
        {() => linkTable(closedLinks)}
      </PastRecords>

      {creating && <NewLinkDialog data={data} onClose={() => setCreating(false)} onCreated={load} />}
      {reviewing && (
        <ReviewDialog
          id={reviewing}
          onClose={() => setReviewing(null)}
          onDone={(msg) => {
            setReviewing(null);
            setNotice(msg);
            load();
          }}
        />
      )}
    </>
  );
}

function NewLinkDialog({ data, onClose, onCreated }) {
  const [form, setForm] = useState({ label: "", employee_id: "", allow_new: true, days: 7 });
  const [picked, setPicked] = useState(() => new Set());
  const [search, setSearch] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [made, setMade] = useState(null);
  const [copied, setCopied] = useState("");

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q ? data.items.filter((i) => `${i.sku} ${i.name} ${i.category || ""}`.toLowerCase().includes(q)) : data.items;
  }, [data.items, search]);
  const toggle = (id) =>
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const allShown = shown.length > 0 && shown.every((i) => picked.has(i.id));

  const create = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError("");
    try {
      const r = await api.post("/inventory-links", { ...form, item_ids: [...picked] });
      setMade(r);
      onCreated();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const url = made ? `${window.location.origin}/inventory-link/${made.token}` : "";
  const message = made
    ? `Please update the inventory for "${made.link.label}" here: ${url}\nSign in to the portal first. The link works until ${nice(made.link.expires_at, false)}.`
    : "";
  const copy = async (text, which) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(which);
    } catch {
      window.prompt("Copy this:", text);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal modal-wide" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="New inventory link">
        {!made ? (
          <form onSubmit={create}>
            <h2>New inventory link</h2>
            {error && <div className="error-banner">{error}</div>}
            <div className="gl-grid">
              <div className="form-row">
                <label htmlFor="il-label">What it is for *</label>
                <input id="il-label" value={form.label} maxLength={120} placeholder="e.g. Warehouse A count — December" onChange={(e) => setForm({ ...form, label: e.target.value })} />
              </div>
              <div className="form-row">
                <label htmlFor="il-emp">Who can use it</label>
                <select id="il-emp" value={form.employee_id} onChange={(e) => setForm({ ...form, employee_id: e.target.value })}>
                  <option value="">Any signed-in employee with the link</option>
                  {data.employees.map((e) => (
                    <option key={e.id} value={e.id}>Only {e.name}</option>
                  ))}
                </select>
              </div>
              <div className="form-row">
                <label htmlFor="il-days">Works for</label>
                <select id="il-days" value={form.days} onChange={(e) => setForm({ ...form, days: Number(e.target.value) })}>
                  {data.lifetimes.map((d) => (
                    <option key={d} value={d}>{d} day{d === 1 ? "" : "s"}</option>
                  ))}
                </select>
              </div>
            </div>
            <label className="gl-check">
              <input type="checkbox" checked={form.allow_new} onChange={(e) => setForm({ ...form, allow_new: e.target.checked })} />
              They may also add new items (with quantity)
            </label>

            <div className="form-row">
              <label>Items they may update ({picked.size} chosen)</label>
              <div className="il-picker-head">
                <input type="search" placeholder="Search SKU, name or category" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search items" />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() =>
                    setPicked((s) => {
                      const n = new Set(s);
                      for (const i of shown) allShown ? n.delete(i.id) : n.add(i.id);
                      return n;
                    })
                  }
                >
                  {allShown ? "Untick these" : `Tick all ${shown.length}`}
                </button>
              </div>
              <div className="il-picker">
                {shown.map((i) => (
                  <label key={i.id} className="il-pick">
                    <input type="checkbox" checked={picked.has(i.id)} onChange={() => toggle(i.id)} />
                    <span className="il-sku">{i.sku}</span> {i.name}
                    {i.category && <span className="subtitle" style={{ margin: 0 }}> · {i.category}</span>}
                  </label>
                ))}
                {shown.length === 0 && <p className="subtitle">No item matches.</p>}
              </div>
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
              <button className="btn" disabled={saving}>{saving ? "Creating…" : "Create link"}</button>
            </div>
          </form>
        ) : (
          <>
            <h2>Link ready</h2>
            <p className="subtitle">
              This is the only time the link is shown — copy it now. Whoever opens it must sign in to the portal
              {made.link.employee_id ? ", and only the employee you chose can use it" : ""}.
            </p>
            <div className="form-row">
              <label htmlFor="il-url">Link</label>
              <input id="il-url" readOnly value={url} onFocus={(e) => e.target.select()} />
            </div>
            <div className="gl-copy">
              <button className="btn" onClick={() => copy(message, "message")}>{copied === "message" ? "Message copied ✓" : "Copy message"}</button>
              <button className="btn btn-secondary" onClick={() => copy(url, "link")}>{copied === "link" ? "Link copied ✓" : "Copy link only"}</button>
              {typeof navigator.share === "function" && (
                <button className="btn btn-secondary" onClick={() => navigator.share({ title: "Inventory update", text: message }).catch(() => {})}>Share…</button>
              )}
            </div>
            <div className="modal-actions">
              <button className="btn btn-secondary" onClick={onClose}>Done</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

const FIELD = { quantity: "Quantity", name: "Name", category: "Category", unit: "Unit", location_id: "Location" };

function ReviewDialog({ id, onClose, onDone }) {
  const [d, setD] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [skip, setSkip] = useState(() => new Set());
  const [skus, setSkus] = useState({});
  const [returning, setReturning] = useState(false);
  const [note, setNote] = useState("");
  const [big, setBig] = useState(null);

  useEffect(() => {
    api
      .get(`/inventory-links/submissions/${id}`)
      .then((r) => {
        setD(r);
        const stamp = new Date().toISOString().slice(2, 10).replace(/-/g, "");
        setSkus(Object.fromEntries((r.submission.data.new_items || []).map((n, i) => [n.key, n.sku || `NEW-${stamp}-${i + 1}`])));
      })
      .catch((e) => setError(e.message));
  }, [id]);

  const act = async (path, body, msg) => {
    setBusy(true);
    setError("");
    try {
      await api.post(`/inventory-links/submissions/${id}/${path}`, body);
      onDone(msg);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  const toggle = (key) =>
    setSkip((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });

  const sub = d?.submission;
  const data = sub?.data;
  const pending = sub?.status === "pending";
  const locName = (v) => (v === null || v === undefined || v === "" ? "—" : d.locations.find((l) => l.id === Number(v))?.name || `#${v}`);
  const show = (key, v) => (key === "location_id" ? locName(v) : v === null || v === undefined || v === "" ? "—" : String(v));

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal modal-wide" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Review inventory update">
        {!d ? (
          error ? <div className="error-banner">{error}</div> : <div className="page-loading">Loading…</div>
        ) : (
          <>
            <h2>Inventory update · {sub.link_label}</h2>
            <p className="subtitle" style={{ marginTop: 0 }}>
              From <strong>{sub.submitted_by_name || sub.submitted_by_email}</strong> · {sub.revision > 1 ? `version ${sub.revision}, ` : ""}sent {nice(sub.submitted_at)}
            </p>
            {data.comment && <p className="gl-note"><strong>Comment:</strong> {data.comment}</p>}
            {sub.review_note && <p className="gl-note"><strong>{sub.status === "returned" ? "Sent back with:" : "Earlier sent back with:"}</strong> {sub.review_note}</p>}
            {error && <div className="error-banner">{error}</div>}

            {data.lines.length > 0 && (
              <>
                <h3 className="gl-h2">Changes to {data.lines.length} item{data.lines.length === 1 ? "" : "s"}</h3>
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        {pending && <th>Apply</th>}
                        <th>Item</th>
                        <th>What</th>
                        <th>When sent</th>
                        <th>Now</th>
                        <th>Proposed</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.lines.flatMap((l) => {
                        const now = d.items.find((i) => i.id === l.item_id);
                        const rows = Object.keys(l.change).map((k) => [FIELD[k] || k, show(k, l.before[k]), now ? show(k, k === "quantity" ? Number(now.quantity_on_hand) : now[k]) : "gone", show(k, l.change[k])]);
                        if (l.note) rows.push(["Note", "", "", l.note]);
                        const off = skip.has(`i${l.item_id}`);
                        return rows.map(([what, then, cur, next], i) => (
                          <tr key={`${l.item_id}-${what}`} className={off ? "il-skipped" : ""}>
                            {pending && <td>{i === 0 && <input type="checkbox" aria-label={`Apply changes to ${l.sku}`} checked={!off} onChange={() => toggle(`i${l.item_id}`)} />}</td>}
                            <td>{i === 0 ? <><span className="il-sku">{l.sku}</span> {now?.name || ""}</> : ""}</td>
                            <td>{what}</td>
                            <td>{then}</td>
                            <td className={cur !== then && what !== "Note" ? "il-moved" : ""} title={cur !== then && what !== "Note" ? "Changed since it was sent" : undefined}>{cur}</td>
                            <td><strong>{next}</strong></td>
                          </tr>
                        ));
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}

            {data.new_items.length > 0 && (
              <>
                <h3 className="gl-h2">New items ({data.new_items.length})</h3>
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        {pending && <th>Add</th>}
                        <th>SKU</th>
                        <th>Name</th>
                        <th>Quantity</th>
                        <th>Category</th>
                        <th>Location</th>
                        <th>Photos</th>
                        <th>Notes</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.new_items.map((n) => {
                        const off = skip.has(n.key);
                        return (
                          <tr key={n.key} className={off ? "il-skipped" : ""}>
                            {pending && <td><input type="checkbox" aria-label={`Add ${n.name}`} checked={!off} onChange={() => toggle(n.key)} /></td>}
                            <td>
                              {pending ? (
                                <input className="il-sku-input" value={skus[n.key] || ""} maxLength={60} aria-label={`SKU for ${n.name}`} onChange={(e) => setSkus({ ...skus, [n.key]: e.target.value })} disabled={off} />
                              ) : (
                                n.sku || "—"
                              )}
                            </td>
                            <td><strong>{n.name}</strong></td>
                            <td>{n.quantity} {n.unit}</td>
                            <td>{n.category || "—"}</td>
                            <td>{locName(n.location_id)}</td>
                            <td>
                              <div className="il-photos il-photos-small">
                                {(n.photos || []).map((p, pi) => (
                                  <button key={pi} type="button" className="il-photo-view" onClick={() => setBig(p)} aria-label={`Photo ${pi + 1} of ${n.name}`}>
                                    <img src={p} alt="" />
                                  </button>
                                ))}
                                {!(n.photos || []).length && "—"}
                              </div>
                            </td>
                            <td>{n.notes || ""}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                {pending && <p className="subtitle" style={{ margin: "4px 0 0" }}>New items start with no cost, price or reorder level — set those on the Inventory page after approving. Their photos go with them.</p>}
                {big && (
                  <div className="il-lightbox-inline">
                    <img src={big} alt="New item" />
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => setBig(null)}>Close photo</button>
                  </div>
                )}
              </>
            )}

            {pending && returning && (
              <div className="form-row">
                <label htmlFor="ir-note">What should they change? *</label>
                <textarea id="ir-note" rows={3} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
                <p className="subtitle" style={{ margin: "4px 0 0" }}>They see this when they reopen the link.</p>
              </div>
            )}

            <div className="modal-actions">
              <button className="btn btn-secondary" onClick={onClose} disabled={busy}>Close</button>
              {pending && !returning && (
                <>
                  <button className="btn btn-secondary" onClick={() => setReturning(true)} disabled={busy}>Send back…</button>
                  <button className="btn" disabled={busy} onClick={() => act("approve", { skip: [...skip], skus }, "Approved — stock and items updated.")}>
                    {busy ? "Applying…" : skip.size ? "Approve the ticked ones" : "Approve and apply"}
                  </button>
                </>
              )}
              {pending && returning && (
                <>
                  <button className="btn btn-secondary" onClick={() => setReturning(false)} disabled={busy}>Back</button>
                  <button className="btn" disabled={busy || note.trim().length < 3} onClick={() => act("return", { note }, "Sent back.")}>
                    {busy ? "Sending…" : "Send back"}
                  </button>
                </>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
