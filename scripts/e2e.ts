// `bun e2e [Playwright options]`: the Playwright tests against a production server with
// its own database and file storage, created here and removed however the run ends.
//
// Here and not in Playwright's globalSetup: Playwright's runner is Node, and src/lib/db
// is Bun-only (Bun.sql). And the web server, which needs the database's URL, starts
// before globalSetup runs.
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { closeDb } from "@/lib/db";
import { createDatabase, databaseUrl, dropDatabase } from "@/lib/db/admin";
import { runMigrations } from "@/lib/db/migrate";

// The server to create the database on: DATABASE_URL's (CI's service), else compose.dev.yml's.
const serverUrl =
  process.env.DATABASE_URL || "postgres://postgres:dev@127.0.0.1:5433/laptoplm";
const name = `laptoplm_e2e_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;

// A port nobody holds: a dev server (3000) or another runner's job on the same machine.
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function runPlaywright(env: Record<string, string>): Promise<number> {
  const child = spawn("bunx", ["playwright", "test", ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  // Ctrl-C reaches Playwright too (one process group): it stops the server and the
  // browser, and this script drops the database once it has exited. A SIGTERM comes to
  // this process alone; it's passed on as SIGINT, since on SIGTERM Playwright exits
  // without stopping the server.
  process.on("SIGINT", () => {});
  process.on("SIGTERM", () => child.kill("SIGINT"));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

try {
  await createDatabase(serverUrl, name);
} catch (error) {
  let host = "DATABASE_URL";
  try {
    host = new URL(serverUrl).host;
  } catch {
    // An unparseable URL: the original error says so.
  }
  console.error(
    `bun e2e needs Postgres at ${host} (docker compose -f compose.dev.yml up -d)`,
  );
  throw error;
}

let status = 1;
// The run's uploads: nothing left from an earlier run, nothing shared with one at the
// same time.
let storageDir: string | undefined;
try {
  storageDir = await mkdtemp(join(tmpdir(), "laptoplm-e2e-"));
  const url = databaseUrl(serverUrl, name);
  process.env.DATABASE_URL = url;
  await runMigrations();
  await closeDb();
  status = await runPlaywright({
    E2E_DATABASE_URL: url,
    E2E_STORAGE_DIR: storageDir,
    E2E_PORT: String(await freePort()),
  });
} finally {
  await closeDb();
  await dropDatabase(serverUrl, name).catch((error: unknown) => {
    console.error(`Could not drop ${name}:`, error);
  });
  if (storageDir) {
    await rm(storageDir, { recursive: true, force: true }).catch((error: unknown) => {
      console.error(`Could not remove ${storageDir}:`, error);
    });
  }
}
process.exit(status);
