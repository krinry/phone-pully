# Phone Pully

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL%20v3-blue.svg)](./LICENSE)
[![Backend: Cloudflare Workers](https://img.shields.io/badge/Backend-Cloudflare%20Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Dashboard: React 19 + Vite](https://img.shields.io/badge/Dashboard-React%2019%20%2B%20Vite-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![Android: Kotlin](https://img.shields.io/badge/Android-Kotlin%20%2B%20Compose-7F52FF?logo=kotlin&logoColor=white)](https://developer.android.com/kotlin)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

**Open-source, self-hosted parental control and Android mobile device management (MDM) platform** built on **Cloudflare Workers** and a **native Kotlin Android agent** — with optional **FCM wakeup push** support planned on the roadmap.

Deploy the entire backend and parent web dashboard on a single Cloudflare Worker origin (Hono, D1, Durable Objects with WebSocket Hibernation, R2, Static Assets, Cron Triggers, and optional Cloudflare Realtime SFU/TURN for live WebRTC streaming).

> **Responsible Use Notice:** Phone Pully is intended for personal, family, and educational device management strictly with the knowledge and lawful consent of the device owner or legal guardian. See [SECURITY.md](./SECURITY.md) for security policy and legal use guidelines.

---

## Key Features

| Area | Capabilities |
| :--- | :--- |
| **Multi-Parent Auth & Isolation** | Better Auth with Google OAuth; strict session-scoped multi-parent isolation; revocable Bearer device tokens stored as SHA-256 hashes in D1. |
| **QR Pairing & Device Owner** | One-time 10-minute QR pairing codes (`POST /api/pairing/codes`, `POST /api/pairing/claim`) with origin confirmation dialog; optional Android Device Owner (`DevicePolicyManager`) provisioning via ADB. |
| **Live Screen Share & Remote Control** | Optional 30 fps WebRTC screen sharing (`H.264`/`VP8`, Cloudflare Realtime SFU/TURN) with Accessibility `takeScreenshot()` fallback and low-latency remote `TOUCH`, `SWIPE`, `NAV`, and `TYPE` input. |
| **Live Mic & Camera** | On-demand live audio/camera streaming (`START_LIVE_MEDIA` / `STOP_LIVE_MEDIA` for `MIC`, `CAM_FRONT`, `CAM_BACK`) with explicit Android runtime permission handling. |
| **App Blocking & Usage Limits** | Installed app inventory, per-app blocking, daily screen-time quotas, and foreground detection via `UsageStatsManager` and `AccessibilityService`. |
| **Local SafeSearch DNS VPN** | On-device `VpnService` loopback DNS filter forwarding to Cloudflare Family (`1.1.1.3` / `1.0.0.3`) plus parent-managed custom domain blocklists. |
| **Location & Geofencing** | Continuous and on-demand live GPS tracking (`SET_LIVE_GPS`), Leaflet map view, and custom geofence enter/exit events (50 m – 10 km radius). |
| **Calls, SMS, Contacts & Notifications** | Idempotent delta sync for call logs, SMS messages, contacts, SIM cards, browser history, and intercepted notifications with dual-SIM SMS sending and inline notification replies. |
| **Device Controls & Anti-Tamper** | Remote lock/unlock, alarm trigger/stop, ringer mode (`NORMAL` / `VIBRATE` / `SILENT`), force sync, and Settings guard (active when locked or Device Owner). |
| **Media & Retention** | R2 presigned uploads/downloads for thumbnails (512 KiB) and parent-granted originals (50 MiB), plus daily Cron retention (`0 3 * * *`) for 30-day telemetry and 7-day media expiry. |

---

## Architecture

```mermaid
flowchart TB
    subgraph Android["Android Child Agent (Kotlin + Compose)"]
        A1["CloudflareCredentials (EncryptedSharedPreferences)"]
        A2["CloudflareSyncStore (Local SQLite)"]
        A3["Device Owner / Accessibility / DNS VPN / UsageStats"]
        A4["WebRTC ScreenCaptureService & LiveMediaService"]
    end

    subgraph CF["Cloudflare Workers (Single Origin)"]
        W["Hono API & Rate Limiting"]
        AUTH["Better Auth (Google OAuth)"]
        DO["DeviceHubDO (Durable Object + WS Hibernation)"]
        D1["D1 SQLite Database"]
        R2["R2 Object Storage (Media & Snapshots)"]
        RTC["Cloudflare Realtime SFU / TURN (Optional)"]
        CRON["Cron Trigger (0 3 * * *)"]
        ASSETS["Workers Static Assets (Dashboard SPA)"]
    end

    subgraph Web["Parent Web Dashboard (React 19 + Vite)"]
        D["TanStack Router & Query + Leaflet + WebRTC Viewer"]
    end

    D <-->|"HTTPS / Same-Origin"| W
    D <-->|"Static Assets"| ASSETS
    W <--> AUTH
    W <--> D1
    W <--> R2
    W <--> RTC
    W <--> DO
    CRON --> D1
    CRON --> R2
    A1 --- A2
    A2 <-->|"HTTPS Delta Sync"| W
    A3 <-->|"Hibernating WebSocket"| DO
    A4 <-->|"TURN / SFU"| RTC
```

---

## Repository Structure

```text
phone-pully/
├── backend/              # Cloudflare Worker API, DeviceHubDO, D1 Drizzle migrations, R2, tests
├── dashboard/            # React 19 + Vite + Tailwind CSS v4 + TanStack Router/Query console
├── android/              # Native Kotlin Android agent (com.krinry.phonepully, minSdk 26)
├── scripts/              # ADB Device Owner provisioning scripts (.sh / .bat)
├── .github/              # Issue & pull request templates
├── CONTRIBUTING.md       # Contribution guidelines
├── SECURITY.md           # Security policy & vulnerability disclosure
├── CODE_OF_CONDUCT.md    # Community standards
└── LICENSE               # GNU Affero General Public License v3.0 (AGPL-3.0)
```

---

## Quick Start & Self-Hosted Deployment

> This repository contains **no secrets, account IDs, personal emails, or production database UUIDs**. Deployment injects `D1_DATABASE_ID` from environment variables via [backend/scripts/deploy.mjs](./backend/scripts/deploy.mjs).

### Prerequisites

- **Node.js** 22.6+ and **npm**
- **Python 3** (for backend integration tests)
- **Cloudflare account** (Workers, D1, R2; optional Realtime SFU/TURN for WebRTC)
- **Google OAuth 2.0 credentials** (for parent dashboard sign-in)
- **Android SDK** (compileSdk 34, JDK 17) to build the Android agent

### 1. Provision Cloudflare Resources

1. Create a D1 database (`phone-pully-db`) and apply the SQL migrations in `backend/drizzle/`:
   ```bash
   cd backend
   npx wrangler d1 create phone-pully-db
   npx wrangler d1 migrations apply DB --remote
   ```
2. Create an R2 bucket (`phone-pully-media`). Optionally apply [backend/r2-cors.json](./backend/r2-cors.json) (replace `YOUR_DASHBOARD_DOMAIN`) and [backend/r2-lifecycle.json](./backend/r2-lifecycle.json).
3. Configure runtime secrets on the Worker via `npx wrangler secret put <NAME>`:
   - `BETTER_AUTH_SECRET` — random 32+ byte base64url string
   - `BETTER_AUTH_URL` — your `https://<worker>.<subdomain>.workers.dev` or custom domain origin
   - `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` — OAuth callback: `<ORIGIN>/api/auth/callback/google`
   - `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` — S3-compatible token scoped to your R2 bucket for signed media URLs
   - *Optional live WebRTC:* `RTC_EXPERIMENTAL=true`, `CLOUDFLARE_REALTIME_APP_ID`, `CLOUDFLARE_REALTIME_APP_SECRET`, `CLOUDFLARE_TURN_KEY_ID`, `CLOUDFLARE_TURN_API_TOKEN`

### 2. Build & Deploy

```bash
cd dashboard && npm ci && npm run build
cd ../backend && npm ci
CLOUDFLARE_ACCOUNT_ID=<YOUR_ACCOUNT_ID> D1_DATABASE_ID=<YOUR_D1_UUID> npm run deploy
```

**Cloudflare Workers Builds (CI/CD on push):**
- **Root directory:** `/`
- **Build command:** `cd dashboard && npm ci && npm run build && cd ../backend && npm ci`
- **Deploy command:** `cd backend && npm run deploy`
- **Build secret:** `D1_DATABASE_ID`

### 3. Build & Pair the Android Agent

```bash
cd android
printf "sdk.dir=%s\n" "$HOME/Android/Sdk" > local.properties
./gradlew :app:assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Optional **Device Owner** provisioning (requires a device with no existing accounts configured):

```bash
./scripts/setup_device_owner.sh
# or directly:
adb shell dpm set-device-owner com.krinry.phonepully/.receivers.AdminReceiver
```

Open the app, tap **Scan Pairing QR**, and scan the one-time QR code generated from your parent dashboard (`/pair`). Confirm the server origin before pairing completes.

---

## Local Development & Verification

```bash
# Dashboard typecheck & production build
cd dashboard && npm ci && npm run typecheck && npm run build

# Backend migrations, typecheck, dry-run & tests
cd ../backend && npm ci
npx wrangler d1 migrations apply DB --local
npm run typecheck && npm run dry-run && npm test
```

More backend details are in [backend/README.md](./backend/README.md) and Android agent notes are in [android/CLOUDFLARE_MIGRATION.md](./android/CLOUDFLARE_MIGRATION.md).

---

## Security & Privacy

- **Zero hardcoded credentials:** Sensitive config lives only in Wrangler secrets, environment variables, and Android Keystore-backed `EncryptedSharedPreferences`.
- **Fail-closed storage:** Device pairing fails if Android Keystore encryption is unavailable; no plaintext fallback is used.
- **Hashed tokens & rate limiting:** Pairing codes expire in 10 minutes, device tokens are SHA-256 hashed in D1, and `/api/pairing/*` (20 req/min) and `/api/devices/:id/commands` (60 req/min) are rate limited.
- **Report vulnerabilities privately** via GitHub Security Advisories — see [SECURITY.md](./SECURITY.md).

---

## Contributing

Contributions, bug reports, and documentation improvements are welcome! Please read [CONTRIBUTING.md](./CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) before opening a pull request.

---

## License

Licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)** — see [LICENSE](./LICENSE).

Choosing **AGPL-3.0** ensures that anyone who modifies and hosts Phone Pully as a network service (including on Cloudflare Workers or other cloud platforms) must also share their modified source code under the same open-source license.
