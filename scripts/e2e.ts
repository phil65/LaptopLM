// `bun e2e [Playwright options]`: the Playwright tests against a production server with
// its own database and file storage, created here and removed however the run ends. The
// worker runs too, on the same database and storage, with mock models and a docler mock,
// so sources are ingested as on the server.
//
// Here and not in Playwright's globalSetup: Playwright's runner is Node, and src/lib/db
// is Bun-only (Bun.sql). And the web server, which needs the database's URL, starts
// before globalSetup runs.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { E2E_EXAMPLE } from "../e2e/example-notebook";
import { convertResponse, json, startDoclerMock } from "../test/docler-mock";
import { startE2eSite } from "../test/e2e-site";
import { startSentrySink } from "../test/sentry-sink";

import { closeDb } from "@/lib/db";
import { createDatabase, databaseUrl, dropDatabase } from "@/lib/db/admin";
import { runMigrations } from "@/lib/db/migrate";
import { seedExample, waitUntilSettled } from "@/lib/examples/seed";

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

// The worker's output, shown when the run fails: interleaved with Playwright's it would
// bury the test results.
const workerLog: string[] = [];
function keepWorkerOutput(chunk: Buffer): void {
  // Timed, to read it next to Playwright's trace.
  workerLog.push(`[${new Date().toISOString().slice(11, 23)}] ${chunk.toString()}`);
}

function startWorker(env: Record<string, string>): ChildProcess {
  const child = spawn(
    "bun",
    ["--no-env-file", "--preload", "./src/bun-preload.ts", "src/worker/index.ts"],
    {
      stdio: ["ignore", "pipe", "pipe"],
      // Only what the run sets: .env.local's key or docler must not reach it.
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        // As on the server (compose), where `next start` runs the app too.
        NODE_ENV: "production",
        ...env,
      },
    },
  );
  child.stdout.on("data", keepWorkerOutput);
  child.stderr.on("data", keepWorkerOutput);
  child.on("exit", (code, signal) =>
    workerLog.push(`worker exited: ${code ?? signal}\n`),
  );
  return child;
}

// The run's example notebook, through the seed's own code; the worker ingests it.
async function seedE2eExample(): Promise<void> {
  await seedExample(E2E_EXAMPLE, {
    download: () => Promise.reject(new Error("No network in the E2E run")),
    localFile: () => Promise.resolve(null),
    repoFile: (path) => readFile(path, "utf8"),
    log: () => {},
  });
  const settled = await waitUntilSettled(E2E_EXAMPLE.id, {
    timeoutMs: 60_000,
    pollMs: 200,
  });
  if (!settled)
    throw new Error("The E2E example notebook wasn't ingested within a minute");
}

// SIGTERM, as compose stops it: it releases its job and exits. Killed if it hangs.
async function stopWorker(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  await exited;
  clearTimeout(timer);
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
let worker: ChildProcess | undefined;
// docler converts PDFs and Office files; its mock answers each with a document of its
// own (the same text twice would be refused as a duplicate source).
const docler = await startDoclerMock();
let converted = 0;
docler.reply((request, res) => {
  converted++;
  json(
    res,
    200,
    convertResponse(
      `# Converted document ${converted}\n\n${request.fileSize} bytes, converted by ` +
        "the E2E run's docler mock.",
    ),
  );
});
// The web the mock search finds (test/e2e-site.ts): its pages ingest as URL sources.
const site = await startE2eSite();
// Rustrak's stand-in: the app reports to it, and so does the browser, through the app's
// tunnel (e2e/browser-errors.e2e.ts).
const sentry = await startSentrySink();
try {
  storageDir = await mkdtemp(join(tmpdir(), "laptoplm-e2e-"));
  const url = databaseUrl(serverUrl, name);
  process.env.DATABASE_URL = url;
  await runMigrations();
  worker = startWorker({
    DATABASE_URL: url,
    STORAGE_DIR: storageDir,
    AI_MOCK: "1",
    DOCLER_URL: docler.url,
    E2E_SITE_PORT: String(site.port),
  });
  await seedE2eExample();
  await closeDb();
  status = await runPlaywright({
    E2E_DATABASE_URL: url,
    E2E_STORAGE_DIR: storageDir,
    E2E_PORT: String(await freePort()),
    E2E_SITE_PORT: String(site.port),
    E2E_SENTRY_PORT: String(sentry.port),
  });
} finally {
  if (worker) await stopWorker(worker);
  if (status !== 0 && workerLog.length > 0) {
    console.error(
      `\n--- worker output ---\n${workerLog.join("")}--- end of worker output ---`,
    );
  }
  await docler.close();
  await site.close();
  await sentry.close();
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
