import "server-only";

import { setTimeout as sleep } from "node:timers/promises";

import { aiEnv } from "@/lib/env";
import { JobError, type JobDefinition } from "@/lib/jobs/registry";
import type { Storage } from "@/lib/storage";

import { defineStudioJob, type StudioRun } from "./job";
import { DEFAULT_TITLES, STUDIO_OUTPUT_TYPES, type StudioOutputType } from "./options";
import { studioJobType } from "./queries";

// A job for each studio output type that has none of its own yet (each type's task brings
// its job, src/worker/index.ts lists it, and its placeholder goes). With AI_MOCK (E2E,
// local work) it makes a stand-in in a few seconds, with progress and a file, so the
// studio panel's whole path (queued, running, ready, the fallback viewer, a file link)
// runs before the real jobs exist. Otherwise it fails the output at once with a message
// that says why, rather than leaving it to the reconciliation sweep's generic one.

export const UNAVAILABLE = "This kind of studio output isn't available yet.";

// 1×1 transparent PNG: a file for the fallback viewer's link.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

export type PlaceholderOptions = {
  // How long each of the two steps takes: long enough for the UI to show them.
  stepMs?: number;
  mock?: () => boolean;
  storage?: Storage;
};

function placeholderRun(type: StudioOutputType, options: PlaceholderOptions): StudioRun {
  const stepMs = options.stepMs ?? 2000;
  const mock = options.mock ?? (() => aiEnv().AI_MOCK);
  return async (_output, { signal, progress, store }) => {
    if (!mock()) throw new JobError(UNAVAILABLE, { retryable: false });
    await progress("Reading sources");
    await sleep(stepMs, undefined, { signal });
    await progress("Writing", { done: 1, total: 2 });
    await sleep(stepMs, undefined, { signal });
    const image = await store(new Uint8Array(PNG), {
      role: "image",
      contentType: "image/png",
    });
    return {
      content: { placeholder: true },
      files: [image],
      title: `Mock ${DEFAULT_TITLES[type].toLowerCase()}`,
    };
  };
}

/** Jobs for the studio output types that `defined` has no job for. */
export function placeholderStudioJobs(
  defined: readonly Pick<JobDefinition, "type">[],
  options: PlaceholderOptions = {},
): JobDefinition[] {
  const types = new Set(defined.map((definition) => definition.type));
  return STUDIO_OUTPUT_TYPES.filter((type) => !types.has(studioJobType(type))).map(
    (type) =>
      defineStudioJob(type, placeholderRun(type, options), { storage: options.storage }),
  );
}
