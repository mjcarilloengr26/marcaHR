const express = require("express");
const db = require("../db");
const { requireAuth, requireRole } = require("../middleware/auth");
const { notifyLowStockAlarm } = require("../notifications");
const asyncHandler = require("../middleware/asyncHandler");
const { logRequestEvent } = require("../services/auditLog");
const ExcelJS = require("exceljs");

const router = express.Router();

// Centavos, consistently. A value booked against a project is money, and
// floating-point quantity times floating-point cost is not.
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

const SELECT_BASE = `
  SELECT i.*, l.name AS location_name,
         (SELECT COUNT(*)::int FROM inventory_item_photos ph WHERE ph.item_id = i.id) AS photo_count
  FROM inventory_items i
  LEFT JOIN locations l ON l.id = i.location_id
`;

async function getAlarmThresholdPercent() {
  const row = await db.prepare("SELECT alarm_threshold_percent FROM inventory_settings WHERE id = 1").get();
  return row ? row.alarm_threshold_percent : 20;
}

// Three tiers: "ok" (above reorder level), "low" (at/below reorder level —
// time to reorder), "critical" (at/below the alarm threshold % of reorder
// level — the alarm zone that also triggers an email notification).
function computeStatus(item, thresholdPercent) {
  const alarmQty = item.reorder_level * (thresholdPercent / 100);
  if (item.quantity_on_hand <= alarmQty) return "critical";
  if (item.quantity_on_hand <= item.reorder_level) return "low";
  return "ok";
}

router.get("/settings", requireAuth, requireRole("admin", "hr"), asyncHandler(async (req, res) => {
  res.json({ alarm_threshold_percent: await getAlarmThresholdPercent() });
}));

router.put("/settings", requireAuth, requireRole("admin", "hr"), asyncHandler(async (req, res) => {
  const pct = Number(req.body?.alarm_threshold_percent);
  if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
    return res.status(400).json({ error: "alarm_threshold_percent must be a number between 0 and 100" });
  }
  await db.prepare("UPDATE inventory_settings SET alarm_threshold_percent = ?, updated_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') WHERE id = 1").run(pct);
  res.json({ alarm_threshold_percent: pct });
}));

router.get("/", requireAuth, requireRole("admin", "hr"), asyncHandler(async (req, res) => {
  let sql = `${SELECT_BASE} WHERE 1=1`;
  const params = [];
  if (req.query.category) {
    sql += " AND i.category = ?";
    params.push(req.query.category);
  }
  if (req.query.search) {
    sql += " AND (i.name ILIKE ? OR i.sku ILIKE ?)";
    const q = `%${req.query.search}%`;
    params.push(q, q);
  }
  sql += " ORDER BY i.name ASC";
  const items = await db.prepare(sql).all(...params);
  const thresholdPercent = await getAlarmThresholdPercent();
  const withStatus = items.map((i) => ({
    ...i,
    stock_status: computeStatus(i, thresholdPercent),
    total_value: i.quantity_on_hand * i.unit_cost,
  }));
  const filtered = req.query.low_stock === "true" ? withStatus.filter((i) => i.stock_status !== "ok") : withStatus;
  res.json(filtered);
}));

router.get("/summary", requireAuth, requireRole("admin", "hr"), asyncHandler(async (req, res) => {
  const items = await db.prepare("SELECT * FROM inventory_items").all();
  const thresholdPercent = await getAlarmThresholdPercent();
  const withStatus = items.map((i) => ({ ...i, stock_status: computeStatus(i, thresholdPercent) }));
  const totalItems = items.length;
  const totalValue = items.reduce((sum, i) => sum + i.quantity_on_hand * i.unit_cost, 0);
  const notOk = withStatus.filter((i) => i.stock_status !== "ok");
  const critical = withStatus.filter((i) => i.stock_status === "critical");
  res.json({
    totalItems,
    totalValue,
    alarmThresholdPercent: thresholdPercent,
    lowStockCount: notOk.length,
    criticalCount: critical.length,
    lowStockItems: notOk.map((i) => ({
      id: i.id,
      sku: i.sku,
      name: i.name,
      quantity_on_hand: i.quantity_on_hand,
      reorder_level: i.reorder_level,
      unit: i.unit,
      stock_status: i.stock_status,
    })),
  });
}));

// Photos of an item — so far only those that came with a new item through an
// inventory link. Fetched when someone opens them, never with the list.
router.get("/:id/photos", requireAuth, requireRole("admin", "hr"), asyncHandler(async (req, res) => {
  const rows = await db
    .prepare(
      `SELECT p.id, p.image_data, p.bytes, p.source, p.created_at, (e.first_name || ' ' || e.last_name) AS added_by_name
       FROM inventory_item_photos p LEFT JOIN employees e ON e.id = p.added_by
       WHERE p.item_id = ? ORDER BY p.id`
    )
    .all(req.params.id);
  res.json(rows);
}));

router.delete("/:id/photos/:photoId", requireAuth, requireRole("admin", "hr"), asyncHandler(async (req, res) => {
  const r = await db.prepare("DELETE FROM inventory_item_photos WHERE id = ? AND item_id = ?").run(req.params.photoId, req.params.id);
  if (!r.changes) return res.status(404).json({ error: "Photo not found" });
  await logRequestEvent(req, "inventory_photo_delete", { entityType: "inventory_item", entityId: Number(req.params.id), details: { photo: Number(req.params.photoId) } });
  res.json({ ok: true });
}));

router.get("/:id/transactions", requireAuth, requireRole("admin", "hr"), asyncHandler(async (req, res) => {
  const item = await db.prepare("SELECT id FROM inventory_items WHERE id = ?").get(req.params.id);
  if (!item) return res.status(404).json({ error: "Inventory item not found" });
  const rows = await db
    .prepare(
      `SELECT t.*, (e.first_name || ' ' || e.last_name) AS created_by_name,
              p.code AS project_code, p.name AS project_name,
              po.po_number
       FROM inventory_transactions t
       LEFT JOIN employees e ON e.id = t.created_by
       LEFT JOIN projects p ON p.id = t.project_id
       LEFT JOIN purchase_orders po ON po.id = t.purchase_order_id
       WHERE t.item_id = ? ORDER BY t.created_at DESC`
    )
    .all(req.params.id);
  res.json(rows);
}));

router.post("/", requireAuth, requireRole("admin", "hr"), asyncHandler(async (req, res) => {
  const { sku, name, category, unit, reorder_level, unit_cost, unit_price, location_id, notes } = req.body || {};
  if (!sku || !name) return res.status(400).json({ error: "sku and name are required" });

  // Opening stock. Without this the form had nowhere to record what's already
  // on the shelf, so people typed the quantity into the free-text unit field
  // instead ("10pcs", "2900PCS") — which is why unit values ended up holding
  // numbers and every item read as zero on hand.
  const openingQty = req.body?.quantity_on_hand;
  const opening = openingQty === undefined || openingQty === null || openingQty === "" ? 0 : Number(openingQty);
  if (!Number.isFinite(opening) || opening < 0) {
    return res.status(400).json({ error: "quantity_on_hand must be zero or a positive number" });
  }

  try {
    let newId;
    await db.transaction(async () => {
      const info = await db
        .prepare(
          `INSERT INTO inventory_items (sku, name, category, unit, reorder_level, unit_cost, unit_price, location_id, notes, quantity_on_hand)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          sku,
          name,
          category || null,
          unit || "pcs",
          reorder_level || 0,
          unit_cost || 0,
          unit_price || 0,
          location_id || null,
          notes || null,
          opening
        );
      newId = info.lastInsertRowid;
      // Logged as a movement so the item's History explains where the starting
      // number came from, rather than a quantity appearing from nowhere.
      if (opening > 0) {
        await db
          .prepare(
            `INSERT INTO inventory_transactions (item_id, type, quantity, reason, created_by)
             VALUES (?, 'in', ?, 'Opening balance', ?)`
          )
          .run(newId, opening, req.user.employee_id || null);
      }
    })();
    res.status(201).json(await db.prepare(`${SELECT_BASE} WHERE i.id = ?`).get(newId));
  } catch (err) {
    res.status(400).json({ error: "An item with that SKU already exists" });
  }
}));

router.put("/:id", requireAuth, requireRole("admin", "hr"), asyncHandler(async (req, res) => {
  const existing = await db.prepare("SELECT * FROM inventory_items WHERE id = ?").get(req.params.id);
  if (!existing) return res.status(404).json({ error: "Inventory item not found" });
  const { sku, name, category, unit, reorder_level, unit_cost, unit_price, location_id, notes } = req.body || {};
  try {
    await db.prepare(
      `UPDATE inventory_items SET sku = ?, name = ?, category = ?, unit = ?, reorder_level = ?,
       unit_cost = ?, unit_price = ?, location_id = ?, notes = ? WHERE id = ?`
    ).run(
      sku ?? existing.sku,
      name ?? existing.name,
      category !== undefined ? category : existing.category,
      unit ?? existing.unit,
      reorder_level !== undefined ? reorder_level : existing.reorder_level,
      unit_cost !== undefined ? unit_cost : existing.unit_cost,
      unit_price !== undefined ? unit_price : existing.unit_price,
      location_id !== undefined ? location_id || null : existing.location_id,
      notes !== undefined ? notes : existing.notes,
      req.params.id
    );
  } catch (err) {
    return res.status(400).json({ error: "An item with that SKU already exists" });
  }

  // Quantity may be corrected from the edit form, but it is never written
  // straight over the stock level — the difference is recorded as an
  // adjustment so the item's History still explains every change, the same
  // way the Adjust action and the Excel import do.
  const qty = req.body?.quantity_on_hand;
  if (qty !== undefined && qty !== null && qty !== "") {
    const newQuantity = Number(qty);
    if (!Number.isFinite(newQuantity) || newQuantity < 0) {
      return res.status(400).json({ error: "quantity_on_hand must be zero or a positive number" });
    }
    if (newQuantity !== existing.quantity_on_hand) {
      const delta = newQuantity - existing.quantity_on_hand;
      await db.transaction(async () => {
        await db.prepare("UPDATE inventory_items SET quantity_on_hand = ? WHERE id = ?").run(newQuantity, req.params.id);
        await db
          .prepare(
            `INSERT INTO inventory_transactions (item_id, type, quantity, reason, created_by)
             VALUES (?, 'adjustment', ?, 'Corrected on edit form', ?)`
          )
          .run(req.params.id, delta, req.user.employee_id || null);
      })();
      notifyIfEnteredCritical(existing, newQuantity, await getAlarmThresholdPercent());
    }
  }

  res.json(await db.prepare(`${SELECT_BASE} WHERE i.id = ?`).get(req.params.id));
}));

// Emails HR/admin the moment an item's quantity crosses INTO the alarm zone
// (not on every movement while it stays there, and not on the way out).
function notifyIfEnteredCritical(existing, newQuantity, thresholdPercent) {
  const oldStatus = computeStatus(existing, thresholdPercent);
  const newStatus = computeStatus({ ...existing, quantity_on_hand: newQuantity }, thresholdPercent);
  if (newStatus === "critical" && oldStatus !== "critical") {
    notifyLowStockAlarm({ ...existing, quantity_on_hand: newQuantity });
  }
}

// Naming a project on a movement is what books the material as that job's
// cost. Optional on purpose: plenty of stock goes out for general upkeep and
// belongs to no job, and forcing a choice there would only teach people to
// pick the nearest project to get past the dialog.
async function resolveMovementProject(input) {
  if (input === undefined || input === null || input === "") return { project: null };
  const id = Number(input);
  if (!Number.isInteger(id) || id <= 0) return { error: "That is not a project" };
  const project = await db.prepare("SELECT id, code, name, status FROM projects WHERE id = ?").get(id);
  if (!project) return { error: "That project no longer exists" };
  return { project };
}

async function moveStock(req, res, type, sign) {
  const existing = await db.prepare("SELECT * FROM inventory_items WHERE id = ?").get(req.params.id);
  if (!existing) return res.status(404).json({ error: "Inventory item not found" });
  const quantity = Number(req.body?.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return res.status(400).json({ error: "quantity must be a positive number" });
  }
  if (type === "out" && quantity > existing.quantity_on_hand) {
    return res.status(400).json({ error: `Only ${existing.quantity_on_hand} ${existing.unit} in stock` });
  }
  const { reason, reference } = req.body || {};

  const resolved = await resolveMovementProject(req.body?.project_id);
  if (resolved.error) return res.status(400).json({ error: resolved.error });
  const project = resolved.project;

  // Which purchase order this receipt came from, and the half of the
  // double-charge guard that lives here.
  //
  // A PO tagged to a project has already put its cost on that project. If the
  // same goods come into stock and are later issued to that job, the job pays
  // twice. So the two paths are kept apart: a project-tagged PO goes direct to
  // site, and anything bought into stock is bought untagged.
  let purchaseOrderId = null;
  const poInput = req.body?.purchase_order_id;
  if (poInput !== undefined && poInput !== null && poInput !== "") {
    if (type !== "in") return res.status(400).json({ error: "A purchase order belongs on a receipt, not on an issue" });
    const id = Number(poInput);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "That is not a purchase order" });
    const po = await db
      .prepare(
        `SELECT p.id, p.po_number, p.project_id, pr.code AS project_code
         FROM purchase_orders p LEFT JOIN projects pr ON pr.id = p.project_id
         WHERE p.id = ?`
      )
      .get(id);
    if (!po) return res.status(404).json({ error: "That purchase order no longer exists" });
    if (po.project_id) {
      return res.status(400).json({
        error:
          `${po.po_number} is charged to ${po.project_code}, so that project has already paid for these goods. ` +
          `Receiving them into stock and issuing them to the same job would charge it twice. ` +
          `Either receive them without the purchase order reference, or clear the project on ${po.po_number} first.`,
      });
    }
    purchaseOrderId = po.id;
  }

  // Issues are valued at the item's cost now. Returns are valued at what that
  // job was actually charged, which is not the same thing and cannot be.
  //
  // Valuing a return at today's cost looked right and is not: issue ten metres
  // at 250, reprice the item to 900, take four metres back, and the job is
  // credited 3,600 against a 2,500 charge — a negative material cost on a
  // project that consumed material. The credit has to come out of the same
  // pot the charge went into, so it is priced at the average the job was
  // charged, and it cannot exceed what is still booked.
  let unitCost = null;
  let projectValue = null;
  if (project) {
    if (type === "out") {
      unitCost = money(existing.unit_cost);
      projectValue = money(quantity * unitCost);
    } else {
      const issued = await db
        .prepare(
          `SELECT COALESCE(SUM(quantity), 0) AS qty, COALESCE(SUM(project_value), 0) AS value
           FROM inventory_transactions
           WHERE project_id = ? AND item_id = ? AND type = 'out' AND project_value IS NOT NULL`
        )
        .get(project.id, req.params.id);
      const returned = await db
        .prepare(
          `SELECT COALESCE(SUM(quantity), 0) AS qty
           FROM inventory_transactions
           WHERE project_id = ? AND item_id = ? AND type = 'in' AND project_value IS NOT NULL`
        )
        .get(project.id, req.params.id);

      const outstanding = Number(issued.qty) - Number(returned.qty);
      if (Number(issued.qty) <= 0) {
        return res.status(400).json({
          error: `${existing.name} was never issued to ${project.code}, so there is nothing to return to it`,
        });
      }
      if (quantity > outstanding) {
        return res.status(400).json({
          error: `${project.code} still holds ${outstanding} ${existing.unit} of ${existing.name} — more than that cannot come back`,
        });
      }
      unitCost = money(Number(issued.value) / Number(issued.qty));
      projectValue = money(-1 * quantity * unitCost);
    }
  }

  const newQuantity = existing.quantity_on_hand + sign * quantity;
  await db.transaction(async () => {
    await db.prepare("UPDATE inventory_items SET quantity_on_hand = ? WHERE id = ?").run(newQuantity, req.params.id);
    await db.prepare(
      `INSERT INTO inventory_transactions (item_id, type, quantity, reason, reference, created_by,
                                           project_id, unit_cost_at_move, project_value, purchase_order_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      req.params.id,
      type,
      quantity,
      reason || null,
      reference || null,
      req.user.employee_id || null,
      project ? project.id : null,
      unitCost,
      projectValue,
      purchaseOrderId
    );
  })();
  if (type === "out") notifyIfEnteredCritical(existing, newQuantity, await getAlarmThresholdPercent());
  res.json(await db.prepare(`${SELECT_BASE} WHERE i.id = ?`).get(req.params.id));
}

router.post("/:id/stock-in", requireAuth, requireRole("admin", "hr"), asyncHandler(async (req, res) => moveStock(req, res, "in", 1)));
router.post("/:id/stock-out", requireAuth, requireRole("admin", "hr"), asyncHandler(async (req, res) => moveStock(req, res, "out", -1)));

// Adjustment sets the absolute quantity (e.g. after a physical stock count),
// logging the signed delta so the transaction history stays a true audit trail.
router.post("/:id/adjust", requireAuth, requireRole("admin", "hr"), asyncHandler(async (req, res) => {
  const existing = await db.prepare("SELECT * FROM inventory_items WHERE id = ?").get(req.params.id);
  if (!existing) return res.status(404).json({ error: "Inventory item not found" });
  const newQuantity = Number(req.body?.quantity);
  if (!Number.isFinite(newQuantity) || newQuantity < 0) {
    return res.status(400).json({ error: "quantity must be zero or a positive number" });
  }
  const { reason } = req.body || {};
  const delta = newQuantity - existing.quantity_on_hand;
  await db.transaction(async () => {
    await db.prepare("UPDATE inventory_items SET quantity_on_hand = ? WHERE id = ?").run(newQuantity, req.params.id);
    await db.prepare(
      `INSERT INTO inventory_transactions (item_id, type, quantity, reason, reference, created_by)
       VALUES (?, 'adjustment', ?, ?, NULL, ?)`
    ).run(req.params.id, delta, reason || null, req.user.employee_id || null);
  })();
  notifyIfEnteredCritical(existing, newQuantity, await getAlarmThresholdPercent());
  res.json(await db.prepare(`${SELECT_BASE} WHERE i.id = ?`).get(req.params.id));
}));

router.delete("/:id", requireAuth, requireRole("admin", "hr"), asyncHandler(async (req, res) => {
  const existing = await db.prepare("SELECT * FROM inventory_items WHERE id = ?").get(req.params.id);
  if (!existing) return res.status(404).json({ error: "Inventory item not found" });
  await db.prepare("DELETE FROM inventory_items WHERE id = ?").run(req.params.id);
  res.status(204).end();
}));

// Bulk delete for the tick-box selection on the Inventory page. A POST rather
// than a DELETE because it carries a body, which not every client and proxy
// handles reliably on DELETE.
//
// Deleting an item also removes its stock movement history (the transactions
// table cascades on item delete), so this reports exactly what it removed and
// the UI names that consequence before asking to confirm.
router.post("/bulk-delete", requireAuth, requireRole("admin", "hr"), asyncHandler(async (req, res) => {
  const raw = req.body?.ids;
  if (!Array.isArray(raw) || raw.length === 0) {
    return res.status(400).json({ error: "ids must be a non-empty array of item ids" });
  }
  const ids = raw.map(Number);
  if (ids.some((id) => !Number.isInteger(id) || id <= 0)) {
    return res.status(400).json({ error: "ids must all be positive whole numbers" });
  }
  // Guards against a runaway request wiping the catalogue in one call.
  if (ids.length > 500) {
    return res.status(400).json({ error: "Cannot delete more than 500 items at once" });
  }

  const placeholders = ids.map(() => "?").join(",");
  const found = await db
    .prepare(`SELECT id, sku, name FROM inventory_items WHERE id IN (${placeholders})`)
    .all(...ids);
  if (found.length === 0) return res.status(404).json({ error: "None of those items exist" });

  const foundIds = found.map((f) => f.id);
  const txCount = (
    await db
      .prepare(`SELECT COUNT(*) AS c FROM inventory_transactions WHERE item_id IN (${foundIds.map(() => "?").join(",")})`)
      .get(...foundIds)
  ).c;

  await db
    .prepare(`DELETE FROM inventory_items WHERE id IN (${foundIds.map(() => "?").join(",")})`)
    .run(...foundIds);

  await logRequestEvent(req, "bulk_delete_inventory", {
    entityType: "inventory",
    details: {
      deleted_count: found.length,
      movements_removed: txCount,
      skus: found.map((f) => f.sku).join(", ").slice(0, 500),
    },
  });

  res.json({ deleted: found.length, movements_removed: txCount, missing: ids.length - found.length });
}));

// ---------------------------------------------------------------------------
// Excel import, accepting the exact workbook the Inventory export produces, so
// the round trip is export → edit in Excel → import.
//
// Columns are matched by header name rather than position, so reordering or
// inserting columns in Excel doesn't silently write values into the wrong
// field. Status and Stock Value are ignored on the way in — both are derived,
// and honouring them would let a stale spreadsheet overwrite computed truth.
const HEADER_ALIASES = {
  sku: "sku",
  item: "name",
  itemname: "name",
  name: "name",
  category: "category",
  unit: "unit",
  onhand: "quantity_on_hand",
  quantityonhand: "quantity_on_hand",
  qty: "quantity_on_hand",
  quantity: "quantity_on_hand",
  reorderlevel: "reorder_level",
  reorder: "reorder_level",
  unitcost: "unit_cost",
  cost: "unit_cost",
  unitprice: "unit_price",
  price: "unit_price",
  location: "location_name",
  notes: "notes",
};

const normaliseHeader = (h) => String(h || "").toLowerCase().replace(/[^a-z0-9]/g, "");

// ExcelJS hands back rich text objects, formula results and hyperlinks as
// objects rather than plain values, so flatten before using anything.
function cellText(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") {
    if (v.richText) return v.richText.map((t) => t.text).join("");
    if (v.text !== undefined) return String(v.text);
    if (v.result !== undefined) return String(v.result);
    if (v.hyperlink) return String(v.text || v.hyperlink);
    return "";
  }
  return String(v).trim();
}

function cellNumber(v) {
  const s = cellText(v).replace(/[^0-9.\-]/g, "");
  if (s === "" || s === "-") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

router.post("/import", requireAuth, requireRole("admin", "hr"), asyncHandler(async (req, res) => {
  const raw = req.body?.file_data;
  if (typeof raw !== "string" || !raw) {
    return res.status(400).json({ error: "file_data (a base64 .xlsx) is required" });
  }
  const base64 = raw.includes(",") ? raw.slice(raw.indexOf(",") + 1) : raw;
  let workbook;
  try {
    workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Buffer.from(base64, "base64"));
  } catch (err) {
    return res.status(400).json({ error: "That file could not be read as an Excel workbook" });
  }

  // Prefer the sheet the export writes; fall back to the first sheet so a
  // hand-made file still works.
  const sheet = workbook.getWorksheet("Stock On Hand") || workbook.worksheets[0];
  if (!sheet) return res.status(400).json({ error: "The workbook has no sheets" });

  const headerRow = sheet.getRow(1);
  const colToField = {};
  headerRow.eachCell((cell, colNumber) => {
    const field = HEADER_ALIASES[normaliseHeader(cellText(cell.value))];
    if (field) colToField[colNumber] = field;
  });
  const mappedFields = Object.values(colToField);
  if (!mappedFields.includes("sku") || !mappedFields.includes("name")) {
    return res.status(400).json({
      error: "Could not find SKU and Item columns in row 1. Export the inventory first and edit that file.",
    });
  }

  const locations = await db.prepare("SELECT id, name FROM locations").all();
  const locationByName = new Map(locations.map((l) => [l.name.trim().toLowerCase(), l.id]));

  const parsed = [];
  const errors = [];
  for (let r = 2; r <= sheet.rowCount; r++) {
    const row = sheet.getRow(r);
    const rec = {};
    for (const [col, field] of Object.entries(colToField)) rec[field] = row.getCell(Number(col)).value;

    const sku = cellText(rec.sku);
    const name = cellText(rec.name);
    // Skips blank spacer rows and the TOTAL line the export appends.
    if (!sku && !name) continue;
    if (!sku && /^total/i.test(name)) continue;

    if (!sku) { errors.push({ row: r, sku: "", message: "Missing SKU" }); continue; }
    if (!name) { errors.push({ row: r, sku, message: "Missing item name" }); continue; }

    let locationId = null;
    const locName = cellText(rec.location_name);
    if (locName && locName !== "—") {
      locationId = locationByName.get(locName.toLowerCase()) ?? null;
      if (locationId === null) {
        errors.push({ row: r, sku, message: `Unknown location "${locName}"` });
        continue;
      }
    }

    parsed.push({
      row: r,
      sku,
      name,
      category: cellText(rec.category) === "—" ? null : cellText(rec.category) || null,
      unit: cellText(rec.unit) || "pcs",
      quantity_on_hand: cellNumber(rec.quantity_on_hand),
      reorder_level: cellNumber(rec.reorder_level),
      unit_cost: cellNumber(rec.unit_cost),
      unit_price: cellNumber(rec.unit_price),
      notes: cellText(rec.notes) || null,
      location_id: locationId,
    });
  }

  if (parsed.length === 0) {
    return res.status(400).json({ error: "No usable rows found in the sheet", errors });
  }

  const existing = await db.prepare("SELECT id, sku, quantity_on_hand FROM inventory_items").all();
  const bySku = new Map(existing.map((e) => [e.sku.trim().toLowerCase(), e]));

  let created = 0;
  let updated = 0;
  let quantityChanges = 0;

  await db.transaction(async () => {
    for (const p of parsed) {
      const match = bySku.get(p.sku.toLowerCase());
      if (match) {
        await db
          .prepare(
            `UPDATE inventory_items SET name = ?, category = ?, unit = ?, reorder_level = ?,
             unit_cost = ?, unit_price = ?, location_id = ?, notes = ? WHERE id = ?`
          )
          .run(
            p.name,
            p.category,
            p.unit,
            p.reorder_level ?? 0,
            p.unit_cost ?? 0,
            p.unit_price ?? 0,
            p.location_id,
            p.notes,
            match.id
          );
        updated += 1;

        // A quantity change on an existing item goes through the same
        // adjustment trail as the on-screen Adjust action, rather than being
        // written straight over the stock level — otherwise an import would
        // leave an unexplained jump in the item's History.
        if (p.quantity_on_hand !== null && p.quantity_on_hand !== match.quantity_on_hand) {
          const delta = p.quantity_on_hand - match.quantity_on_hand;
          await db.prepare("UPDATE inventory_items SET quantity_on_hand = ? WHERE id = ?").run(p.quantity_on_hand, match.id);
          await db
            .prepare(
              `INSERT INTO inventory_transactions (item_id, type, quantity, reason, created_by)
               VALUES (?, 'adjustment', ?, 'Excel import', ?)`
            )
            .run(match.id, delta, req.user.employee_id || null);
          quantityChanges += 1;
        }
      } else {
        const opening = p.quantity_on_hand ?? 0;
        const info = await db
          .prepare(
            `INSERT INTO inventory_items (sku, name, category, unit, quantity_on_hand, reorder_level, unit_cost, unit_price, location_id, notes)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(p.sku, p.name, p.category, p.unit, opening, p.reorder_level ?? 0, p.unit_cost ?? 0, p.unit_price ?? 0, p.location_id, p.notes);
        if (opening > 0) {
          await db
            .prepare(
              `INSERT INTO inventory_transactions (item_id, type, quantity, reason, created_by)
               VALUES (?, 'in', ?, 'Opening balance (Excel import)', ?)`
            )
            .run(info.lastInsertRowid, opening, req.user.employee_id || null);
        }
        created += 1;
      }
    }
  })();

  await logRequestEvent(req, "import_inventory", {
    entityType: "inventory",
    details: { created, updated, quantity_adjustments: quantityChanges, skipped: errors.length },
  });

  res.json({ created, updated, quantity_adjustments: quantityChanges, skipped: errors.length, errors });
}));

module.exports = router;
// For inventory links (inventoryLinks.routes.js): an approved count changes stock
// through the same low-stock alarm as the Adjust action.
module.exports.helpers = { notifyIfEnteredCritical, getAlarmThresholdPercent };
