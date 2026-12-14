// Sub-page tabs at the top of a page (Attendance, Expenses): a segmented
// control in the GLIDO style. Each tab is its own address, so the parent
// decides which one is showing and what onSelect does (usually navigate).
// tabs: [{ key, label, count? }] — count shows a red badge when above 0.
export default function PageTabs({ tabs, active, onSelect, label }) {
  return (
    <div className="attendance-tabs" role="tablist" aria-label={label}>
      {tabs.map((t) => (
        <button
          key={t.key}
          type="button"
          role="tab"
          aria-selected={active === t.key}
          className="attendance-tab"
          onClick={() => onSelect(t.key)}
          aria-label={t.count > 0 ? `${t.label.replace(/^\W+\s*/, "")}, ${t.count} waiting for you` : undefined}
        >
          {t.label}
          {t.count > 0 && (
            <span className="tab-count" title={`${t.count} waiting for you`}>
              {t.count > 99 ? "99+" : t.count}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}
