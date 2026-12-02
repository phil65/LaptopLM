import { afterAll, describe, expect, test } from "bun:test";

import {
  claimOutputJob,
  outputRow,
  setup,
  storageRoots,
  stored,
} from "../../../test/studio-outputs";

import { createRegistry, type JobDefinition } from "@/lib/jobs/registry";
import { runJob } from "@/lib/jobs/worker";

import { defineStudioJob } from "./job";
import { STUDIO_OUTPUT_TYPES } from "./options";
import { UNAVAILABLE, placeholderStudioJobs } from "./placeholder-job";
import { createStudioOutput } from "./queries";

const roots = storageRoots();
afterAll(roots.cleanUp);

async function run(definitions: JobDefinition[]) {
  const { user, notebook } = await setup();
  const output = await createStudioOutput(user.id, notebook.id, {
    type: "mind_map",
    options: {},
  });
  const job = await claimOutputJob(output.id);
  await runJob(job, {
    registry: createRegistry(definitions),
    signal: new AbortController().signal,
    abortGraceMs: 500,
  });
  return (await outputRow(output.id))!;
}

describe("placeholderStudioJobs", () => {
  test("one for each type without its own job", () => {
    const own = defineStudioJob("quiz", async () => ({ content: {} }));
    const jobs = placeholderStudioJobs([own]);
    expect(jobs.map((job) => job.type)).toEqual(
      STUDIO_OUTPUT_TYPES.filter((type) => type !== "quiz").map(
        (type) => `studio-${type.replaceAll("_", "-")}`,
      ),
    );
    // With the worker's own: no type twice.
    expect(() => createRegistry([own, ...jobs])).not.toThrow();
  });

  test("with mock models: ready with its stand-in content, title and file", async () => {
    const { root, storage } = roots.fresh();
    const row = await run(
      placeholderStudioJobs([], { stepMs: 1, mock: () => true, storage }),
    );
    expect(row).toMatchObject({
      status: "ready",
      title: "Mock mind map",
      content: { placeholder: true },
      error: null,
    });
    expect(row.files).toHaveLength(1);
    expect(row.files[0]).toMatchObject({ role: "image", contentType: "image/png" });
    expect(stored(root)).toHaveLength(1);
  });

  test("without: failed at once, saying it isn't available", async () => {
    const { root, storage } = roots.fresh();
    const row = await run(
      placeholderStudioJobs([], { stepMs: 1, mock: () => false, storage }),
    );
    expect(row).toMatchObject({ status: "failed", error: UNAVAILABLE });
    expect(stored(root)).toHaveLength(0);
  });
});
