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
openssl rand -hex 24 | npx wrangler secret put EXPORT_KEY          # once, for Google Sheets
npm run deploy
```

`npm run build` embeds `public/` into `src/static.generated.js`, so the Worker serves the PWA shell itself.
Settings (PIN, passkey domain, custom domain) are in `wrangler.toml`.

## Google Sheets mirror

`GET /export/bookings.csv?key=EXPORT_KEY` returns every booking as CSV (no photos). A Google Sheet pulls it with
`=IMPORTDATA("https://<domain>/export/bookings.csv?key=...")` and refreshes about hourly. Read-only: R2 stays the source of truth.

## Layout

- `src/index.js`: routes, bookings, R2 gallery
- `src/auth.js`: passkey (Face ID) + PIN login, signed session cookies
- `public/`: page, app script, service worker, manifest, icons
- `PLANS.md`: features planned but on hold
