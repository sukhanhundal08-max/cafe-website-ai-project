# The Nook Café

A responsive café reservation site with live, date-aware table availability and a protected operations dashboard. The app is designed for Vercel's native Express runtime and uses Turso/libSQL for persistent production data.

## Highlights

- Date-specific table inventory and guest-capacity checks
- Transaction-safe allocations that prevent double booking
- Three-step reservation flow with server-side validation
- Protected admin dashboard for reservations, cancellations, and table blocks
- Responsive light/dark interface with WCAG AA automated checks
- Vercel-native Express entry point and CDN-served static assets

## Local development

Requires Node.js 20 or newer.

```bash
npm install
npm run dev
```

Open `http://localhost:3000`. Without Turso credentials, development uses a local SQLite file. The local-only admin credentials are `admin` / `nook-local`.

## Production environment

Copy the values in `.env.example` into Vercel's Production and Preview environments:

- `TURSO_DATABASE_URL`
- `TURSO_AUTH_TOKEN`
- `ADMIN_USER`
- `ADMIN_PASS`

Production intentionally has no default admin password. Without Turso credentials, a Vercel deployment uses temporary storage for smoke testing only; reservations will not be durable.

## Verification

```bash
npm run check
npm test
npm audit
```

The integration tests cover date isolation, capacity changes, authentication, table blocking, cancellation, and invalid input.

## Deploy to Vercel

```bash
vercel link
vercel env add TURSO_DATABASE_URL production
vercel env add TURSO_AUTH_TOKEN production
vercel env add ADMIN_USER production
vercel env add ADMIN_PASS production
vercel --prod
```

The project needs no build command or output-directory override. Vercel detects the exported Express app in `index.js` and serves `public/` from its CDN.
