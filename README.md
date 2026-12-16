# Amolnama-v2

Vanilla JS + Vite + Firebase (Auth/Firestore) point-of-sale web app / PWA for
telecom retail centers: ERS (flexiload) transactions, store/catalog and
physical inventory, floor/desk drawers, stock transfers, call/package rates,
recycle-SIM tracking, reports/ledger, and admin tools. Balances and stock are
**derived from transactions** rather than stored counters; deletes are soft
with audit fields.

> This app records real shop money. Treat every change as production-critical:
> work on a branch, keep changes backward-compatible with live data, and never
> deploy rules or hosting without explicit owner approval.

## Requirements

- Node.js **22** recommended (Vite 8 needs `^20.19.0 || >=22.12.0`;
  `engines` in `package.json` states `>=20`).
- npm (lockfile is committed; use `npm ci` for exact installs).

## Setup

```bash
npm ci
cp .env.example .env   # optional: fill in VITE_FIREBASE_* values
npm run dev            # http://127.0.0.1:3000
```

Firebase web config falls back to the production project defaults in
`src/config/firebase.js` when env vars are absent, so **a local dev server
talks to production data by default**. Point `.env` at a dev Firebase project
(or the emulators) before testing writes. The web API key is not a secret;
access control lives in Firestore rules + Auth configuration, not in hiding
the key.

The dev/preview servers bind to `127.0.0.1` only. To test from a phone on the
same network, opt in explicitly:

```bash
npm run dev:lan        # binds 0.0.0.0 — anyone on the LAN can reach it
npm run preview:lan
```

## Scripts

| Script | What it does |
| --- | --- |
| `npm run dev` | Vite dev server, localhost only, port 3000 |
| `npm run dev:lan` | Dev server on all interfaces (LAN testing) |
| `npm run build` | `vite build` + `scripts/postbuild.js` (injects asset list + content hash into `dist/sw.js`; fails hard if placeholders are missing) |
| `npm run preview` / `npm start` | Serve the production build locally |
| `npm run preview:lan` | Preview on all interfaces |
| `npm run lint` | ESLint (flat config, `eslint.config.js`) over `src`, `scripts`, `tests`, and root configs |
| `npm run lint:syntax` | Legacy `node --check` syntax pass |
| `npm test` | Node test runner over `tests/*.test.mjs` |

## Architecture

- `index.html` — DOM shell, modals, inline `onclick` handlers.
- `src/main.js` — entry point; bridges module functions/state onto `window`
  for the inline handlers (temporary refactoring bridge; removing it requires
  migrating handlers to `addEventListener`/delegation).
- `src/config/firebase.js` — Firebase app/Auth/Firestore init (persistent
  multi-tab offline cache).
- `src/core/` — `state.js` (AppState), `constants.js`, `app-init.js`
  (listeners, role-based navigation).
- `src/features/` — `auth`, `transactions` (ERS), `catalog`, `inventory`,
  `desk` (floor/drawers), `transfers`, `rates`, `recycle`, `reports`
  (ledger + PDF export), `admin`, `pwa`.
- `src/utils/` — helpers, UI helpers, read cache, ledger filters, session
  guard, stock alerts, impersonation.
- `src/style.css` — Tailwind CSS v4 (`@import "tailwindcss"` via
  `@tailwindcss/postcss`; there is intentionally **no** `tailwind.config.js`)
  plus design tokens/components.
- `public/sw.js` — service worker; `scripts/postbuild.js` injects the hashed
  asset list and a content-derived cache version at build time.
- PDF export uses the bundled `html2pdf.js` npm dependency, dynamically
  imported into a separate `pdf-vendor` chunk (see `vite.config.js`) so it
  only downloads when a PDF is generated. No CDN scripts.
- `tests/` — Node `node:test` suites (regressions, resilience, UX contracts).

## Security model

- **Firestore rules (`firestore.rules`) are the authorization boundary.**
  The client is untrusted: role checks in JS are UX only. Rules must validate
  identity, role, ownership/center scope, and field types/shapes for every
  write; anything not explicitly allowed is denied.
- **Storage (`storage.rules`) is default-deny.** The app does not use
  Firebase Storage; the rules file exists so a bucket can never be open by
  accident.
- **Hosting headers (`firebase.json`)** set a Content-Security-Policy,
  `X-Frame-Options: DENY` / `frame-ancestors 'none'`, HSTS, `nosniff`,
  Referrer-Policy, and Permissions-Policy — **when served from Firebase
  Hosting**. GitHub Pages does not apply `firebase.json` headers, so confirm
  which host serves production before relying on them. The CSP still allows
  `'unsafe-inline'` for scripts/styles because `index.html` uses inline
  handlers; tighten it once handlers move to delegation.
- All user/transaction data interpolated into `innerHTML` must be escaped or
  coerced to numbers — stored XSS into an admin session is the top client
  risk.
- ESLint enforces `no-undef` and bans `eval`/`new Function`; unused vars and
  loose equality are warnings to burn down gradually.

## CI / deployment

- `.github/workflows/deploy.yml` — on push to `main`/`master` (or manual):
  **test** job (`npm ci` → lint → test) gates **build** (`npm ci` → build),
  which gates the GitHub Pages **deploy**. Node 22.
- `.github/workflows/firestore-rules.yml` — **manual only**
  (`workflow_dispatch`, type `DEPLOY`, `production-rules` environment).
  It never runs on push. It deploys `firestore.rules` + `storage.rules`
  with `firebase-tools` after lint+test. It is prepared but must not be run
  until the owner approves a rules rollout and the
  `FIREBASE_SERVICE_ACCOUNT` secret is configured (see comments in the file).

## Rollout / rollback (audit upgrade)

1. Land changes on a branch; run `npm ci && npm run lint && npm test &&
   npm run build` locally and in CI.
2. Ship the **client first** if it is backward-compatible with the currently
   deployed rules; ship **rules** only after the new client is live
   everywhere it needs to be (old cached PWAs may keep running for a while —
   the service worker updates on next visit, but offline devices lag).
3. Deploy rules via the manual workflow (or Firebase console) during a quiet
   period, with the previous rules version open for one-click rollback
   (console → Firestore → Rules → history).
4. Verify on a real device: sign-in, ERS save, desk open/close, report PDF,
   offline queue + reconnect.
5. Rollback: redeploy the previous hosting build / revert the merge commit
   for client issues; restore the previous rules version for rules issues.
   Data written by the new client must remain readable by the old client —
   avoid destructive schema changes in the same release.

## Deferred console / owner steps (not doable from this repo)

- Confirm which host serves production (GitHub Pages vs Firebase Hosting)
  and, if Pages, decide how security headers will be delivered.
- Firebase console: verify deployed Firestore rules match the repo, Auth
  providers/password policy, authorized domains, API-key restrictions,
  App Check, and that Storage is disabled or default-deny.
- Configure the `production-rules` GitHub environment (required reviewers)
  and the `FIREBASE_SERVICE_ACCOUNT` secret before first manual rules deploy.
- Rotate/revoke any credentials that were ever shared outside the console.
