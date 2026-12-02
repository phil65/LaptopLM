import "server-only";

import { JobError } from "@/lib/jobs/registry";
import { buildStudioContext, type StudioContext } from "@/lib/studio/context";
import {
  defineStudioJob,
  type StudioJobOptions,
  type StudioRun,
} from "@/lib/studio-outputs/job";
import { OPTION_SCHEMAS } from "@/lib/studio-outputs/options";

import type { AudioContent } from "./content";
import { generateAudioScript, type ScriptOptions } from "./generate-script";
import { joinToMp3, type JoinOptions, type JoinResult } from "./join";
import { splitScript, type AudioScript, type ScriptPart } from "./script";
import { speakPart, type SpeakOptions } from "./speech";

// The audio overview's job (the spec's Studio section, task 4.3): the studio context,
// the script, speech per part, the parts joined into one MP3, stored as the output's
// file; the content is the transcript and the duration. The user sees each step.

export const STEPS = {
  script: "Writing the script",
  recording: (part: number, total: number) => `Recording part ${part} of ${total}`,
  mixing: "Mixing",
} as const;

export const MESSAGES = {
  tooLarge: "The ticked sources are too long for an audio overview. Tick fewer sources.",
  noSources: "Tick at least one ready source for the audio overview.",
} as const;

// Parts recorded at once: a five-minute script is two or three parts, so two at once
// about halves the wait. More would only run into the TTS rate limits (a few requests a
// minute on Gemini's lower tiers) and pay for parts a failed sibling then throws away.
export const RECORDING_CONCURRENCY = 2;
// What a job costs at most: the script call (two attempts, ./generate-script.ts) and one
// TTS call per part (two to three parts, each with the SDK's retries); a failure the job
// retries (STUDIO_MAX_ATTEMPTS, 2) does all of it once more, the parts recorded before
// included: they live only in this run. Keeping them across attempts would need stored
// intermediates; with M6's budget it may be worth it.

export type AudioDeps = {
  buildContext?: (notebookId: string) => Promise<StudioContext>;
  generateScript?: (options: ScriptOptions) => Promise<AudioScript>;
  speak?: (part: ScriptPart, options: SpeakOptions) => Promise<Uint8Array>;
  join?: (parts: Uint8Array[], options: JoinOptions) => Promise<JoinResult>;
  concurrency?: number;
};

/** The audio overview's `run` for defineStudioJob; deps replace its steps in tests. */
export function audioRun(deps: AudioDeps = {}): StudioRun {
  const buildContext =
    deps.buildContext ?? ((notebookId: string) => buildStudioContext({ notebookId }));
  const generateScript =
    deps.generateScript ?? ((options) => generateAudioScript(options));
  const speak = deps.speak ?? ((part, options) => speakPart(part, options));
  const join = deps.join ?? joinToMp3;
  const concurrency = deps.concurrency ?? RECORDING_CONCURRENCY;

  return async (output, { signal, progress, store }) => {
    // Validated when the output was made; parsed again for the defaults and the type.
    const options = OPTION_SCHEMAS.audio.parse(output.options);
    const { format, language } = options;

    await progress(STEPS.script);
    const context = await buildContext(output.notebookId);
    if (context.mode === "empty") {
      throw new JobError(MESSAGES.noSources, { retryable: false });
    }
    // Not even the summaries fit the budget.
    if (context.passages.length === 0) {
      throw new JobError(MESSAGES.tooLarge, { retryable: false });
    }
    const script = await generateScript({
      context: {
        text: context.text,
        boundary: context.boundary,
        sourceCount: context.sourceCount,
      },
      format,
      length: options.length,
      language,
      customize: options.customize,
      signal,
    });
    signal.throwIfAborted();

    const parts = splitScript(script);
    const total = parts.length;
    let done = 0;
    // The highest part started: with two at once, the step names the later one.
    let started = 0;
    // One progress write after the other, as parts start and finish: two parts starting
    // together must not leave "part 1" over "part 2". None after a sibling failed.
    let reported = Promise.resolve();
    const report = (partSignal: AbortSignal) => {
      const step = STEPS.recording(started, total);
      const counts = { done, total };
      reported = reported.then(() => {
        partSignal.throwIfAborted();
        return progress(step, counts);
      });
      return reported;
    };
    const wavs = await inOrder(
      parts,
      concurrency,
      signal,
      async (part, index, partSignal) => {
        started = Math.max(started, index + 1);
        await report(partSignal);
        // A sibling may have failed while this part's progress was written.
        partSignal.throwIfAborted();
        const wav = await speak(part, { format, language, signal: partSignal });
        done++;
        // The bar moves as parts finish, not only as they start.
        if (done < total) await report(partSignal);
        return wav;
      },
    );

    await progress(STEPS.mixing, { done: total, total });
    const { mp3, durationSeconds } = await join(wavs, { signal });
    const file = await store(mp3, { role: "mp3", contentType: "audio/mpeg" });

    const content: AudioContent = {
      format,
      language,
      durationSeconds,
      transcript: script.lines.flatMap((line) => {
        const text = line.text.trim();
        return text === "" ? [] : [{ speaker: line.speaker, text }];
      }),
    };
    return {
      content,
      files: [file],
      title: script.title,
      // What the script was written from (a summary for a source counts as read).
      sourceIds: [...new Set(context.passages.map((passage) => passage.sourceId))],
    };
  };
}

/**
 * `work` for each item, at most `limit` at a time, the results in the items' order. The
 * first failure aborts the others (through the signal `work` gets) and is thrown once all
 * have settled, so nothing is still running when this returns or throws.
 */
export async function inOrder<T, R>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal,
  work: (item: T, index: number, signal: AbortSignal) => Promise<R>,
): Promise<R[]> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError("limit must be a positive integer");
  }
  signal.throwIfAborted();
  const failed = new AbortController();
  const local = AbortSignal.any([signal, failed.signal]);
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  let failure: { error: unknown } | undefined;

  async function worker() {
    while (!local.aborted && next < items.length) {
      const index = next++;
      try {
        // oxlint-disable-next-line no-await-in-loop -- each worker takes one item at a time
        results[index] = await work(items[index]!, index, local);
      } catch (error) {
        if (!failure) {
          failure = { error };
          failed.abort(error);
        }
        return;
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw failure.error;
  signal.throwIfAborted();
  return results;
}

export function audioJob(deps: AudioDeps = {}, options: StudioJobOptions = {}) {
  return defineStudioJob("audio", audioRun(deps), options);
}
