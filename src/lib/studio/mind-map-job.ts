import "server-only";

import { JobError } from "@/lib/jobs/registry";
import { defineStudioJob, MESSAGES as STUDIO_MESSAGES } from "@/lib/studio-outputs/job";
import { mindMapOptions } from "@/lib/studio-outputs/options";

import { buildStudioContext, type StudioContextOptions } from "./context";
import { generateMindMap, MESSAGES, type GenerateMindMap } from "./mind-map";

// The mind map's studio job (task 5.2): the studio context of the output's notebook, the
// tree from the model, stored as the output's content (./mind-map-tree.ts). No files.

export type MindMapJobDeps = {
  generate?: GenerateMindMap;
  // Tests fix the boundary.
  context?: Omit<StudioContextOptions, "notebookId">;
};

export function createMindMapJob(deps: MindMapJobDeps = {}) {
  return defineStudioJob("mind_map", async (output, { signal, progress }) => {
    // Validated when the output was made; parsed again for the defaults and the cleaning.
    const parsed = mindMapOptions.safeParse(output.options);
    if (!parsed.success) {
      throw new JobError(STUDIO_MESSAGES.unexpected, {
        retryable: false,
        report: true,
        cause: parsed.error,
      });
    }
    const { language, customize } = parsed.data;

    await progress("Reading sources");
    const context = await buildStudioContext({
      ...deps.context,
      notebookId: output.notebookId,
    });
    if (context.mode === "empty") {
      throw new JobError(MESSAGES.noSources, { retryable: false });
    }

    await progress("Drawing the mind map");
    const content = await generateMindMap(
      { context, language, customize: customize || undefined, signal },
      { generate: deps.generate },
    );
    return {
      content,
      title: content.root.label,
      sourceIds: [...new Set(context.passages.map((passage) => passage.sourceId))],
    };
  });
}

export const mindMapJob = createMindMapJob();
