# Pet Crime Mugshots

A silly iOS PWA: upload a pet photo, it gets booked for a random crime. Runs entirely on the Cloudflare free tier: one Worker serves the app and API, and photos live in R2. Locked with Face ID (WebAuthn passkeys) and a PIN fallback.

## Develop

```sh
npm install
printf 'SESSION_SECRET=dev-secret\nRP_ID=localhost\nORIGIN=http://localhost:8787\n' > .dev.vars
npm run dev            # http://localhost:8787, PIN 1234
```

## Deploy

```sh
npx wrangler r2 bucket create pet-mugshots          # once
openssl rand -base64 48 | npx wrangler secret put SESSION_SECRET   # once
npm run deploy
```

`npm run build` embeds `public/` into `src/static.generated.js`, so the Worker serves the PWA shell itself.
Settings (PIN, passkey domain, custom domain) are in `wrangler.toml`.

## Google Sheet as the source of truth

Booking data lives in a Google Sheet (tab `Bookings`); photos stay in R2, linked by the `ID` column.
The Worker talks to the sheet through an Apps Script web app (`apps-script/Code.gs`):

1. In the sheet: Extensions → Apps Script, paste `Code.gs`, set `KEY` to a long random string.
2. Deploy → New deployment → Web app, Execute as **Me**, access **Anyone**. Copy the `/exec` URL.
3. `npx wrangler secret put SHEET_KEY` (same value as `KEY`) and `npx wrangler secret put SHEET_URL`.

Without `SHEET_URL`/`SHEET_KEY` the app uses R2 metadata only. On first connection it copies existing
R2 bookings into the empty sheet once. Reads are cached ~30 s; failed sheet writes are retried on the next
read; if the sheet is unreachable the gallery falls back to the app's own R2 copy. Columns are found by
header name, so the order can change but the header names can't.

## Layout

- `src/index.js`: routes, bookings, R2 gallery
- `src/auth.js`: passkey (Face ID) + PIN login, signed session cookies
- `src/sheets.js`: Google Sheet reads/writes via Apps Script
- `apps-script/Code.gs`: the script that runs inside the sheet
- `public/`: page, app script, service worker, manifest, icons
- `PLANS.md`: features planned but on hold
