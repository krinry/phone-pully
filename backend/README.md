# Phone Pully Backend (Cloudflare Worker)

The backend runs on **Cloudflare Workers** (Hono, D1, SQLite-backed Durable Objects with WebSocket Hibernation, R2, Static Assets, Cron Triggers, and Cloudflare Realtime SFU/TURN proxy). Legacy Firebase/RTDB/Firestore/FCM have been removed.

## Implemented Capabilities

- **Auth:** Better Auth with Google OAuth (session-scoped multi-parent isolation; `emailAndPassword` remains disabled on the Free tier so password-hashing strength is never weakened to meet the 10 ms CPU cap).
- **Pairing & Tokens:** One-time 10-minute QR pairing codes (`POST /api/pairing/codes`, `POST /api/pairing/claim`); D1 stores SHA-256 hashes only. Revocation (`DELETE /api/devices/:id`) marks the device revoked, closes DO WebSockets, and closes active RTC tracks.
- **Telemetry Sync & Reads:** Idempotent batched delta sync (`POST /api/sync/batch`) for calls, messages, contacts, locations, daily usage, apps, SIM cards, and media metadata; parent-scoped paginated reads under `/api/devices/:id/*`.
- **Realtime Hub (`DeviceHubDO`):** Per-device SQLite Durable Object with WebSocket Hibernation for presence, throttled `last_seen`/status flushes, `command` delivery/ACK (`LOCK_DEVICE`, `UNLOCK_DEVICE`, `TRIGGER_ALARM`, `STOP_ALARM`, `SET_RINGER_MODE`, `SYNC_ALL`, `CAPTURE_SNAPSHOT`, `SEND_SMS`, `REPLY_NOTIFICATION`, `SET_LIVE_GPS`, `START_SCREEN_SHARE`, `STOP_SCREEN_SHARE`, `START_LIVE_MEDIA`, `STOP_LIVE_MEDIA`), `policy_updated`, `media_upload_grant`, `snapshot_updated`, `media_uploaded`, `rtc_state`, and in-memory `remote_input` (`TOUCH`, `SWIPE`, `NAV`, `TYPE`).
- **Geofences, DNS Blocklist & Browser History:** Parent-scoped CRUD routes in `src/routes/features.ts` for geofence definitions/events, custom blocked domains synced to the device DNS VPN, and searchable browser history.
- **Media Storage (R2):** Presigned PUT/GET URLs via `aws4fetch` (512 KiB thumbnails, 50 MiB parent-granted originals, 7-day retention). Screen snapshots use `PUT /api/device/snapshot` and `GET /api/devices/:id/snapshot`.
- **Live Screen Share (Cloudflare Realtime SFU/TURN):** Enabled via `RTC_EXPERIMENTAL=true` plus `CLOUDFLARE_REALTIME_APP_ID`, `CLOUDFLARE_REALTIME_APP_SECRET`, `CLOUDFLARE_TURN_KEY_ID`, and `CLOUDFLARE_TURN_API_TOKEN`. Proxies TURN credentials (`ttl: 600`), publisher session/track publish, subscriber offer/answer renegotiate, `GET /api/rtc/publications`, `GET /api/rtc/status`, and track teardown.
- **Retention Cron (`0 3 * * *`):** Prunes 30-day telemetry/commands, expired pairing codes, expired/abandoned/retired R2 media objects, and expired RTC sessions.
- **Rate Limiting:** Middleware guards `/api/pairing/*` (20 req/min) and `/api/devices/:id/commands` (60 req/min).

## Local Checks (Node.js 22.6+ and Python 3 required)

```sh
cd dashboard
npm ci
npm run build
cd ../backend
npm ci
npx wrangler d1 migrations apply DB --local
npm run typecheck
npm test
npm run dry-run
```

## Cloudflare Resources Setup

Create your own Cloudflare resources before deploying (do not commit personal account IDs, emails, or production database IDs to a public repository):

- D1 database: `phone-pully-db` (apply migrations in `drizzle/` with `npx wrangler d1 migrations apply DB --remote`)
- R2 bucket: `phone-pully-media`
- Worker: `phone-pully` (pass `D1_DATABASE_ID` and `CLOUDFLARE_ACCOUNT_ID` via environment variables or Cloudflare Workers Builds settings, and deploy via `npm run deploy`)

The Worker serves the built dashboard from `dashboard/dist`; rebuild it after
dashboard changes before running Wrangler or deploying. `wrangler.test.jsonc`
is a separate assets-free local test configuration, so keep its bindings and
migrations aligned with `wrangler.jsonc`. Tests start Wrangler using an isolated temporary D1 database. Auth requires
securely provisioned `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `GOOGLE_CLIENT_ID` and
`GOOGLE_CLIENT_SECRET`; none are included here. R2 additionally requires
`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, a correctly scoped
R2 bucket binding, and the matching `R2_BUCKET_NAME`. Configure bucket CORS for
the actual dashboard origin before browser fetches. The tests insert objects
into local R2 using Wrangler; they do not exercise a real R2 signed PUT/GET.

Experimental RTC requires `RTC_EXPERIMENTAL=true` plus
`CLOUDFLARE_REALTIME_APP_ID`, `CLOUDFLARE_REALTIME_APP_SECRET`,
`CLOUDFLARE_TURN_KEY_ID`, and `CLOUDFLARE_TURN_API_TOKEN`. Keep the switch off
outside isolated testing. TURN credentials have a 600-second TTL. Sessions
are bound to a device and, for viewers, to the authenticated browser session.
The API creates a subscriber session, calls `/api/rtc/subscribe` to receive an
SFU **offer**, then requires the browser's answer at
`PUT /api/rtc/sessions/:id/renegotiate`; a viewer-offer-only exchange is not
Cloudflare's receive-track flow. These API records alone do not prove the media path
is connected or that an Android user consented — real-device testing is recommended
after provisioning your Cloudflare Realtime/TURN secrets.
