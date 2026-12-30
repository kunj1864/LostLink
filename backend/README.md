# LostLink API

The Android app must call this HTTPS API; it must never connect to MongoDB
directly. `MONGODB_URI` and `JWT_SECRET` are server-only secrets.

## Run locally

1. Copy `.env.example` to `.env` and fill in the Atlas URI and a random
   `JWT_SECRET` (at least 32 characters).
2. From this directory run `npm ci`, then `npm run check:atlas`.
3. Run `npm start`; `GET /health` reports whether Atlas is reachable.

Never commit `.env`, share its contents, or put the MongoDB URI in Android.

## Render deployment

1. Push the repository to a GitHub repository accessible to your Render account.
2. In Render choose **New → Blueprint**, select that repository, and apply
   `render.yaml`; it explicitly requests Render's free web-service plan.
3. In the new service's environment settings set `MONGODB_URI` to the Atlas URI
   using the `lostlink_app` database user. Render generates `JWT_SECRET`.
4. Optionally set `ADMIN_EMAILS` to a comma-separated allowlist of addresses
   that should receive the administrator role when they register. Set it before
   registering the admin account; the client cannot grant itself admin access.
5. Configure Atlas Network Access for the Render service's outbound IP ranges.
   Do not add `0.0.0.0/0`; use a host/plan with stable outbound IPs if needed.
6. Wait for `/health` to report `{"status":"ok","database":"connected"}`.

The service URL is needed by Android before cross-device sync can be tested.

## API routes

Except for the existing health, login/register, and public item-browse routes,
the endpoints below require `Authorization: Bearer <token>`. Send JSON with
`Content-Type: application/json`. Errors use a sanitized `{ "error": "..." }`
body. Account roles come from the authenticated database record; a request body
cannot grant administrator access.

### Existing routes

| Method | Path | Access |
| --- | --- | --- |
| `GET` | `/health` | Public health check |
| `POST` | `/api/v1/auth/register` | Public registration |
| `POST` | `/api/v1/auth/login` | Public login; returns bearer token |
| `GET` | `/api/v1/items` | Public approved-item browse |
| `POST` | `/api/v1/items` | Authenticated; optional `clientId` makes retries idempotent per account |
| `PUT` | `/api/v1/items/:id` | Authenticated item owner; resolved reports cannot be reopened by editing |
| `DELETE` | `/api/v1/items/:id` | Authenticated item owner; soft deletion syncs to all devices |
| `POST` | `/api/v1/media` | Authenticated binary upload to GridFS; image limit 2 MB, video limit 10 MB |
| `GET` | `/api/v1/media/:id` | Public for media attached to approved reports; owner/admin only for pending or rejected reports |
| `PATCH` | `/api/v1/admin/items/:id/status` | Admin-only resolve/reopen of an approved report |
| `DELETE` | `/api/v1/admin/items/:id` | Admin-only soft deletion; all devices receive a deletion tombstone on sync |

### Authenticated records

| Method | Path | Access / purpose |
| --- | --- | --- |
| `GET` | `/api/v1/profile` | Current account profile |
| `PATCH` | `/api/v1/profile` | Update `name`, `username`, `mobile`, and/or `address`; email and role are immutable |
| `POST` | `/api/v1/profile/password` | Change password after verifying the current password |
| `GET` | `/api/v1/sync` | Current user's records; admins receive all records |
| `GET` | `/api/v1/claims` | Claims made by the user or claims on the user's items; admins receive all |
| `POST` | `/api/v1/claims` | Create `{ "itemId": "<Mongo ObjectId>", "message": "...", "clientId": "..." }`; optional `clientId` makes retries idempotent |
| `PATCH` | `/api/v1/claims/:id/status` | Item owner can approve/reject pending claims; owner or claimant can resolve an approved claim (approval/resolution and item state are transactionally coordinated) |
| `PATCH` | `/api/v1/admin/claims/:id` | Admin-only review: `{ "status": "Approved" \| "Rejected", "adminNote": "..." }` |
| `PATCH` | `/api/v1/admin/items/:id/review` | Admin-only report review: `{ "reviewStatus": "Approved" \| "Rejected" }` |
| `GET` | `/api/v1/messages` | User's conversations; admins receive all |
| `GET` | `/api/v1/messages/contacts` | Students receive admin contacts; admins receive student contacts |
| `POST` | `/api/v1/messages` | Send `{ "recipientEmail": "...", "message": "...", "itemId": "<ObjectId>", "clientId": "..." }` for item chat; omit or set `itemId: null` for a system chat, which must involve an actual admin account |
| `GET` | `/api/v1/notifications` | User's notifications; admins receive all |
| `PATCH` | `/api/v1/notifications/:id/read` | Mark this user's notification read |
| `POST` | `/api/v1/notifications/read` | Mark all current user's notifications read |
| `GET` | `/api/v1/feedback` | Own feedback; admins receive all |
| `POST` | `/api/v1/feedback` | Student-only: `{ "name": "...", "email": "...", "message": "...", "clientId": "..." }`; optional `clientId` makes retries idempotent |
| `PATCH` | `/api/v1/feedback/:id/reply` | Admin-only: `{ "adminReply": "..." }` |

New record responses use Mongo ObjectId strings in `_id` and `itemId` and ISO
8601 strings in `createdAt`. `/api/v1/sync` returns the arrays
`items`, `claims`, `messages`, `notifications`, and `feedback`. Claim records
include `_id`, `itemId`, `claimantEmail`, `message`, `adminNote`, `status`, and
`createdAt`; messages include `_id`, nullable `itemId`, `senderEmail`,
`recipientEmail`, `message`, and `createdAt`; notifications include `_id`,
`userEmail`, `title`, `message`, nullable `itemId`, `isRead`, and `createdAt`;
feedback includes `_id`, `userEmail`, `name`, `email`, `message`, `adminReply`,
and `createdAt`. Public item browsing and authenticated sync include
`deletedItemIds`; clients must remove those cloud IDs from their local cache.
Sync keeps item fields in their existing camelCase convention.
Public item browsing omits contact details and ownership/finding evidence.
Authenticated sync shares contact details only for approved reports and keeps
evidence available only to the report owner and administrators. Claims,
messages, notifications, and private profiles remain account-scoped.
