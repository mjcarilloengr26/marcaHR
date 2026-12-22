// Tables marked .stack-on-phone become a stack of cards on a phone (see
// index.css): one card per row, each value with its column name beside it, and
// the row's buttons at the bottom of the card instead of a long swipe away.
//
// The column names come from the table's own header, copied onto each cell as
// data-label, so a table opts in with one class and nothing else — no page has
// to repeat its headings cell by cell. A watcher re-labels whenever rows are
// added, sorted or filtered.
import { useEffect } from "react";

const ARROWS = /[▲▼↑↓⇅]/g;

function headerLabel(th) {
  const text = (th.textContent || "").replace(ARROWS, "").replace(/\s+/g, " ").trim();
  if (text) return text;
  if (th.getAttribute("aria-label")) return th.getAttribute("aria-label");
  if (th.querySelector('input[type="checkbox"]')) return "Select";
  return ""; // a heading-less column: row actions
}

export function labelStackTables(root) {
  if (!root) return;
  for (const table of root.querySelectorAll("table.stack-on-phone")) {
    const head = table.tHead?.rows[0];
    if (!head) continue;
    const labels = [];
    for (const th of head.cells) {
      const label = headerLabel(th);
      for (let i = 0; i < (th.colSpan || 1); i++) labels.push(label);
    }
    for (const body of table.tBodies) {
      for (const row of body.rows) {
        let col = 0;
        for (const cell of row.cells) {
          const span = cell.colSpan || 1;
          // A cell spanning several columns is a message row ("No records"),
          // not a value under one heading.
          const label = span > 1 ? "" : labels[col] ?? "";
          if (cell.getAttribute("data-label") !== label) cell.setAttribute("data-label", label);
          // Nothing in it but a dash: on a card that is a line saying nothing,
          // so the phone layout leaves it out (an absent day is name, date,
          // status — not six rows of "—").
          const empty =
            span === 1 &&
            !cell.querySelector("input, button, select, textarea, img, a, svg") &&
            /^[—–-]?$/.test((cell.textContent || "").trim());
          if (empty !== cell.hasAttribute("data-empty")) cell.toggleAttribute("data-empty", empty);
          col += span;
        }
      }
    }
  }
}

// Labels every stack-on-phone table inside the element `ref` points at, now and
// whenever its content changes.
export function useStackTableLabels(ref) {
  useEffect(() => {
    const root = ref.current;
    if (!root) return undefined;
    let frame = 0;
    const run = () => {
      frame = 0;
      labelStackTables(root);
    };
    run();
    // Child and text changes only: watching attributes would wake on the
    // labels this writes.
    const observer = new MutationObserver(() => {
      if (!frame) frame = requestAnimationFrame(run);
    });
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [ref]);
}
