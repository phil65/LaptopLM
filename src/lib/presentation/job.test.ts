import { afterAll, describe, expect, test } from "bun:test";

import {
  addReadySource,
  claimOutputJob,
  jobsOf,
  outputRow,
  setup,
  storageRoots,
  stored,
} from "../../../test/studio-outputs";

import { createAi } from "@/lib/ai";
import { mockModels } from "@/lib/ai/mock";
import { getDb, schema } from "@/lib/db";
import { createRegistry, type JobDefinition } from "@/lib/jobs/registry";
import { runJob } from "@/lib/jobs/worker";
import { createStudioOutput } from "@/lib/studio-outputs/queries";
import { eq } from "drizzle-orm";

import { presentationContentSchema } from "./deck";
import type { GenerateDeck, RawDeck } from "./generate-deck";
import { definePresentationJob, MESSAGES, PPTX_TYPE, STEPS } from "./job";
import { BrowserMissingError, findBrowser, type renderDeck } from "./render";

const roots = storageRoots();
afterAll(roots.cleanUp);

const browser = await findBrowser().catch(() => null);
if (browser === null) {
  console.warn("job.test.ts: no Chromium found: skipping the test that renders for real");
}
const withBrowser = browser === null ? test.skip : test;

const RAW: RawDeck = {
  title: "Plate tectonics",
  subtitle: "How continents move",
  intro: "Welcome.",
  slides: [
    {
      heading: "Plates move",
      bullets: ["A few centimetres a year", "Driven by mantle convection"],
      notes: "Plates move slowly.",
      passages: [1, 99],
    },
    {
      heading: "Volcanoes",
      bullets: ["Most sit at plate boundaries"],
      notes: "",
      passages: [],
    },
  ],
};

const fixed: GenerateDeck = async () => RAW;

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const PDF = new TextEncoder().encode("%PDF-1.7 test");
const PPTX = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9]);

// The renderer's stand-in: one PNG per slide, and the steps it was asked for.
function fakeRender(steps: string[] = []): typeof renderDeck {
  return async (markdown, options) => {
    expect(markdown).toStartWith("---\nmarp: true");
    for (const step of ["slides", "pdf", "pptx"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- in order, as the real one
      await options.onStep?.(step);
      steps.push(step);
    }
    return {
      slides: Array.from({ length: options.slideCount }, () => PNG),
      pdf: PDF,
      pptx: PPTX,
    };
  };
}

async function queued(options: Record<string, unknown> = {}) {
  const { user, notebook, source } = await setup();
  await getDb()
    .update(schema.source)
    .set({ markdown: "Plates move a few centimetres a year.", summary: "On plates." })
    .where(eq(schema.source.id, source.id));
  const output = await createStudioOutput(user.id, notebook.id, {
    type: "presentation",
    options,
  });
  return { user, notebook, source, output };
}

async function runOnce(outputId: string, definition: JobDefinition) {
  const job = await claimOutputJob(outputId);
  return runJob(job, {
    registry: createRegistry([definition]),
    signal: new AbortController().signal,
    onError: () => {},
    abortGraceMs: 500,
  });
}

describe("the presentation job", () => {
  test("slides, then PNGs in order, a PDF and a PPTX; the deck and its Markdown kept", async () => {
    const { root, storage } = roots.fresh();
    const { output, source } = await queued({ length: "short", language: "de" });
    const steps: string[] = [];
    const definition = definePresentationJob({
      storage,
      generate: fixed,
      render: fakeRender(steps),
    });
    expect(definition.type).toBe("studio-presentation");
    expect(await runOnce(output.id, definition)).toBe("done");
    expect(steps).toEqual(["slides", "pdf", "pptx"]);

    const row = await outputRow(output.id);
    expect(row).toMatchObject({ status: "ready", title: "Plate tectonics", error: null });
    expect(row!.sourceIds).toEqual([source.id]);
    const content = presentationContentSchema.parse(row!.content);
    expect(content.language).toBe("de");
    expect(content.slides.map((slide) => [slide.kind, slide.heading])).toEqual([
      ["title", "Plate tectonics"],
      ["content", "Plates move"],
      ["content", "Volcanoes"],
    ]);
    // Passage 99 isn't in the context.
    expect(content.slides[1]!.citations).toEqual([1]);
    expect(content.citations.map((citation) => citation.sourceId)).toEqual([source.id]);
    expect(content.markdown).toContain("## Plates move");
    expect(content.markdown).toContain("⁠Plates move slowly.");

    expect(
      row!.files.map(({ role, index, contentType }) => ({ role, index, contentType })),
    ).toEqual([
      { role: "png", index: 0, contentType: "image/png" },
      { role: "png", index: 1, contentType: "image/png" },
      { role: "png", index: 2, contentType: "image/png" },
      { role: "pdf", index: undefined, contentType: "application/pdf" },
      { role: "pptx", index: undefined, contentType: PPTX_TYPE },
    ]);
    expect(stored(root).toSorted()).toEqual(
      row!.files.map((file) => file.key).toSorted(),
    );
  });

  test("the render's steps are the output's progress", async () => {
    const { storage } = roots.fresh();
    const { output } = await queued();
    const seen: unknown[] = [];
    const render: typeof renderDeck = async (markdown, options) => {
      const result = await fakeRender()(markdown, {
        ...options,
        onStep: async (step) => {
          await options.onStep?.(step);
          seen.push((await outputRow(output.id))!.progress);
        },
      });
      return result;
    };
    const definition = definePresentationJob({ storage, generate: fixed, render });
    expect(await runOnce(output.id, definition)).toBe("done");
    expect(seen).toEqual([
      { step: STEPS.slides, done: 0, total: 3 },
      { step: STEPS.pdf, done: 1, total: 3 },
      { step: STEPS.pptx, done: 2, total: 3 },
    ]);
  });

  test("no Chromium: failed for good with a message, reported, no file left", async () => {
    const { root, storage } = roots.fresh();
    const { output } = await queued();
    const definition = definePresentationJob({
      storage,
      generate: fixed,
      render: async () => {
        throw new BrowserMissingError("No Chromium found");
      },
    });
    expect(await runOnce(output.id, definition)).toBe("failed");
    expect(await outputRow(output.id)).toMatchObject({
      status: "failed",
      error: MESSAGES.noBrowser,
      files: [],
    });
    expect((await jobsOf(output.id)).map((job) => job.status)).toEqual(["failed"]);
    expect(stored(root)).toEqual([]);
  });

  test("no ticked ready source by the time it runs: failed with the reason", async () => {
    const { storage } = roots.fresh();
    const { output, source } = await queued();
    await getDb()
      .update(schema.source)
      .set({ selected: false })
      .where(eq(schema.source.id, source.id));
    const definition = definePresentationJob({
      storage,
      generate: fixed,
      render: fakeRender(),
    });
    expect(await runOnce(output.id, definition)).toBe("failed");
    expect(await outputRow(output.id)).toMatchObject({
      status: "failed",
      error: MESSAGES.noSources,
    });
  });

  withBrowser(
    "with the mock models and the real renderer (AI_MOCK's small deck)",
    async () => {
      const { root, storage } = roots.fresh();
      const { output, notebook } = await queued();
      await addReadySource(notebook.id, { title: "Second", markdown: "More text." });
      const ai = createAi(mockModels());
      const definition = definePresentationJob({
        storage,
        generate: (options) => ai.generateObject(options),
      });
      expect(await runOnce(output.id, definition)).toBe("done");
      const row = await outputRow(output.id);
      const content = presentationContentSchema.parse(row!.content);
      // The mock's deck: a title slide and three content slides, each citing passage 1.
      expect(content.slides).toHaveLength(4);
      expect(content.slides[1]!.citations).toEqual([1]);
      expect(row!.files.filter((file) => file.role === "png")).toHaveLength(4);
      expect(row!.files.map((file) => file.role).slice(-2)).toEqual(["pdf", "pptx"]);
      expect(stored(root)).toHaveLength(6);
    },
    60_000,
  );
});
