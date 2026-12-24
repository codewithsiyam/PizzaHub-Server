# PizzaHub API — Phase 2 Additions

All routes below are **additive** to the existing Assignment 9 contracts. Existing response fields and status codes are unchanged. Business collections remain limited to `user`, `menuItems`, `orders`, `transactions`; all new data is embedded on those documents.

## Orders (`/api/orders`)

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| `POST` | `/` | Customer | Single-item order. New optional body fields: `optionChoiceIds?: string[]`, `offerCode?: string`, `redeemPoints?: number`, `deliverySlot?: string`, `gift?: { recipientName, message?, hidePrice? }`. Server validates option groups (required / max selections) and computes option price deltas. |
| `POST` | `/cart` | Customer | Multi-item order. `items` may include `optionChoiceIds`; optional `offerCodes?: string[]`, `offerCode?`, `redeemPoints?`, `deliverySlot?`, `gift?`. Per-vendor offers and Slice Points are applied per sub-order. |
| `GET` | `/:id` | Owner / vendor / admin | Adds `pointsEarned`, `pointsRefunded`, `loyaltyAwarded`, `offerDiscount`, `pointsDiscount`, `deliverySlot`, `gift`, `prepStage`, `prepStageHistory`, `messages`, selected options on items. |
| `POST` | `/:id/messages` | Customer (owner) / vendor (owner) / admin | Order chat. Body `{ text }` (max 500 chars). Returns `{ message }`. |
| `PATCH` | `/:id/prep-stage` | Vendor (owner) | Body `{ stage: "queued" \| "baking" \| "packed" \| "out_for_delivery" }`. Appends to `prepStageHistory`. |
| `GET` | `/stream?token=<JWT>` | Authenticated | Server-Sent Events stream of order updates for the caller's role. Polling remains supported as fallback. |
| `GET` | `/vendor?range=7\|30\|90` | Vendor | Analytics adds `range`, `hourly`, `peakHours`, `repeatCustomerRate`, `repeatCustomers`, `uniqueCustomers`, `cancellationRate`, `avgOrderValue`. Existing fields unchanged. |
| `GET` | `/customer` | Customer | Customer profile payload adds `loyaltyPoints`. |

### Business rules
- Slice Points: 100 points = $1; earn 1 point per $1 on accepted orders; redemption capped at 50% of items subtotal and must be a multiple of 100 points.
- Optional auto-accept (`user.autoAcceptOrders`, default `false`): when enabled, new orders for that vendor are accepted immediately and points are awarded.
- Order statuses remain only `pending`, `accepted`, `rejected`, `cancelled`.

## Menu (`/api/menu`)

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| `GET` | `/` | Public | Supports `ids=id1,id2` batch fetch (also used by compare tray and group-cart share import). |
| `GET` | `/:id` | Public | Adds vendor `isOpen`, `tagline`, `offers`; `reviews[].verified` and `reviews[].vendorReply`; nutrition/allergen fields. |
| `GET` | `/vendor/:vendorId/profile` | Public | Storefront profile with `vendor.isOpen`, `vendor.storefront`, `vendor.offers`, `vendor.autoAcceptOrders`, approved `items` only. |
| `GET` | `/vendor/mine` | Vendor | Returns own items with `options`, `calories`, `allergens`, `ingredients`, `soldOutDates`, `moderationHistory`, `reviews`. |
| `POST` / `PATCH` | `/vendor` / `/vendor/:id` | Vendor | Optional `options` (max 4 groups, 12 choices each), `calories`, `allergens`, `ingredients`, `soldOutDates`. Any content change to an approved item resets it to `pending`; sold-out dates and nutrition fields alone do not. New items always start `pending`. |
| `POST` | `/vendor/bulk-action` | Vendor | Body `{ ids: string[], action: "activate" \| "deactivate" \| "delete" }` → `{ updated, skipped }`. Free-plan 3-active-item limit respected. |
| `POST` | `/:id/reviews` | Customer | Adds `verified: true` when the customer has an accepted order containing the item. Response shape unchanged plus `verified`. |
| `POST` | `/:id/reviews/:reviewId/reply` | Vendor (owner) | Body `{ text }` (max 500 chars). One reply per review. |
| `DELETE` | `/admin/menu/:itemId/reviews/:reviewId` | Admin | Removes a review and recalculates `rating` / `ratingCount`. |

## Admin (`/api/admin`)

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/overview?range=7\|30\|90` | Existing payload; `stats.range` and `charts.ordersTrend` follow the range. |
| `GET` | `/reviews?search=&maxRating=` | Moderation queue across all dishes → `{ reviews[], total }`. |
| `GET` | `/vendors/compliance` | Per-vendor menu counts/limit, order counts/revenue, reviews count/avg/replied, `autoAcceptOrders`, `isOpenHoursConfigured`. |
| `GET` | `/search?q=` | Global search → `{ users[], items[], orders[], transactions[] }` (max 6 each). |
| `GET` | `/menu` | Items include `moderationHistory`, `options`, nutrition fields, vendor plan info. |
| `PATCH` | `/menu/:id/status`, `/menu/bulk-status` | Appends to `moderationHistory` (last 30 events). Free-plan 3-active-item limit still enforced. |
| `GET` | `/users` | Adds `loyaltyPoints`. |

## Profile (`/api/profile`)

- `GET` / `PATCH` now return `loyaltyPoints`, `storefront`, `offers`, `autoAcceptOrders` (alongside all existing fields).
- Vendor `offers`: max 5 embedded offers `{ id, code, title, description?, kind: "percent" | "flat", value, minSubtotal?, active, expiresAt? }`.

## Testing

```bash
npm run lint   # tsc --noEmit
npm test       # tsx tests/security-and-webhook.test.ts (no DB required)
```
