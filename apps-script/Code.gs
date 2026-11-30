/**
 * Pet Crime Mugshots: Google Sheet API (the sheet is the source of truth).
 *
 * Setup: in the sheet, Extensions -> Apps Script, paste this file, set KEY,
 * then Deploy -> New deployment -> Web app, Execute as: Me, Who has access: Anyone.
 * Give the /exec URL to the Worker (SHEET_URL) and KEY as the SHEET_KEY secret.
 *
 * GET  ?key=KEY&action=list                     -> { rows: [{ header: value, ... }] }
 * POST {"key":KEY,"action":"append","rows":[...]} -> { appended: n }  (skips IDs already present)
 */
const KEY = 'PASTE_SHEET_KEY_HERE';
const SHEET_NAME = 'Bookings';

function doGet(e) {
  return handle_(e.parameter || {}, {});
}

function doPost(e) {
  let body = {};
  try { body = JSON.parse(e.postData.contents); } catch (err) {}
  return handle_(e.parameter || {}, body);
}

function handle_(params, body) {
  const key = body.key || params.key;
  if (!key || key !== KEY) return out_({ error: 'unauthorized' });
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
  if (!sheet) return out_({ error: 'no sheet named ' + SHEET_NAME });
  const action = body.action || params.action || 'list';

  if (action === 'list') return out_({ rows: readRows_(sheet) });

  if (action === 'append') {
    const lock = LockService.getScriptLock();
    lock.waitLock(15000);
    try {
      const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getDisplayValues()[0];
      const existing = new Set(readRows_(sheet).map(function (r) { return r.ID; }));
      const rows = (body.rows || []).filter(function (r) { return r.ID && !existing.has(r.ID); });
      if (rows.length) {
        const range = sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, headers.length);
        range.setNumberFormat('@'); // keep everything as plain text (no date/number reformatting)
        range.setValues(rows.map(function (r) {
          return headers.map(function (h) { return r[h] == null ? '' : String(r[h]); });
        }));
      }
      return out_({ appended: rows.length });
    } finally {
      lock.releaseLock();
    }
  }

  return out_({ error: 'unknown action' });
}

function readRows_(sheet) {
  const values = sheet.getDataRange().getDisplayValues();
  if (values.length < 2) return [];
  const headers = values[0];
  return values.slice(1)
    .filter(function (row) { return row.some(function (v) { return v !== ''; }); })
    .map(function (row) {
      const obj = {};
      headers.forEach(function (h, i) { if (h) obj[h] = row[i]; });
      return obj;
    });
}

function out_(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}
