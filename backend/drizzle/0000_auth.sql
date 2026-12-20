-- Better Auth core tables. Apply before 0001_domain.sql.
CREATE TABLE "user" (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, "emailVerified" INTEGER NOT NULL DEFAULT 0, image TEXT, "createdAt" INTEGER NOT NULL, "updatedAt" INTEGER NOT NULL);
CREATE TABLE session (id TEXT PRIMARY KEY NOT NULL, "expiresAt" INTEGER NOT NULL, token TEXT NOT NULL UNIQUE, "createdAt" INTEGER NOT NULL, "updatedAt" INTEGER NOT NULL, "ipAddress" TEXT, "userAgent" TEXT, "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE);
CREATE INDEX idx_session_user ON session("userId");
CREATE TABLE account (id TEXT PRIMARY KEY NOT NULL, "accountId" TEXT NOT NULL, "providerId" TEXT NOT NULL, "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE, "accessToken" TEXT, "refreshToken" TEXT, "idToken" TEXT, "accessTokenExpiresAt" INTEGER, "refreshTokenExpiresAt" INTEGER, scope TEXT, password TEXT, "createdAt" INTEGER NOT NULL, "updatedAt" INTEGER NOT NULL);
CREATE INDEX idx_account_user ON account("userId");
CREATE TABLE verification (id TEXT PRIMARY KEY NOT NULL, identifier TEXT NOT NULL, value TEXT NOT NULL, "expiresAt" INTEGER NOT NULL, "createdAt" INTEGER NOT NULL, "updatedAt" INTEGER NOT NULL);
CREATE INDEX idx_verification_identifier ON verification(identifier);
