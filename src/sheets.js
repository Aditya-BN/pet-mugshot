// Google Sheet as the source of truth for booking data, through an Apps Script
// web app (apps-script/Code.gs). Photos stay in R2, linked by the ID column.
// Until SHEET_URL and SHEET_KEY are set, the app keeps using R2 metadata.

const CACHE_MS = 30_000;
const SEEDED_KEY = "sheet/seeded";
const PENDING_PREFIX = "sheet/pending/";

export const COLUMNS = {
  id: "ID",
  bookedAt: "Booked at (UTC)",
  caseNo: "Case no.",
  name: "Name",
  species: "Species",
  crime: "Crime",
  verdict: "Verdict",
  bail: "Bail (treats)",
};

let cache = null; // { at, mugs } per Worker isolate

export const sheetEnabled = (env) => Boolean(env.SHEET_URL && env.SHEET_KEY);

async function call(env, payload) {
  const res = await fetch(env.SHEET_URL, {
    method: "POST",
    // text/plain keeps Apps Script happy; it reads the raw body either way.
    headers: { "content-type": "text/plain;charset=utf-8" },
    body: JSON.stringify({ key: env.SHEET_KEY, ...payload }),
    redirect: "follow", // Apps Script answers via a 302 to googleusercontent.com
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Sheet returned non-JSON (HTTP ${res.status})`);
  }
  if (data.error) throw new Error(`Sheet: ${data.error}`);
  return data;
}

// A cell starting with = + - @ would become a formula in Sheets; prefix a quote.
const safe = (v) => {
  const s = String(v ?? "");
  return /^[=+\-@]/.test(s) ? `'${s}` : s;
};

export function toRow(mug) {
  const row = {};
  for (const [field, header] of Object.entries(COLUMNS)) row[header] = safe(mug[field]);
  return row;
}

function toMug(row, index) {
  const mug = { row: index + 2 };
  for (const [field, header] of Object.entries(COLUMNS)) mug[field] = row[header] ?? "";
  return mug;
}

// IDs are inverted timestamps, so sorting them ascending puts newest first.
// Rows typed in by hand (no ID) go last, in sheet order.
function sortNewestFirst(mugs) {
  return mugs.sort((a, b) => {
    if (a.id && b.id) return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    if (a.id) return -1;
    if (b.id) return 1;
    return a.row - b.row;
  });
}

async function r2Bookings(env) {
  const mugs = [];
  let cursor;
  do {
    const res = await env.MUGSHOTS.list({ prefix: "mugs/", limit: 1000, cursor, include: ["customMetadata"] });
    for (const o of res.objects) mugs.push({ id: o.key.slice(5), ...o.customMetadata });
    cursor = res.truncated ? res.cursor : undefined;
  } while (cursor);
  return mugs;
}

// First time the sheet is connected: copy existing R2 bookings in, once.
async function seedOnce(env) {
  if (await env.MUGSHOTS.head(SEEDED_KEY)) return false;
  const mugs = await r2Bookings(env);
  for (let i = 0; i < mugs.length; i += 200) {
    await call(env, { action: "append", rows: mugs.slice(i, i + 200).map(toRow) });
  }
  await env.MUGSHOTS.put(SEEDED_KEY, new Date().toISOString());
  return mugs.length > 0;
}

// Bookings whose sheet write failed are retried here.
async function flushPending(env) {
  const res = await env.MUGSHOTS.list({ prefix: PENDING_PREFIX, limit: 100 });
  if (!res.objects.length) return false;
  const rows = [];
  for (const o of res.objects) {
    const obj = await env.MUGSHOTS.head(`mugs/${o.key.slice(PENDING_PREFIX.length)}`);
    if (obj) rows.push(toRow({ id: obj.key.slice(5), ...obj.customMetadata }));
  }
  if (rows.length) await call(env, { action: "append", rows });
  await env.MUGSHOTS.delete(res.objects.map((o) => o.key));
  return true;
}

export async function sheetMugs(env, { fresh = false } = {}) {
  if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return cache.mugs;
  const changed = (await seedOnce(env)) | (await flushPending(env).catch(() => false));
  const { rows } = await call(env, { action: "list" });
  const mugs = sortNewestFirst(rows.map(toMug));
  cache = { at: Date.now(), mugs };
  return changed ? sheetMugs(env, { fresh: true }) : mugs;
}

export async function appendBooking(env, mug) {
  try {
    await call(env, { action: "append", rows: [toRow(mug)] });
    cache = null;
  } catch (e) {
    console.log("sheet append failed, will retry:", e.message);
    await env.MUGSHOTS.put(PENDING_PREFIX + mug.id, "");
  }
}
