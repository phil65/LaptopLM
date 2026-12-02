import { afterAll, describe, expect, test } from "bun:test";

import { readFileSync } from "node:fs";
import { join as joinPath } from "node:path";

import {
  addReadySource,
  claimOutputJob,
  outputRow,
  setup,
  storageRoots,
  stored,
} from "../../../test/studio-outputs";

import { createAi } from "@/lib/ai";
import { mockModels } from "@/lib/ai/mock";
import { getDb, schema } from "@/lib/db";
import { createRegistry, JobError, type JobDefinition } from "@/lib/jobs/registry";
import { runJob } from "@/lib/jobs/worker";
import type { StudioContext } from "@/lib/studio/context";
import { createStudioOutput, deleteStudioOutput } from "@/lib/studio-outputs/queries";

import { audioContentSchema } from "./content";
import { generateAudioScript, type ScriptOptions } from "./generate-script";
import { audioJob, inOrder, MESSAGES, STEPS, type AudioDeps } from "./job";
import type { AudioScript, ScriptPart } from "./script";
import { speakPart, type SpeakOptions } from "./speech";

// The audio overview's job on the studio output plumbing (task 5.1), with the real
// ffmpeg join (task 4.2). The mock models (AI_MOCK) make script and speech: the path E2E
// runs takes no network and gives a playable MP3.

const roots = storageRoots();
afterAll(roots.cleanUp);

const mockAi = createAi(mockModels());
const mockDeps: AudioDeps = {
  generateScript: (options) =>
    generateAudioScript(options, { generate: (call) => mockAi.generateObject(call) }),
  speak: (part, options) =>
    speakPart(part, options, { speak: (request) => mockAi.generateSpeech(request) }),
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const ZERO = Array.from({ length: schema.EMBEDDING_DIMENSIONS }, () => 0);
ZERO[0] = 1;

// A user's notebook with one ticked ready source that has a chunk, and an audio output
// of it, queued.
async function queued(options: Record<string, unknown> = {}) {
  const { user, notebook, source } = await setup();
  await getDb().insert(schema.chunk).values({
    notebookId: notebook.id,
    sourceId: source.id,
    position: 0,
    text: "Plates move a few centimetres a year.",
    embedding: ZERO,
    startOffset: 0,
    endOffset: 37,
  });
  const output = await createStudioOutput(user.id, notebook.id, {
    type: "audio",
    options,
  });
  return { user, notebook, source, output };
}

async function runOnce(
  outputId: string,
  definition: JobDefinition,
  errors: unknown[] = [],
) {
  const job = await claimOutputJob(outputId);
  return runJob(job, {
    registry: createRegistry([definition]),
    signal: new AbortController().signal,
    onError: (error) => errors.push(error),
    abortGraceMs: 500,
  });
}

const wav = (seconds: number) => {
  const { generateSpeech } = mockAi;
  return generateSpeech({ text: "x".repeat(Math.round(seconds * 15)) }).then(
    (speech) => speech.audio,
  );
};

const script = (lines: number): AudioScript => ({
  title: "Plates and volcanoes",
  lines: Array.from({ length: lines }, (_, index) => ({
    speaker: index % 2 === 0 ? ("host" as const) : ("guest" as const),
    // Long enough that each line is a part of its own (the parts' maximum is 4000).
    text: `${"Words and more words. ".repeat(140)}Line ${index + 1}.`,
    style: "",
  })),
});

const context = (overrides: Partial<StudioContext> = {}): StudioContext => ({
  mode: "chunks",
  text: "<passage-0123456789abcdef>[1] Rocks\nPlates move.\n</passage-0123456789abcdef>",
  passages: [
    {
      n: 1,
      sourceId: "00000000-0000-4000-8000-000000000001",
      sourceTitle: "Rocks",
      page: null,
      pageLabel: null,
      passage: "Plates move.",
    },
  ],
  boundary: "0123456789abcdef",
  sourceCount: 1,
  omitted: 0,
  ...overrides,
});

describe("the audio overview's job", () => {
  test("with the mock models: ready, a playable MP3, transcript and duration", async () => {
    const { root, storage } = roots.fresh();
    const { output, source } = await queued();
    const definition = audioJob(mockDeps, { storage });
    expect(definition.type).toBe("studio-audio");
    expect(await runOnce(output.id, definition)).toBe("done");

    const row = await outputRow(output.id);
    expect(row).toMatchObject({
      status: "ready",
      progress: null,
      error: null,
      sourceIds: [source.id],
      files: [{ role: "mp3", contentType: "audio/mpeg" }],
    });
    const content = audioContentSchema.parse(row!.content);
    expect(content).toMatchObject({ format: "deep-dive", language: "en" });
    expect(content.durationSeconds).toBeGreaterThan(0.5);
    expect(content.transcript.length).toBeGreaterThan(0);
    for (const line of content.transcript) expect(line.text).not.toBe("");

    // The stored file is an MP3 (an ID3 tag or a frame sync), the only file left.
    const [file] = row!.files;
    expect(stored(root)).toEqual([file!.key]);
    const bytes = readFileSync(joinPath(root, file!.key));
    expect(bytes.byteLength).toBe(file!.size);
    const id3 = bytes.subarray(0, 3).toString() === "ID3";
    const sync = bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0;
    expect(id3 || sync).toBe(true);
  });

  test("the options reach the script and the speech; progress per step and part", async () => {
    const { storage } = roots.fresh();
    const { output } = await queued({
      format: "debate",
      length: "short",
      language: "de",
      customize: "For students",
    });
    const scriptCalls: ScriptOptions[] = [];
    const speakCalls: { index: number; options: SpeakOptions }[] = [];
    const seen: (schema.StudioOutputProgress | null)[] = [];
    const parts = script(3);
    const deps: AudioDeps = {
      buildContext: async () => context(),
      generateScript: async (options) => {
        scriptCalls.push(options);
        seen.push((await outputRow(output.id))!.progress);
        return parts;
      },
      speak: async (part: ScriptPart, options) => {
        const index = parts.lines.findIndex((line) => line.text === part.lines[0]!.text);
        speakCalls.push({ index, options });
        return wav(0.5);
      },
      // One at a time: each part's progress can be seen before it is recorded.
      concurrency: 1,
      join: async (wavs, options) => {
        seen.push((await outputRow(output.id))!.progress);
        expect(wavs).toHaveLength(3);
        expect(options.signal).toBeInstanceOf(AbortSignal);
        return { mp3: new Uint8Array([0x49, 0x44, 0x33, 4]), durationSeconds: 1.5 };
      },
    };
    const definition = audioJob(
      {
        ...deps,
        speak: async (part, options) => {
          seen.push((await outputRow(output.id))!.progress);
          return deps.speak!(part, options);
        },
      },
      { storage },
    );
    expect(await runOnce(output.id, definition)).toBe("done");

    expect(scriptCalls).toHaveLength(1);
    expect(scriptCalls[0]).toMatchObject({
      format: "debate",
      length: "short",
      language: "de",
      customize: "For students",
      context: { boundary: "0123456789abcdef", sourceCount: 1 },
    });
    expect(speakCalls.map((call) => call.index)).toEqual([0, 1, 2]);
    expect(speakCalls[0]!.options).toMatchObject({ format: "debate", language: "de" });
    expect(seen).toEqual([
      { step: STEPS.script },
      { step: "Recording part 1 of 3", done: 0, total: 3 },
      { step: "Recording part 2 of 3", done: 1, total: 3 },
      { step: "Recording part 3 of 3", done: 2, total: 3 },
      { step: STEPS.mixing, done: 3, total: 3 },
    ]);
    const row = await outputRow(output.id);
    expect(row).toMatchObject({
      status: "ready",
      title: "Plates and volcanoes",
      sourceIds: ["00000000-0000-4000-8000-000000000001"],
    });
    expect(audioContentSchema.parse(row!.content)).toEqual({
      format: "debate",
      language: "de",
      durationSeconds: 1.5,
      transcript: parts.lines.map(({ speaker, text }) => ({ speaker, text })),
    });
  });

  // Review 4.3 #6: with two at once, the bar stood at 0 until the mixing.
  test("two parts at once: progress moves as a part finishes", async () => {
    const { storage } = roots.fresh();
    const { output } = await queued();
    const parts = script(2);
    const seen: (schema.StudioOutputProgress | null)[] = [];
    let call = 0;
    const definition = audioJob(
      {
        buildContext: async () => context(),
        generateScript: async () => parts,
        speak: async () => {
          call++;
          if (call === 2) return wav(0.3);
          // The first part is still recording when the second is done.
          await sleep(150);
          seen.push((await outputRow(output.id))!.progress);
          return wav(0.3);
        },
        join: async () => ({
          mp3: new Uint8Array([0x49, 0x44, 0x33]),
          durationSeconds: 1,
        }),
      },
      { storage },
    );
    expect(await runOnce(output.id, definition)).toBe("done");
    expect(seen).toEqual([{ step: "Recording part 2 of 2", done: 1, total: 2 }]);
  });

  test("no ticked source any more, or too long even as summaries: failed, not retried", async () => {
    for (const [built, message] of [
      [
        context({ mode: "empty", text: "", passages: [], sourceCount: 0 }),
        MESSAGES.noSources,
      ],
      [
        context({ mode: "summaries", text: "", passages: [], omitted: 3 }),
        MESSAGES.tooLarge,
      ],
    ] as const) {
      const { storage } = roots.fresh();
      // oxlint-disable-next-line no-await-in-loop -- one case after the other
      const { output } = await queued();
      let scripted = false;
      const definition = audioJob(
        {
          buildContext: async () => built,
          generateScript: async () => {
            scripted = true;
            return script(1);
          },
        },
        { storage },
      );
      // oxlint-disable-next-line no-await-in-loop -- one case after the other
      expect(await runOnce(output.id, definition)).toBe("failed");
      expect(scripted).toBe(false);
      // oxlint-disable-next-line no-await-in-loop -- one case after the other
      expect(await outputRow(output.id)).toMatchObject({
        status: "failed",
        error: message,
      });
    }
  });

  test("a part that fails stops the others; nothing is stored or joined", async () => {
    const { root, storage } = roots.fresh();
    const { output } = await queued();
    const parts = script(4);
    let joined = false;
    let started = 0;
    const aborted: boolean[] = [];
    const definition = audioJob(
      {
        buildContext: async () => context(),
        generateScript: async () => parts,
        speak: async (part, { signal }) => {
          if (part.lines[0]!.text === parts.lines[0]!.text) {
            throw new JobError("The audio overview couldn't be recorded.", {
              retryable: false,
            });
          }
          started++;
          // The sibling waits until the failure aborts it.
          if (!signal.aborted) {
            await new Promise((resolve) => {
              signal.addEventListener("abort", resolve, { once: true });
            });
          }
          aborted.push(signal.aborted);
          throw signal.reason;
        },
        join: async () => {
          joined = true;
          return { mp3: new Uint8Array([1]), durationSeconds: 1 };
        },
      },
      { storage },
    );
    expect(await runOnce(output.id, definition)).toBe("failed");
    // Two at once: the second part, if it started before the failure, was aborted; the
    // others never started.
    expect(started).toBeLessThanOrEqual(1);
    expect(aborted).toEqual(Array.from({ length: started }, () => true));
    expect(joined).toBe(false);
    expect(await outputRow(output.id)).toMatchObject({
      status: "failed",
      error: "The audio overview couldn't be recorded.",
      files: [],
    });
    expect(stored(root)).toEqual([]);
  });

  test("deleted while it records: it stops at the next part, stores nothing", async () => {
    const { root, storage } = roots.fresh();
    const { user, output } = await queued();
    const parts = script(3);
    let speeches = 0;
    let joined = false;
    const definition = audioJob(
      {
        buildContext: async () => context(),
        generateScript: async () => parts,
        concurrency: 1,
        speak: async () => {
          speeches++;
          await deleteStudioOutput(user.id, output.id, { storage });
          return wav(0.3);
        },
        join: async () => {
          joined = true;
          return { mp3: new Uint8Array([1]), durationSeconds: 1 };
        },
      },
      { storage },
    );
    expect(await runOnce(output.id, definition)).toBe("done");
    expect(speeches).toBe(1);
    expect(joined).toBe(false);
    expect(await outputRow(output.id)).toBeUndefined();
    expect(stored(root)).toEqual([]);
  });

  test("a second ticked source that the script reads is in its source IDs", async () => {
    const { storage } = roots.fresh();
    const { output, notebook, source } = await queued();
    const other = await addReadySource(notebook.id, { title: "Second" });
    await getDb().insert(schema.chunk).values({
      notebookId: notebook.id,
      sourceId: other.id,
      position: 0,
      text: "Volcanoes sit at plate boundaries.",
      embedding: ZERO,
      startOffset: 0,
      endOffset: 34,
    });
    expect(await runOnce(output.id, audioJob(mockDeps, { storage }))).toBe("done");
    expect((await outputRow(output.id))!.sourceIds.toSorted()).toEqual(
      [source.id, other.id].toSorted(),
    );
  });
});

describe("inOrder", () => {
  const never = new AbortController().signal;

  test("the results in the items' order, at most `limit` at once", async () => {
    let running = 0;
    let most = 0;
    const results = await inOrder([30, 5, 20, 1, 10], 2, never, async (ms, index) => {
      running++;
      most = Math.max(most, running);
      await sleep(ms);
      running--;
      return index * 10;
    });
    expect(results).toEqual([0, 10, 20, 30, 40]);
    expect(most).toBe(2);
  });

  test("the first failure aborts the others and is thrown once they have settled", async () => {
    const settled: number[] = [];
    const failure = new Error("first");
    const error = await inOrder([0, 1, 2, 3], 3, never, async (index, _i, signal) => {
      if (index === 0) {
        await sleep(5);
        throw failure;
      }
      await new Promise((resolve) => {
        signal.addEventListener("abort", resolve, { once: true });
      });
      await sleep(10);
      settled.push(index);
      throw new Error(`aborted ${index}`);
    }).catch((caught: unknown) => caught);
    expect(error).toBe(failure);
    // Parts 1 and 2 were running and have ended; part 3 never started.
    expect(settled.toSorted()).toEqual([1, 2]);
  });

  test("an aborted signal: nothing starts; aborted midway: its reason", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    let started = 0;
    const before = await inOrder([1, 2], 2, controller.signal, async () => {
      started++;
      return 0;
    }).catch((caught: unknown) => caught);
    expect(before).toMatchObject({ message: "stop" });
    expect(started).toBe(0);

    const midway = new AbortController();
    const after = await inOrder([1, 2, 3], 1, midway.signal, async (item) => {
      if (item === 1) midway.abort(new Error("shutdown"));
      return item;
    }).catch((caught: unknown) => caught);
    expect(after).toMatchObject({ message: "shutdown" });
  });

  test("a limit that isn't a positive integer is an error", async () => {
    expect(inOrder([1], 0, never, async () => 1)).rejects.toThrow(RangeError);
  });
});
