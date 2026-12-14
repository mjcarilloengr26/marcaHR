import { useState } from "react";

// A closed-by-default header for occasional tools (backups, clean-up
// settings). The cards inside are not mounted until it is opened, so they
// make no requests and do not jump around while the page above them loads.
// Same look as PastRecords, without a count.
// Pass open/onOpenChange to control it from outside (e.g. a shortcut button
// that jumps here and opens it); otherwise it keeps its own state.
export default function ToolsDisclosure({ id, title, hint, open: openProp, onOpenChange, children }) {
  const [openState, setOpenState] = useState(false);
  const open = openProp ?? openState;
  const setOpen = (fn) => {
    const next = typeof fn === "function" ? fn(open) : fn;
    if (onOpenChange) onOpenChange(next);
    else setOpenState(next);
  };
  return (
    <>
      <div id={id} className="card">
        <button
          type="button"
          className="link-btn"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", textAlign: "left", fontSize: "calc(14px * var(--font-scale))" }}
        >
          <span aria-hidden="true" style={{ fontSize: "max(12px, calc(11px * var(--font-scale)))", width: 10 }}>{open ? "▼" : "▶"}</span>
          <strong>{title}</strong>
        </button>
        {hint && !open && (
          <p className="subtitle" style={{ margin: "6px 0 0", fontSize: "calc(12px * var(--font-scale))", paddingLeft: 18 }}>{hint}</p>
        )}
      </div>
      {open && children}
    </>
  );
}
