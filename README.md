# PizzaHub Server — Express + MongoDB + Better Auth JWKS + Stripe

**Project:** PizzaHub — Pizza Ordering & Delivery Platform (Assignment 9 — Category 009)  
**Repository:** `PizzaHub-Server`  
**Client Repository:** `PizzaHub-Client` (see sibling directory `../PizzaHub-Client`)

## Architecture & Security
- **Express.js + TypeScript** standalone API service (`src/app.ts`, `src/server.ts`).
- **MongoDB Required (No Local JSON Fallback):** Connects via official `mongodb` driver (`src/config/db.ts`), creates indexes on `menuItems`, `orders`, and `transactions`, and fails startup cleanly if `MONGODB_URI` is missing or unreachable.
- **Better Auth JWT / JWKS Verification:** `src/middleware/auth.ts` verifies Bearer JWTs via `jose` `createRemoteJWKSet(BETTER_AUTH_JWKS_URL)` (signature, issuer, audience, expiration) and loads the authoritative user record from MongoDB (`user` collection). Includes `authenticateUser`, `checkBlockedUser`, `requireAdmin`, `requireVendor`, `requireCustomer`, and `verifyResourceOwnership` (`401` / `403`).
- **Stripe Vendor Subscriptions Only:** `POST /api/subscriptions/create-checkout-session` uses server-side `STRIPE_PREMIUM_PRICE_ID` and verified `vendorId`. Raw-body signed webhook (`POST /api/subscriptions/webhook`) handles `checkout.session.completed`, `invoice.paid`, `invoice.payment_failed`, `customer.subscription.updated`, and `customer.subscription.deleted` with event ID idempotency. Customer pizza orders never invoke Stripe.
- **ImgBB Upload:** `POST /api/menu/upload/imgbb` validates MIME type & 5 MB size server-side without exposing `IMGBB_API_KEY`.

## API Routes
- `GET /api/health` — Reports MongoDB connection status
- `GET /api/menu` — Public server-side search, filter, price asc/desc sort, pagination
- `GET /api/menu/:id` — Private item details
- `GET/POST/PATCH/DELETE /api/menu/vendor/*` — Vendor menu CRUD + ImgBB upload
- `POST /api/orders`, `GET /api/orders/customer`, `PATCH /api/orders/:id/cancel` — Customer orders
- `GET /api/orders/vendor`, `PATCH /api/orders/:id/status` — Vendor order decisions
- `GET /api/subscriptions/status`, `POST /api/subscriptions/create-checkout-session`, `POST /api/subscriptions/webhook`
- `GET /api/admin/overview`, `GET/PATCH /api/admin/users/*`, `GET/PATCH/DELETE /api/admin/menu/*`, `GET /api/admin/transactions` (read-only)
- `PATCH /api/profile` — Editable profile fields only

## Environment Variables (`.env`)
See `.env.example`: `PORT`, `CLIENT_ORIGIN`, `MONGODB_URI`, `MONGODB_DB_NAME`, `BETTER_AUTH_URL`, `BETTER_AUTH_JWKS_URL`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PREMIUM_PRICE_ID`, `IMGBB_API_KEY`, `GEMINI_API_KEY` (optional), `ADMIN_EMAIL`.

## Stripe Vendor Premium Setup
1. In [Stripe Dashboard](https://dashboard.stripe.com/) (**Test Mode**), go to **Product catalog → + Create product**.
2. Create a product (e.g., *PizzaHub Vendor Premium*) with **Recurring** pricing (e.g., monthly) — note that one-time prices (such as `price_1UmUt1GlOaLYkETqCCn6JUTI`, which is `type: "one_time"`) are rejected by `mode: "subscription"` validation.
3. Copy the recurring `price_...` ID into `STRIPE_PREMIUM_PRICE_ID` and your `sk_test_...` key into `STRIPE_SECRET_KEY`.
4. **Local Webhook Testing (Stripe CLI):**
   ```bash
   stripe listen --forward-to http://localhost:5000/api/subscriptions/webhook
   ```
   Copy the printed `whsec_...` into `STRIPE_WEBHOOK_SECRET`.
5. **Production Webhook:** Register `https://<your-server>/api/subscriptions/webhook` for `checkout.session.completed`, `invoice.paid`, `invoice.payment_failed`, `customer.subscription.updated`, and `customer.subscription.deleted`.

## Local Development & Scripts
```bash
npm install
cp .env.example .env
npm run dev          # http://localhost:5000
npm run lint         # tsc --noEmit
npm run build        # tsc -p tsconfig.json
npm test             # Security & middleware unit tests
npm run seed         # Seed demo vendors (Free plan) & 6 approved demo items
npm run create-admin # Promote an existing Better Auth user to admin via CLI
```

## Phase 2 Extensions (All Additive)
- **Customer experience:** dish option groups with server-side pricing, coupon/offer codes, Slice Points loyalty wallet (100 pts = $1, 50% cap), delivery time slots, gift orders, order chat, animated prep-stage tracker, verified reviews, nutrition/allergen/ingredient display, SSE order stream with polling fallback.
- **Vendor studio:** storefront settings (story, cover, hours, closed days, delivery zones, up to 5 offers, Open/Closed, optional auto-accept), sold-out-today toggles, bulk menu actions, review replies, richer analytics (AOV, repeat rate, cancellation rate, peak hours, 7/30/90-day range), kitchen ticket printing, CSV exports.
- **Admin console:** review moderation queue, vendor compliance overview, global search, 7/30/90-day overview range, moderation history, CSV exports.
- **Guardrails preserved:** exactly 6 pizza categories; roles customer/vendor/admin; Free vendors capped at 3 active approved items; Stripe only for Vendor Premium subscriptions; order statuses only `pending`/`accepted`/`rejected`/`cancelled`; new menu items always start `pending`; data limited to `user`, `menuItems`, `orders`, `transactions` collections.
- **API reference:** see [`docs/API.md`](./docs/API.md). **CI:** `.github/workflows/ci.yml` runs type-check and security/webhook tests.

