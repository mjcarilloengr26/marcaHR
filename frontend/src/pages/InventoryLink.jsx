import { useEffect, useMemo, useState } from "react";
import { useParams } from "react-router-dom";
import { api } from "../api/client";
import { compressImageFile } from "../utils/image";

// The page behind an inventory link (/inventory-link/:token), for a signed-in
// employee. It shows only the items the link was made for: they correct the
// count and details, add new items if the link allows, and send it for review.
// Stock changes only when an admin or HR approves it. Costs and prices are
// never shown here.

const STATUS = {
  pending: { tone: "badge-pending", text: "Waiting for review" },
  returned: { tone: "badge-rejected", text: "Sent back for changes" },
};
const nice = (stamp) => {
  if (!stamp) return "";
  const d = new Date(`${stamp.replace(" ", "T")}Z`);
  return Number.isNaN(d.getTime()) ? stamp : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};
const fmtQty = (n) => (n === null || n === undefined || n === "" ? "" : String(Number(n)));
const blankNew = (n) => ({ key: `a${n}`, name: "", sku: "", category: "", unit: "pcs", quantity: "", location_id: "", notes: "", photos: [] });
const MAX_PHOTOS = 3;

export default function InventoryLink() {
  const { token } = useParams();
  const [info, setInfo] = useState(null);
  const [dead, setDead] = useState("");
  const [edits, setEdits] = useState({});
  const [added, setAdded] = useState([]);
  const [comment, setComment] = useState("");
  const [search, setSearch] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [viewing, setViewing] = useState(null);
  const [busyPhoto, setBusyPhoto] = useState("");

  const fill = (d) => {
    setInfo(d);
    const sent = d.submission?.data;
    const e = {};
    for (const l of sent?.lines || []) {
      e[l.item_id] = { ...Object.fromEntries(Object.entries(l.change).map(([k, v]) => [k === "quantity" ? "quantity" : k, v ?? ""])), note: l.note || "" };
    }
    setEdits(e);
    setAdded((sent?.new_items || []).map((n, i) => ({ ...blankNew(i + 1), ...n, quantity: fmtQty(n.quantity), location_id: n.location_id ?? "", sku: n.sku || "", category: n.category || "", notes: n.notes || "", photos: n.photos || [] })));
    setComment(sent?.comment || "");
  };

  useEffect(() => {
    api
      .get(`/inventory-links/use/${encodeURIComponent(token)}`)
      .then(fill)
      .catch((e) => setDead(e.message));
  }, [token]);

  const items = useMemo(() => info?.items || [], [info]);
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return items;
    return items.filter((i) => `${i.sku} ${i.name} ${i.category || ""}`.toLowerCase().includes(q));
  }, [items, search]);

  if (dead) {
    return (
      <div className="card gl-dead">
        <h1>This link cannot be used</h1>
        <p className="subtitle">{dead}</p>
      </div>
    );
  }
  if (!info) return <div className="page-loading">Loading…</div>;

  const valueOf = (item, key) => (edits[item.id] && key in edits[item.id] ? edits[item.id][key] : key === "quantity" ? fmtQty(item.quantity_on_hand) : item[key] ?? "");
  const set = (item, key, value) => setEdits((e) => ({ ...e, [item.id]: { ...e[item.id], [key]: value } }));
  const changedKeys = (item) => {
    const e = edits[item.id] || {};
    const keys = [];
    if ("quantity" in e && e.quantity !== "" && Number(e.quantity) !== Number(item.quantity_on_hand)) keys.push("quantity");
    for (const k of ["name", "category", "unit"]) if (k in e && String(e[k] ?? "").trim() !== String(item[k] ?? "")) keys.push(k);
    if ("location_id" in e && String(e.location_id ?? "") !== String(item.location_id ?? "")) keys.push("location_id");
    if (String(e.note || "").trim()) keys.push("note");
    return keys;
  };
  const changedCount = items.filter((i) => changedKeys(i).length).length;
  const addedCount = added.filter((n) => n.name.trim()).length;

  // Shrunk on the phone before it is kept: a camera original is several MB,
  // a 1200-pixel JPEG is a couple of hundred KB and still shows the label.
  const addPhotos = async (key, files) => {
    setError("");
    setBusyPhoto(key);
    try {
      const have = added.find((n) => n.key === key)?.photos.length || 0;
      const picked = [...files].filter((f) => /^image\//.test(f.type || "")).slice(0, MAX_PHOTOS - have);
      if (!picked.length) throw new Error(have >= MAX_PHOTOS ? `Up to ${MAX_PHOTOS} photos per item` : "Choose a photo");
      const shrunk = [];
      for (const f of picked) shrunk.push(await compressImageFile(f, 1200, 0.72));
      setAdded((list) => list.map((n) => (n.key === key ? { ...n, photos: [...n.photos, ...shrunk].slice(0, MAX_PHOTOS) } : n)));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusyPhoto("");
    }
  };

  const send = async () => {
    setSending(true);
    setError("");
    setNotice("");
    try {
      const lines = items
        .filter((i) => changedKeys(i).length)
        .map((i) => {
          const keys = changedKeys(i);
          const e = edits[i.id];
          const line = { item_id: i.id };
          for (const k of keys) line[k] = e[k];
          return line;
        });
      const saved = await api.put(`/inventory-links/use/${encodeURIComponent(token)}`, {
        lines,
        new_items: added.filter((n) => n.name.trim()),
        comment,
      });
      setInfo((d) => ({ ...d, submission: saved }));
      setNotice(saved.revision > 1 ? "Your changes were sent again for review." : "Sent for review. Stock changes once an admin or HR approves it.");
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (e) {
      setError(e.message);
      window.scrollTo({ top: 0, behavior: "smooth" });
    } finally {
      setSending(false);
    }
  };

  const sub = info.submission;
  const status = sub && STATUS[sub.status];

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Inventory update · {info.label}</h1>
          <p className="subtitle">
            Correct the count or details of the items below{info.allow_new ? ", or add items that are missing" : ""}. Nothing changes
            in stock until an admin or HR approves it. This link works until {nice(info.expires_at)}.
          </p>
        </div>
      </div>

      {status && (
        <div className={`card gl-status gl-status-${sub.status}`}>
          <span className={`badge ${status.tone}`}>{status.text}</span>
          <span className="subtitle" style={{ margin: 0 }}>
            {sub.revision > 1 ? `Version ${sub.revision}, sent` : "Sent"} {nice(sub.submitted_at)} — you can still change it below and send again.
          </span>
          {sub.status === "returned" && sub.review_note && (
            <p className="gl-note"><strong>What to change:</strong> {sub.review_note}</p>
          )}
        </div>
      )}
      {!sub && info.lastApproved && (
        <div className="success-banner">Your last update (sent {nice(info.lastApproved.submitted_at)}) was approved. You can send another.</div>
      )}
      {error && <div className="error-banner">{error}</div>}
      {notice && <div className="success-banner">{notice}</div>}

      {items.length > 0 && (
        <div className="card">
          <div className="il-head">
            <h2 className="gl-h2" style={{ margin: 0 }}>Items ({items.length})</h2>
            {items.length > 8 && (
              <input className="il-search" type="search" placeholder="Search SKU or name" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search items" />
            )}
          </div>
          <div className="il-items">
            {shown.map((i) => {
              const changed = changedKeys(i);
              return (
                <div key={i.id} className={`il-item${changed.length ? " gl-task-changed" : ""}`}>
                  <div className="il-item-top">
                    <span className="il-sku">{i.sku}</span>
                    {changed.length > 0 && (
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEdits((e) => { const n = { ...e }; delete n[i.id]; return n; })}>
                        ↺ Undo
                      </button>
                    )}
                  </div>
                  <div className="gl-grid gl-grid-tight">
                    <div className="form-row">
                      <label>Quantity on hand</label>
                      <input type="number" min={0} step="any" value={valueOf(i, "quantity")} onChange={(e) => set(i, "quantity", e.target.value)} />
                      {changed.includes("quantity") && <small className="il-was">Was {fmtQty(i.quantity_on_hand)} {i.unit}</small>}
                    </div>
                    <div className="form-row">
                      <label>Name</label>
                      <input value={valueOf(i, "name")} maxLength={200} onChange={(e) => set(i, "name", e.target.value)} />
                    </div>
                    <div className="form-row">
                      <label>Category</label>
                      <input value={valueOf(i, "category")} maxLength={100} onChange={(e) => set(i, "category", e.target.value)} />
                    </div>
                    <div className="form-row">
                      <label>Unit</label>
                      <input value={valueOf(i, "unit")} maxLength={30} onChange={(e) => set(i, "unit", e.target.value)} />
                    </div>
                    <div className="form-row">
                      <label>Location</label>
                      <select value={valueOf(i, "location_id") ?? ""} onChange={(e) => set(i, "location_id", e.target.value)}>
                        <option value="">— none —</option>
                        {info.locations.map((l) => (
                          <option key={l.id} value={l.id}>{l.name}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <input className="gl-notes" placeholder="Note for the reviewer (optional)" maxLength={500} value={edits[i.id]?.note || ""} onChange={(e) => set(i, "note", e.target.value)} />
                </div>
              );
            })}
            {shown.length === 0 && <p className="subtitle">No item matches “{search}”.</p>}
          </div>
        </div>
      )}

      {info.allow_new && (
        <div className="card">
          <h2 className="gl-h2">New items</h2>
          {added.length === 0 && <p className="subtitle" style={{ marginTop: 0 }}>Found something on the shelf that is not in the list? Add it here.</p>}
          <div className="il-items">
            {added.map((n, idx) => {
              const upd = (patch) => setAdded((list) => list.map((x) => (x.key === n.key ? { ...x, ...patch } : x)));
              return (
                <div key={n.key} className="il-item">
                  <div className="il-item-top">
                    <span className="il-sku">New item {idx + 1}</span>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => setAdded((list) => list.filter((x) => x.key !== n.key))} aria-label={`Remove new item ${idx + 1}`}>✕</button>
                  </div>
                  <div className="gl-grid gl-grid-tight">
                    <div className="form-row">
                      <label>Name *</label>
                      <input value={n.name} maxLength={200} onChange={(e) => upd({ name: e.target.value })} />
                    </div>
                    <div className="form-row">
                      <label>Quantity</label>
                      <input type="number" min={0} step="any" value={n.quantity} onChange={(e) => upd({ quantity: e.target.value })} />
                    </div>
                    <div className="form-row">
                      <label>Unit</label>
                      <input value={n.unit} maxLength={30} onChange={(e) => upd({ unit: e.target.value })} />
                    </div>
                    <div className="form-row">
                      <label>Category</label>
                      <input value={n.category} maxLength={100} onChange={(e) => upd({ category: e.target.value })} />
                    </div>
                    <div className="form-row">
                      <label>SKU (if known)</label>
                      <input value={n.sku} maxLength={60} onChange={(e) => upd({ sku: e.target.value })} />
                    </div>
                    <div className="form-row">
                      <label>Location</label>
                      <select value={n.location_id} onChange={(e) => upd({ location_id: e.target.value })}>
                        <option value="">— none —</option>
                        {info.locations.map((l) => (
                          <option key={l.id} value={l.id}>{l.name}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <input className="gl-notes" placeholder="Notes (optional)" maxLength={1000} value={n.notes} onChange={(e) => upd({ notes: e.target.value })} />
                  <div className="il-photos">
                    {n.photos.map((p, pi) => (
                      <div key={pi} className="il-photo">
                        <button type="button" className="il-photo-view" onClick={() => setViewing(p)} aria-label={`View photo ${pi + 1} of ${n.name || `new item ${idx + 1}`}`}>
                          <img src={p} alt="" />
                        </button>
                        <button type="button" className="il-photo-remove" onClick={() => upd({ photos: n.photos.filter((_, x) => x !== pi) })} aria-label={`Remove photo ${pi + 1}`}>✕</button>
                      </div>
                    ))}
                    {n.photos.length < MAX_PHOTOS && (
                      <label className={`btn btn-secondary btn-sm il-photo-add${busyPhoto === n.key ? " is-busy" : ""}`}>
                        {busyPhoto === n.key ? "Adding…" : `📷 ${n.photos.length ? "Add another photo" : "Add photo"}`}
                        <input
                          type="file"
                          accept="image/*"
                          multiple
                          hidden
                          disabled={busyPhoto === n.key}
                          onChange={(e) => {
                            addPhotos(n.key, e.target.files);
                            e.target.value = "";
                          }}
                        />
                      </label>
                    )}
                    <span className="subtitle" style={{ margin: 0 }}>Up to {MAX_PHOTOS} — the item and its label or nameplate.</span>
                  </div>
                </div>
              );
            })}
          </div>
          {added.length < 100 && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setAdded((list) => [...list, blankNew(list.reduce((m, x) => Math.max(m, Number(x.key.slice(1)) || 0), 0) + 1)])}
            >
              + Add new item
            </button>
          )}
        </div>
      )}

      {viewing && (
        <div className="modal-backdrop" onClick={() => setViewing(null)}>
          <div className="il-lightbox" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Photo">
            <img src={viewing} alt="New item" />
            <button type="button" className="btn btn-secondary" onClick={() => setViewing(null)}>Close</button>
          </div>
        </div>
      )}

      <div className="card">
        <div className="form-row" style={{ marginBottom: 10 }}>
          <label htmlFor="il-comment">Comment for the reviewer (optional)</label>
          <textarea id="il-comment" rows={2} maxLength={1000} value={comment} onChange={(e) => setComment(e.target.value)} />
        </div>
        <div className="gl-send">
          <span className="subtitle" style={{ margin: 0 }}>
            {changedCount} item{changedCount === 1 ? "" : "s"} changed · {addedCount} new
          </span>
          <button type="button" className="btn" onClick={send} disabled={sending || (!changedCount && !addedCount)}>
            {sending ? "Sending…" : sub ? "Send the changes" : "Send for review"}
          </button>
        </div>
      </div>
    </div>
  );
}
