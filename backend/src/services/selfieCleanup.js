const db = require("../db");

// Deletes clock-in/out selfies once they are older than the period an admin
// set under Attendance → settings. Only the photos go: the attendance record
// — date, times, location, distance, status, note — stays as it was, so
// payroll and every report read the same afterwards.
//
// Why this exists: a selfie pair is ~275 KB stored as text, and selfies were
// 123 of the database's 191 MB four months in. A selfie proves the right
// person clocked in, which is settled long before three months are up.
//
// Off by default, and nothing is deleted while it is off. Deleted photos
// cannot be brought back, so the settings screen shows how many would go
// before the admin confirms.
//
// "Only delete what has been backed up" (on by default): a selfie past its
// keep period is left alone until it has been downloaded in a backup
// (attendance.selfie_backed_up_at, set by GET /api/backups/selfies). The
// settings screen shows how many are waiting for one.

const ACTION = "selfie_cleanup";
const KEEP_MIN = 1;
const KEEP_MAX = 120;

async function settings() {
  const row = await db
    .prepare("SELECT selfie_cleanup_enabled, selfie_keep_months, selfie_require_backup FROM attendance_settings WHERE id = 1")
    .get();
  return {
    enabled: Boolean(row?.selfie_cleanup_enabled),
    keepMonths: Number(row?.selfie_keep_months) || 3,
    // Absent (older row) reads as on: the safe side.
    requireBackup: row?.selfie_require_backup === undefined || row?.selfie_require_backup === null ? true : Boolean(row.selfie_require_backup),
  };
}

function validKeepMonths(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= KEEP_MIN && n <= KEEP_MAX ? n : null;
}

// The first day that is kept, in the app's own timezone: with 3 months on
// 2026-12-11, selfies dated before 2026-09-11 go and that day's stay.
async function cutoffFor(keepMonths) {
  const row = await db
    .prepare(
      `SELECT to_char(((now() AT TIME ZONE COALESCE((SELECT timezone FROM app_settings LIMIT 1), 'Asia/Manila'))::date
                       - make_interval(months => ?::int))::date, 'YYYY-MM-DD') AS cutoff`
    )
    .get(keepMonths);
  return row.cutoff;
}

// What a clean-up with this period would delete right now. Used by the
// settings screen so the admin sees the count before turning it on.
async function previewSelfieCleanup(keepMonths, requireBackup) {
  const cutoff = await cutoffFor(keepMonths);
  const row = await db
    .prepare(
      `SELECT COUNT(*) FILTER (WHERE NOT ?::boolean OR selfie_backed_up_at IS NOT NULL)::int AS records,
              (COUNT(clock_in_photo) FILTER (WHERE NOT ?::boolean OR selfie_backed_up_at IS NOT NULL)
               + COUNT(clock_out_photo) FILTER (WHERE NOT ?::boolean OR selfie_backed_up_at IS NOT NULL))::int AS photos,
              COALESCE(SUM(COALESCE(octet_length(clock_in_photo), 0) + COALESCE(octet_length(clock_out_photo), 0))
                       FILTER (WHERE NOT ?::boolean OR selfie_backed_up_at IS NOT NULL), 0)::bigint AS bytes,
              COUNT(*) FILTER (WHERE selfie_backed_up_at IS NULL)::int AS not_backed_up
         FROM attendance
        WHERE date < ? AND (clock_in_photo IS NOT NULL OR clock_out_photo IS NOT NULL)`
    )
    .get(requireBackup, requireBackup, requireBackup, requireBackup, cutoff);
  return {
    cutoff,
    keepMonths,
    requireBackup,
    records: row.records,
    photos: row.photos,
    bytes: Number(row.bytes),
    // Past the keep period but never backed up. With the safeguard on these
    // are what is waiting; with it off they are part of what goes.
    notBackedUp: row.not_backed_up,
  };
}

// One pass. Returns { skipped: true } while the setting is off.
async function runSelfieCleanup({ trigger = "schedule" } = {}) {
  const { enabled, keepMonths, requireBackup } = await settings();
  if (!enabled) return { skipped: true };
  const before = await previewSelfieCleanup(keepMonths, requireBackup);
  if (before.records === 0) return { ...before, deleted: 0 };

  const rows = await db
    .prepare(
      `UPDATE attendance SET clock_in_photo = NULL, clock_out_photo = NULL
        WHERE date < ? AND (clock_in_photo IS NOT NULL OR clock_out_photo IS NOT NULL)
          AND (NOT ?::boolean OR selfie_backed_up_at IS NOT NULL)
        RETURNING id`
    )
    .all(before.cutoff, requireBackup);

  await db
    .prepare(
      `INSERT INTO audit_logs (user_id, user_email, action, entity_type, entity_id, details, ip_address)
       VALUES (NULL, ?, ?, 'attendance', NULL, ?, NULL)`
    )
    .run(
      "system",
      ACTION,
      JSON.stringify({
        trigger,
        keep_months: keepMonths,
        backed_up_only: requireBackup,
        waiting_for_backup: requireBackup ? before.notBackedUp : 0,
        deleted_before: before.cutoff,
        records: rows.length,
        photos: before.photos,
        bytes: before.bytes,
      })
    );
  return { ...before, deleted: rows.length };
}

// Every six hours, and once at boot. Selfies only cross the line at
// midnight, so a day's worth waiting a few hours costs nothing; an interval
// rather than a timer set for midnight survives the instance sleeping.
function scheduleSelfieCleanup() {
  const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
  const tick = () =>
    runSelfieCleanup()
      .then((r) => {
        if (r && r.deleted) console.log(`Selfie clean-up removed photos from ${r.deleted} attendance records before ${r.cutoff}`);
      })
      .catch((err) => console.error("Selfie clean-up failed:", err.message));
  tick();
  setInterval(tick, CHECK_EVERY_MS).unref();
}

module.exports = {
  ACTION,
  KEEP_MIN,
  KEEP_MAX,
  validKeepMonths,
  previewSelfieCleanup,
  runSelfieCleanup,
  scheduleSelfieCleanup,
  selfieCleanupSettings: settings,
};
