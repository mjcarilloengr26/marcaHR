// Shared by the notification bell and the Notifications page.
export const KIND_ICON = {
  approval: "✅",
  payment: "💳",
  dtr: "🗓️",
  leave: "🌴",
  cash_advance: "💵",
  expense: "🧾",
  asset: "💼",
  work_order: "🛠️",
  task: "🗒️",
  stock: "📦",
  appraisal: "📈",
  sales: "🤝",
  invoice: "📄",
  review: "📊",
  birthday: "🎂",
  general: "🔔",
};

// "just now", "5 min ago", "3 h ago", "yesterday", then the date.
export function timeAgo(utc) {
  if (!utc) return "";
  const t = Date.parse(`${String(utc).replace(" ", "T")}Z`);
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 172800) return "yesterday";
  if (s < 7 * 86400) return `${Math.floor(s / 86400)} days ago`;
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

// First line of the body that is not a greeting, for the one-line preview.
export function preview(body) {
  const lines = String(body || "").split("\n").map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => !/^(hi|hello|good (morning|afternoon|evening))\b/i.test(l)) || lines[0] || "";
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
}
