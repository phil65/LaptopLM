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
