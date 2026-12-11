import Icon from "./Icon";

// A headline number with a soft-tinted square icon beside it.
//
// The tone tints the icon square only. The value and label stay in the normal
// text colours, so the figure reads the same in either theme and nothing is
// conveyed by colour alone — the label always says what the number is.
//
// tone: blue | green | amber | rose | violet | teal
export function IconTile({ icon, tone = "blue", size = "md" }) {
  return (
    <span className={`icon-tile icon-tile-${size} tone-${tone}`}>
      <Icon name={icon} size={size === "sm" ? 18 : 22} />
    </span>
  );
}

export default function StatTile({ icon, tone = "blue", value, label, hint }) {
  return (
    <div className="stat-tile">
      <IconTile icon={icon} tone={tone} />
      <div className="stat-tile-text">
        <div className="stat-tile-value">{value}</div>
        <div className="stat-tile-label">{label}</div>
        {hint && <div className="stat-tile-hint">{hint}</div>}
      </div>
    </div>
  );
}
