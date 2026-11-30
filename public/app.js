const $ = (s) => document.querySelector(s);
const { startAuthentication, startRegistration, browserSupportsWebAuthn, platformAuthenticatorIsAvailable } =
  window.SimpleWebAuthnBrowser;

const AUTO_LOCK_MS = 60 * 1000; // lock again after the app has been in the background this long
const PIN_LEN = 4;

const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
};

const isStandalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

let faceAvailable = false;   // this device has Face ID / Touch ID / a platform authenticator
let serverPasskeys = [];     // passkey ids the server knows about
let pin = "";
let busy = false;

async function api(path, opts = {}) {
  const r = await fetch(path, { credentials: "same-origin", ...opts });
  let data = {};
  try { data = await r.json(); } catch {}
  if (r.status === 401 && !path.startsWith("/api/auth/")) { lock("Session expired. Unlock again."); throw new Error("Locked"); }
  if (!r.ok) throw Object.assign(new Error(data.error || `HTTP ${r.status}`), { status: r.status });
  return data;
}
const post = (path, body) =>
  api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });

/* ---------------- Lock screen ---------------- */

function setLockMsg(text, isErr) {
  const m = $("#lockMsg");
  m.textContent = text;
  m.classList.toggle("err", !!isErr);
}

function renderDots() {
  [...$("#dots").children].forEach((d, i) => d.classList.toggle("on", i < pin.length));
}

function canUseFaceId() {
  return faceAvailable && serverPasskeys.length > 0;
}

function lock(message) {
  $("#app").hidden = true;
  $("#lock").hidden = false;
  pin = ""; renderDots();
  $("#faceBtn").disabled = !canUseFaceId();
  setLockMsg(message || (canUseFaceId() ? "Use Face ID or enter your PIN" : "Enter your PIN"), !!message);
}

async function unlocked() {
  $("#lock").hidden = true;
  $("#app").hidden = false;
  showBanners();
  cursor = null;
  await loadMugs(false);
}

async function tryFaceId(auto = false) {
  if (busy || !canUseFaceId()) return;
  busy = true;
  setLockMsg("Looking at you…", false);
  try {
    const optionsJSON = await post("/api/auth/login/options");
    const response = await startAuthentication({ optionsJSON });
    await post("/api/auth/login/verify", response);
    store.set("faceFailed", "0");
    busy = false;
    await unlocked();
  } catch (e) {
    busy = false;
    store.set("faceFailed", "1");
    // Cancelled, failed or not allowed without a tap: fall back to the PIN.
    const cancelled = e.name === "NotAllowedError" || e.name === "AbortError";
    if (auto && cancelled) return setLockMsg("Tap the Face ID button or enter your PIN");
    setLockMsg(cancelled ? "Face ID didn't work. Enter your PIN." : `Face ID failed (${e.message}). Enter your PIN.`, true);
  }
}

async function submitPin() {
  busy = true;
  try {
    await post("/api/auth/pin", { pin });
    busy = false;
    await unlocked();
  } catch {
    busy = false;
    pin = ""; renderDots();
    const dots = $("#dots");
    dots.classList.remove("shake"); void dots.offsetWidth; dots.classList.add("shake");
    navigator.vibrate?.(200);
    setLockMsg("Wrong PIN. Try again.", true);
  }
}

$("#pad").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b || busy) return;
  if (b.id === "faceBtn") return tryFaceId();
  if (b.id === "delBtn") { pin = pin.slice(0, -1); return renderDots(); }
  if (b.dataset.k && pin.length < PIN_LEN) {
    pin += b.dataset.k; renderDots();
    if (pin.length === PIN_LEN) setTimeout(submitPin, 120);
  }
});

document.addEventListener("keydown", (e) => {
  if ($("#lock").hidden || busy) return;
  if (/^[0-9]$/.test(e.key) && pin.length < PIN_LEN) {
    pin += e.key; renderDots();
    if (pin.length === PIN_LEN) setTimeout(submitPin, 120);
  } else if (e.key === "Backspace") { pin = pin.slice(0, -1); renderDots(); }
});

$("#lockBtn").addEventListener("click", async () => {
  await post("/api/auth/logout").catch(() => {});
  lock();
});

// Auto-lock when the app comes back after sitting in the background.
let hiddenAt = 0;
document.addEventListener("visibilitychange", async () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  if ($("#app").hidden || !hiddenAt || Date.now() - hiddenAt < AUTO_LOCK_MS) return;
  await post("/api/auth/logout").catch(() => {});
  lock();
  tryFaceId(true);
});

/* ---------------- Face ID enrolment + install hint ---------------- */

function thisDeviceEnrolled() {
  const id = store.get("passkeyId");
  return !!id && serverPasskeys.includes(id);
}

function showBanners() {
  const failed = store.get("faceFailed") === "1";
  $("#enrollText").textContent = failed && serverPasskeys.length
    ? "Face ID didn't work. Set it up again?"
    : "Unlock with Face ID next time?";
  $("#enroll").hidden = !(faceAvailable && (failed || (!thisDeviceEnrolled() && store.get("enrollDismissed") !== "1")));
  $("#install").hidden = !(isIOS && !isStandalone && store.get("installDismissed") !== "1");
}

$("#enrollBtn").addEventListener("click", async () => {
  const btn = $("#enrollBtn");
  btn.disabled = true;
  try {
    // Replace this device's old passkey (e.g. one deleted from the password manager).
    const old = store.get("passkeyId");
    if (old && store.get("faceFailed") === "1") {
      serverPasskeys = (await post("/api/auth/passkeys/remove", { id: old })).passkeys;
    }
    const optionsJSON = await post("/api/auth/register/options");
    const response = await startRegistration({ optionsJSON });
    const { id } = await post("/api/auth/register/verify", response);
    store.set("passkeyId", id);
    store.set("faceFailed", "0");
    serverPasskeys = [...new Set([...serverPasskeys, id])];
    $("#enroll").hidden = true;
    $("#msg").textContent = "Face ID is on. Next time, just look at your phone.";
  } catch (e) {
    $("#msg").textContent = e.name === "InvalidStateError"
      ? "Face ID is already set up on this device."
      : `Couldn't turn on Face ID: ${e.message}`;
    if (e.name === "InvalidStateError") $("#enroll").hidden = true;
  } finally {
    btn.disabled = false;
  }
});
$("#enrollLater").addEventListener("click", () => {
  store.set("enrollDismissed", "1"); store.set("faceFailed", "0"); $("#enroll").hidden = true;
});

$("#resetFace").addEventListener("click", async () => {
  if (!confirm("Remove Face ID / passkeys from every device? You'll unlock with the PIN until you set it up again.")) return;
  try {
    serverPasskeys = (await post("/api/auth/passkeys/remove", { all: true })).passkeys;
    store.set("passkeyId", ""); store.set("enrollDismissed", "0"); store.set("faceFailed", "0");
    showBanners();
    $("#msg").textContent = "Face ID reset. Also delete the old passkey from your password manager if it's still there.";
  } catch (e) {
    if (e.message !== "Locked") $("#msg").textContent = e.message;
  }
});
$("#installLater").addEventListener("click", () => { store.set("installDismissed", "1"); $("#install").hidden = true; });

/* ---------------- Mugshots ---------------- */

const grid = $("#grid"), more = $("#more");
let cursor = null;

function esc(s) { const d = document.createElement("div"); d.textContent = s ?? ""; return d.innerHTML; }

// Sheet dates look like "2026-11-28 17:27:42" (UTC); Safari needs the ISO form.
function fmtDate(s) {
  if (!s) return "";
  const d = new Date(/^\d{4}-\d\d-\d\d \d/.test(s) ? s.replace(" ", "T") + "Z" : s);
  return isNaN(d) ? s : d.toLocaleDateString();
}

function card(m, fresh) {
  const el = document.createElement("article");
  el.className = "mug" + (fresh ? " fresh" : "");
  const date = fmtDate(m.bookedAt);
  const photo = m.id
    ? `<img src="/img/${esc(m.id)}" alt="Mugshot of ${esc(m.name)}" loading="lazy" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'nophoto',textContent:'🐾 no photo'}))">`
    : '<div class="nophoto">🐾 no photo</div>';
  el.innerHTML = `
    <div class="photo">
      ${photo}
      <div class="placard"><b>${esc(m.name)}</b>${esc(m.caseNo)} · ${esc(m.species)}</div>
    </div>
    <div class="sheet">
      <p class="crime">${esc(m.crime)}</p>
      <div class="meta"><span>Bail: ${esc(m.bail)} treats</span><span>${esc(date)}</span></div>
      <span class="verdict">${esc(m.verdict)}</span>
    </div>`;
  return el;
}

async function loadMugs(append) {
  const data = await api("/api/mugs" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""));
  if (!append) grid.innerHTML = "";
  if (!append && data.source === "r2-fallback") {
    grid.insertAdjacentHTML("beforeend", '<p class="empty" style="grid-column:1/-1">⚠️ Google Sheet unreachable, showing the app\'s own copy.</p>');
  }
  if (!data.mugs.length && !append) grid.innerHTML = '<p class="empty">No suspects yet. The streets are suspiciously quiet.</p>';
  data.mugs.forEach((m) => grid.appendChild(card(m)));
  cursor = data.cursor;
  more.style.display = cursor ? "block" : "none";
}
more.addEventListener("click", () => loadMugs(true).catch(() => {}));

$("#drop input").addEventListener("change", (e) => {
  const f = e.target.files[0];
  $("#dropText").textContent = f ? "🐾 " + f.name : "📸 Tap to pick or take a photo";
  $("#drop").classList.toggle("has", !!f);
});

$("#f").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("#go"), msg = $("#msg");
  btn.disabled = true; btn.textContent = "Reading them their rights…"; msg.textContent = "";
  try {
    const data = await api("/api/book", { method: "POST", body: new FormData(e.target) });
    grid.querySelector(".empty")?.remove();
    grid.prepend(card(data, true));
    e.target.reset(); $("#drop").classList.remove("has");
    $("#dropText").textContent = "📸 Tap to pick or take a photo";
    msg.textContent = `${data.name} has been booked for: ${data.crime.toLowerCase()}.`;
  } catch (err) {
    if (err.message !== "Locked") msg.textContent = err.message;
  } finally {
    btn.disabled = false; btn.textContent = "🚔 Book 'em";
  }
});

/* ---------------- Boot ---------------- */

(async function boot() {
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
  faceAvailable = browserSupportsWebAuthn() && (await platformAuthenticatorIsAvailable().catch(() => false));
  let status = { authed: false, passkeys: [] };
  try { status = await api("/api/auth/status"); } catch {
    lock("Offline. Connect to unlock."); return;
  }
  serverPasskeys = status.passkeys;
  if (status.authed) return unlocked();
  lock();
  // iOS may refuse Face ID without a tap; if so we just fall back to the PIN pad.
  tryFaceId(true);
})();
