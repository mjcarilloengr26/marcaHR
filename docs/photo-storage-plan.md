# Plan: move photos out of the database

Status: **plan, nothing built yet**. Written 2026-12-11 from a read of the live database.

> **Update, same day — selfies are handled differently.** The owner chose automatic
> deletion instead: Attendance → *Selfie clean-up* (admin only, off by default,
> keep 1 month to 10 years, owner wants 3 months). Built in
> `backend/src/services/selfieCleanup.js`. With it on at 3 months, selfies stop
> growing the database. They level off at roughly three months' worth, about 30–40 MB
> at today's headcount. So this move now matters mainly for **receipts and leave
> attachments**, which have to be kept, at ~10 MB a month. That is less urgent, and the
> selfie parts below (smaller capture, `attendance/` paths) are optional.
> Freed space is reused by Postgres automatically. Running `VACUUM FULL attendance` once,
> out of hours, gives it back to the disk.

## Why

Every clock-in/clock-out selfie, receipt and leave attachment is stored as text
(a base64 `data:` URL) inside the Postgres database.

| What | Rows | Size in the database |
|---|---|---|
| `attendance.clock_in_photo` | 477 | 68 MB |
| `attendance.clock_out_photo` | 456 | 55 MB |
| `expense_items.receipt_data` | 194 | 41 MB |
| `leave_requests.attachment_data` | 1 | 0.1 MB |
| everything else in the app | — | ~27 MB |
| **database total** | | **191 MB** (after 4 months) |

The database grows about **45 MB a month**, and 86% of the database is photos.
At today's six people clocking in, that is ~0.55 GB a year and ~27 GB over 50 years. It grows faster with
more staff. On Supabase's free plan, the database stops at 500 MB, which this pace reaches around mid-2027.
Database space is also the most expensive kind of space Supabase sells. File storage is far cheaper and is
built for this.

Base64 text also costs a third more than the image itself, so the same photos take less room as files.

## What stays the same

- **Every screen and every API response.** The photo endpoints keep returning the same JSON with the same
  `data:` URL. Only where the bytes come from changes. So the front end needs no change for the move itself,
  and deploying the backend first cannot break the live site (see the deploy-order note in memory).
- **Lists.** They already send only a `has_…_photo` flag, never the bytes.
- **Face recognition.** It compares a new selfie against the employee's *profile* photo
  (`employees.photo`, kept small at 500px), not against past selfies. Profile photos and the two company logos
  are tiny and stay in the database.
- **Duplicate-receipt detection** works on `receipt_hash`, which stays in the database.

## Design

1. **Bucket.** One private Supabase Storage bucket, `hr-files`. No public access: the backend fetches each
   file on behalf of a signed-in user, after the same permission checks the endpoints already make.
   Paths:
   - `attendance/2026/12/<attendance id>-in.jpg` and `…-out.jpg`
   - `receipts/2026/09/<item id>.jpg` (or `.pdf`)
   - `leave/<request id>.<ext>`
   - `asset-returns/<return id>.<ext>`
2. **New columns** beside the old ones: `clock_in_photo_path`, `clock_out_photo_path`, `receipt_path`,
   `attachment_path`, `photo_path`. The old text columns stay until the move is verified, then they are emptied.
3. **Saving.** The backend receives the same `data:` URL as today, decodes it, uploads the binary to the bucket
   and stores only the path. If the upload fails, the request fails, so no record is saved half-done.
4. **Reading.** The four photo endpoints:
   - `GET /attendance/:id/photo`
   - `GET /expenses/:id/items/:itemId/receipt`
   - the leave attachment endpoint
   - `GET /asset-returns/:id/photo`

   If there's a path, each fetches the file from the bucket and returns it in the same JSON shape. If there
   isn't, each falls back to the old column, so records not yet moved keep working throughout.
   `has_…` flags check both columns.
5. **Talking to Storage.** Plain `fetch` calls to Supabase's Storage REST API, with no new package. Needs two
   settings on Render and in `backend/.env`:
   - `SUPABASE_URL`, which is `https://vlotflmgailzcijgdzpt.supabase.co`
   - `SUPABASE_SERVICE_ROLE_KEY`, from Supabase → Project Settings → API. **The owner pastes this one
     themselves.** It is a master key and is never typed, printed or committed by Claude.

   If these settings are blank, the app keeps storing photos the old way. Tests rely on this, and so does
   local work.
6. **Smaller selfies.** A selfie is proof of attendance and only needs a recognisable face, not a 900px
   picture. Capture at 640px, quality 0.65: about 45 KB instead of about 105 KB. Receipts stay at 1400px,
   because they must stay legible for BIR.

## Moving what's already there (backfill)

A script, `scripts/move-photos-to-storage.mjs`:

- **Batches:** works in batches of 20 and can be stopped and restarted. Each run picks up rows that still
  have data and no path.
- **Each file:** upload, download it back, compare the SHA-256 with the original, then set the path and
  empty the old column. If any step fails, the row is left exactly as it was.
- **Dry-run:** `--dry-run` counts and sizes without changing anything.
- **Test first:** it is tried first against a test bucket (`hr-files-test`) and a scratch schema.
- **After it finishes:** `VACUUM FULL attendance, expense_items` hands the freed space back. This locks those
  two tables for a minute or so, so it runs out of hours.

## What it buys

| | Today | After |
|---|---|---|
| Database growth | ~45 MB / month | ~1 MB / month (rows only) |
| Database after 50 years | ~27 GB | ~0.6 GB |
| File storage growth | — | ~20 MB / month (smaller selfies plus receipts) |
| File storage after 50 years | — | ~12 GB |

These figures assume today's headcount. File storage grows with the number of people clocking in.

## Decisions needed from the owner

1. **Supabase plan.** Which plan is project `vlotflmgailzcijgdzpt` on? It decides how urgent this is and
   what the storage limits are.
2. **Selfie size.** Is 640px OK for attendance selfies? (Profile photos and receipts are unchanged.)
3. **Retention.** Decided for selfies: automatic deletion, set under Attendance. Receipts are kept for as long as tax rules require. Confirm the period with the company's accountant.
## Build order

1. Backend code behind the blank-setting switch, plus tests against a scratch schema and a test bucket.
2. Owner adds the two settings to Render.
3. Deploy. New photos go to Storage from then on.
4. Backfill dry-run, then the real backfill, then `VACUUM FULL`.
5. Remove the old-column fallback in a later release.

## Related, not part of this move

Lists load every record at once: Attendance, Expenses, Leave, Payroll, Orders, Deals, Invoices. That's fine at
today's hundreds of rows, but slow after a decade. Fix: open on the last 12 months, with a "Show older" button.
