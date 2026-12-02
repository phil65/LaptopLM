import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

import { eq } from "drizzle-orm";

import {
  claimOutputJob,
  outputRow,
  setup,
  storageRoots,
  stored,
} from "../../../test/studio-outputs";

import { createAi } from "@/lib/ai";
import { mockModels } from "@/lib/ai/mock";
import { pcmToWav, SAMPLE_RATE } from "@/lib/audio/join";
import { MESSAGES as SPEECH_MESSAGES, speakPart } from "@/lib/audio/speech";
import { getDb, schema } from "@/lib/db";
import { createRegistry, JobError, type JobDefinition } from "@/lib/jobs/registry";
import { runJob } from "@/lib/jobs/worker";
import type { Deck } from "@/lib/presentation/deck";
import { generateDeck } from "@/lib/presentation/generate-deck";
import { findBrowser } from "@/lib/presentation/render";
import { createStudioOutput } from "@/lib/studio-outputs/queries";

import { videoContentSchema } from "./content";
import { VideoTooLongError, type EncodeResult } from "./encode";
import { MESSAGES, STEPS, videoJob, type VideoDeps } from "./job";
import { generateNarration } from "./narration";

const roots = storageRoots();
afterAll(roots.cleanUp);

const browser = await findBrowser().catch(() => null);
if (browser === null) {
  console.warn(
    "video/job.test.ts: no Chromium found: skipping the test that renders for real",
  );
}
const withBrowser = browser === null ? test.skip : test;

const DECK: Deck = {
  title: "Plate tectonics",
  language: "en",
  slides: [
    {
      kind: "title",
      heading: "Plate tectonics",
      subtitle: "How continents move",
      bullets: [],
      notes: "Welcome.",
      citations: [],
    },
    {
      kind: "content",
      heading: "Plates move",
      subtitle: "",
      bullets: ["A few centimetres a year"],
      notes: "They move slowly.",
      citations: [1],
    },
  ],
  citations: [],
};

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]);
const WAV = pcmToWav(new Uint8Array(SAMPLE_RATE * 2), {
  sampleRate: SAMPLE_RATE,
  channels: 1,
  bitsPerSample: 16,
});

function fakes(overrides: Partial<VideoDeps> = {}): VideoDeps {
  return {
    generateDeck: async () => DECK,
    generateNarration: async ({ deck }) => deck.slides.map((s) => `About ${s.heading}.`),
    renderSlides: async (_markdown, options) =>
      Array.from({ length: options.slideCount }, () => PNG),
    speak: async () => WAV,
    encode: async (segments): Promise<EncodeResult> => ({
      mp4: MP4,
      durationSeconds: segments.length * 2,
      segments: segments.map((_, i) => ({ startSeconds: i * 2, durationSeconds: 2 })),
    }),
    ...overrides,
  };
}

async function queued(options: Record<string, unknown> = {}) {
  const { user, notebook, source } = await setup();
  await getDb()
    .update(schema.source)
    .set({ markdown: "Plates move a few centimetres a year.", summary: "On plates." })
    .where(eq(schema.source.id, source.id));
  const output = await createStudioOutput(user.id, notebook.id, {
    type: "video",
    options,
  });
  return { output, source };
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

describe("the video job", () => {
  test("slides, narration, recordings, the MP4 and its poster; the transcript with times", async () => {
    const { root, storage } = roots.fresh();
    const { output, source } = await queued({ language: "de" });
    const steps: unknown[] = [];
    const definition = videoJob(
      fakes({
        speak: async (part, options) => {
          expect(options).toMatchObject({ format: "brief", language: "de" });
          expect(part.lines).toHaveLength(1);
          steps.push((await outputRow(output.id))!.progress);
          return WAV;
        },
      }),
      { storage },
    );
    expect(definition.type).toBe("studio-video");
    expect(await runOnce(output.id, definition)).toBe("done");

    const row = (await outputRow(output.id))!;
    expect(row).toMatchObject({ status: "ready", title: "Plate tectonics", error: null });
    expect(row.sourceIds).toEqual([source.id]);
    expect(
      row.files.map(({ role, contentType, index }) => ({ role, contentType, index })),
    ).toEqual([
      { role: "mp4", contentType: "video/mp4", index: undefined },
      { role: "png", contentType: "image/png", index: 0 },
    ]);
    expect(stored(root).toSorted()).toEqual(row.files.map((file) => file.key).toSorted());
    const content = videoContentSchema.parse(row.content);
    expect(content).toMatchObject({ language: "de", durationSeconds: 4 });
    expect(content.slides).toEqual([
      {
        heading: "Plate tectonics",
        narration: "About Plate tectonics.",
        startSeconds: 0,
        durationSeconds: 2,
        citations: [],
      },
      {
        heading: "Plates move",
        narration: "About Plates move.",
        startSeconds: 2,
        durationSeconds: 2,
        citations: [1],
      },
    ]);
    // Two recordings at once: each sees a recording step.
    expect(steps).toHaveLength(2);
    for (const step of steps) {
      expect((step as { step: string }).step).toMatch(/^Recording slide [12] of 2$/);
    }
  });

  test("a speech failure names the video", async () => {
    const { storage } = roots.fresh();
    const { output } = await queued();
    const definition = videoJob(
      fakes({
        speak: async () => {
          throw new JobError(SPEECH_MESSAGES.rejected, { retryable: false });
        },
      }),
      { storage },
    );
    expect(await runOnce(output.id, definition)).toBe("failed");
    expect(await outputRow(output.id)).toMatchObject({
      status: "failed",
      error: MESSAGES.speechRejected,
    });
  });

  test("too long: failed for good with the reason, no file left", async () => {
    const { root, storage } = roots.fresh();
    const { output } = await queued();
    const definition = videoJob(
      fakes({
        encode: async () => {
          throw new VideoTooLongError(900, 600);
        },
      }),
      { storage },
    );
    expect(await runOnce(output.id, definition)).toBe("failed");
    expect(await outputRow(output.id)).toMatchObject({
      error: MESSAGES.tooLong,
      files: [],
    });
    expect(stored(root)).toEqual([]);
  });

  test("the steps a user sees, in order", async () => {
    const { storage } = roots.fresh();
    const { output } = await queued();
    const seen: string[] = [];
    const record = async () => {
      seen.push((await outputRow(output.id))!.progress!.step);
    };
    const definition = videoJob(
      fakes({
        generateDeck: async () => {
          await record();
          return DECK;
        },
        generateNarration: async ({ deck }) => {
          await record();
          return deck.slides.map(() => "Text.");
        },
        renderSlides: async (_markdown, options) => {
          await record();
          return Array.from({ length: options.slideCount }, () => PNG);
        },
        concurrency: 1,
        encode: async (segments) => {
          await record();
          return fakes().encode!(segments, {});
        },
      }),
      { storage },
    );
    expect(await runOnce(output.id, definition)).toBe("done");
    expect(seen).toEqual([
      STEPS.slides,
      STEPS.narration,
      STEPS.rendering,
      STEPS.encoding,
    ]);
  });

  withBrowser(
    "with the mock models, Chromium and ffmpeg: a playable MP4",
    async () => {
      const { root, storage } = roots.fresh();
      const { output } = await queued();
      const ai = createAi(mockModels({ speechMs: 0 }));
      const definition = videoJob(
        {
          generateDeck: (options) =>
            generateDeck(options, { generate: (call) => ai.generateObject(call) }),
          generateNarration: (options) =>
            generateNarration(options, { generate: (call) => ai.generateObject(call) }),
          speak: (part, options) =>
            speakPart(part, options, { speak: (request) => ai.generateSpeech(request) }),
        },
        { storage },
      );
      expect(await runOnce(output.id, definition)).toBe("done");
      const row = (await outputRow(output.id))!;
      const content = videoContentSchema.parse(row.content);
      // The mock's small deck: a title slide and three content slides.
      expect(content.slides).toHaveLength(4);
      expect(stored(root)).toHaveLength(2);
      const mp4 = row.files.find((file) => file.role === "mp4")!;
      const streams = execFileSync("ffprobe", [
        "-v",
        "error",
        "-show_entries",
        "stream=codec_name,width,height",
        "-of",
        "csv=p=0",
        join(root, mp4.key),
      ]).toString();
      expect(streams).toContain("h264,1280,720");
      expect(streams).toContain("aac");
      const last = content.slides.at(-1)!;
      expect(last.startSeconds + last.durationSeconds).toBeCloseTo(
        content.durationSeconds,
        0,
      );
    },
    60_000,
  );
});
