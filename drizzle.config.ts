import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/lib/db/schema.ts",
  out: "./drizzle",
  // `generate` doesn't connect; `migrate`, `push` and `studio` do.
  dbCredentials: {
    url: process.env.DATABASE_URL || "postgres://postgres:dev@127.0.0.1:5433/laptoplm",
  },
});
