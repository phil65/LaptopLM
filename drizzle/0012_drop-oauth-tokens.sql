-- GitHub's tokens stored before the app stopped storing them (security review M7,
-- AUTH I-3; src/lib/auth/server.ts, databaseHooks). The app never used them.
UPDATE "account" SET "access_token" = NULL, "refresh_token" = NULL, "id_token" = NULL;
