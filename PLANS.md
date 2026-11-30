# Planned (on hold)

## 1. Scheduled push notifications
- Home Screen app on iOS 16.4+ (and Chrome/Edge on Windows).
- "Turn on notifications" button → push subscription saved in R2.
- Cloudflare Cron Trigger (UTC) → Worker sends a VAPID-signed Web Push.
- Default idea: daily "Crime Report" at 9:00 local time. To confirm: wording, frequency, timezone.

## 2. Google Sheets: DONE (2026-11-30), the sheet is now the source of truth
Built with an Apps Script web app the Worker reads and writes (see README). First tried an IMPORTDATA read-only mirror, then replaced it. Original plan kept below for reference.

### Original plan (Apps Script push)
- Sheet columns: Booked at, Case no., Name, Species, Crime, Verdict, Bail.
- Apps Script web app appends rows; checks a shared secret (stored as a Worker secret).
- Worker POSTs each booking; Sheets failure never blocks a booking. One-time import of existing R2 bookings.
- Photos stay in R2; R2 is the source of truth.
