import { useState } from "react";

// Three text sizes for the whole portal. index.css multiplies every font size
// by --font-scale, set from <html data-text-size>. Remembered on this device;
// Large unless someone picks otherwise (main.jsx applies it before the first
// paint, so the page never jumps).
export const TEXT_SIZES = [
  { key: "standard", label: "Standard text", glyph: 13 },
  { key: "large", label: "Large text", glyph: 16 },
  { key: "xl", label: "Extra large text", glyph: 19 },
];
const KEY = "hr_app_text_size";

export function readTextSize() {
  try {
    const v = localStorage.getItem(KEY);
    return TEXT_SIZES.some((s) => s.key === v) ? v : "large";
  } catch {
    return "large";
  }
}

export function applyTextSize(key) {
  document.documentElement.dataset.textSize = key;
}

export default function TextSizePicker({ className = "", label = false }) {
  const [size, setSize] = useState(readTextSize);
  const choose = (key) => {
    setSize(key);
    applyTextSize(key);
    try {
      localStorage.setItem(KEY, key);
    } catch {
      /* private mode: still applies for this visit */
    }
  };
  return (
    <div className={`text-size-picker ${className}`} role="group" aria-label="Text size">
      {label && <span className="text-size-picker-label" aria-hidden="true">Text size</span>}
      {TEXT_SIZES.map((s) => (
        <button
          key={s.key}
          type="button"
          className={size === s.key ? "is-on" : ""}
          aria-pressed={size === s.key}
          aria-label={s.label}
          title={s.label}
          onClick={() => choose(s.key)}
        >
          <span style={{ fontSize: s.glyph }}>A</span>
        </button>
      ))}
    </div>
  );
}
