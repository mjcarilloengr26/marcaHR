import { useEffect, useState } from "react";
import { api } from "../api/client";
import { useAuth } from "../context/AuthContext";
import EmployeeMultiSelect from "../components/EmployeeMultiSelect";

const emptyCardForm = { title: "", description: "", employee_ids: [], due_date: "" };

// "2026-08-11" -> "Aug 11, 2026" — the raw ISO string was colliding visually
// with the assignee list on the card's meta line.
function formatDueDate(dateStr) {
  const d = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

// A card assigned to many people (up to "all employees") shouldn't spill a
// giant comma list down the card — show the first couple of names plus a
// count, with the full list available as a hover tooltip.
function assigneeSummary(assignees) {
  if (!assignees || assignees.length === 0) return null;
  const names = assignees.map((a) => a.employee_name);
  if (names.length <= 2) return { text: names.join(", "), full: names.join(", ") };
  return { text: `${names.slice(0, 2).join(", ")} +${names.length - 2} more`, full: names.join(", ") };
}

export default function Board() {
  const { user } = useAuth();
  const isHr = user.role === "admin" || user.role === "hr";
  const [columns, setColumns] = useState([]);
  const [employees, setEmployees] = useState([]);
  const [error, setError] = useState("");
  const [dragCard, setDragCard] = useState(null); // { id, fromColumnId }
  const [showCardForm, setShowCardForm] = useState(null); // columnId or null
  const [showColumnForm, setShowColumnForm] = useState(false);
  const [cardForm, setCardForm] = useState(emptyCardForm);
  const [columnName, setColumnName] = useState("");
  const [saving, setSaving] = useState(false);
  const [editingCard, setEditingCard] = useState(null); // the card being edited, or null
  // Card descriptions are clamped to a few lines on the card itself, so a long
  // one (meeting details, requirements lists) is unreadable in place. This
  // holds the card whose full details are open in the read-only viewer.
  const [viewingCard, setViewingCard] = useState(null);

  // Mirrors the backend's canManageCard check, so the Edit button only shows up
  // where the request would actually be allowed to succeed.
  const canManageCard = (card) =>
    isHr ||
    (user.employee_id && (card.assignees || []).some((a) => a.employee_id === user.employee_id)) ||
    (user.employee_id && user.employee_id === card.created_by);

  const load = () => api.get("/board").then(setColumns).catch((err) => setError(err.message));

  useEffect(() => {
    load();
    if (isHr) api.get("/employees").then(setEmployees).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleDragStart = (card) => (e) => {
    setDragCard({ id: card.id, fromColumnId: card.column_id });
    e.dataTransfer.effectAllowed = "move";
  };

  const handleDropOnCard = (targetCard) => async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!dragCard || dragCard.id === targetCard.id) return;
    try {
      await api.put(`/board/cards/${dragCard.id}/move`, {
        column_id: targetCard.column_id,
        position: targetCard.position,
      });
      load();
    } catch (err) {
      setError(err.message);
    } finally {
      setDragCard(null);
    }
  };

  const handleDropOnColumn = (column) => async (e) => {
    e.preventDefault();
    if (!dragCard) return;
    const nextPosition = column.cards.length;
    try {
      await api.put(`/board/cards/${dragCard.id}/move`, { column_id: column.id, position: nextPosition });
      load();
    } catch (err) {
      setError(err.message);
    } finally {
      setDragCard(null);
    }
  };

  // Mobile touch browsers don't fire native HTML5 drag events at all, so
  // dragging cards between columns silently does nothing there — this select
  // is a tap-only alternative that works everywhere drag-and-drop doesn't.
  const moveCardTo = async (card, columnId) => {
    const targetColumn = columns.find((c) => c.id === Number(columnId));
    if (!targetColumn) return;
    try {
      await api.put(`/board/cards/${card.id}/move`, { column_id: targetColumn.id, position: targetColumn.cards.length });
      load();
    } catch (err) {
      setError(err.message);
    }
  };

  const addCard = async (e, columnId) => {
    e.preventDefault();
    setSaving(true);
    setError("");
    try {
      await api.post("/board/cards", { ...cardForm, column_id: columnId });
      setShowCardForm(null);
      setCardForm(emptyCardForm);
      load();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const openEditCard = (card) => {
    setEditingCard(card);
    setCardForm({
      title: card.title,
      description: card.description || "",
      employee_ids: (card.assignees || []).map((a) => a.employee_id),
      due_date: card.due_date || "",
    });
  };

  const saveCardEdit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError("");
    try {
      await api.put(`/board/cards/${editingCard.id}`, cardForm);
      setEditingCard(null);
      setCardForm(emptyCardForm);
      load();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  // Named in the question rather than "this card": the board shows a dozen at
  // once and Remove sits next to View and Edit, so the click is easy to land
  // on the wrong one. A card that goes takes its comments and checklist with
  // it, and there is no undo.
  const deleteCard = async (card) => {
    if (!confirm(`Remove "${card.title}" from the board? This cannot be undone.`)) return;
    try {
      await api.del(`/board/cards/${card.id}`);
      load();
    } catch (err) {
      setError(err.message);
    }
  };

  const addColumn = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError("");
    try {
      await api.post("/board/columns", { name: columnName });
      setShowColumnForm(false);
      setColumnName("");
      load();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const deleteColumn = async (id) => {
    if (!confirm("Delete this column and all its cards?")) return;
    try {
      await api.del(`/board/columns/${id}`);
      load();
    } catch (err) {
      setError(err.message);
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>HR Task Board</h1>
          <p className="subtitle">
            {isHr ? "Drag cards between columns to update their status" : "Track your assigned tasks"}
          </p>
        </div>
        {isHr && (
          <button className="btn btn-secondary" onClick={() => setShowColumnForm(true)}>
            + Add column
          </button>
        )}
      </div>

      {error && <div className="error-banner">{error}</div>}

      <div className="board">
        {columns.map((column) => (
          <div
            key={column.id}
            className="board-column"
            onDragOver={isHr ? (e) => e.preventDefault() : undefined}
            onDrop={isHr ? handleDropOnColumn(column) : undefined}
          >
            <div className="board-column-header">
              <h2>{column.name}</h2>
              <span className="board-count">{column.cards.length}</span>
              {isHr && (
                <button
                  className="link-btn board-column-delete"
                  onClick={() => deleteColumn(column.id)}
                  aria-label={`Delete column ${column.name}`}
                  title="Delete column"
                >
                  ×
                </button>
              )}
            </div>

            {column.cards.map((card) => (
              <div
                key={card.id}
                className="board-card"
                draggable={isHr}
                onDragStart={isHr ? handleDragStart(card) : undefined}
                onDragOver={isHr ? (e) => e.preventDefault() : undefined}
                onDrop={isHr ? handleDropOnCard(card) : undefined}
              >
                <div className="board-card-title">{card.title}</div>
                {card.description && (
                  <div
                    className="board-card-desc"
                    role="button"
                    tabIndex={0}
                    title="Click to read the full description"
                    onClick={() => setViewingCard(card)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setViewingCard(card);
                      }
                    }}
                  >
                    {card.description}
                  </div>
                )}
                {(() => {
                  const summary = assigneeSummary(card.assignees);
                  return (
                    (summary || card.due_date) && (
                      <div className="board-card-meta">
                        {summary && <span title={summary.full}>{summary.text}</span>}
                        {card.due_date && <span>Due {formatDueDate(card.due_date)}</span>}
                      </div>
                    )
                  );
                })()}
                <div className="board-card-actions">
                  {isHr && (
                    <select
                      className="board-card-move"
                      value=""
                      onChange={(e) => e.target.value && moveCardTo(card, e.target.value)}
                      aria-label={`Move "${card.title}" to another column`}
                    >
                      <option value="">Move to…</option>
                      {columns
                        .filter((c) => c.id !== card.column_id)
                        .map((c) => (
                          <option key={c.id} value={c.id}>{c.name}</option>
                        ))}
                    </select>
                  )}
                  <span className="board-card-buttons">
                    <button className="link-btn" onClick={() => setViewingCard(card)}>
                      View
                    </button>
                    {canManageCard(card) && (
                      <button className="link-btn" onClick={() => openEditCard(card)}>
                        Edit
                      </button>
                    )}
                    <button className="link-btn board-card-delete" onClick={() => deleteCard(card)}>
                      Remove
                    </button>
                  </span>
                </div>
              </div>
            ))}

            {showCardForm === column.id ? (
              <form className="board-card-form" onSubmit={(e) => addCard(e, column.id)}>
                <input
                  placeholder="Card title"
                  value={cardForm.title}
                  onChange={(e) => setCardForm({ ...cardForm, title: e.target.value })}
                  required
                  autoFocus
                />
                <textarea
                  placeholder="Description (optional)"
                  rows={2}
                  value={cardForm.description}
                  onChange={(e) => setCardForm({ ...cardForm, description: e.target.value })}
                />
                {isHr && (
                  <EmployeeMultiSelect
                    employees={employees}
                    selectedIds={cardForm.employee_ids}
                    onChange={(ids) => setCardForm({ ...cardForm, employee_ids: ids })}
                  />
                )}
                <label className="board-card-form-label">
                  Due date
                  <input
                    type="date"
                    value={cardForm.due_date}
                    onChange={(e) => setCardForm({ ...cardForm, due_date: e.target.value })}
                  />
                </label>
                <div className="board-card-form-actions">
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowCardForm(null)}>
                    Cancel
                  </button>
                  <button type="submit" className="btn btn-sm" disabled={saving}>
                    {saving ? "Adding…" : "Add card"}
                  </button>
                </div>
              </form>
            ) : (
              <button className="board-add-card" onClick={() => setShowCardForm(column.id)}>
                + Add a card
              </button>
            )}
          </div>
        ))}

        {columns.length === 0 && <div className="empty-state">No columns yet.</div>}
      </div>

      {showColumnForm && (
        <div className="modal-backdrop" onClick={() => setShowColumnForm(false)}>
          <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={addColumn}>
            <h2>Add column</h2>
            <div className="form-row">
              <label>Name</label>
              <input value={columnName} onChange={(e) => setColumnName(e.target.value)} required autoFocus />
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setShowColumnForm(false)}>
                Cancel
              </button>
              <button type="submit" className="btn" disabled={saving}>
                {saving ? "Adding…" : "Add column"}
              </button>
            </div>
          </form>
        </div>
      )}

      {editingCard && (
        <div className="modal-backdrop" onClick={() => setEditingCard(null)}>
          <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={saveCardEdit}>
            <h2>Edit card</h2>
            <div className="form-row">
              <label>Title</label>
              <input value={cardForm.title} onChange={(e) => setCardForm({ ...cardForm, title: e.target.value })} required autoFocus />
            </div>
            <div className="form-row">
              <label>Description</label>
              <textarea
                rows={2}
                value={cardForm.description}
                onChange={(e) => setCardForm({ ...cardForm, description: e.target.value })}
              />
            </div>
            {isHr && (
              <div className="form-row">
                <label>Assigned to</label>
                <EmployeeMultiSelect
                  employees={employees}
                  selectedIds={cardForm.employee_ids}
                  onChange={(ids) => setCardForm({ ...cardForm, employee_ids: ids })}
                />
              </div>
            )}
            <div className="form-row">
              <label>Due date</label>
              <input type="date" value={cardForm.due_date} onChange={(e) => setCardForm({ ...cardForm, due_date: e.target.value })} />
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setEditingCard(null)}>
                Cancel
              </button>
              <button type="submit" className="btn" disabled={saving}>
                {saving ? "Saving…" : "Save changes"}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Read-only full view — available to everyone, including people who
          can't edit the card, since the point is just to read a description
          that's too long for the card face. */}
      {viewingCard && (
        <div className="modal-backdrop" onClick={() => setViewingCard(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2 style={{ marginBottom: 4 }}>{viewingCard.title}</h2>
            {(() => {
              const summary = assigneeSummary(viewingCard.assignees);
              return (
                (summary || viewingCard.due_date) && (
                  <p className="subtitle" style={{ marginTop: 0 }}>
                    {summary && <span>{summary.full}</span>}
                    {summary && viewingCard.due_date && <span> · </span>}
                    {viewingCard.due_date && <span>Due {formatDueDate(viewingCard.due_date)}</span>}
                  </p>
                )
              );
            })()}
            {viewingCard.description ? (
              // pre-wrap so the line breaks the author typed survive — these
              // descriptions are often step lists rather than prose.
              <div style={{ whiteSpace: "pre-wrap", fontSize: "calc(14px * var(--font-scale))", lineHeight: 1.6 }}>{viewingCard.description}</div>
            ) : (
              <div className="empty-state" style={{ padding: 12 }}>This card has no description.</div>
            )}
            <div className="modal-actions">
              {canManageCard(viewingCard) && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    const card = viewingCard;
                    setViewingCard(null);
                    openEditCard(card);
                  }}
                >
                  Edit
                </button>
              )}
              <button type="button" className="btn" onClick={() => setViewingCard(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
