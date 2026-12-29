# Omni.sitee Loyalty Card

A digital loyalty programme for restaurants and small businesses: customers collect stamps on their phone, unlock rewards, invite friends, and request stamps at the counter — while owners and staff manage approvals, customers, rewards, staff and audit logs from a separate admin dashboard.

The site is a static frontend (`index.html`, `app.js`, `admin/`) backed by Vercel Functions in `api/` and a **Neon PostgreSQL** database.

---

## Table of contents

- [Features](#features)
- [Tech stack](#tech-stack)
- [How it works](#how-it-works)
- [Routes](#routes)
- [Project structure](#project-structure)
- [Database setup](#database-setup)
- [Local development](#local-development)
- [Environment variables](#environment-variables)
- [Admin accounts & sign-in](#admin-accounts--sign-in)
- [API reference](#api-reference)
- [Available scripts](#available-scripts)
- [Deployment on Vercel](#deployment-on-vercel)
- [Using the app](#using-the-app)
- [Security notes](#security-notes)
- [Troubleshooting](#troubleshooting)
- [Customisation](#customisation)
- [License](#license)

---

## Features

### Customer loyalty card

- **Onboarding** — join a business loyalty programme with name, mobile number and consent.
- **Permanent card** — the card stays linked to the device in `localStorage`; there is no customer logout.
- **Identity gate** — before opening a card that already has stamps, the customer confirms their name and mobile number once per card.
- **Collect stamps** — "Request a stamp" notifies staff at the counter; staff approve or decline it in the admin dashboard.
- **Rewards** — progress bar and stamp grid; a reward unlocks when the stamp target is reached and is redeemed by staff.
- **Referral links** — each customer gets a shareable invite link; the referrer is credited after the referred customer's first approved stamp.
- **Recent activity** — shows recent stamp awards and reversals.
- **Delightful UI** — responsive layout, brand colour theming, 3D card tilt, confetti and reduced-motion support.
- **Accessibility** — semantic landmarks, screen-reader labels, live regions and focus management.

### Owner & staff admin dashboard

- **Secure sign-in** — credentials are validated server-side against environment variables and exchanged for an HttpOnly session cookie backed by the `admin_sessions` table.
- **Overview** — live counts for customers, stamps awarded today, available rewards and pending requests.
- **Live card preview** — previews the customer card using the business name, logo, accent colour, stamp target and reward.
- **Counter QR code** — generates a QR code that opens the customer card page for the business.
- **Pending requests** — approve or decline stamp requests; pending count badges update automatically.
- **Customers** — directory of enrolled customers with card status and a quick "+ Stamp" action.
- **Stamp history** — append-only ledger view; owners can reverse an awarded stamp with a required reason. Reversing a stamp that unlocked an unredeemed reward withdraws that reward.
- **Rewards** — view available and redeemed rewards; redeem an available reward to start the customer's next cycle.
- **Staff** — owner-only list of staff accounts linked to the business.
- **Audit logs** — owner-only view of sensitive actions recorded for accountability.
- **Role-based UI** — owner-only sections are hidden from staff accounts.

---

## Tech stack

| Layer | Technology |
|---|---|
| Customer frontend | Vanilla JavaScript (ES modules), HTML, CSS |
| Admin frontend | Vanilla JavaScript (ES modules), HTML, CSS |
| Backend API | [Vercel Functions](https://vercel.com/docs/functions) in `api/` |
| Database | [Neon](https://neon.tech) serverless PostgreSQL via `@neondatabase/serverless` |
| Scripts | Node.js scripts (`scripts/`) |
| Browser library | `qrcode` 1.5.1, vendored at `vendor/qrcode.min.js` |
| Hosting | [Vercel](https://vercel.com) |

No bundler or frontend framework is required — the site is plain HTML, CSS and ES modules.

---

## How it works

```text
Customer phone                         Owner / staff browser
      │                                         │
      ▼                                         ▼
index.html + app.js                    admin/index.html + admin.js
      │                                         │
      │ fetch /api/customer?...                 │ fetch /api/admin?... (same-origin cookie)
      ▼                                         ▼
api/customer.js                         api/admin.js
      │  • validation / hashing                │  • env account check + rate limit
      │  • parameterised SQL / transactions     │  • HttpOnly session cookie + DB sessions
      ▼                                         ▼
         Neon PostgreSQL (businesses, customers, loyalty_cards, stamp_ledger,
         stamp_requests, rewards, referrals, staff_users, audit_logs, admin_sessions)
```

Key points:

- **No database credentials in the browser.** The frontend only calls `/api/customer` and `/api/admin`. The Neon connection string, admin passwords and session cookies are never exposed to JavaScript.
- **Server-side authorisation.** Every admin query is scoped to the business from the signed-in session, never a client-supplied business id. Owner-only actions (`reverse`, `audit`, `staff`) are enforced on the server.
- **Transactional stamp flow.** Approvals, reversals, redemptions and registrations run in database transactions with row locks, so concurrent requests cannot double-award stamps, double-redeem rewards or create duplicate customers.

---

## Routes

| Route | Description |
|---|---|
| `/` | Customer onboarding / loyalty card |
| `/?b=<slug>` | Customer card for a specific business slug (default: `default`) |
| `/?b=<slug>&ref=<code>` | Referral sign-up link |
| `/admin/` | Owner & staff admin dashboard |
| `/terms.html` | Loyalty programme terms |
| `/admin` | Redirects to `/admin/` |
| `/terms` | Redirects to `/terms.html` |
| `/api/customer` | Customer API (see [API reference](#api-reference)) |
| `/api/admin` | Admin API (see [API reference](#api-reference)) |

The production static output contains only `index.html`, `style.css`, `app.js`, `terms.html`, `admin/` and `vendor/qrcode.min.js`. Source code, SQL, scripts, docs and env files are never deployed as static files. Locally, `npm run dev` enforces the same public-file allowlist.

---

## Project structure

```text
.
├── admin/
│   ├── admin.css          # Admin dashboard styles
│   ├── admin.js           # Admin auth, navigation, data loading, actions, QR
│   └── index.html         # Admin dashboard markup
├── api/
│   ├── _lib/
│   │   ├── accounts.js    # Reads OWNER_* / STAFF_N_* env accounts
│   │   ├── customer.js    # Customer registration/login/card/request logic
│   │   ├── db.js          # Neon Pool + tagged-template query/transaction helper
│   │   ├── http.js        # JSON responses, body parsing, error wrapper
│   │   └── session.js     # Admin session creation, cookie parsing, lookup/deletion
│   ├── admin.js           # /api/admin?action=...
│   └── customer.js        # /api/customer?action=...
├── schema/
│   └── neon.sql           # Full Neon schema, indexes + seeded default business
├── scripts/
│   ├── build-env.mjs      # Build: copies only public site files into dist/
│   ├── dev-server.mjs     # Local static + /api functions server
│   ├── env.mjs            # Shared .env parser helpers
│   └── vendor-deps.mjs    # Refreshes vendor/qrcode.min.js from jsDelivr
├── vendor/
│   └── qrcode.min.js      # Vendored QR code generator (admin counter QR)
├── .env.example           # Documented environment template (no real secrets)
├── .gitignore
├── app.js                 # Customer app logic
├── index.html             # Customer app markup
├── package.json
├── README.md
├── style.css              # Customer app styles
├── terms.html             # Loyalty programme terms template
└── vercel.json            # Vercel build command, output directory + route redirects
```

---

## Database setup

You need a PostgreSQL database — [Neon](https://neon.tech) is the intended provider (the serverless driver connects over WebSockets/HTTPS). Any PostgreSQL 13+ database with a WebSocket proxy can work, but Neon is recommended.

1. Create a Neon project and copy its connection string (include `sslmode=require`).
2. Apply the schema once — via the Neon SQL Editor (paste `schema/neon.sql`) or with `psql`:

   ```bash
   psql "$NEON_DATABASE_URL" -f schema/neon.sql
   ```

3. The script is safe to re-run: it uses `create table if not exists`, `create index if not exists`, and seeds the `default` business with `on conflict (slug) do nothing`.

The seed creates:

- slug `default`, name `Your Restaurant`, accent `#142B23`
- stamp target `6`, qualifying product `Coffee`, reward `One free eligible product`

### Tables

- `businesses` — loyalty programme settings (slug, name, logo, accent colour, stamp target, reward).
- `customers` — one row per customer per business; `(business_id, phone)` is unique.
- `loyalty_cards` — one permanent card per customer with a unique `card_token` and current `cycle`.
- `staff_users` — owner/staff directory linked to a business (`role`, `status`, `can_approve`).
- `stamp_requests` — pending/approved/rejected requests; a partial unique index allows only one pending request per card.
- `stamp_ledger` — append-only award/reverse ledger with cycle and stamp number.
- `rewards` — unlocked rewards (`available` / `redeemed`), one per card per cycle.
- `referrals` — referral codes, referrer link, `qualified_at` and referrer `qualified_count`.
- `audit_logs` — sensitive admin actions with JSONB metadata.
- `admin_sessions` - hashed session tokens with expiry and a scrypt credential fingerprint, linked to staff and business.

### Adding more businesses

Insert a row into `businesses` (slug must be lowercase letters/digits/hyphens). Customers open that programme with `/?b=<slug>`. The admin dashboard manages the business configured by `BUSINESS_SLUG`; env-based staff accounts belong to that business. For multiple businesses, run separate dashboard deployments/configurations or extend the account model.

---

## Local development

### Prerequisites

- **Node.js 20 or newer** (Node 22+ recommended; `ws` provides a WebSocket fallback for Node 20)
- A **PostgreSQL database** (Neon recommended) with `schema/neon.sql` applied

### 1. Install dependencies

```bash
npm install
```

### 2. Configure local environment

Copy `.env.example` to `.env.local` (git-ignored) and fill in at least the database URL and owner login:

```env
NEON_DATABASE_URL=postgresql://user:password@host/dbname?sslmode=require
OWNER_EMAIL=owner@example.com
OWNER_PASSWORD=a-strong-local-password
OWNER_NAME=Owner
BUSINESS_SLUG=default
```

`npm run dev` loads `.env` and `.env.local` (real shell environment variables take precedence). Root `.env` is only for local development and is never served or committed.

Optional: add staff accounts with `STAFF_1_EMAIL`, `STAFF_1_PASSWORD`, `STAFF_1_NAME`, `STAFF_1_CAN_APPROVE=false`.

### 3. Start the local server

```bash
npm run dev
```

Open:

- **Customer card:** `http://127.0.0.1:3000/`
- **Admin dashboard:** `http://127.0.0.1:3000/admin/`

`npm run dev` serves only the public static files, exposes `/api/customer` and `/api/admin`, and rejects private paths (`.env`, `package.json`, `scripts/`, `schema/`, traversal attempts, etc.) with 404. API endpoint files reload when edited; edits to files in `api/_lib/` require restarting the dev server.

Use a different port if needed:

```powershell
$env:PORT=5500; npm run dev
```

The dev server binds to `0.0.0.0` by default so it is reachable from the live preview and other devices on the same network. Set `HOST=127.0.0.1` to restrict it to the local machine.

### Using another static server

The site needs `/api/*` for all data. A plain static server (such as VS Code Live Server) can display the shell but onboarding and admin sign-in will fail — use `npm run dev`, `npm run dev:vercel`, or a Vercel deployment.

---

## Environment variables

All values are **server-side only**. There are no public browser config variables anymore.

| Variable | Required | Description |
|---|---|---|
| `NEON_DATABASE_URL` | Yes | Neon/Postgres connection string used by the API (`DATABASE_URL` accepted as fallback) |
| `OWNER_EMAIL` | Yes in production | Owner login email (`OWNER_EMAIL` + `OWNER_PASSWORD` pair) |
| `OWNER_PASSWORD` | Yes in production | Owner login password |
| `OWNER_NAME` | Optional | Owner display name (defaults to `Owner`) |
| `STAFF_<N>_EMAIL` | Optional | Staff login email (`STAFF_1_EMAIL`, `STAFF_2_EMAIL`, …) |
| `STAFF_<N>_PASSWORD` | Optional | Staff login password |
| `STAFF_<N>_NAME` | Optional | Staff display name (defaults to email prefix) |
| `STAFF_<N>_CAN_APPROVE` | Optional | `true` / `false` — may approve/decline stamp requests (default `true`) |
| `BUSINESS_SLUG` | Optional | Business slug managed by the admin dashboard (default `default`) |
| `BUSINESS_TIMEZONE` | Optional | IANA timezone used for the "stamps today" count (default `Asia/Kolkata`; invalid values fall back to `UTC`) |
| `ADMIN_SESSION_HOURS` | Optional | Admin session lifetime in hours (default `8`) |
| `PORT` / `HOST` | Optional | Local dev server port (default `3000`) and bind address (default `0.0.0.0`; set `127.0.0.1` for localhost-only) |

Notes:

- **Production owner fallback is disabled.** When `NODE_ENV=production` and both `OWNER_EMAIL` and `OWNER_PASSWORD` are unset, no owner account is created and admin sign-in is impossible until you configure them. In local development only, the fallback `owner@gmail.com` / `owner123` is available when both are unset — override it before sharing a tunnel or deploying.
- A half-filled `OWNER_*` or `STAFF_N_*` entry is ignored (no account with an empty password is created).
- The first account matching an email wins (owner before staff).
- Removing an account, or changing its role/approval permission or password, in the environment allow-list invalidates that account's existing sessions on their next request.
- On Vercel, changing environment variables only takes effect after a **new deployment**.
- Phone numbers: 10-digit numbers get the default country code `91`; 11–15 digits are stored as entered (digits only). Both frontend and backend normalise the same way.

---

## Admin accounts & sign-in

Admin accounts are not stored with passwords in the database — they come from environment variables:

1. Sign in at `/admin/` with an email and password.
2. `POST /api/admin?action=login` checks them against `OWNER_*` / `STAFF_N_*` using a constant-time comparison (and rate-limits repeated failures per IP: 12 failed attempts per 10 minutes).
3. On success the matching `staff_users` row is upserted (reactivating a disabled row) and a random session token is stored hashed in `admin_sessions` together with a salted scrypt fingerprint of the account password.
4. The browser receives an `HttpOnly`, `SameSite=Lax` cookie (`omni_admin_session`, `Secure` in production). JavaScript cannot read it.
5. Each request re-checks the session row, staff status, the environment allow-list and the password fingerprint, so removing an account or rotating its password signs out existing sessions. Signing out deletes the session row and clears the cookie.

Permissions:

- **Owner** — everything, including reversing stamps, redeeming rewards, viewing staff and audit logs.
- **Staff** — view overview/pending/customers/history/rewards, create counter requests, redeem rewards; approve/decline only when `STAFF_N_CAN_APPROVE` is not `false`/`0`/`no`/`off`.

Local fallback owner (only when no `OWNER_*` is set and `NODE_ENV` is not `production`):

```text
Email:    owner@gmail.com
Password: owner123
```

Example staff account:

```env
STAFF_1_EMAIL=staff@example.com
STAFF_1_PASSWORD=staff-password
STAFF_1_NAME=Staff
STAFF_1_CAN_APPROVE=true
```

---

## API reference

All endpoints return JSON. Errors have the shape `{"error":"CODE","message":"..."}`. Server errors hide internal details.

### `/api/customer`

| Action | Method | Input | Result |
|---|---|---|---|
| `programme` | `GET` | `?slug=default` | Public business details (`id`, `name`, `slug`, `logo_url`, `accent_color`, `stamp_target`, `qualifying_product`, `reward_description`) |
| `register` | `POST` | `{ slug, name, phone, marketing_consent, referral_code? }` | `{ card_token, customer_id, business_slug, referral_code }`; re-registering the same phone + same name returns the existing card; a different name returns `409 PHONE_EXISTS` |
| `login` | `POST` | `{ token, phone, name }` | `{ ok: true, customer_id }` when phone and name match the card |
| `card` | `POST` | `{ token }` | Card payload: business, customer, current-cycle balance, available reward, recent history, referral summary, pending/last request |
| `request` | `POST` | `{ token }` | `{ status: "pending", request_id }`; one pending request per card (`409 REQUEST_PENDING`); blocked when a reward is waiting (`409 CYCLE_COMPLETE`) |

Inactive customers (`customers.status <> 'active'`) get `403 CUSTOMER_INACTIVE` on all customer actions.

Common error codes: `PROGRAMME_NOT_FOUND`, `NAME_INVALID`, `PHONE_INVALID`, `REFERRAL_INVALID`, `PHONE_EXISTS`, `TOKEN_REQUIRED`, `CARD_NOT_FOUND`, `CUSTOMER_INACTIVE`, `LOGIN_MISMATCH`, `NAME_MISMATCH`, `REQUEST_PENDING`, `CYCLE_COMPLETE`, `INVALID_JSON`, `INVALID_BODY`, `BODY_TOO_LARGE`, `METHOD_NOT_ALLOWED`.

### `/api/admin`

Action is passed as `?action=...` (or `body.action` for POST). All actions except `login` and `logout` require a valid session cookie.

| Action | Method | Permission | Input | Result |
|---|---|---|---|---|
| `login` | `POST` | public | `{ email, password }` | Sets session cookie; returns `{ ok, staff, business }` |
| `logout` | `POST` | public | — | Deletes session and clears cookie |
| `session` | `GET` | any signed-in | — | `{ ok, staff, business }` |
| `overview` | `GET` | any staff | — | `{ customers, rewards_available, pending, stamps_today }` scoped to the session business |
| `pending` | `GET` | any staff | — | `{ requests: [...] }` |
| `customers` | `GET` | any staff | — | `{ customers: [...] }` (latest 200, includes customer status, card ID and available reward count; never exposes the secret card token) |
| `history` | `GET` | any staff | — | `{ entries: [...] }` (latest 150 ledger rows with `reversed` flag) |
| `rewards` | `GET` | any staff | — | `{ rewards: [...] }` (latest 150) |
| `audit` | `GET` | owner | — | `{ entries: [...] }` (latest 150 audit logs) |
| `staff` | `GET` | owner | — | `{ staff: [...] }` |
| `approve` | `POST` | approver | `{ requestId }` | Awards next stamp in the card's cycle; unlocks a reward at the stamp target; qualifies a referred customer's first stamp |
| `reject` | `POST` | approver | `{ requestId }` | Declines a pending request |
| `reverse` | `POST` | owner | `{ ledgerId, reason }` | Adds a reverse ledger row with required reason (≤ 500 chars); revokes an unredeemed reward if the cycle is no longer complete |
| `redeem` | `POST` | any staff | `{ rewardId }` | Marks reward redeemed and increments the card's cycle |
| `create-request` | `POST` | any staff | `{ cardId }` | Creates a pending request for a customer at the counter |

Common error codes: `INVALID_CREDENTIALS`, `TOO_MANY_ATTEMPTS`, `UNAUTHENTICATED`, `FORBIDDEN`, `INVALID_ID`, `REQUEST_NOT_FOUND`, `REQUEST_NOT_PENDING`, `REQUEST_PENDING`, `CYCLE_COMPLETE`, `REWARD_NOT_FOUND`, `REWARD_NOT_AVAILABLE`, `LEDGER_ENTRY_NOT_FOUND`, `ALREADY_REVERSED`, `REASON_REQUIRED`, `REASON_TOO_LONG`, `CARD_NOT_FOUND`, `CUSTOMER_INACTIVE`, `BUSINESS_NOT_FOUND`.

---

## Available scripts

| Command | Description |
|---|---|
| `npm run dev` | Zero-dependency local server at `http://127.0.0.1:3000` (static + `/api/*`) |
| `npm run dev:vercel` | Run `vercel dev` instead (requires Vercel CLI) |
| `npm run build` | Build `dist/` with only the public site files |
| `npm run vendor` | Refresh `vendor/qrcode.min.js` from jsDelivr |
| `npm test` | Run the end-to-end API test suite against a real in-memory Postgres (PGlite) |

### Testing

`npm test` exercises the entire API — registration, referrals, login, stamp
requests, admin approval/rejection, reward unlock/redeem, reversals, referral
qualification, authorization and edge cases — by running the real `api/*.js`
handlers against a real Postgres engine ([PGlite](https://github.com/electric-sql/pglite),
a WASM build of Postgres) with no external database required. The harness copies
`api/` to `test/.build/api`, swaps in a PGlite-backed `db.js`, applies
`schema/neon.sql`, and drives each endpoint with mock requests. Add new cases to
`test/run-tests.mjs`.

---

## Deployment on Vercel

`vercel.json` configures the build:

```json
{
  "buildCommand": "node scripts/build-env.mjs",
  "outputDirectory": "dist",
  "redirects": [
    { "source": "/admin", "destination": "/admin/", "permanent": false },
    { "source": "/terms", "destination": "/terms.html", "permanent": true }
  ]
}
```

### Steps

1. Import this repository into Vercel (Framework Preset: **Other**).
2. Add environment variables in **Project → Settings → Environment Variables** (Production, Preview and Development as needed):
   - `NEON_DATABASE_URL` (required; server-only secret)
   - `OWNER_EMAIL`, `OWNER_PASSWORD` (required in production), `OWNER_NAME` (optional)
   - Any `STAFF_<N>_EMAIL`, `STAFF_<N>_PASSWORD`, `STAFF_<N>_NAME`, `STAFF_<N>_CAN_APPROVE`
   - `BUSINESS_SLUG` (optional, default `default`), `BUSINESS_TIMEZONE` (optional), `ADMIN_SESSION_HOURS` (optional)
3. Make sure `schema/neon.sql` has been applied to the database referenced by `NEON_DATABASE_URL`.
4. Deploy. The build copies only `index.html`, `style.css`, `app.js`, `terms.html`, `admin/` and `vendor/qrcode.min.js` into `dist/`.
5. The Vercel Functions in `api/` deploy automatically at `/api/customer` and `/api/admin`.

Do **not** add `"trailingSlash": true` to `vercel.json`: it can break `POST /api/admin` requests.

> Root `.env` / `.env.local` are local-only, git-ignored files. On Vercel, project environment variables are the source of truth.

---

## Using the app

### Customer flow

1. Open `/` (or `/?b=<slug>`), or a referral link `/?b=<slug>&ref=<code>`.
2. Enter name, mobile number and accept the terms; optionally opt in to marketing.
3. The loyalty card opens with business branding, stamp grid, progress bar and referral link.
4. At the counter, tap **Request a stamp**; staff approve or decline it in the admin dashboard.
5. After the first approved stamp, the card asks the customer to confirm name + mobile number once.
6. When the stamp target is reached, a reward appears; show the card to staff to redeem it.
7. Copy the referral link to invite friends. The referrer's `qualified_count` increments after the friend's first approved stamp.

### Admin flow

1. Open `/admin/` and sign in.
2. **Overview** — stats, live card preview and counter QR code.
3. **Pending requests** — approve or decline customer/counter stamp requests.
4. **Customers** — browse customers and create manual stamp requests.
5. **Stamp history** — view ledger entries; owners can reverse stamps with a reason.
6. **Rewards** — redeem available rewards (starts the customer's next cycle).
7. **Staff** / **Audit logs** — owner-only sections.

---

## Security notes

- The Neon connection string and admin credentials are **never** sent to the browser or bundled into static files.
- Admin passwords are compared using a constant-time hash comparison; login failures are rate-limited per IP (12 per 10 minutes, in-memory per serverless instance — the limiter is best-effort across instances).
- Session tokens are random 256-bit values stored only as SHA-256 hashes; cookies are `HttpOnly`, `SameSite=Lax`, and `Secure` when `NODE_ENV=production`.
- Session checks enforce the current environment allow-list, staff `active` status and a scrypt fingerprint of the account's environment password, so removed/disabled accounts or rotated passwords lose access. Request bodies are capped at 1 MB (`413 BODY_TOO_LARGE`).
- The built-in fallback owner is disabled when `NODE_ENV=production`.
- All SQL uses parameterised queries. Multi-step writes run in transactions with row locks; the schema enforces key invariants (unique phone per business, one pending request per card, one reward per card/cycle, unique ledger stamp numbers, positive stamp target).
- Reversing an awarded stamp requires a reason and is recorded in `stamp_ledger`, `audit_logs` and the card history; it cannot be reversed twice.
- The local dev server and build expose only the public site files; dotfiles, scripts, schema, SQL and source files return 404.
- Rendered user/business data is escaped or inserted with `textContent`; CSS `url()` values are sanitised.
- **Customer access model:** a customer's card token is a bearer credential stored in `localStorage` (there is intentionally no customer logout). The name + phone gate verifies identity once per card per device. Anyone who obtains a card token (for example from a shared device or link with `?t=`) can view the card; anyone who knows the phone number and the exact registered name can recover/register the card via `register`. Use HTTPS and treat customer devices as trusted.
- Review `terms.html` and replace the template text with your business's actual legal terms before publishing.

---

## Troubleshooting

### Admin sign-in returns `NOT_CONFIGURED` / `BUSINESS_NOT_FOUND`

- `NOT_CONFIGURED`: `NEON_DATABASE_URL` (or `DATABASE_URL`) is missing in Vercel environment variables or `.env.local`.
- `BUSINESS_NOT_FOUND`: the business row for `BUSINESS_SLUG` is missing. Apply `schema/neon.sql` or insert the business row.

### Admin sign-in fails with `INVALID_CREDENTIALS` in production

Set `OWNER_EMAIL` and `OWNER_PASSWORD` (or `STAFF_N_*`) in Vercel environment variables and **redeploy**. The local default owner is disabled in production.

### "No active programme found" for a business slug

Check that a row with that `slug` exists in `businesses`, and that the `?b=<slug>` value matches. On the admin side, confirm `BUSINESS_SLUG`.

### Database connection errors (WebSocket / fetch failed)

Confirm the Neon connection string includes `sslmode=require` and is the pooled or direct connection string for your project. On Node 20, make sure `npm install` installed `ws` (required by `@neondatabase/serverless`); Node 22+ has a native WebSocket. If you use `vercel dev` or another host, ensure WebSocket egress is allowed.

### `npm run build` fails

Check that `index.html`, `style.css`, `app.js`, `terms.html`, `admin/` and `vendor/qrcode.min.js` exist. Run `npm run vendor` to restore the QR library if needed.

### Changed `.env.local` but the server still uses old values

Restart `npm run dev`. On Vercel, trigger a new deployment.

### Local static server shows the page but buttons fail

`/api/*` only runs under `npm run dev`, `vercel dev`, or a Vercel deployment. Plain static servers cannot serve the API.

---

## Customisation

- **Business branding** — `name`, `logo_url`, `accent_color`, `stamp_target`, `qualifying_product` and `reward_description` come from the `businesses` table; both UIs apply them automatically.
- **Terms page** — edit `terms.html` (copied by the build) and update your own legal details.
- **Styling** — customer styles are in `style.css`; admin styles are in `admin/admin.css`.
- **Owner/staff accounts** — edit environment variables.
- **Stamps/rewards rules** — adjust `businesses.stamp_target` (must be > 0) and `reward_description`.

---

## License

Private project (`"private": true` in `package.json`). Add a license here if you intend to publish or open-source it.
