import { fileURLToPath } from "node:url";

import { migrate } from "drizzle-orm/bun-sql/migrator";

import { closeDb, getDb } from "./index";

// Resolved from this file, not the working directory: the test preload runs it too.
const migrationsFolder = fileURLToPath(new URL("../../../drizzle", import.meta.url));

export async function runMigrations(): Promise<void> {
  await migrate(getDb(), { migrationsFolder });
}

// `bun src/lib/db/migrate.ts` (`bun db:migrate`, the compose `migrate` service).
if (import.meta.main) {
  try {
    await runMigrations();
    await closeDb();
    console.log("Migrations applied.");
    // An open handle would keep the process, and the compose service, alive.
    process.exit(0);
  } catch (error) {
    console.error("Migration failed:", error);
    process.exit(1);
  }
}
