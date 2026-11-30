// Pet Crime Mugshots: a Cloudflare Worker + R2 app.
// Upload a pet photo, get booked for a random crime. Photos and their rap
// sheets live in R2 (the rap sheet is stored as the object's custom metadata).

import { handleAuth, isAuthed, sessionCookie } from "./auth.js";
import { serveStatic } from "./static.js";

const MAX_BYTES = 5 * 1024 * 1024; // 5 MB
const ALLOWED = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

const CRIMES = [
  "Grand theft sandwich",
  "Aggravated zoomies after 2 a.m.",
  "Knocking a glass off the table while maintaining eye contact",
  "Impersonating a loaf of bread",
  "Unlicensed sock trafficking",
  "Loitering in a sunbeam with intent to nap",
  "Felony couch occupation",
  "Conspiracy to wake the household at 5 a.m.",
  "Destruction of a perfectly good cardboard box",
  "Illegal possession of the TV remote",
  "Barking at absolutely nothing, first degree",
  "Tax evasion (refuses to pay treats back)",
  "Interfering with a Zoom call",
  "Reckless shedding on black trousers",
  "Unauthorized keyboard walk resulting in an email to the boss",
  "Smuggling a lizard into the bedroom",
  "Pretending not to have been fed",
  "Disturbing the peace with a squeaky toy",
  "Breaking and entering (the bin)",
  "Being suspiciously cute in a public place",
];

const VERDICTS = ["GUILTY", "VERY GUILTY", "GUILTY (no remorse)", "GUILTY, would do it again", "PLEADED THE FIFTH (meowed)"];

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

// Keys sort newest-first: R2 lists lexicographically, so invert the timestamp.
function newKey() {
  const inverted = (9_999_999_999_999 - Date.now()).toString().padStart(13, "0");
  const rand = crypto.randomUUID().slice(0, 8);
  return `mugs/${inverted}-${rand}`;
}

function clean(s, max) {
  return String(s ?? "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, max);
}

async function book(request, env) {
  const len = Number(request.headers.get("content-length") || 0);
  if (len > MAX_BYTES + 64 * 1024) return json({ error: "That suspect is too large (5 MB max)." }, 413);

  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ error: "Expected a form upload." }, 400);
  }
  const photo = form.get("photo");
  const name = clean(form.get("name"), 40) || "John Doe-ggo";
  const species = clean(form.get("species"), 20) || "Unknown creature";

  if (!(photo instanceof File)) return json({ error: "No photo, no booking." }, 400);
  if (!ALLOWED.has(photo.type)) return json({ error: "Only JPEG, PNG, GIF or WebP mugshots accepted." }, 415);
  if (photo.size > MAX_BYTES) return json({ error: "That suspect is too large (5 MB max)." }, 413);

  const key = newKey();
  const rap = {
    name,
    species,
    crime: pick(CRIMES),
    verdict: pick(VERDICTS),
    bail: String(Math.floor(Math.random() * 99 + 1) * 10), // in treats
    caseNo: `PCM-${Math.floor(Math.random() * 900000 + 100000)}`,
    bookedAt: new Date().toISOString(),
  };

  await env.MUGSHOTS.put(key, photo.stream(), {
    httpMetadata: { contentType: photo.type, cacheControl: "public, max-age=31536000, immutable" },
    customMetadata: rap,
  });

  return json({ id: key.slice(5), ...rap }, 201);
}

async function list(url, env) {
  const cursor = url.searchParams.get("cursor") || undefined;
  const res = await env.MUGSHOTS.list({ prefix: "mugs/", limit: 24, cursor, include: ["customMetadata"] });
  return json({
    mugs: res.objects.map((o) => ({ id: o.key.slice(5), ...o.customMetadata })),
    cursor: res.truncated ? res.cursor : null,
  });
}

// Read-only CSV of all bookings for Google Sheets =IMPORTDATA(). Google's servers
// fetch it without our login cookie, so it is guarded by a long random key instead.
async function exportCsv(url, env) {
  const key = url.searchParams.get("key") || "";
  const expected = env.EXPORT_KEY || "";
  let diff = key.length !== expected.length || !expected ? 1 : 0;
  for (let i = 0; i < Math.min(key.length, expected.length); i++) diff |= key.charCodeAt(i) ^ expected.charCodeAt(i);
  if (diff) return new Response("Not found", { status: 404 });

  const cell = (v) => {
    let s = String(v ?? "");
    if (/^[=+\-@]/.test(s)) s = " " + s; // never let a name become a spreadsheet formula
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const rows = [["Booked at (UTC)", "Case no.", "Name", "Species", "Crime", "Verdict", "Bail (treats)"]];
  let cursor;
  do {
    const res = await env.MUGSHOTS.list({ prefix: "mugs/", limit: 1000, cursor, include: ["customMetadata"] });
    for (const o of res.objects) {
      const m = o.customMetadata || {};
      const at = m.bookedAt ? m.bookedAt.replace("T", " ").slice(0, 19) : "";
      rows.push([at, m.caseNo, m.name, m.species, m.crime, m.verdict, m.bail]);
    }
    cursor = res.truncated ? res.cursor : undefined;
  } while (cursor);

  return new Response(rows.map((r) => r.map(cell).join(",")).join("\n") + "\n", {
    headers: { "content-type": "text/csv; charset=utf-8", "cache-control": "no-store" },
  });
}

async function image(id, request, env) {
  if (!/^[0-9]{13}-[0-9a-f]{8}$/.test(id)) return new Response("Not found", { status: 404 });
  const obj = await env.MUGSHOTS.get(`mugs/${id}`, { onlyIf: request.headers });
  if (!obj) return new Response("Suspect escaped", { status: 404 });
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("etag", obj.httpEtag);
  headers.set("x-content-type-options", "nosniff");
  if (!("body" in obj)) return new Response(null, { status: 304, headers });
  return new Response(obj.body, { headers });
}

async function route(request, env, url) {
  const { pathname } = url;
  if (pathname === "/api/book" && request.method === "POST") return book(request, env);
  if (pathname === "/api/mugs" && request.method === "GET") return list(url, env);
  if (pathname.startsWith("/img/") && request.method === "GET") return image(pathname.slice(5), request, env);
  return null;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET") {
      const file = serveStatic(url.pathname);
      if (file) return file;
    }

    if (url.pathname === "/export/bookings.csv" && request.method === "GET") return exportCsv(url, env);

    if (url.pathname.startsWith("/api/auth/")) {
      return (await handleAuth(request, env, url.pathname)) || json({ error: "Not found" }, 404);
    }

    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/img/")) {
      if (!(await isAuthed(request, env))) return json({ error: "Locked" }, 401);
      const res = await route(request, env, url);
      if (!res) return json({ error: "Not found" }, 404);
      const out = new Response(res.body, res); // copy so headers are mutable
      out.headers.append("set-cookie", await sessionCookie(env)); // slide the session
      if (url.pathname.startsWith("/api/")) out.headers.set("cache-control", "no-store");
      else out.headers.set("cache-control", "private, max-age=31536000, immutable");
      return out;
    }

    return new Response("404: this paw print leads nowhere", { status: 404 });
  },
};
