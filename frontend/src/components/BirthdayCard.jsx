import { useEffect, useRef, useState } from "react";
import { GUIDE_CHANGE, isGuideBusy } from "./QuickGuide";
import { api } from "../api/client";
import { useAuth } from "../context/AuthContext";
import { useAppSettings } from "../context/AppSettingsContext";

// Birthdays, shown once someone is signed in (mounted in Layout, so after the
// terms gate):
//   1. No birthday on the profile → "When's your birthday?" The employee saves
//      it once (PUT /auth/birth-date); after that only HR changes it. "Later"
//      asks again at the next sign-in.
//   2. Today is their birthday → a greeting card with confetti, once a day per
//      browser. A 29 February birthday is greeted on 28 February in other years.

const todayIn = (tz) => new Date().toLocaleDateString("en-CA", { timeZone: tz || "Asia/Manila" });
const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

export function isBirthdayToday(birthDate, today) {
  if (!birthDate || !/^\d{4}-\d{2}-\d{2}$/.test(birthDate)) return false;
  let md = birthDate.slice(5);
  if (md === "02-29" && !isLeap(Number(today.slice(0, 4)))) md = "02-28";
  return today.slice(5) === md;
}

// The years a date field should offer: age 15 to 100, as the server checks.
function yearsAgo(today, n) {
  return `${Number(today.slice(0, 4)) - n}${today.slice(4)}`;
}

const storage = {
  get: (s, k) => {
    try {
      return s.getItem(k);
    } catch {
      return null;
    }
  },
  set: (s, k, v) => {
    try {
      s.setItem(k, v);
    } catch {
      /* private mode: the card may show again, which is harmless */
    }
  },
};

export default function BirthdayCard({ companyName }) {
  const { user, employee, refresh } = useAuth();
  const { timezone } = useAppSettings();
  const today = todayIn(timezone);
  const [, force] = useState(0);
  // Wait for the first-sign-in Quick guide to finish, so the two never stack.
  const [guideBusy, setGuideBusyState] = useState(isGuideBusy);
  useEffect(() => {
    const on = () => setGuideBusyState(isGuideBusy());
    on();
    window.addEventListener(GUIDE_CHANGE, on);
    return () => window.removeEventListener(GUIDE_CHANGE, on);
  }, []);
  const greetKey = user && `bday-greeted:${user.id}:${today}`;
  const laterKey = user && `bday-later:${user.id}`;

  if (!user || !employee || guideBusy) return null;

  if (!employee.birth_date) {
    if (storage.get(sessionStorage, laterKey)) return null;
    return (
      <AskBirthday
        today={today}
        firstName={employee.first_name}
        onLater={() => {
          storage.set(sessionStorage, laterKey, "1");
          force((n) => n + 1);
        }}
        onSaved={refresh}
      />
    );
  }

  if (isBirthdayToday(employee.birth_date, today) && !storage.get(localStorage, greetKey)) {
    return (
      <Greeting
        firstName={employee.first_name}
        companyName={companyName}
        onClose={() => {
          storage.set(localStorage, greetKey, "1");
          force((n) => n + 1);
        }}
      />
    );
  }
  return null;
}

function AskBirthday({ today, firstName, onLater, onSaved }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function save(e) {
    e.preventDefault();
    if (!value) return setError("Pick your birthday first.");
    setBusy(true);
    setError("");
    try {
      await api.put("/auth/birth-date", { birth_date: value });
      await onSaved();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop">
      <form className="modal bday-ask" role="dialog" aria-modal="true" aria-labelledby="bday-ask-title" onSubmit={save}>
        <div className="bday-ask-icon" aria-hidden="true">
          🎂
        </div>
        <h2 id="bday-ask-title">When's your birthday, {firstName}?</h2>
        <p className="subtitle">We'd like to greet you on the day. It goes on your profile, where only you and HR can see it.</p>
        <div className="form-row">
          <label htmlFor="bday-input">Birthday</label>
          <input id="bday-input" type="date" value={value} min={yearsAgo(today, 100)} max={yearsAgo(today, 15)} onChange={(e) => setValue(e.target.value)} required autoFocus />
        </div>
        {error && <div className="error-banner">{error}</div>}
        <p className="subtitle bday-note">Once saved, only HR can change it.</p>
        <div className="modal-actions">
          <button type="button" className="btn btn-secondary" onClick={onLater} disabled={busy}>
            Later
          </button>
          <button type="submit" className="btn" disabled={busy}>
            {busy ? "Saving…" : "Save"}
          </button>
        </div>
      </form>
    </div>
  );
}

function Greeting({ firstName, companyName, onClose }) {
  const [burst, setBurst] = useState(1);
  return (
    <div className="modal-backdrop bday-backdrop" onClick={onClose}>
      <Confetti key={burst} />
      <div className="modal bday-card" role="dialog" aria-modal="true" aria-labelledby="bday-title" onClick={(e) => e.stopPropagation()}>
        <div className="bday-cake" aria-hidden="true">
          🎂
        </div>
        <h2 id="bday-title">Happy birthday, {firstName}!</h2>
        <p>Wishing you a wonderful year ahead, full of good health, happiness and success.</p>
        <p className="bday-from">With love from all of us at {companyName || "MARCA GROUP"} 🎉</p>
        <div className="modal-actions bday-actions">
          <button type="button" className="btn btn-secondary" onClick={() => setBurst((n) => n + 1)}>
            🎊 Pop again
          </button>
          <button type="button" className="btn" onClick={onClose} autoFocus>
            Thank you!
          </button>
        </div>
      </div>
    </div>
  );
}

// Paper confetti on a canvas over the page: two bursts from the bottom
// corners, then it falls and fades. Nothing runs for people who asked their
// system for reduced motion.
const COLORS = ["#f94144", "#f3722c", "#f9c74f", "#90be6d", "#43aa8b", "#4d96ff", "#9b5de5", "#f15bb5"];

function Confetti() {
  const ref = useRef(null);
  useEffect(() => {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    const size = () => {
      canvas.width = window.innerWidth * dpr;
      canvas.height = window.innerHeight * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    size();
    window.addEventListener("resize", size);
    const W = () => window.innerWidth;
    const H = () => window.innerHeight;
    const pieces = [];
    const shoot = (x, dir) => {
      for (let i = 0; i < 90; i++) {
        const angle = (-Math.PI / 2) + dir * (Math.random() * 0.75 + 0.15);
        const speed = 9 + Math.random() * 9;
        pieces.push({
          x,
          y: H(),
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed,
          w: 6 + Math.random() * 6,
          h: 8 + Math.random() * 8,
          rot: Math.random() * Math.PI,
          spin: (Math.random() - 0.5) * 0.3,
          tilt: Math.random() * Math.PI,
          color: COLORS[(Math.random() * COLORS.length) | 0],
          round: Math.random() < 0.25,
        });
      }
    };
    shoot(0, 1);
    shoot(W(), -1);
    const start = performance.now();
    const LIFE = 5200;
    let raf;
    const tick = (now) => {
      const t = now - start;
      ctx.clearRect(0, 0, W(), H());
      const fade = t > LIFE - 1200 ? Math.max(0, (LIFE - t) / 1200) : 1;
      ctx.globalAlpha = fade;
      for (const p of pieces) {
        p.vy += 0.25;
        p.vx *= 0.985;
        p.vy *= 0.985;
        p.x += p.vx + Math.sin((t / 300) + p.tilt) * 0.6;
        p.y += p.vy;
        p.rot += p.spin;
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.fillStyle = p.color;
        if (p.round) {
          ctx.beginPath();
          ctx.arc(0, 0, p.w / 2, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h * Math.abs(Math.cos(p.rot * 2)) + 1);
        }
        ctx.restore();
      }
      if (t < LIFE) raf = requestAnimationFrame(tick);
      else ctx.clearRect(0, 0, W(), H());
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", size);
    };
  }, []);
  return <canvas ref={ref} className="bday-confetti" aria-hidden="true" />;
}
