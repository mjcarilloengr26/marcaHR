import { createContext, useContext, useState } from "react";
import Icon from "./Icon";
import { useAppSettings } from "../context/AppSettingsContext";

// A headline number with a soft-tinted square icon beside it.
//
// The tone tints the icon square only. The value and label stay in the normal
// text colours, so the figure reads the same in either theme and nothing is
// conveyed by colour alone — the label always says what the number is.
//
// tone: blue | green | amber | rose | violet | teal
//
// alert: "danger" | "warning" | "success" — colours the number itself, the one
// exception to the rule above, for a figure whose state is the point: a
// problem when it is not zero (stalled deals, money still outstanding), or a
// result that is good or bad by sign (net profit, margin). Pass it only while
// the condition holds, e.g. alert={count > 0 ? "danger" : undefined}.
//
// value: a big plain figure shortens itself — ₱48,302,848 shows as ₱48.3M,
// 125,000 as 125K — from ten thousand up. The exact figure is on hover, and a
// tap on the number switches between the two, since a phone has no hover.
// Anything that is not a plain figure ("90%", "12d", JSX) shows as given.
//
// children: anything that belongs under the label — a comparison line, a
// small note — rendered as is.
// Reports show every figure in full — ₱48,302,848.00, not ₱48.30M. Wrap a
// report (or a report section of a page) in <ExactFigures> and the tiles
// inside it never shorten. Dashboards and Snapshot stay short.
const ExactFiguresContext = createContext(false);
export function ExactFigures({ children }) {
  return <ExactFiguresContext.Provider value={true}>{children}</ExactFiguresContext.Provider>;
}

export function IconTile({ icon, tone = "blue", size = "md" }) {
  return (
    <span className={`icon-tile icon-tile-${size} tone-${tone}`}>
      <Icon name={icon} size={size === "sm" ? 18 : 22} />
    </span>
  );
}

export default function StatTile({ icon, tone = "blue", value, label, hint, alert, children }) {
  const { moneyShort, numberShort, parseFigure } = useAppSettings();
  const [exact, setExact] = useState(false);
  const figure = parseFigure(value);
  const short = figure && (figure.isMoney ? moneyShort(figure.value) : numberShort(figure.value));
  const exactOnly = useContext(ExactFiguresContext);
  const shortened = !exactOnly && Boolean(short) && short !== value && Math.abs(figure.value) >= 10_000;
  const full = typeof value === "number" ? value.toLocaleString() : value;
  const style = alert ? { color: `var(--${alert})` } : undefined;
  return (
    <div className="stat-tile">
      <IconTile icon={icon} tone={tone} />
      <div className="stat-tile-text">
        {shortened ? (
          <button
            type="button"
            className="stat-tile-value stat-tile-toggle"
            style={style}
            title={exact ? "Tap for the short figure" : full}
            aria-label={`${full}${exact ? "" : ` (shown as ${short})`}`}
            onClick={() => setExact((v) => !v)}
          >
            {exact ? full : short}
          </button>
        ) : (
          <div className="stat-tile-value" style={style}>
            {value}
          </div>
        )}
        <div className="stat-tile-label">{label}</div>
        {hint && <div className="stat-tile-hint">{hint}</div>}
        {children}
      </div>
    </div>
  );
}
