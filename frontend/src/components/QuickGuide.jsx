import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../context/AuthContext";
import { GUIDES, guideById, guidesFor, stepsFor } from "../config/guides";

// The quick guide: dims the page, rings the real button and points a hand at
// it, with a short card saying what it is for.
//
// It points at what is already on screen instead of describing it in a help
// page, because somebody opening this portal for the first time is looking at
// the sign-in form, not at a manual. Written for the people this is actually
// for — staff who were handed a URL and a password — so every tour is six
// steps or fewer and nothing refers to a screen they cannot open.
//
// Nothing is shown until somebody is signed in. The first version of this
// opened on the login page and walked through the form, which told whoever
// had the URL what the portal contains and which page each role lands on —
// help for the one person who does not need it yet, and a description of the
// inside of the building handed to everyone at the door.
//
// So: one tour runs by itself, once per browser, on the first page after
// signing in. It is replayable from the button in the corner, because a guide
// you cannot get back is one people sit through warily instead of closing.

// Per guide, per browser. Bumping the suffix re-runs it for everyone, which is
// what a redesign needs.
const seenKey = (id) => `marca.guide.${id}.v1`;

const hasSeen = (id) => {
  try {
    return localStorage.getItem(seenKey(id)) === "1";
  } catch {
    // Private window, or storage blocked: the guide simply offers itself again.
    return false;
  }
};
const remember = (id) => {
  try {
    localStorage.setItem(seenKey(id), "1");
  } catch {
    /* nothing to remember it with; the corner button is still there */
  }
};

// Whether the guide is open, or about to open on its own. Other sign-in
// dialogs (the birthday card) wait for it rather than stacking on top.
let guideBusy = false;
export const GUIDE_CHANGE = "quick-guide-change";
// Fired by the side menu's "Quick guide" link — on a phone the corner button is
// not shown, so the menu is where the guide is started from.
export const GUIDE_START = "quick-guide-start";
export const isGuideBusy = () => guideBusy;
const setGuideBusy = (busy) => {
  if (guideBusy === busy) return;
  guideBusy = busy;
  window.dispatchEvent(new Event(GUIDE_CHANGE));
};

export default function QuickGuide() {
  const { user } = useAuth();
  const location = useLocation();
  const [openId, setOpenId] = useState(null);
  const [index, setIndex] = useState(0);

  const role = user?.role;

  const start = useCallback((id) => {
    setIndex(0);
    setOpenId(id);
  }, []);
  useEffect(() => {
    const onStart = () => start("tour");
    window.addEventListener(GUIDE_START, onStart);
    return () => window.removeEventListener(GUIDE_START, onStart);
  }, [start]);
  const close = useCallback(() => {
    setOpenId((id) => {
      if (id) remember(id);
      return null;
    });
  }, []);

  // Only on the page somebody lands on after signing in — the Overview, or the
  // Snapshot for an admin — so it never interrupts work already under way.
  const landed = location.pathname === "/" || location.pathname === "/snapshot";
  const auto = user && landed ? "tour" : null;

  useEffect(() => {
    if (!auto || hasSeen(auto)) return;
    // Let the page finish laying out, or the hand has nothing to point at.
    const t = setTimeout(() => setOpenId((open) => open ?? auto), 900);
    return () => clearTimeout(t);
  }, [auto]);

  const busy = !!user && (!!openId || (!!auto && !hasSeen(auto)));
  useEffect(() => {
    setGuideBusy(busy);
  }, [busy]);
  useEffect(() => () => setGuideBusy(false), []);

  // Close it the moment the session ends — an idle logout can land mid-tour,
  // and a card describing the portal has no business sitting over the sign-in
  // form. What has been seen is remembered per browser, so signing back in
  // does not replay it.
  useEffect(() => {
    if (!user) setOpenId(null);
  }, [user]);

  const guide = openId ? guideById(openId) : null;
  // Read once per guide: the menu does not move while a guide is open.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const steps = useMemo(() => inMenuOrder(stepsFor(guide, role)), [openId, role]);

  // The whole thing, launcher included, exists only for somebody signed in.
  if (!user) return null;

  return (
    <>
      {!guide && (
        <button
          type="button"
          className="guide-fab"
          onClick={() => start("tour")}
          title="A quick walk through this portal"
          aria-label="Quick guide"
        >
          <span aria-hidden="true">👋</span> <span className="guide-fab-text">Quick guide</span>
        </button>
      )}
      {guide && steps.length > 0 && (
        <GuideOverlay
          key={`${guide.id}-${index}`}
          guide={guide}
          steps={steps}
          index={Math.min(index, steps.length - 1)}
          role={role}
          onIndex={setIndex}
          onStart={start}
          onClose={close}
        />
      )}
    </>
  );
}

// The phone layout keeps the sidebar off-screen behind the ☰ button. A step
// pointing at a nav link needs it open; a step pointing at something on the
// page needs it shut, or the drawer covers the very thing being described.
//
// Driven by clicking the real toggle rather than by reaching into the layout's
// state: the button is already the one source of truth for whether the drawer
// is open, and a tour that works the controls the way a person would cannot
// get out of step with them.
//
// Returns false when it had to move the drawer, so the caller waits for the
// slide to finish before measuring instead of ringing a box mid-transition.
//
// One press per 400 ms at most. The caller checks every animation frame, and a
// click only shows up as the "open" class a render later — so without a pause
// it would press the button again before React caught up, and shut the drawer
// it had just opened.
let drawerPressedAt = 0;

function openDrawerFor(el) {
  const toggle = document.querySelector(".menu-toggle");
  // Hidden toggle means the desktop layout, where the sidebar is always there.
  if (!toggle || getComputedStyle(toggle).display === "none") return true;

  const drawer = document.querySelector(".sidebar");
  const wantOpen = Boolean(el.closest(".sidebar"));
  const isOpen = drawer?.classList.contains("open");
  if (wantOpen === Boolean(isOpen)) return true;
  if (performance.now() - drawerPressedAt > 400) {
    drawerPressedAt = performance.now();
    toggle.click();
  }
  return false;
}

// Steps that point at menu links, put in the order the menu shows them. Admins
// can rearrange the menu (Administration > Menu Order), and a tour written in
// one fixed order would then jump up and down it — on a phone, scrolling the
// drawer back and forth. Other steps keep their places.
function inMenuOrder(steps) {
  const hrefs = [...document.querySelectorAll(".sidebar nav a[href]")].map((a) => a.getAttribute("href"));
  if (!hrefs.length) return steps;
  const hrefOf = (s) => (s.target || "").match(/^a\[href="([^"]+)"\]$/)?.[1] || null;
  const slots = [];
  const menuSteps = [];
  steps.forEach((s, i) => {
    const h = hrefOf(s);
    if (h && hrefs.includes(h)) {
      slots.push(i);
      menuSteps.push(s);
    }
  });
  menuSteps.sort((a, b) => hrefs.indexOf(hrefOf(a)) - hrefs.indexOf(hrefOf(b)));
  const out = [...steps];
  slots.forEach((slot, k) => (out[slot] = menuSteps[k]));
  return out;
}

function GuideOverlay({ guide, steps, index, role, onIndex, onStart, onClose }) {
  const navigate = useNavigate();
  const location = useLocation();
  const step = steps[index];
  const last = index === steps.length - 1;
  const [rect, setRect] = useState(null);

  // Open the step's page when the step starts: the target cannot be found
  // until it is there. Only then — after that the page is the person's. This
  // used to run again on every change of address, so while the clock-in step
  // was showing, pressing Payroll in the menu bounced straight back to
  // Attendance. Now, if they follow a link away from the step's page, the
  // guide steps aside instead of dragging them back.
  const reached = useRef(false);
  useEffect(() => {
    if (step.route && location.pathname !== step.route) navigate(step.route);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!step.route) return;
    if (location.pathname === step.route) reached.current = true;
    else if (reached.current) onClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.pathname]);

  // Follow the target, and ring it only once it has stopped moving.
  //
  // Bringing a link into view scrolls the menu, and on a phone the admin menu
  // is three screens tall, so that scroll is long. The first version measured
  // once, before the scroll began, and re-measured every 300 ms — so for the
  // first third of a second the ring sat where the link USED to be, which by
  // then was a different link scrolled into that spot. Measured on the phone
  // layout: the ring was on the wrong item for ~280 ms on every step, and on
  // Expenses it was five links away. A slower phone stretches that window to
  // something nobody would read as a lag — just as "pointing at the wrong one".
  //
  // So the ring is withheld while the target moves and drawn once it has held
  // still for a few frames. Nothing wrong is ever on screen; the right thing
  // appears a moment later. It checks every frame rather than on a timer, both
  // to see the moment it settles and because the target may not exist yet on
  // a step that has just navigated.
  useEffect(() => {
    setRect(null);
    if (!step.target) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    let scrolled = false;
    let frame = 0;
    let last = null; // where it was last frame
    let still = 0; // frames in a row it has not moved
    let shown = null; // where the ring is drawn now
    let seenFor = 0; // frames since it first appeared
    const same = (a, b) =>
      a && b && Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1 && Math.abs(a.w - b.w) < 1 && Math.abs(a.h - b.h) < 1;
    const hide = () => {
      if (shown) {
        shown = null;
        setRect(null);
      }
    };

    const tick = () => {
      frame = requestAnimationFrame(tick);
      const el = document.querySelector(step.target);
      if (!el) return;
      // On a phone the sidebar is still in the page, just slid out of it, so a
      // nav link measures as a real box at a negative x. The drawer has to be
      // open before the link can be pointed at — and the ring stays down while
      // it slides, since a sliding link is exactly a moving target.
      if (!openDrawerFor(el)) {
        last = null;
        still = 0;
        hide();
        return;
      }
      if (!scrolled) {
        scrolled = true;
        el.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" });
      }
      const r = el.getBoundingClientRect();
      if (!r.width && !r.height) return;
      const now = { x: r.x, y: r.y, w: r.width, h: r.height };
      seenFor += 1;
      if (same(now, last)) {
        still += 1;
      } else {
        still = 0;
        // Past the backstop the ring follows instead of blinking out on every
        // pixel of drift.
        if (seenFor <= 60) hide();
      }
      last = now;
      // Four frames still is about 65 ms. The second clause is a backstop for
      // a target that never quite stops — an animated badge, say — so the ring
      // still turns up after a second rather than never.
      if ((still >= 4 || seenFor > 60) && !same(now, shown)) {
        shown = now;
        setRect(now);
      }
    };
    frame = requestAnimationFrame(tick);
    // A slow second heartbeat, for wherever animation frames are paused or
    // starved: a backgrounded tab, or an in-app browser like Messenger's that
    // throttles them — a likely way for staff to open a link somebody sent.
    // Frames alone would leave the ring never appearing there; this keeps the
    // measuring going at a walk instead of stopping.
    const backup = setInterval(() => {
      cancelAnimationFrame(frame);
      tick();
    }, 250);
    return () => {
      cancelAnimationFrame(frame);
      clearInterval(backup);
    };
  }, [step.target, location.pathname]);

  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Leaving the phone's drawer open after the tour ends would hide the page it
  // just finished describing.
  useEffect(
    () => () => {
      const toggle = document.querySelector(".menu-toggle");
      if (!toggle || getComputedStyle(toggle).display === "none") return;
      if (document.querySelector(".sidebar.open")) toggle.click();
    },
    []
  );

  const pad = 6;
  // Both axes. Checking only the vertical one called a box at x = -260 visible.
  const visible =
    rect &&
    rect.y + rect.h > 0 &&
    rect.y < window.innerHeight &&
    rect.x + rect.w > 0 &&
    rect.x < window.innerWidth;
  const hole = visible ? { x: rect.x - pad, y: rect.y - pad, w: rect.w + pad * 2, h: rect.h + pad * 2 } : null;
  // The hand sits below what it points at, unless that is low on the screen.
  const handBelow = hole ? hole.y + hole.h / 2 < window.innerHeight * 0.6 : true;
  const missing = Boolean(step.target && !rect);

  const vars = hole
    ? { "--hole-x": `${hole.x}px`, "--hole-y": `${hole.y}px`, "--hole-w": `${hole.w}px`, "--hole-h": `${hole.h}px` }
    : undefined;

  return (
    <div className="guide-layer" style={vars} role="dialog" aria-modal="true" aria-label="Quick guide">
      {hole ? (
        <>
          {/* Four panels around it rather than one overlay with a hole cut in
              it: the ringed button stays clickable, so a step can say "press
              this" and mean it. */}
          <div className="guide-shade guide-shade-top" />
          <div className="guide-shade guide-shade-bottom" />
          <div className="guide-shade guide-shade-left" />
          <div className="guide-shade guide-shade-right" />
          <div className="guide-ring" />
          <div className={`guide-hand${handBelow ? "" : " guide-hand-above"}`} aria-hidden="true">
            {handBelow ? "👆" : "👇"}
          </div>
        </>
      ) : (
        <div className="guide-shade guide-shade-all" />
      )}

      <div className={`guide-card${hole ? (handBelow ? " guide-card-below" : " guide-card-above") : " guide-card-middle"}`}>
        <div className="guide-card-head">
          <span className="subtitle" style={{ margin: 0, fontSize: "calc(12px * var(--font-scale))" }}>
            Quick guide{steps.length > 1 ? ` · ${index + 1} of ${steps.length}` : ""}
          </span>
          <button type="button" className="guide-close" onClick={onClose}>
            Close guide ✕
          </button>
        </div>
        <h3 style={{ margin: 0 }}>{step.title}</h3>
        <p style={{ margin: 0 }}>{step.text}</p>
        {missing && (
          <p className="subtitle" style={{ margin: 0, fontSize: "calc(12px * var(--font-scale))" }}>
            That one is not on this screen — your account may not have it.
          </p>
        )}
        {step.ask && <AskBox role={role} onStart={onStart} />}
        <div className="guide-card-foot">
          {index > 0 ? (
            <button type="button" className="btn btn-secondary" onClick={() => onIndex(index - 1)}>
              Back
            </button>
          ) : (
            <span />
          )}
          <button type="button" className="btn" onClick={() => (last ? onClose() : onIndex(index + 1))}>
            {last ? "Close guide" : "Next"}
          </button>
        </div>
      </div>
    </div>
  );
}

// "Ask me anything else" — a question in plain words, answered with a tour to
// run rather than with prose. The server picks the tour; this only ever shows
// "Show me" for an id its own catalog knows, so an answer naming something
// that does not exist here cannot produce a dead button.
function AskBox({ role, onStart }) {
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const inputRef = useRef(null);

  // Straight into the box on a computer. Not on a phone: focusing a text box
  // there pops the keyboard over the card, and on an iPhone it zooms the whole
  // page in — which then stays zoomed after the guide closes, so Snapshot and
  // every other page looked wider than the screen.
  useEffect(() => {
    if (window.matchMedia?.("(hover: hover) and (pointer: fine)").matches) inputRef.current?.focus();
  }, []);

  const ask = async () => {
    const q = question.trim();
    if (!q || busy) return;
    setBusy(true);
    setError("");
    setResult(null);
    try {
      const r = await api.post("/guide/ask", { question: q });
      const offered = r.guide_id && guideById(r.guide_id) && stepsFor(guideById(r.guide_id), role).length > 0 ? r.guide_id : null;
      setResult({ answer: r.answer, guideId: offered, ai: r.source === "ai" });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const suggestions = guidesFor(role).filter((g) => g.id !== "tour");

  return (
    <div className="guide-ask">
      <input
        ref={inputRef}
        value={question}
        maxLength={300}
        placeholder="e.g. How do I file my leave?"
        onChange={(e) => setQuestion(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            ask();
          }
        }}
        aria-label="Ask the guide"
      />
      {result ? (
        <div className="guide-answer" aria-live="polite">
          <p style={{ margin: 0 }}>
            {result.ai ? "✨ " : ""}
            {result.answer}
          </p>
          {result.guideId && (
            <button type="button" className="btn" onClick={() => onStart(result.guideId)}>
              Show me
            </button>
          )}
        </div>
      ) : error ? (
        <p className="subtitle" style={{ margin: 0, color: "var(--danger)" }}>
          {error}
        </p>
      ) : (
        <div className="guide-chips">
          {suggestions.slice(0, 4).map((g) => (
            <button key={g.id} type="button" className="guide-chip" onClick={() => onStart(g.id)}>
              {g.title}
            </button>
          ))}
        </div>
      )}
      <button type="button" className="btn btn-secondary" disabled={busy || !question.trim()} onClick={ask}>
        {busy ? "Asking…" : "Ask"}
      </button>
    </div>
  );
}

export { GUIDES };
