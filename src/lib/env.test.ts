import { describe, expect, test } from "bun:test";

import { parseEnv, schemas } from "./env";

const AUTH = {
  BETTER_AUTH_SECRET: "x".repeat(32),
  BETTER_AUTH_URL: "https://laptoplm.example",
  GITHUB_CLIENT_ID: "id",
  GITHUB_CLIENT_SECRET: "secret",
};

// Compose passes `X=${X:-}` and a `.env` may hold `X=`: both arrive as "".
describe("an empty variable counts as unset", () => {
  test("defaults apply", () => {
    expect(parseEnv("storage", schemas.storage, { STORAGE_DIR: "" })).toEqual({
      STORAGE_DIR: "./.data/files",
    });
    expect(
      parseEnv("auth", schemas.auth, { ...AUTH, GUEST_SIGNINS_PER_HOUR: "" })
        .GUEST_SIGNINS_PER_HOUR,
    ).toBe(5);
  });

  test("optional ones stay unset", () => {
    expect(
      parseEnv("observability", schemas.observability, {
        SENTRY_DSN: "",
        APP_COMMIT: "",
        NODE_ENV: "",
      }),
    ).toEqual({});
  });

  test("required ones are missing", () => {
    expect(() => parseEnv("database", schemas.database, { DATABASE_URL: "" })).toThrow(
      /Invalid database environment/,
    );
    expect(() =>
      parseEnv("auth", schemas.auth, { ...AUTH, GITHUB_CLIENT_ID: "" }),
    ).toThrow(/GITHUB_CLIENT_ID/);
  });
});

test("set values are validated as before", () => {
  expect(
    parseEnv("auth", schemas.auth, { ...AUTH, GUEST_SIGNINS_PER_HOUR: "1000" })
      .GUEST_SIGNINS_PER_HOUR,
  ).toBe(1000);
  expect(() =>
    parseEnv("auth", schemas.auth, { ...AUTH, GUEST_SIGNINS_PER_HOUR: "0" }),
  ).toThrow(/Invalid auth environment/);
  expect(parseEnv("storage", schemas.storage, { STORAGE_DIR: "/data/files" })).toEqual({
    STORAGE_DIR: "/data/files",
  });
  expect(() =>
    parseEnv("observability", schemas.observability, { APP_COMMIT: "not-a-sha" }),
  ).toThrow(/APP_COMMIT/);
});
