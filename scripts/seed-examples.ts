// `bun run seed:examples [options]`: creates or updates the example notebooks
// (src/lib/examples/definitions.ts) under their system user, and waits until the worker
// has ingested them. Idempotent: run it again after changing a definition.
//
// Needs DATABASE_URL and STORAGE_DIR (as the worker has them) and a running worker. On
// the server, in the worker's container (the image has this script and the repository
// files the examples use):
//
//   docker compose -p laptoplm exec laptoplm-worker bun run seed:examples
//
// Options:
//   --only <slug>     only this example (repeatable; slugs: see --help)
//   --reset <slug>    delete this example first and build it again ("all" for every one)
//   --studio          also make an audio overview, a mind map, a quiz, a presentation and
//                     a briefing doc per example (model costs)
//   --files <dir>     where PDFs are looked for when their download is refused
//                     (default: ./example-files); see EXAMPLES' `fileName`s
//   --no-wait         don't wait for ingestion
//   --timeout <min>   how long to wait per example (default 60)
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { closeDb } from "@/lib/db";
import { EXAMPLES } from "@/lib/examples/definitions";
import { download } from "@/lib/examples/download";
import {
  applyTitles,
  progress,
  seedExample,
  SEEDED_STUDIO_TYPES,
  seedReport,
  seedStudio,
  waitUntilSettled,
  type SeedDeps,
} from "@/lib/examples/seed";

const { values } = parseArgs({
  options: {
    only: { type: "string", multiple: true },
    reset: { type: "string", multiple: true },
    studio: { type: "boolean", default: false },
    files: { type: "string", default: "example-files" },
    "no-wait": { type: "boolean", default: false },
    timeout: { type: "string", default: "60" },
    help: { type: "boolean", default: false },
  },
});

const slugs = EXAMPLES.map((example) => example.slug);
if (values.help) {
  console.log(
    "bun run seed:examples [--only <slug>] [--reset <slug>|all] [--studio] " +
      "[--files <dir>] [--no-wait] [--timeout <minutes>]\n" +
      `Examples: ${slugs.join(", ")}`,
  );
  process.exit(0);
}
// "all" only for --reset: without --only, every example is seeded anyway.
for (const [slug, all] of [
  ...(values.only ?? []).map((name) => [name, false] as const),
  ...(values.reset ?? []).map((name) => [name, true] as const),
]) {
  if (!(all && slug === "all") && !slugs.includes(slug)) {
    console.error(`Unknown example "${slug}". Examples: ${slugs.join(", ")}`);
    process.exit(2);
  }
}
const timeoutMs = Number(values.timeout) * 60_000;
if (!(timeoutMs > 0)) {
  console.error("--timeout takes minutes, a number above 0");
  process.exit(2);
}
const filesDir = resolve(values.files);
const resets = new Set(values.reset ?? []);
const chosen = EXAMPLES.filter(
  (example) => values.only === undefined || values.only.includes(example.slug),
);

const deps: SeedDeps = {
  download,
  async localFile(fileName) {
    try {
      return new Uint8Array(await readFile(join(filesDir, fileName)));
    } catch {
      return null;
    }
  },
  repoFile: (path) => readFile(path, "utf8"),
  log: (line) => console.log(line),
};

let problems = 0;
try {
  for (const example of chosen) {
    console.log(`${example.slug}: ${example.title}`);
    // oxlint-disable-next-line no-await-in-loop -- one example after another (docler and the models take them one at a time anyway)
    const result = await seedExample(example, deps, {
      reset: resets.has("all") || resets.has(example.slug),
    });
    console.log(
      `  ${result.added.length} added, ${result.retried.length} retried, ` +
        `${result.removed.length} removed, ${result.kept} kept`,
    );
    for (const missing of result.missing) {
      console.error(`  missing: ${missing} (put its file into ${filesDir})`);
      problems++;
    }
    if (values["no-wait"]) continue;
    // oxlint-disable-next-line no-await-in-loop -- as above
    let settled = await waitUntilSettled(example.id, { timeoutMs, log: deps.log });
    if (settled) {
      // oxlint-disable-next-line no-await-in-loop -- as above
      await applyTitles(example);
      if (values.studio) {
        // oxlint-disable-next-line no-await-in-loop -- as above
        const { started, refused } = await seedStudio(example, SEEDED_STUDIO_TYPES);
        // oxlint-disable-next-line no-await-in-loop -- as above
        const report = await seedReport(example, "briefing");
        if (report === null) console.log("  studio: briefing doc ready");
        else refused.push(report);
        for (const reason of refused) {
          console.error(`  studio refused: ${reason}`);
          problems++;
        }
        if (started.length > 0) console.log(`  studio: ${started.join(", ")} started`);
        // A written briefing doc's note is indexed by the worker too.
        if (started.length > 0 || report === null) {
          // oxlint-disable-next-line no-await-in-loop -- as above
          settled = await waitUntilSettled(example.id, { timeoutMs, log: deps.log });
        }
      }
    }
    if (!settled) {
      console.error(
        `  not settled after ${values.timeout} minutes: is the worker running?`,
      );
      problems++;
      continue;
    }
    // oxlint-disable-next-line no-await-in-loop -- as above
    const state = await progress(example.id);
    for (const failed of state.failed) {
      console.error(`  failed: ${failed.title}: ${failed.error ?? "no reason given"}`);
      problems++;
    }
    for (const title of state.failedOutputs) {
      console.error(`  studio output failed: ${title} (--studio makes it again)`);
      problems++;
    }
    if (state.summary === "failed") {
      console.error("  the notebook summary failed (the next run asks for it again)");
      problems++;
    }
  }
} finally {
  await closeDb();
}
if (problems > 0) {
  console.error(`${problems} problem(s): run again to retry what failed.`);
  process.exit(1);
}
console.log("Done.");
