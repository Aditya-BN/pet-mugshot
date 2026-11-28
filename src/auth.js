// Auth for a single owner: Face ID (WebAuthn passkey) with a PIN fallback.
// Sessions and in-flight WebAuthn challenges live in HMAC-signed cookies;
// registered passkeys are stored as one JSON object in R2.

import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";

const SESSION_SECONDS = 15 * 60; // sliding: refreshed on every authed request
const CHALLENGE_SECONDS = 5 * 60;
const PASSKEYS_KEY = "auth/passkeys.json";
const OWNER_ID = new TextEncoder().encode("owner");

const enc = new TextEncoder();
const b64u = (bytes) => isoBase64URL.fromBuffer(bytes);

async function hmac(env, data) {
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(env.SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  return b64u(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data))));
}

async function sign(env, payload) {
  const body = b64u(enc.encode(JSON.stringify(payload)));
  return `${body}.${await hmac(env, body)}`;
}

async function unsign(env, token) {
  if (!token || !token.includes(".")) return null;
  const [body, mac] = token.split(".");
  const expected = await hmac(env, body);
  if (expected.length !== mac.length) return null;
  let diff = 0;
  for (let i = 0; i < mac.length; i++) diff |= mac.charCodeAt(i) ^ expected.charCodeAt(i);
  if (diff) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(isoBase64URL.toBuffer(body)));
    return payload.exp > Date.now() / 1000 ? payload : null;
  } catch {
    return null;
  }
}

function cookies(request) {
  const out = {};
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

const cookie = (name, value, maxAge) =>
  `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;

export async function sessionCookie(env) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  return cookie("sid", await sign(env, { t: "s", exp }), SESSION_SECONDS);
}

export async function isAuthed(request, env) {
  const s = await unsign(env, cookies(request).sid);
  return s?.t === "s";
}

async function setChallenge(env, challenge, kind) {
  const exp = Math.floor(Date.now() / 1000) + CHALLENGE_SECONDS;
  return cookie("chal", await sign(env, { t: "c", kind, challenge, exp }), CHALLENGE_SECONDS);
}

async function takeChallenge(request, env, kind) {
  const c = await unsign(env, cookies(request).chal);
  return c?.t === "c" && c.kind === kind ? c.challenge : null;
}

const clearChallenge = cookie("chal", "", 0);

async function loadPasskeys(env) {
  const obj = await env.MUGSHOTS.get(PASSKEYS_KEY);
  return obj ? obj.json() : [];
}

const savePasskeys = (env, list) =>
  env.MUGSHOTS.put(PASSKEYS_KEY, JSON.stringify(list), { httpMetadata: { contentType: "application/json" } });

function json(data, status = 200, setCookies = []) {
  const headers = new Headers({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  for (const c of setCookies) headers.append("set-cookie", c);
  return new Response(JSON.stringify(data), { status, headers });
}

// Pinned in config (not taken from the request) so passkeys are bound to the real domain.
function rp(env) {
  return { rpID: env.RP_ID, origin: env.ORIGIN };
}

async function body(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

// Returns a Response for /api/auth/* routes, or null if the path isn't one.
export async function handleAuth(request, env, pathname) {
  if (request.method !== "POST" && pathname !== "/api/auth/status") return null;
  const { rpID, origin } = rp(env);

  switch (pathname) {
    case "/api/auth/status": {
      const passkeys = await loadPasskeys(env);
      return json({ authed: await isAuthed(request, env), passkeys: passkeys.map((p) => p.id) });
    }

    case "/api/auth/pin": {
      const { pin } = await body(request);
      if (typeof pin !== "string" || pin !== String(env.PIN)) {
        await new Promise((r) => setTimeout(r, 600)); // mild brute-force speed bump
        return json({ error: "Wrong PIN" }, 401);
      }
      return json({ ok: true }, 200, [await sessionCookie(env)]);
    }

    case "/api/auth/logout":
      return json({ ok: true }, 200, [cookie("sid", "", 0)]);

    case "/api/auth/passkeys/remove": {
      // Body: { id } removes one passkey; { all: true } removes every passkey.
      if (!(await isAuthed(request, env))) return json({ error: "Unlock first" }, 401);
      const { id, all } = await body(request);
      const passkeys = all ? [] : (await loadPasskeys(env)).filter((p) => p.id !== id);
      await savePasskeys(env, passkeys);
      return json({ ok: true, passkeys: passkeys.map((p) => p.id) });
    }

    case "/api/auth/register/options": {
      if (!(await isAuthed(request, env))) return json({ error: "Unlock first" }, 401);
      const passkeys = await loadPasskeys(env);
      const options = await generateRegistrationOptions({
        rpName: "Pet Crime Mugshots",
        rpID,
        userID: OWNER_ID,
        userName: "owner",
        userDisplayName: "Mugshots owner",
        attestationType: "none",
        excludeCredentials: passkeys.map((p) => ({ id: p.id, transports: p.transports })),
        authenticatorSelection: {
          authenticatorAttachment: "platform",
          residentKey: "preferred",
          userVerification: "required",
        },
      });
      return json(options, 200, [await setChallenge(env, options.challenge, "reg")]);
    }

    case "/api/auth/register/verify": {
      if (!(await isAuthed(request, env))) return json({ error: "Unlock first" }, 401);
      const expectedChallenge = await takeChallenge(request, env, "reg");
      if (!expectedChallenge) return json({ error: "Challenge expired, try again" }, 400);
      let result;
      try {
        result = await verifyRegistrationResponse({
          response: await body(request),
          expectedChallenge,
          expectedOrigin: origin,
          expectedRPID: rpID,
          requireUserVerification: true,
        });
      } catch (e) {
        return json({ error: e.message }, 400, [clearChallenge]);
      }
      if (!result.verified) return json({ error: "Could not verify" }, 400, [clearChallenge]);
      const { credential } = result.registrationInfo;
      const passkeys = (await loadPasskeys(env)).filter((p) => p.id !== credential.id);
      passkeys.push({
        id: credential.id,
        publicKey: b64u(credential.publicKey),
        counter: credential.counter,
        transports: credential.transports,
        createdAt: new Date().toISOString(),
      });
      await savePasskeys(env, passkeys);
      return json({ ok: true, id: credential.id }, 200, [clearChallenge]);
    }

    case "/api/auth/login/options": {
      const passkeys = await loadPasskeys(env);
      if (!passkeys.length) return json({ error: "No Face ID set up yet" }, 404);
      const options = await generateAuthenticationOptions({
        rpID,
        userVerification: "required",
        allowCredentials: passkeys.map((p) => ({ id: p.id, transports: p.transports })),
      });
      return json(options, 200, [await setChallenge(env, options.challenge, "auth")]);
    }

    case "/api/auth/login/verify": {
      const expectedChallenge = await takeChallenge(request, env, "auth");
      if (!expectedChallenge) return json({ error: "Challenge expired, try again" }, 400);
      const response = await body(request);
      const passkeys = await loadPasskeys(env);
      const pk = passkeys.find((p) => p.id === response.id);
      if (!pk) return json({ error: "Unknown passkey" }, 401, [clearChallenge]);
      let result;
      try {
        result = await verifyAuthenticationResponse({
          response,
          expectedChallenge,
          expectedOrigin: origin,
          expectedRPID: rpID,
          requireUserVerification: true,
          credential: {
            id: pk.id,
            publicKey: isoBase64URL.toBuffer(pk.publicKey),
            counter: pk.counter,
            transports: pk.transports,
          },
        });
      } catch (e) {
        return json({ error: e.message }, 401, [clearChallenge]);
      }
      if (!result.verified) return json({ error: "Face ID not verified" }, 401, [clearChallenge]);
      pk.counter = result.authenticationInfo.newCounter;
      await savePasskeys(env, passkeys);
      return json({ ok: true }, 200, [clearChallenge, await sessionCookie(env)]);
    }
  }
  return null;
}
