# Cloudflare Agent Migration Status

Firebase has been **completely removed** from the Android agent (`firebase-database`, `firebase-firestore`, `firebase-auth`, `firebase-analytics`, and `firebase-messaging`).

## Implemented

- `CloudflareCredentials`: Keystore-backed `EncryptedSharedPreferences` storing HTTPS server origin, `device_id`, and revocable Bearer `device_token` (fails closed if Keystore is unavailable).
- `CloudflareSyncStore`: Local SQLite store for delta watermarks, command deduplication, policy & app-rule cache, today's per-app usage, pending intercepted notifications, and pending R2 thumbnail uploads.
- `CloudflareApi` & `DeviceSocketClient`: OkHttp REST + auto-reconnecting hibernating WebSocket transport for `/api/sync/batch`, `/api/device/policies`, `/api/media/*`, `/api/device/snapshot`, `/api/rtc/*`, `command_ack`, `rtc_state`, and `remote_input`.
- `CloudflareRuntime` & `CommandSyncService`: Foreground service executing `LOCK_DEVICE`, `UNLOCK_DEVICE`, `TRIGGER_ALARM`, `SYNC_ALL`, `CAPTURE_SNAPSHOT`, `SEND_SMS`, `START_SCREEN_SHARE`, and `STOP_SCREEN_SHARE`, plus periodic 10-minute delta sync and 60-second status heartbeats.
- `ScreenCaptureService` & `ScreenSharePermissionActivity`: Foreground service (`foregroundServiceType="mediaProjection"`) using `io.getstream:stream-webrtc-android:1.3.10` to publish a **30 fps WebRTC** screen track (`H.264/VP8` hardware encoder, `MAINTAIN_FRAMERATE`, 2.5 Mbps cap) to Cloudflare Realtime SFU after user `MediaProjection` consent.
- `NexusAccessibilityService`: Uses real full-screen window metrics (`currentWindowMetrics` / `getRealMetrics`) for 1:1 `TOUCH` / `SWIPE` (`50–2000ms`), `NAV`, `TYPE`, `takeScreenshot()` fallback, app blocking/daily limits, and anti-tamper Settings guard (active only when locked or Device Owner).
- `QrScannerActivity`: Parses `{ url, code }`, shows origin confirmation dialog, and claims one-time pairing codes via `POST /api/pairing/claim`.

## Operational Notes

- Android requires an explicit `MediaProjection` consent dialog whenever starting a new capture session; `ScreenSharePermissionActivity` handles this automatically when `START_SCREEN_SHARE` arrives or when tapping **Start** on row 7 in `MainActivity`.
- For live WebRTC to connect, configure the Worker with `RTC_EXPERIMENTAL=true` and the four Cloudflare Realtime secrets (`CLOUDFLARE_REALTIME_APP_ID`, `CLOUDFLARE_REALTIME_APP_SECRET`, `CLOUDFLARE_TURN_KEY_ID`, `CLOUDFLARE_TURN_API_TOKEN`). Without those, the dashboard falls back to Accessibility snapshots.
- Because Firebase (including FCM) is completely removed, background wakeup relies on the foreground WebSocket service and unrestricted battery permission.
