import "server-only";

import { z } from "zod";

// Each area reads and validates its own variables on first use, never at import time:
// `next build` and unit tests then run without secrets, and a missing variable fails
// where it is needed, naming the area.
//
// An empty variable counts as unset, so defaults apply: compose passes
// `APP_COMMIT=${APP_COMMIT:-}`, and a `.env` may hold `STORAGE_DIR=`.
export const schemas = {
  database: z.object({
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  }),
  storage: z.object({
    // Relative to the working directory; the container sets /data/files (a volume).
    STORAGE_DIR: z.string().min(1).default("./.data/files"),
  }),
  auth: z.object({
    // Signs session cookies and encrypts OAuth tokens: `openssl rand -hex 32`.
    BETTER_AUTH_SECRET: z.string().min(32),
    // The public origin (OAuth callbacks, trusted origins): https://laptoplm.phil65.cloud.
    BETTER_AUTH_URL: z.url({ protocol: /^https?$/ }),
    GITHUB_CLIENT_ID: z.string().min(1),
    GITHUB_CLIENT_SECRET: z.string().min(1),
    // New guests per client IP and hour: guests can't be minted to get around the
    // per-user quotas. E2E runs set a high value.
    GUEST_SIGNINS_PER_HOUR: z.coerce.number().int().positive().default(5),
  }),
  observability: z.object({
    // Rustrak (Sentry protocol), server side only: http://<key>@rustrak:8080/<project> in
    // the containers. Unset, nothing is reported (development, CI, tests).
    SENTRY_DSN: z.url({ protocol: /^https?$/ }).optional(),
    // The deployed git commit (deploy.sh), the events' release.
    APP_COMMIT: z
      .string()
      .regex(/^[0-9a-f]{7,40}$/)
      .optional(),
    NODE_ENV: z.string().optional(),
  }),
};

export function parseEnv<T extends z.ZodType>(
  area: string,
  schema: T,
  env: Record<string, string | undefined>,
): z.output<T> {
  const set = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ""));
  const result = schema.safeParse(set);
  if (!result.success) {
    throw new Error(`Invalid ${area} environment: ${z.prettifyError(result.error)}`);
  }
  return result.data;
}

function lazyEnv<T extends z.ZodType>(area: string, schema: T): () => z.output<T> {
  let cached: z.output<T> | undefined;
  return () => {
    cached ??= parseEnv(area, schema, process.env);
    return cached;
  };
}

export const dbEnv = lazyEnv("database", schemas.database);
export const storageEnv = lazyEnv("storage", schemas.storage);
export const authEnv = lazyEnv("auth", schemas.auth);
export const observabilityEnv = lazyEnv("observability", schemas.observability);

export type AuthEnv = ReturnType<typeof authEnv>;
