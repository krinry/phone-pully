# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in **Phone Pully**, please **do not open a public GitHub issue**.

Instead, report it privately using **GitHub Security Advisories** (`Security` tab → `Report a vulnerability` on this repository).

Please include:
- A clear description of the vulnerability and potential impact
- Affected component (`backend/`, `dashboard/`, or `android/`)
- Steps to reproduce or a minimal proof of concept
- Any suggested remediation, if known

You can expect an initial acknowledgment as soon as possible, and we will coordinate disclosure responsibly once a fix is ready.

## Security Architecture Highlights

- **No hardcoded secrets:** All runtime credentials (`BETTER_AUTH_SECRET`, Google OAuth keys, R2 S3 tokens, Cloudflare Realtime/TURN tokens, and `D1_DATABASE_ID`) are injected via environment variables or Wrangler secrets.
- **Multi-parent isolation:** Every dashboard API route validates the Better Auth session and verifies device ownership (`parent_id`) in D1.
- **Device identity:** Device Bearer tokens are stored in Android Keystore-backed `EncryptedSharedPreferences` (fail-closed, no plaintext fallback) and only SHA-256 hashes are persisted server-side.
- **Ephemeral pairing & rate limiting:** One-time pairing codes expire after 10 minutes, `/api/pairing/*` is limited to 20 req/min, and `/api/devices/:id/commands` is limited to 60 req/min.
- **Origin verification:** State-changing parent endpoints check the `Origin` header against `BETTER_AUTH_URL`.
- **Automatic retention:** A daily Cron trigger (`0 3 * * *`) prunes expired pairing codes, old telemetry/commands, expired RTC sessions, and R2 media objects.

## Lawful & Responsible Use

Phone Pully includes powerful mobile device management capabilities (Device Owner, Accessibility remote input, location tracking, DNS filtering, and live media). You must only install and operate it on devices you own or are legally authorized to manage, with clear notice and consent as required by applicable local laws.
