# Contributing to Phone Pully

Thank you for helping improve **Phone Pully**! All contributions are welcome, from bug fixes and security hardening to documentation and UI improvements.

## Getting Started

1. Fork the repository and create a branch from `main`:
   ```bash
   git checkout -b feat/your-feature-name
   ```
2. Install dependencies and run local verification:
   ```bash
   # Dashboard
   cd dashboard
   npm ci
   npm run typecheck
   npm run build

   # Backend
   cd ../backend
   npm ci
   npx wrangler d1 migrations apply DB --local
   npm run typecheck
   npm run dry-run
   npm test
   ```
3. For Android changes, build locally with JDK 17 and Android SDK 34:
   ```bash
   cd android
   ./gradlew :app:assembleDebug
   ```

## Guidelines

- **Never commit secrets or personal data:** Do not commit `.env*`, `.dev.vars`, `google-services.json`, keystores (`*.jks`, `*.keystore`), real Cloudflare account IDs, D1 database UUIDs, or personal emails.
- **Keep migrations aligned:** When updating `backend/drizzle/` or `backend/wrangler.jsonc`, keep `backend/wrangler.test.jsonc` aligned so local tests stay accurate.
- **Write focused commits:** Use clear, conventional commit messages (`feat:`, `fix:`, `docs:`, `chore:`, `security:`).
- **Security bugs:** Never disclose security vulnerabilities in public issues or pull requests. Follow [SECURITY.md](./SECURITY.md).

## License

By contributing to Phone Pully, you agree that your contributions will be licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)** — see [LICENSE](./LICENSE).
