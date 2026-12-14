// Inventory links.
//
// Admin or HR picks some items and sends a link to employees. The employee
// must be signed in to the portal; the link opens just those items, where they
// can correct the count and the details (name, category, unit, location,
// notes) and, if the link allows it, add new items with their quantity.
// Nothing touches stock until an admin or HR approves it — then a count goes
// in as an adjustment in the item's movement log, exactly like the Adjust
// action, naming who counted it and through which link.
//
// Never shown through a link: costs, prices, reorder levels.
//
//   /api/inventory-links/use/:token   signed-in employee using a link
//   /api/inventory-links              admin and HR: create, turn off, review

const crypto = require("crypto");
const express = require("express");
const db = require("../db");
const { requireAuth, requireRole } = require("../middleware/auth");
const asyncHandler = require("../middleware/asyncHandler");
const { logRequestEvent } = require("../services/auditLog");
const { helpers: inventory } = require("./inventory.routes");

const router = express.Router();

const LIFETIMES = [1, 3, 7, 14, 30, 60, 90];
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{20,64}$/;
const MAX_ITEMS = 500;
const MAX_NEW = 100;
// Photos of new items: JPEG only (the phone converts and shrinks them before
// sending), checked by their first bytes, not by what they claim to be.
const MAX_PHOTO_BYTES = 600_000;
const MAX_PHOTOS_EACH = 3;
const MAX_PHOTO_TOTAL = 4_500_000; // about 6 MB once base64 — under the 8 MB request limit
function readPhoto(value) {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(value || ""));
  if (!m) return null;
  const buf = Buffer.from(m[1], "base64");
  if (buf.length < 100 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return null;
  return { data: value, bytes: buf.length };
}

const DEAD = "This link no longer works. Ask the person who sent it to you for a new one.";

const nowStamp = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const hashToken = (token) => crypto.createHash("sha256").update(token).digest("hex");
const manages = (user) => ["admin", "hr"].includes(user.role);

class Refusal extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function textField(value, label, { required = false, max }) {
  const v = value === undefined || value === null ? "" : String(value).trim();
  if (!v) return required ? { error: `${label} is required` } : { value: null };
  if (v.length > max) return { error: `${label} must be ${max} characters or fewer` };
  return { value: v };
}
function quantityField(value, label) {
  if (value === undefined || value === null || value === "") return { value: null };
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1e9) return { error: `${label} must be zero or a positive number` };
  return { value: Math.round(n * 1000) / 1000 };
}

// The fields a link can show or change — nothing about money.
const ITEM_FIELDS = `i.id, i.sku, i.name, i.category, i.unit, i.quantity_on_hand, i.location_id, i.notes,
                     l.name AS location_name`;
async function linkItems(ids) {
  if (!ids.length) return [];
  return db
    .prepare(
      `SELECT ${ITEM_FIELDS} FROM inventory_items i LEFT JOIN locations l ON l.id = i.location_id
       WHERE i.id = ANY(?::int[]) ORDER BY i.name, i.id`
    )
    .all(ids);
}
const locationsList = () => db.prepare("SELECT id, name FROM locations ORDER BY name").all();

// The link behind a token, if it is still good and this person may use it.
async function usableLink(token, user) {
  if (!TOKEN_SHAPE.test(String(token || ""))) return { status: 404, error: DEAD };
  const link = await db.prepare("SELECT * FROM inventory_links WHERE token_hash = ?").get(hashToken(token));
  if (!link || link.revoked_at || link.expires_at <= nowStamp()) return { status: 404, error: DEAD };
  if (link.employee_id && Number(link.employee_id) !== Number(user.employee_id)) {
    return { status: 403, error: "This link was sent to someone else. Ask the person who sent it for your own." };
  }
  return { link };
}

// The photos waiting with a submission, put back on its new items.
async function withPhotos(submission) {
  if (!submission) return submission;
  const rows = await db
    .prepare("SELECT item_key, image_data FROM inventory_link_photos WHERE submission_id = ? ORDER BY item_key, position, id")
    .all(submission.id);
  const byKey = new Map();
  for (const r of rows) byKey.set(r.item_key, [...(byKey.get(r.item_key) || []), r.image_data]);
  return {
    ...submission,
    data: { ...submission.data, new_items: (submission.data.new_items || []).map((n) => ({ ...n, photos: byKey.get(n.key) || [] })) },
  };
}

const openSubmission = (linkId, userId) =>
  db
    .prepare("SELECT * FROM inventory_link_submissions WHERE link_id = ? AND submitted_by = ? AND status <> 'approved'")
    .get(linkId, userId);
const lastApproved = (linkId, userId) =>
  db
    .prepare(
      `SELECT id, revision, submitted_at, reviewed_at FROM inventory_link_submissions
       WHERE link_id = ? AND submitted_by = ? AND status = 'approved' ORDER BY reviewed_at DESC, id DESC LIMIT 1`
    )
    .get(linkId, userId);

// What was sent, checked against the items as they are now. Only real changes
// are kept, each with the value it replaces so the reviewer sees both.
async function checkProposal(body, link) {
  const items = await linkItems(link.item_ids || []);
  const byId = new Map(items.map((i) => [i.id, i]));
  const locIds = new Set((await locationsList()).map((l) => l.id));

  const lines = [];
  for (const raw of Array.isArray(body?.lines) ? body.lines.slice(0, MAX_ITEMS + 1) : []) {
    const item = byId.get(Number(raw?.item_id));
    if (!item) return { error: "One of the items is not part of this link" };
    const label = `${item.name} (${item.sku})`;
    const fail = (e) => ({ error: `${label}: ${e.charAt(0).toLowerCase()}${e.slice(1)}` });
    const change = {};
    const before = {};

    const qty = quantityField(raw.quantity, "The quantity");
    if (qty.error) return fail(qty.error);
    if (qty.value !== null && qty.value !== Number(item.quantity_on_hand)) {
      change.quantity = qty.value;
      before.quantity = Number(item.quantity_on_hand);
    }
    for (const [key, name, max, required] of [
      ["name", "The name", 200, true],
      ["category", "The category", 100, false],
      ["unit", "The unit", 30, true],
    ]) {
      if (raw[key] === undefined) continue;
      const f = textField(raw[key], name, { required, max });
      if (f.error) return fail(f.error);
      if ((f.value || null) !== (item[key] || null)) {
        change[key] = f.value;
        before[key] = item[key];
      }
    }
    if (raw.location_id !== undefined) {
      const loc = raw.location_id === "" || raw.location_id === null ? null : Number(raw.location_id);
      if (loc !== null && !locIds.has(loc)) return fail("That location does not exist");
      if (loc !== (item.location_id || null)) {
        change.location_id = loc;
        before.location_id = item.location_id || null;
      }
    }
    const note = textField(raw.note, "The note", { max: 500 });
    if (note.error) return fail(note.error);
    if (Object.keys(change).length === 0 && !note.value) continue;
    if (lines.some((l) => l.item_id === item.id)) continue;
    lines.push({ item_id: item.id, sku: item.sku, change, before, note: note.value });
  }

  const added = [];
  const photos = [];
  const rawNew = Array.isArray(body?.new_items) ? body.new_items : [];
  if (rawNew.length && !link.allow_new) return { error: "This link does not take new items" };
  if (rawNew.length > MAX_NEW) return { error: `Up to ${MAX_NEW} new items at a time` };
  for (const [i, raw] of rawNew.entries()) {
    const fail = (e) => ({ error: `New item ${i + 1}: ${e.charAt(0).toLowerCase()}${e.slice(1)}` });
    const name = textField(raw?.name, "The name", { required: true, max: 200 });
    if (name.error) return fail(name.error);
    const sku = textField(raw?.sku, "The SKU", { max: 60 });
    if (sku.error) return fail(sku.error);
    const category = textField(raw?.category, "The category", { max: 100 });
    if (category.error) return fail(category.error);
    const unit = textField(raw?.unit || "pcs", "The unit", { required: true, max: 30 });
    if (unit.error) return fail(unit.error);
    const qty = quantityField(raw?.quantity, "The quantity");
    if (qty.error) return fail(qty.error);
    const loc = raw?.location_id === "" || raw?.location_id == null ? null : Number(raw.location_id);
    if (loc !== null && !locIds.has(loc)) return fail("That location does not exist");
    const notes = textField(raw?.notes, "Notes", { max: 1000 });
    if (notes.error) return fail(notes.error);
    const rawPhotos = Array.isArray(raw?.photos) ? raw.photos : [];
    if (rawPhotos.length > MAX_PHOTOS_EACH) return fail(`Up to ${MAX_PHOTOS_EACH} photos per item`);
    for (const [p, value] of rawPhotos.entries()) {
      const photo = readPhoto(value);
      if (!photo) return fail(`Photo ${p + 1} is not a picture this page can take — choose it again`);
      if (photo.bytes > MAX_PHOTO_BYTES) return fail(`Photo ${p + 1} is too large — choose it again`);
      photos.push({ key: `a${i + 1}`, position: p + 1, ...photo });
    }
    added.push({
      key: `a${i + 1}`,
      name: name.value,
      sku: sku.value,
      category: category.value,
      unit: unit.value,
      quantity: qty.value ?? 0,
      location_id: loc,
      notes: notes.value,
      photo_count: rawPhotos.length,
    });
  }
  if (photos.reduce((n, p) => n + p.bytes, 0) > MAX_PHOTO_TOTAL) {
    return { error: "The photos together are too large — send fewer, or send the rest next time" };
  }

  if (!lines.length && !added.length) return { error: "Nothing has changed yet — correct an item or add a new one" };
  const comment = textField(body?.comment, "The comment", { max: 1000 });
  if (comment.error) return comment;
  return { data: { lines, new_items: added, comment: comment.value }, photos };
}

// ---------------------------------------------------------------------------
// The employee's side.

router.get(
  "/use/:token",
  requireAuth,
  asyncHandler(async (req, res) => {
    const found = await usableLink(req.params.token, req.user);
    if (found.error) return res.status(found.status).json({ error: found.error, dead: found.status === 404 });
    const { link } = found;
    const [items, locations, open, approved] = await Promise.all([
      linkItems(link.item_ids || []),
      locationsList(),
      openSubmission(link.id, req.user.id).then(withPhotos),
      lastApproved(link.id, req.user.id),
    ]);
    res.json({
      label: link.label,
      allow_new: link.allow_new,
      expires_at: link.expires_at,
      items,
      locations,
      submission: open
        ? { status: open.status, revision: open.revision, submitted_at: open.submitted_at, review_note: open.review_note, data: open.data }
        : null,
      lastApproved: approved || null,
    });
  })
);

router.put(
  "/use/:token",
  requireAuth,
  asyncHandler(async (req, res) => {
    const found = await usableLink(req.params.token, req.user);
    if (found.error) return res.status(found.status).json({ error: found.error, dead: found.status === 404 });
    const { link } = found;
    const checked = await checkProposal(req.body, link);
    if (checked.error) return res.status(400).json({ error: checked.error });

    const json = JSON.stringify(checked.data);
    // One transaction, so the saved proposal and its photos never disagree.
    await db.transaction(async () => {
    const open = await openSubmission(link.id, req.user.id);
    if (open) {
      await db
        .prepare(
          `UPDATE inventory_link_submissions SET data = ?::jsonb, status = 'pending', revision = revision + 1,
             reviewed_by = NULL, reviewed_at = NULL, submitted_at = ?
           WHERE id = ? AND status <> 'approved'`
        )
        .run(json, nowStamp(), open.id);
    } else {
      await db
        .prepare("INSERT INTO inventory_link_submissions (link_id, submitted_by, data, submitted_at) VALUES (?, ?, ?::jsonb, ?)")
        .run(link.id, req.user.id, json, nowStamp());
    }
    const current = await openSubmission(link.id, req.user.id);
    // Sent again in full each time, so what is stored is exactly what they see.
    await db.prepare("DELETE FROM inventory_link_photos WHERE submission_id = ?").run(current.id);
    for (const p of checked.photos) {
      await db
        .prepare("INSERT INTO inventory_link_photos (submission_id, item_key, position, image_data, bytes) VALUES (?, ?, ?, ?, ?)")
        .run(current.id, p.key, p.position, p.data, p.bytes);
    }
    })();
    const saved = await withPhotos(await openSubmission(link.id, req.user.id));
    await logRequestEvent(req, "inventory_link_submit", {
      entityType: "inventory_link",
      entityId: link.id,
      details: { submission: saved.id, revision: saved.revision, lines: checked.data.lines.length, new_items: checked.data.new_items.length, photos: checked.photos.length },
    });
    res.json({ status: saved.status, revision: saved.revision, submitted_at: saved.submitted_at, review_note: saved.review_note, data: saved.data });
  })
);

// ---------------------------------------------------------------------------
// Admin and HR.

const waitingCount = async () =>
  (
    await db
      .prepare(
        `SELECT COUNT(*)::int AS n FROM inventory_link_submissions s
         JOIN inventory_links l ON l.id = s.link_id WHERE s.status = 'pending'`
      )
      .get()
  )?.n || 0;

function stateOf(l) {
  if (l.revoked_at) return "off";
  if (l.expires_at <= nowStamp()) return "expired";
  return "open";
}

router.get(
  "/summary",
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!manages(req.user)) return res.json({ canManage: false, waiting: 0 });
    res.json({ canManage: true, waiting: await waitingCount() });
  })
);

router.get(
  "/",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const [links, submissions, employees, items, waiting] = await Promise.all([
      db
        .prepare(
          `SELECT l.id, l.label, l.item_ids, l.allow_new, l.employee_id, l.expires_at, l.revoked_at, l.created_at,
                  (e.first_name || ' ' || e.last_name) AS employee_name, cu.email AS created_by_email,
                  (SELECT COUNT(*)::int FROM inventory_link_submissions s WHERE s.link_id = l.id AND s.status = 'pending') AS waiting,
                  (SELECT COUNT(*)::int FROM inventory_link_submissions s WHERE s.link_id = l.id AND s.status = 'approved') AS approved
           FROM inventory_links l
           LEFT JOIN employees e ON e.id = l.employee_id
           LEFT JOIN users cu ON cu.id = l.created_by
           ORDER BY l.created_at DESC, l.id DESC LIMIT 300`
        )
        .all(),
      db
        .prepare(
          `SELECT s.id, s.link_id, s.status, s.revision, s.submitted_at, s.reviewed_at, s.review_note,
                  l.label AS link_label, u.email AS submitted_by_email,
                  (e.first_name || ' ' || e.last_name) AS submitted_by_name,
                  jsonb_array_length(COALESCE(s.data->'lines', '[]'::jsonb)) AS line_count,
                  jsonb_array_length(COALESCE(s.data->'new_items', '[]'::jsonb)) AS new_count
           FROM inventory_link_submissions s
           JOIN inventory_links l ON l.id = s.link_id
           JOIN users u ON u.id = s.submitted_by
           LEFT JOIN employees e ON e.id = u.employee_id
           ORDER BY (s.status = 'pending') DESC, s.submitted_at DESC, s.id DESC LIMIT 300`
        )
        .all(),
      db
        .prepare("SELECT id, (first_name || ' ' || last_name) AS name FROM employees WHERE status = 'active' ORDER BY first_name, last_name")
        .all(),
      db.prepare("SELECT id, sku, name, category, unit FROM inventory_items ORDER BY name, id").all(),
      waitingCount(),
    ]);
    res.json({
      lifetimes: LIFETIMES,
      employees,
      items,
      waiting,
      links: links.map((l) => ({ ...l, item_count: (l.item_ids || []).length, state: stateOf(l) })),
      submissions,
    });
  })
);

router.post(
  "/",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const label = textField(body.label, "What the link is for", { required: true, max: 120 });
    if (label.error) return res.status(400).json({ error: label.error });
    if (label.value.length < 2) return res.status(400).json({ error: "What the link is for is too short" });
    const days = Number(body.days);
    if (!LIFETIMES.includes(days)) return res.status(400).json({ error: `Works for must be one of ${LIFETIMES.join(", ")} days` });

    const ids = [...new Set((Array.isArray(body.item_ids) ? body.item_ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    if (ids.length > MAX_ITEMS) return res.status(400).json({ error: `Up to ${MAX_ITEMS} items per link` });
    const found = await db.prepare("SELECT id FROM inventory_items WHERE id = ANY(?::int[])").all(ids);
    if (found.length !== ids.length) return res.status(400).json({ error: "One of the chosen items no longer exists" });
    const allowNew = body.allow_new !== false;
    if (!ids.length && !allowNew) return res.status(400).json({ error: "Choose at least one item, or let them add new ones" });

    let employeeId = null;
    if (body.employee_id) {
      employeeId = Number(body.employee_id);
      const emp = await db.prepare("SELECT id FROM employees WHERE id = ? AND status = 'active'").get(employeeId);
      if (!emp) return res.status(400).json({ error: "That employee is not active" });
    }

    const token = crypto.randomBytes(24).toString("base64url");
    const info = await db
      .prepare(
        `INSERT INTO inventory_links (token_hash, label, item_ids, allow_new, employee_id, expires_at, created_by)
         VALUES (?, ?, ?::int[], ?, ?, ?, ?)`
      )
      .run(hashToken(token), label.value, ids, allowNew, employeeId, nowStamp(Date.now() + days * 86_400_000), req.user.id);
    await logRequestEvent(req, "inventory_link_create", {
      entityType: "inventory_link",
      entityId: info.lastInsertRowid,
      details: { label: label.value, items: ids.length, allow_new: allowNew, employee_id: employeeId, days },
    });
    const link = await db.prepare("SELECT id, label, expires_at, employee_id, allow_new, item_ids FROM inventory_links WHERE id = ?").get(info.lastInsertRowid);
    // Shown once; only the hash is kept.
    res.status(201).json({ link, token });
  })
);

router.post(
  "/:id/revoke",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const link = await db.prepare("SELECT * FROM inventory_links WHERE id = ?").get(Number(req.params.id) || 0);
    if (!link) return res.status(404).json({ error: "Link not found" });
    if (!link.revoked_at) {
      await db.prepare("UPDATE inventory_links SET revoked_at = ? WHERE id = ?").run(nowStamp(), link.id);
      await logRequestEvent(req, "inventory_link_revoke", { entityType: "inventory_link", entityId: link.id, details: { label: link.label } });
    }
    res.json({ ok: true });
  })
);

async function loadSubmission(id) {
  return db
    .prepare(
      `SELECT s.*, l.label AS link_label, l.revoked_at, l.expires_at,
              u.email AS submitted_by_email, u.employee_id AS submitted_by_employee,
              (e.first_name || ' ' || e.last_name) AS submitted_by_name
       FROM inventory_link_submissions s
       JOIN inventory_links l ON l.id = s.link_id
       JOIN users u ON u.id = s.submitted_by
       LEFT JOIN employees e ON e.id = u.employee_id
       WHERE s.id = ?`
    )
    .get(Number(id) || 0);
}

// For review: what was sent, and the items as they are now — stock may have
// moved since the count was taken.
router.get(
  "/submissions/:id",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const sub = await loadSubmission(req.params.id);
    if (!sub) return res.status(404).json({ error: "Not found" });
    const ids = (sub.data.lines || []).map((l) => l.item_id);
    const [items, locations] = await Promise.all([linkItems(ids), locationsList()]);
    res.json({ submission: await withPhotos(sub), items, locations });
  })
);

router.post(
  "/submissions/:id/return",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const sub = await loadSubmission(req.params.id);
    if (!sub) return res.status(404).json({ error: "Not found" });
    if (sub.status !== "pending") return res.status(409).json({ error: "This one is not waiting for review" });
    const note = textField(req.body?.note, "A note saying what to change", { required: true, max: 500 });
    if (note.error) return res.status(400).json({ error: note.error });
    if (note.value.length < 3) return res.status(400).json({ error: "A note saying what to change is too short" });
    await db
      .prepare(
        `UPDATE inventory_link_submissions SET status = 'returned', review_note = ?, reviewed_by = ?, reviewed_at = ?
         WHERE id = ? AND status = 'pending'`
      )
      .run(note.value, req.user.id, nowStamp(), sub.id);
    await logRequestEvent(req, "inventory_link_return", { entityType: "inventory_link", entityId: sub.link_id, details: { submission: sub.id, note: note.value } });
    res.json({ ok: true });
  })
);

// Approving applies it in one transaction. A count sets the quantity and logs
// the difference as an adjustment; detail changes are written over the item;
// a new item is created with its count as the opening balance. `skip` leaves
// out lines the reviewer did not accept; `skus` gives each new item its SKU.
router.post(
  "/submissions/:id/approve",
  requireAuth,
  requireRole("admin", "hr"),
  asyncHandler(async (req, res) => {
    const sub = await loadSubmission(req.params.id);
    if (!sub) return res.status(404).json({ error: "Not found" });
    if (sub.status !== "pending") return res.status(409).json({ error: "This one is not waiting for review" });

    const skip = new Set((Array.isArray(req.body?.skip) ? req.body.skip : []).map(String));
    const skus = req.body?.skus && typeof req.body.skus === "object" ? req.body.skus : {};
    const lines = (sub.data.lines || []).filter((l) => !skip.has(`i${l.item_id}`));
    const added = (sub.data.new_items || []).filter((n) => !skip.has(n.key));
    if (!lines.length && !added.length) return res.status(400).json({ error: "Nothing is left to apply — send it back instead" });

    const finalSku = new Map();
    for (const n of added) {
      const sku = String(skus[n.key] ?? n.sku ?? "").trim();
      if (!sku) return res.status(400).json({ error: `Give "${n.name}" a SKU` });
      if (sku.length > 60) return res.status(400).json({ error: `The SKU for "${n.name}" is too long` });
      if ([...finalSku.values()].includes(sku)) return res.status(400).json({ error: `Two new items share the SKU "${sku}"` });
      finalSku.set(n.key, sku);
    }
    if (finalSku.size) {
      const taken = await db.prepare("SELECT sku FROM inventory_items WHERE sku = ANY(?::text[])").all([...finalSku.values()]);
      if (taken.length) return res.status(409).json({ error: `SKU "${taken[0].sku}" is already in use` });
    }

    const who = sub.submitted_by_name || sub.submitted_by_email;
    const reason = `Count by ${who} via link "${sub.link_label}"`;
    const threshold = await inventory.getAlarmThresholdPercent();
    const alarms = [];
    const createdIds = [];
    try {
      await db.transaction(async () => {
        const claimed = await db
          .prepare(
            `UPDATE inventory_link_submissions SET status = 'approved', reviewed_by = ?, reviewed_at = ?
             WHERE id = ? AND status = 'pending' AND revision = ?`
          )
          .run(req.user.id, nowStamp(), sub.id, sub.revision);
        if (!claimed.changes) throw new Refusal(409, "It changed or was already decided — reload and look again");

        for (const l of lines) {
          const item = await db.prepare("SELECT * FROM inventory_items WHERE id = ?").get(l.item_id);
          if (!item) throw new Refusal(400, `${l.sku} no longer exists — untick it and approve the rest`);
          const c = l.change;
          const sets = [];
          const params = [];
          for (const key of ["name", "category", "unit", "location_id"]) {
            if (key in c) {
              sets.push(`${key} = ?`);
              params.push(c[key]);
            }
          }
          if (l.note) {
            sets.push("notes = concat_ws(E'\\n', NULLIF(notes, ''), ?::text)");
            params.push(`${who}: ${l.note}`);
          }
          if (sets.length) await db.prepare(`UPDATE inventory_items SET ${sets.join(", ")} WHERE id = ?`).run(...params, item.id);
          if ("quantity" in c && Number(c.quantity) !== Number(item.quantity_on_hand)) {
            const delta = Math.round((Number(c.quantity) - Number(item.quantity_on_hand)) * 1000) / 1000;
            await db.prepare("UPDATE inventory_items SET quantity_on_hand = ? WHERE id = ?").run(c.quantity, item.id);
            await db
              .prepare(
                `INSERT INTO inventory_transactions (item_id, type, quantity, reason, reference, created_by)
                 VALUES (?, 'adjustment', ?, ?, ?, ?)`
              )
              .run(item.id, delta, reason, `inventory link submission #${sub.id}`, sub.submitted_by_employee || null);
            alarms.push([item, Number(c.quantity)]);
          }
        }

        for (const n of added) {
          const info = await db
            .prepare(
              `INSERT INTO inventory_items (sku, name, category, unit, reorder_level, unit_cost, unit_price, location_id, notes, quantity_on_hand)
               VALUES (?, ?, ?, ?, 0, 0, 0, ?, ?, ?)`
            )
            .run(finalSku.get(n.key), n.name, n.category, n.unit, n.location_id, n.notes ? `${n.notes}\nAdded by ${who} via link "${sub.link_label}".` : `Added by ${who} via link "${sub.link_label}".`, n.quantity);
          createdIds.push(info.lastInsertRowid);
          await db
            .prepare(
              `INSERT INTO inventory_item_photos (item_id, image_data, bytes, added_by, source)
               SELECT ?, image_data, bytes, ?, ? FROM inventory_link_photos
               WHERE submission_id = ? AND item_key = ? ORDER BY position, id`
            )
            .run(info.lastInsertRowid, sub.submitted_by_employee || null, `Inventory link "${sub.link_label}"`, sub.id, n.key);
          if (n.quantity > 0) {
            await db
              .prepare(
                `INSERT INTO inventory_transactions (item_id, type, quantity, reason, reference, created_by)
                 VALUES (?, 'in', ?, 'Opening balance', ?, ?)`
              )
              .run(info.lastInsertRowid, n.quantity, `inventory link submission #${sub.id}`, sub.submitted_by_employee || null);
          }
        }
      })();
    } catch (err) {
      if (err instanceof Refusal) return res.status(err.status).json({ error: err.message });
      throw err;
    }

    for (const [item, qty] of alarms) inventory.notifyIfEnteredCritical(item, qty, threshold);
    await logRequestEvent(req, "inventory_link_approve", {
      entityType: "inventory_link",
      entityId: sub.link_id,
      details: {
        submission: sub.id,
        revision: sub.revision,
        applied: lines.map((l) => l.item_id),
        created: createdIds,
        skipped: [...skip],
        sentBy: who,
      },
    });
    res.json({ ok: true, applied: lines.length, created: createdIds.length });
  })
);

module.exports = router;
