import { IconTile } from "./StatTile";

// A card's title row: a small tinted icon square, the title with its
// subtitle, and an optional slot on the right for controls (a period switch,
// a button). One shape for every card, so a page of them lines up.
export default function CardHead({ icon, tone = "blue", title, subtitle, children }) {
  return (
    <div className="card-head">
      {icon && <IconTile icon={icon} tone={tone} size="sm" />}
      <div className="card-head-text">
        <h2>{title}</h2>
        {subtitle && <p className="card-head-subtitle">{subtitle}</p>}
      </div>
      {children && <div className="card-head-actions">{children}</div>}
    </div>
  );
}
