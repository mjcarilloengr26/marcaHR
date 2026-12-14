// Gantt "create link".
//
// An admin, or the owner of a project, sends a link to a subcontractor or an
// employee who has no portal login. Through it they draft a schedule — a whole
// new project, or tasks to add to one that exists — and send it for review.
// Nothing reaches the chart until someone who manages the link approves it;
// until then they can reopen the same link, see what they sent, and resend.
//
// Two routers:
//   publicRouter  /api/gantt-link/:token   no sign-in; the token is the key
//   router        /api/gantt-links         signed in; create, turn off, review
//
// Modelled on the GLIDO portal's roster and asset links: a random token shown
// once, only its SHA-256 stored, an expiry, a "Turn off" switch, a rate limit
// on the public side, and every action in the audit log.

const crypto = require("crypto");
const express = require("express");
const db = require("../db");
const { requireAuth } = require("../middleware/auth");
const asyncHandler = require("../middleware/asyncHandler");
const { logEvent, logRequestEvent } = require("../services/auditLog");
const { reschedule } = require("../services/taskSchedule");
const { currentCalendar, LABELS } = require("../services/workingWeek");
const { helpers } = require("./projects.routes");

const { validate, codeClash, validateTask, DATE } = helpers;

const router = express.Router();
const publicRouter = express.Router();

const LIFETIMES = [7, 14, 30, 60, 90];
const MAX_TASKS = 200;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{20,64}$/;
const DEAD = "This link no longer works. Ask the person who sent it to you for a new one.";

const nowStamp = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const hashToken = (token) => crypto.createHash("sha256").update(token).digest("hex");

class Refusal extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Rate limit for the public side. hr-app runs as one Render instance, so a
// map in memory is enough; it resets on a redeploy, which only ever makes it
// more lenient for a moment.
const hits = new Map();
function allow(key, limit, windowMs) {
  const now = Date.now();
  const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (recent.length >= limit) {
    hits.set(key, recent);
    return false;
  }
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 5000) {
    for (const [k, list] of hits) if (!list.some((t) => now - t < windowMs)) hits.delete(k);
  }
  return true;
}
// Behind Render's proxy the socket address is the proxy's. The last entry of
// X-Forwarded-For is the one the proxy itself appended — anything before it
// came from the caller and could say anything.
function clientIp(req) {
  const xff = String(req.headers["x-forwarded-for"] || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return xff[xff.length - 1] || req.socket?.remoteAddress || "unknown";
}

// ---------------------------------------------------------------------------
// Reading links.

async function linkByToken(token) {
  if (!TOKEN_SHAPE.test(String(token || ""))) return null;
  const link = await db.prepare("SELECT * FROM gantt_links WHERE token_hash = ?").get(hashToken(token));
  if (!link || link.revoked_at || link.expires_at <= nowStamp()) return null;
  return link;
}

async function projectTasks(projectId) {
  return db
    .prepare(
      `SELECT id, name, start_date, end_date, is_milestone, parent_id, position, percent_complete, updated_at
       FROM project_tasks WHERE project_id = ? ORDER BY position, start_date, id`
    )
    .all(projectId);
}

async function projectDeps(projectId) {
  return db
    .prepare(
      `SELECT d.task_id, d.depends_on_id, d.lag_days FROM project_task_dependencies d
       JOIN project_tasks t ON t.id = d.task_id WHERE t.project_id = ?`
    )
    .all(projectId);
}

async function submissionFor(linkId) {
  return db.prepare("SELECT * FROM gantt_submissions WHERE link_id = ?").get(linkId);
}

const workingWeekOf = (cal) => ({ value: cal.week, label: LABELS[cal.week], days: [...cal.days] });

// ---------------------------------------------------------------------------
// Checking a schedule. Used when it is sent and again when it is approved —
// the project may have changed in between (a task it waits on deleted).
//
// Shape sent:
//   submitter: { name, company, contact }
//   project:   { name, client_name, start_date, target_end_date, description }  (new only)
//   tasks: [{ key: "n1", name, start_date, duration_days | end_date, is_milestone,
//             parent: "n2" | "t15" | null, predecessors: [{ ref, lag_days }], notes }]
// "nN" points at another task in the same schedule, "tN" at task N already in
// the project.

function textField(value, label, { required = false, min = 0, max }) {
  const v = value === undefined || value === null ? "" : String(value).trim();
  if (!v) return required ? { error: `${label} is required` } : { value: null };
  if (v.length < min) return { error: `${label} is too short` };
  if (v.length > max) return { error: `${label} must be ${max} characters or fewer` };
  return { value: v };
}

function checkSchedule(body, { mode, existing, existingDeps = [], cal }) {
  if (!body || typeof body !== "object") return { error: "Nothing was sent" };

  const s = body.submitter || {};
  const name = textField(s.name, "Your name", { required: true, min: 2, max: 120 });
  if (name.error) return name;
  const company = textField(s.company, "Company", { max: 120 });
  if (company.error) return company;
  const contact = textField(s.contact, "A phone number or e-mail", { required: true, min: 5, max: 160 });
  if (contact.error) return contact;

  let project = null;
  if (mode === "new") {
    const p = body.project || {};
    const pname = textField(p.name, "Project name", { required: true, min: 2, max: 200 });
    if (pname.error) return pname;
    const client = textField(p.client_name, "Client or site", { max: 200 });
    if (client.error) return client;
    const description = textField(p.description, "Description", { max: 2000 });
    if (description.error) return description;
    const start = p.start_date ? String(p.start_date) : null;
    const target = p.target_end_date ? String(p.target_end_date) : null;
    if (start && !DATE.test(start)) return { error: "The project start must be a date" };
    if (target && !DATE.test(target)) return { error: "The target end must be a date" };
    if (start && target && target < start) return { error: "The target end cannot come before the start" };
    project = {
      name: pname.value,
      client_name: client.value,
      description: description.value,
      start_date: start,
      target_end_date: target,
    };
  }

  const raw = Array.isArray(body.tasks) ? body.tasks : [];
  const rawChanges = mode === "view" && Array.isArray(body.changes) ? body.changes : [];
  if (raw.length === 0 && rawChanges.length === 0) {
    return { error: mode === "view" ? "Change at least one task, or add one" : "Add at least one task" };
  }
  if (raw.length > MAX_TASKS) return { error: `A schedule can have up to ${MAX_TASKS} tasks` };
  if (rawChanges.length > 500) return { error: "Too many corrections in one go" };

  const keys = new Set();
  for (const t of raw) {
    const key = String(t?.key || "");
    if (!/^n\d{1,6}$/.test(key)) return { error: "Each task needs an id" };
    if (keys.has(key)) return { error: "Two tasks share an id — reload the page and try again" };
    keys.add(key);
  }
  const existingById = new Map(existing.map((t) => [`t${t.id}`, t]));
  const known = (ref) => keys.has(ref) || existingById.has(ref);

  // One task's fields, by the chart's own rules: a start on a day off moves to
  // the next working day, and a duration wins over an end date.
  const checkOne = (t, self, label) => {
    const fail = (msg) => ({ error: `${label}: ${msg}` });
    if (String(t.name || "").trim().length > 200) return fail("the name must be 200 characters or fewer");
    // On a task already on the chart this is a note added to it, never a
    // rewrite: its existing notes are internal and are not shown outside.
    const notes = textField(t.notes, "Notes", { max: 1000 });
    if (notes.error) return fail(notes.error);
    const v = validateTask(
      { name: t.name, start_date: t.start_date, end_date: t.end_date, duration_days: t.duration_days, is_milestone: Boolean(t.is_milestone) },
      {},
      cal
    );
    if (v.error) return fail(v.error.charAt(0).toLowerCase() + v.error.slice(1));

    const parent = t.parent ? String(t.parent) : null;
    if (parent) {
      if (parent === self) return fail("a task cannot be its own phase");
      if (!known(parent)) return fail("its phase is not in this schedule or project");
    }
    const preds = [];
    for (const p of Array.isArray(t.predecessors) ? t.predecessors : []) {
      const ref = String(p?.ref || "");
      if (ref === self) return fail("a task cannot wait on itself");
      if (!known(ref)) return fail("it waits on a task that is not in this schedule or project");
      const lag = p?.lag_days === undefined || p?.lag_days === "" ? 0 : Math.round(Number(p.lag_days));
      if (!Number.isFinite(lag) || lag < 0 || lag > 3650) return fail("a lag must be between 0 and 3650 days");
      if (!preds.some((x) => x.ref === ref)) preds.push({ ref, lag_days: lag });
    }
    if (preds.length > 50) return fail("it can wait on up to 50 tasks");
    return {
      name: v.name,
      start_date: v.start_date,
      end_date: v.end_date,
      duration_days: v.is_milestone ? 1 : cal.workingDaysBetween(v.start_date, v.end_date),
      is_milestone: v.is_milestone,
      parent,
      predecessors: preds,
      notes: notes.value,
    };
  };

  const tasks = [];
  for (const [i, t] of raw.entries()) {
    const label = `Task ${i + 1}${t?.name ? ` ("${String(t.name).trim().slice(0, 40)}")` : ""}`;
    const c = checkOne(t, t.key, label);
    if (c.error) return c;
    tasks.push({ key: t.key, ...c });
  }

  // Corrections to tasks already on the chart (view links only).
  const changes = [];
  for (const t of rawChanges) {
    const ref = `t${Number(t?.id) || 0}`;
    const before = existingById.get(ref);
    if (!before) return { error: "A corrected task is no longer in the project — reload the page" };
    if (changes.some((c) => c.id === before.id)) continue;
    const c = checkOne(t, ref, `"${before.name.slice(0, 40)}"`);
    if (c.error) return c;
    changes.push({ id: before.id, ...c });
  }

  // Loops, over the whole project as it would be: existing tasks keep their
  // phase and links unless corrected, new tasks bring their own.
  const parentOf = new Map();
  const predsOf = new Map();
  for (const t of existing) {
    parentOf.set(`t${t.id}`, t.parent_id ? `t${t.parent_id}` : null);
    predsOf.set(`t${t.id}`, []);
  }
  for (const d of existingDeps) predsOf.get(`t${d.task_id}`)?.push(`t${d.depends_on_id}`);
  for (const c of changes) {
    parentOf.set(`t${c.id}`, c.parent);
    predsOf.set(`t${c.id}`, c.predecessors.map((p) => p.ref));
  }
  for (const t of tasks) {
    parentOf.set(t.key, t.parent);
    predsOf.set(t.key, t.predecessors.map((p) => p.ref));
  }
  const nameOf = (ref) => existingById.get(ref)?.name || tasks.find((t) => t.key === ref)?.name || "A task";
  const changes2 = new Map(changes.map((c) => [`t${c.id}`, c]));
  for (const ref of parentOf.keys()) {
    const seen = new Set([ref]);
    let up = parentOf.get(ref);
    for (let guard = 0; up && guard < 1000; guard += 1) {
      if (seen.has(up)) return { error: `"${changes2.get(ref)?.name || nameOf(ref)}" is inside a phase that is inside itself` };
      seen.add(up);
      up = parentOf.get(up);
    }
  }
  const state = new Map();
  const visit = (ref) => {
    if (state.get(ref) === 1) return ref;
    if (state.get(ref) === 2) return null;
    state.set(ref, 1);
    for (const p of predsOf.get(ref) || []) {
      const hit = visit(p);
      if (hit) return hit;
    }
    state.set(ref, 2);
    return null;
  };
  for (const ref of predsOf.keys()) {
    const hit = visit(ref);
    if (hit) return { error: `"${changes2.get(hit)?.name || nameOf(hit)}" ends up waiting on itself through other tasks — remove one of the links` };
  }

  return {
    data: {
      submitter: { name: name.value, company: company.value, contact: contact.value },
      project,
      tasks,
      ...(mode === "view" ? { changes } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Public side.

publicRouter.use((req, res, next) => {
  const ip = clientIp(req);
  // Reading is cheap and a page reload is normal; sending is what to limit.
  const ok =
    req.method === "GET" ? allow(`r:${ip}`, 120, 10 * 60_000) : allow(`w:${ip}`, 20, 10 * 60_000);
  if (!ok) return res.status(429).json({ error: "Too many tries from this connection. Wait a few minutes and try again." });
  next();
});

publicRouter.get(
  "/:token",
  asyncHandler(async (req, res) => {
    const link = await linkByToken(req.params.token);
    if (!link) return res.status(404).json({ error: DEAD, dead: true });

    const cal = await currentCalendar();
    let project = null;
    if (link.mode !== "new") {
      const p = await db
        .prepare("SELECT id, code, name, start_date, target_end_date FROM projects WHERE id = ?")
        .get(link.project_id);
      // Names and dates only — no money, no people. The person on the other
      // end needs to see what their work fits around, nothing else.
      project = p && { ...p, tasks: await projectTasks(p.id), dependencies: await projectDeps(p.id) };
    }
    const sub = await submissionFor(link.id);
    res.json({
      mode: link.mode,
      label: link.label,
      expires_at: link.expires_at,
      project,
      workingWeek: workingWeekOf(cal),
      submission: sub
        ? {
            status: sub.status,
            revision: sub.revision,
            submitted_at: sub.submitted_at,
            review_note: sub.review_note,
            data: sub.data,
          }
        : null,
    });
  })
);

publicRouter.put(
  "/:token",
  asyncHandler(async (req, res) => {
    const link = await linkByToken(req.params.token);
    if (!link) return res.status(404).json({ error: DEAD, dead: true });
    if (!allow(`l:${link.id}`, 40, 60 * 60_000)) {
      return res.status(429).json({ error: "This link has been sent many times in the last hour. Wait a little and try again." });
    }

    const sub = await submissionFor(link.id);
    // A view link stays open after an approval — the next mistake someone
    // spots starts a new round on the same link.
    if (sub?.status === "approved" && link.mode !== "view") {
      return res.status(409).json({ error: "This schedule has already been approved — it can no longer be changed here." });
    }

    const cal = await currentCalendar();
    const existing = link.mode !== "new" ? await projectTasks(link.project_id) : [];
    const existingDeps = link.mode === "view" ? await projectDeps(link.project_id) : [];
    const checked = checkSchedule(req.body, { mode: link.mode, existing, existingDeps, cal });
    if (checked.error) return res.status(400).json({ error: checked.error });

    const json = JSON.stringify(checked.data);
    if (sub) {
      await db
        .prepare(
          `UPDATE gantt_submissions SET data = ?::jsonb, status = 'pending', revision = revision + 1,
             reviewed_by = NULL, reviewed_at = NULL, submitted_at = ?
           WHERE id = ? AND (status <> 'approved' OR ?::text = 'view')`
        )
        .run(json, nowStamp(), sub.id, link.mode);
    } else {
      await db
        .prepare("INSERT INTO gantt_submissions (link_id, data, submitted_at) VALUES (?, ?::jsonb, ?)")
        .run(link.id, json, nowStamp());
    }
    await db.prepare("UPDATE gantt_links SET last_used_at = ? WHERE id = ?").run(nowStamp(), link.id);
    const saved = await submissionFor(link.id);

    await logEvent({
      action: "gantt_link_submit",
      entityType: "gantt_link",
      entityId: link.id,
      details: {
        revision: saved.revision,
        tasks: checked.data.tasks.length,
        corrections: checked.data.changes?.length || 0,
        sentBy: checked.data.submitter.name,
        company: checked.data.submitter.company,
      },
      ip: clientIp(req),
    });

    res.json({
      status: saved.status,
      revision: saved.revision,
      submitted_at: saved.submitted_at,
      review_note: saved.review_note,
      data: saved.data,
    });
  })
);

// ---------------------------------------------------------------------------
// Signed-in side. Admins manage every link; the owner of a project manages the
// links into it, and a new-project link names the employee who will own the
// project, who reviews it too.

const isAdmin = (user) => user.role === "admin";

const LINK_SELECT = `
  SELECT l.id, l.mode, l.project_id, l.owner_id, l.label, l.expires_at, l.revoked_at, l.last_used_at,
         l.created_at, l.created_by,
         p.code AS project_code, p.name AS project_name, p.owner_id AS project_owner_id,
         (o.first_name || ' ' || o.last_name) AS owner_name,
         cu.email AS created_by_email,
         s.id AS submission_id, s.status AS submission_status, s.revision, s.submitted_at,
         s.review_note, s.reviewed_at, s.project_id AS result_project_id,
         rp.code AS result_project_code,
         s.data->'submitter'->>'name' AS sent_by,
         s.data->'submitter'->>'company' AS sent_by_company,
         jsonb_array_length(COALESCE(s.data->'tasks', '[]'::jsonb)) AS task_count,
         jsonb_array_length(COALESCE(s.data->'changes', '[]'::jsonb)) AS change_count
  FROM gantt_links l
  LEFT JOIN projects p ON p.id = l.project_id
  LEFT JOIN employees o ON o.id = l.owner_id
  LEFT JOIN users cu ON cu.id = l.created_by
  LEFT JOIN gantt_submissions s ON s.link_id = l.id
  LEFT JOIN projects rp ON rp.id = s.project_id`;

// Which links this person may see and act on, as a WHERE clause.
function visibleTo(user) {
  if (isAdmin(user)) return { where: "TRUE", params: [] };
  const emp = Number(user.employee_id) || -1;
  return { where: "(p.owner_id = ? OR (l.mode = 'new' AND l.owner_id = ?))", params: [emp, emp] };
}

function canManage(user, link) {
  if (isAdmin(user)) return true;
  const emp = Number(user.employee_id);
  if (!emp) return false;
  return Number(link.project_owner_id) === emp || (link.mode === "new" && Number(link.owner_id) === emp);
}

function stateOf(l) {
  if (l.submission_status === "approved" && l.mode !== "view") return "approved";
  if (l.revoked_at) return "off";
  if (l.expires_at <= nowStamp()) return "expired";
  if (l.submission_status === "pending") return "waiting";
  if (l.submission_status === "returned") return "returned";
  if (l.submission_status === "approved") return "applied";
  return "unused";
}

async function loadLink(id, user) {
  const v = visibleTo(user);
  const link = await db.prepare(`${LINK_SELECT} WHERE l.id = ? AND ${v.where}`).get(Number(id) || 0, ...v.params);
  return link && canManage(user, link) ? link : null;
}

async function waitingFor(user) {
  const v = visibleTo(user);
  const row = await db
    .prepare(
      `SELECT COUNT(*)::int AS n FROM gantt_links l
       LEFT JOIN projects p ON p.id = l.project_id
       JOIN gantt_submissions s ON s.link_id = l.id AND s.status = 'pending'
       WHERE l.revoked_at IS NULL AND ${v.where}`
    )
    .get(...v.params);
  return row?.n || 0;
}

// The projects this person may send a link into.
async function targetProjects(user) {
  const sql = `SELECT id, code, name, status FROM projects
               WHERE status IN ('planned', 'active', 'on_hold') ${isAdmin(user) ? "" : "AND owner_id = ?"}
               ORDER BY code`;
  return isAdmin(user) ? db.prepare(sql).all() : db.prepare(sql).all(Number(user.employee_id) || -1);
}

// For the tab and its badge: is there anything here for this person at all.
router.get(
  "/summary",
  requireAuth,
  asyncHandler(async (req, res) => {
    const [projects, waiting] = await Promise.all([targetProjects(req.user), waitingFor(req.user)]);
    let canManageAny = isAdmin(req.user) || projects.length > 0;
    if (!canManageAny) {
      const v = visibleTo(req.user);
      canManageAny = Boolean(await db.prepare(`${LINK_SELECT} WHERE ${v.where} LIMIT 1`).get(...v.params));
    }
    res.json({ canManage: canManageAny, waiting });
  })
);

router.get(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    const v = visibleTo(req.user);
    const [rows, projects, waiting, owners] = await Promise.all([
      db
        .prepare(
          `${LINK_SELECT} WHERE ${v.where}
           ORDER BY COALESCE(s.status = 'pending' AND l.revoked_at IS NULL, FALSE) DESC, COALESCE(s.submitted_at, l.created_at) DESC, l.id DESC
           LIMIT 300`
        )
        .all(...v.params),
      targetProjects(req.user),
      waitingFor(req.user),
      isAdmin(req.user)
        ? db
            .prepare(
              `SELECT id, (first_name || ' ' || last_name) AS name FROM employees
               WHERE status = 'active' ORDER BY first_name, last_name`
            )
            .all()
        : [],
    ]);
    res.json({
      canCreateNew: isAdmin(req.user),
      lifetimes: LIFETIMES,
      projects,
      owners,
      waiting,
      links: rows.filter((l) => canManage(req.user, l)).map((l) => ({ ...l, state: stateOf(l) })),
    });
  })
);

router.post(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const mode = ["new", "existing", "view"].includes(body.mode) ? body.mode : null;
    if (!mode) return res.status(400).json({ error: "Choose what the link is for" });

    const label = textField(body.label, "Who it is for", { required: true, min: 2, max: 120 });
    if (label.error) return res.status(400).json({ error: label.error });
    const days = Number(body.days);
    if (!LIFETIMES.includes(days)) return res.status(400).json({ error: `Works for must be one of ${LIFETIMES.join(", ")} days` });

    let projectId = null;
    let ownerId = null;
    if (mode !== "new") {
      projectId = Number(body.project_id) || 0;
      const allowed = (await targetProjects(req.user)).some((p) => p.id === projectId);
      if (!allowed) return res.status(403).json({ error: "You can only send links into projects you own" });
    } else {
      if (!isAdmin(req.user)) return res.status(403).json({ error: "Only an administrator can send a link for a new project" });
      if (body.owner_id) {
        ownerId = Number(body.owner_id);
        const emp = await db.prepare("SELECT id FROM employees WHERE id = ? AND status = 'active'").get(ownerId);
        if (!emp) return res.status(400).json({ error: "That project owner is not an active employee" });
      }
    }

    const token = crypto.randomBytes(24).toString("base64url");
    const info = await db
      .prepare(
        `INSERT INTO gantt_links (token_hash, mode, project_id, owner_id, label, expires_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(hashToken(token), mode, projectId, ownerId, label.value, nowStamp(Date.now() + days * 86_400_000), req.user.id);

    await logRequestEvent(req, "gantt_link_create", {
      entityType: "gantt_link",
      entityId: info.lastInsertRowid,
      details: { mode, project_id: projectId, owner_id: ownerId, label: label.value, days },
    });
    const link = await loadLink(info.lastInsertRowid, req.user);
    // The token itself is handed back this once and never again — only its
    // hash is stored.
    res.status(201).json({ link: { ...link, state: stateOf(link) }, token });
  })
);

router.post(
  "/:id/revoke",
  requireAuth,
  asyncHandler(async (req, res) => {
    const link = await loadLink(req.params.id, req.user);
    if (!link) return res.status(404).json({ error: "Link not found" });
    if (!link.revoked_at) {
      await db.prepare("UPDATE gantt_links SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(nowStamp(), link.id);
      await logRequestEvent(req, "gantt_link_revoke", { entityType: "gantt_link", entityId: link.id, details: { label: link.label } });
    }
    const fresh = await loadLink(link.id, req.user);
    res.json({ ...fresh, state: stateOf(fresh) });
  })
);

// Everything needed to review: the schedule as sent, and for a link into an
// existing project, that project's current tasks so the preview shows where
// the new ones land.
router.get(
  "/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const link = await loadLink(req.params.id, req.user);
    if (!link) return res.status(404).json({ error: "Link not found" });
    const [sub, cal, project] = await Promise.all([
      submissionFor(link.id),
      currentCalendar(),
      link.project_id
        ? db.prepare("SELECT id, code, name, start_date, target_end_date FROM projects WHERE id = ?").get(link.project_id)
        : null,
    ]);
    res.json({
      link: { ...link, state: stateOf(link) },
      submission: sub || null,
      project: project ? { ...project, tasks: await projectTasks(project.id), dependencies: await projectDeps(project.id) } : null,
      workingWeek: workingWeekOf(cal),
    });
  })
);

router.post(
  "/:id/return",
  requireAuth,
  asyncHandler(async (req, res) => {
    const link = await loadLink(req.params.id, req.user);
    if (!link) return res.status(404).json({ error: "Link not found" });
    if (link.submission_status !== "pending") return res.status(409).json({ error: "There is no schedule waiting on this link" });
    const note = textField(req.body?.note, "A note saying what to change", { required: true, min: 3, max: 500 });
    if (note.error) return res.status(400).json({ error: note.error });

    await db
      .prepare(
        `UPDATE gantt_submissions SET status = 'returned', review_note = ?, reviewed_by = ?, reviewed_at = ?
         WHERE link_id = ? AND status = 'pending'`
      )
      .run(note.value, req.user.id, nowStamp(), link.id);
    await logRequestEvent(req, "gantt_link_return", {
      entityType: "gantt_link",
      entityId: link.id,
      details: { revision: link.revision, note: note.value },
    });
    const fresh = await loadLink(link.id, req.user);
    res.json({ ...fresh, state: stateOf(fresh) });
  })
);

// Approving turns the schedule into real rows in one transaction: the project
// (for a new-project link), its tasks in the order they were drafted, their
// phases, and what they wait on — then the same rescheduling the chart runs
// after any edit, so dependent tasks land where their links allow.
router.post(
  "/:id/approve",
  requireAuth,
  asyncHandler(async (req, res) => {
    const link = await loadLink(req.params.id, req.user);
    if (!link) return res.status(404).json({ error: "Link not found" });
    if (link.submission_status !== "pending") return res.status(409).json({ error: "There is no schedule waiting on this link" });

    const sub = await submissionFor(link.id);
    const cal = await currentCalendar();
    const existing = link.mode !== "new" ? await projectTasks(link.project_id) : [];
    const existingDeps = link.mode === "view" ? await projectDeps(link.project_id) : [];
    // Checked again: the project may have changed since it was sent.
    const checked = checkSchedule(sub.data, { mode: link.mode, existing, existingDeps, cal });
    if (checked.error) return res.status(400).json({ error: `The schedule no longer fits: ${checked.error}` });
    const { submitter, project: proposed, tasks, changes = [] } = checked.data;
    const from = `${submitter.name}${submitter.company ? ` (${submitter.company})` : ""}`;

    let projectFields = null;
    if (link.mode === "new") {
      const body = req.body || {};
      const v = validate({
        code: body.code,
        name: body.name || proposed.name,
        client_name: body.client_name === undefined ? proposed.client_name : body.client_name,
        description: proposed.description,
        status: "planned",
        start_date: proposed.start_date,
        target_end_date: proposed.target_end_date,
        owner_id: body.owner_id || link.owner_id || null,
        notes: `From the create link "${link.label}", sent by ${from} — ${submitter.contact}`,
      });
      if (v.error) return res.status(400).json({ error: v.error });
      const clash = await codeClash(v.code);
      if (clash) return res.status(409).json({ error: `Project code "${clash.code}" is already in use` });
      if (v.owner_id) {
        const emp = await db.prepare("SELECT id FROM employees WHERE id = ?").get(Number(v.owner_id));
        if (!emp) return res.status(400).json({ error: "That project owner does not exist" });
      }
      projectFields = v;
    }

    let projectId = link.project_id;
    try {
      await db.transaction(async () => {
        // Claimed first, so two reviewers pressing Approve at once cannot both
        // add the tasks.
        const claimed = await db
          .prepare(
            `UPDATE gantt_submissions SET status = 'approved', reviewed_by = ?, reviewed_at = ?
             WHERE link_id = ? AND status = 'pending' AND revision = ?`
          )
          .run(req.user.id, nowStamp(), link.id, sub.revision);
        if (!claimed.changes) throw new Refusal(409, "The schedule changed or was already decided — reload and look again");

        if (projectFields) {
          const v = projectFields;
          const info = await db
            .prepare(
              `INSERT INTO projects (code, name, client_name, description, status, start_date, target_end_date,
                                     actual_end_date, contract_value, owner_id, cost_center_id, notes, created_by)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              v.code, v.name, v.client_name, v.description, v.status, v.start_date, v.target_end_date,
              null, v.contract_value, v.owner_id, null, v.notes, req.user.employee_id || null
            );
          projectId = info.lastInsertRowid;
        }

        const next = await db
          .prepare("SELECT COALESCE(MAX(position), 0) + 1 AS n FROM project_tasks WHERE project_id = ?")
          .get(projectId);
        let position = Number(next.n);
        const idOf = new Map();
        const resolve = (ref) => (ref.startsWith("t") ? Number(ref.slice(1)) : idOf.get(ref));

        for (const t of tasks) {
          const note = [t.notes, `Proposed by ${from} through a create link.`].filter(Boolean).join("\n");
          const info = await db
            .prepare(
              `INSERT INTO project_tasks (project_id, parent_id, name, start_date, end_date, percent_complete,
                                          assignee_id, is_milestone, position, notes, billable_amount, updated_by)
               VALUES (?, NULL, ?, ?, ?, 0, NULL, ?, ?, ?, NULL, ?)`
            )
            .run(projectId, t.name, t.start_date, t.end_date, t.is_milestone, position++, note, req.user.employee_id || null);
          idOf.set(t.key, info.lastInsertRowid);
        }
        // Corrections to tasks already on the chart. Progress is never touched
        // here — that stays with whoever the work is assigned to, and moving it
        // is what triggers milestone billing.
        for (const c of changes) {
          const note = c.notes ? `Correction from ${from}: ${c.notes}` : null;
          await db
            .prepare(
              `UPDATE project_tasks SET name = ?, start_date = ?, end_date = ?, is_milestone = ?, parent_id = ?,
                 notes = CASE WHEN ?::text IS NULL THEN notes ELSE concat_ws(E'\n', NULLIF(notes, ''), ?::text) END,
                 updated_at = ?, updated_by = ?
               WHERE id = ? AND project_id = ?`
            )
            .run(
              c.name, c.start_date, c.end_date, c.is_milestone, c.parent ? resolve(c.parent) : null,
              note, note, nowStamp(), req.user.employee_id || null, c.id, projectId
            );
          await db.prepare("DELETE FROM project_task_dependencies WHERE task_id = ?").run(c.id);
          for (const p of c.predecessors) {
            await db
              .prepare("INSERT INTO project_task_dependencies (task_id, depends_on_id, lag_days) VALUES (?, ?, ?)")
              .run(c.id, resolve(p.ref), p.lag_days);
          }
        }
        for (const t of tasks) {
          if (t.parent) {
            await db.prepare("UPDATE project_tasks SET parent_id = ? WHERE id = ?").run(resolve(t.parent), idOf.get(t.key));
          }
          for (const p of t.predecessors) {
            await db
              .prepare("INSERT INTO project_task_dependencies (task_id, depends_on_id, lag_days) VALUES (?, ?, ?)")
              .run(idOf.get(t.key), resolve(p.ref), p.lag_days);
          }
        }
        await reschedule(Number(projectId));
        await db.prepare("UPDATE gantt_submissions SET project_id = ? WHERE link_id = ?").run(projectId, link.id);
      })();
    } catch (err) {
      if (err instanceof Refusal) return res.status(err.status).json({ error: err.message });
      throw err;
    }

    await logRequestEvent(req, "gantt_link_approve", {
      entityType: "gantt_link",
      entityId: link.id,
      details: { project_id: projectId, tasks: tasks.length, corrections: changes.map((c) => c.id), revision: sub.revision, sentBy: from, newProject: link.mode === "new" },
    });
    const fresh = await loadLink(link.id, req.user);
    res.json({ ...fresh, state: stateOf(fresh) });
  })
);

module.exports = router;
module.exports.publicRouter = publicRouter;
module.exports.checkSchedule = checkSchedule;
