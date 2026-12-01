import "server-only";

import { z } from "zod";

// Each area reads and validates its own variables on first use, never at import time:
// `next build` and unit tests then run without secrets, and a missing variable fails
// where it is needed, naming the area.
function lazyEnv<T extends z.ZodType>(area: string, schema: T): () => z.output<T> {
  let cached: z.output<T> | undefined;
  return () => {
    if (cached === undefined) {
      const result = schema.safeParse(process.env);
      if (!result.success) {
        throw new Error(`Invalid ${area} environment: ${z.prettifyError(result.error)}`);
      }
      cached = result.data;
    }
    return cached;
  };
}

export const dbEnv = lazyEnv(
  "database",
  z.object({
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  }),
);

export const storageEnv = lazyEnv(
  "storage",
  z.object({
    // Relative to the working directory; the container sets /data/files (a volume).
    STORAGE_DIR: z.string().min(1).default("./.data/files"),
  }),
);

export const authEnv = lazyEnv(
  "auth",
  z.object({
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
);

export type AuthEnv = ReturnType<typeof authEnv>;

// Compose passes `APP_COMMIT=${APP_COMMIT:-}`, so "not set" can arrive as "".
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === "" ? undefined : value), schema.optional());

export const observabilityEnv = lazyEnv(
  "observability",
  z.object({
    // Rustrak (Sentry protocol), server side only: http://<key>@rustrak:8080/<project> in
    // the containers. Unset, nothing is reported (development, CI, tests).
    SENTRY_DSN: optional(z.url({ protocol: /^https?$/ })),
    // The deployed git commit (deploy.sh), the events' release.
    APP_COMMIT: optional(z.string().regex(/^[0-9a-f]{7,40}$/)),
    NODE_ENV: z.string().optional(),
  }),
);
