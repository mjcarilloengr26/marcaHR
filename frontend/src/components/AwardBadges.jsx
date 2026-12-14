import { useEffect, useState } from "react";
import { api } from "../api/client";

// Award badges: each award HR publishes shows beside the winner's name for a
// year from the day it was published (Leaderboard → Awards). One request
// serves the whole page; refreshBadges() reloads it after a publish/withdraw.

let cache = null;
const listeners = new Set();

function load() {
  if (!cache) {
    cache = api
      .get("/leaderboard/badges")
      .then((r) => r.badges || [])
      .catch(() => []);
  }
  return cache;
}

export function refreshBadges() {
  cache = null;
  load().then((list) => listeners.forEach((fn) => fn(list)));
}

export function useBadges() {
  const [list, setList] = useState([]);
  useEffect(() => {
    let live = true;
    load().then((l) => live && setList(l));
    const fn = (l) => live && setList(l);
    listeners.add(fn);
    return () => {
      live = false;
      listeners.delete(fn);
    };
  }, []);
  return list;
}

const tip = (b) =>
  `${b.title}${b.label ? ` — ${b.label}` : ""} ${b.year}${b.citation ? `: ${b.citation}` : ""} (badge shown until ${b.until})`;

// compact: icons only (lists); otherwise icon and title.
export default function AwardBadges({ employeeId, compact = false }) {
  const all = useBadges();
  const mine = all.filter((b) => Number(b.employee_id) === Number(employeeId));
  if (!mine.length) return null;
  return (
    <span className="award-badges" data-compact={compact ? "1" : undefined}>
      {mine.map((b) => (
        <span key={b.id} className="award-badge" title={tip(b)} aria-label={tip(b)}>
          <span aria-hidden="true">{b.icon}</span>
          {!compact && (
            <span className="award-badge-text">
              {b.title}
              {b.label ? ` · ${b.label}` : ""} {b.year}
            </span>
          )}
        </span>
      ))}
    </span>
  );
}
