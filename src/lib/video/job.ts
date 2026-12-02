import "server-only";

import { inOrder } from "@/lib/audio/job";
import {
  MESSAGES as SPEECH_MESSAGES,
  speakPart,
  type SpeakOptions,
} from "@/lib/audio/speech";
import type { ScriptPart } from "@/lib/audio/script";
import { JobError } from "@/lib/jobs/registry";
import type { Deck } from "@/lib/presentation/deck";
import { generateDeck, type DeckOptions } from "@/lib/presentation/generate-deck";
import { deckToMarp, MarpCheckError, verifyMarp } from "@/lib/presentation/marp";
import {
  BrowserMissingError,
  renderSlideImages,
  type RenderOptions,
} from "@/lib/presentation/render";
import { buildStudioContext, type StudioContext } from "@/lib/studio/context";
import {
  defineStudioJob,
  type StudioJobOptions,
  type StudioRun,
} from "@/lib/studio-outputs/job";
import { OPTION_SCHEMAS } from "@/lib/studio-outputs/options";

import type { VideoContent } from "./content";
import {
  encodeVideo,
  VideoTooLongError,
  type EncodeOptions,
  type EncodeResult,
  type VideoSegment,
} from "./encode";
import { generateNarration, type NarrationOptions } from "./narration";

// The video overview's job (task 5.5): narrated slides, like NotebookLM's. The studio
// context, a short presentation (task 5.4's slides), a narration per slide, the slides
// rendered to PNGs (Marp, 1280 × 720), speech per slide (the audio overview's TTS, one
// voice), then ffmpeg joins each slide with its narration into one MP4. Stored: the MP4
// and the first slide's PNG (the player's poster); the content is the transcript per
// slide with its place in the video.

export const STEPS = {
  slides: "Writing the slides",
  narration: "Writing the narration",
  rendering: "Rendering the slides",
  recording: (slide: number, total: number) => `Recording slide ${slide} of ${total}`,
  encoding: "Making the video",
} as const;

export const MESSAGES = {
  noSources: "Tick at least one ready source for the video overview.",
  tooLarge: "The ticked sources are too long for a video overview. Tick fewer sources.",
  tooLong: "The video would be too long. Try again, or tick fewer sources.",
  noBrowser: "Slides can't be rendered on this server right now.",
  unexpected: "The video couldn't be made. Try again.",
  speechBusy: "Recording the video's narration failed, try again.",
  speechRejected: "The video's narration couldn't be recorded.",
} as const;

// As the audio overview: two recordings at once.
export const RECORDING_CONCURRENCY = 2;

export type VideoDeps = {
  buildContext?: (notebookId: string) => Promise<StudioContext>;
  generateDeck?: (options: DeckOptions) => Promise<Deck>;
  generateNarration?: (options: NarrationOptions) => Promise<string[]>;
  renderSlides?: (markdown: string, options: RenderOptions) => Promise<Uint8Array[]>;
  speak?: (part: ScriptPart, options: SpeakOptions) => Promise<Uint8Array>;
  encode?: (segments: VideoSegment[], options: EncodeOptions) => Promise<EncodeResult>;
  concurrency?: number;
};

// The audio overview's messages name it; the video's name the video.
function speechFailure(error: unknown): unknown {
  if (!(error instanceof JobError)) return error;
  const message =
    error.message === SPEECH_MESSAGES.busy
      ? MESSAGES.speechBusy
      : error.message === SPEECH_MESSAGES.rejected
        ? MESSAGES.speechRejected
        : error.message;
  return new JobError(message, {
    retryable: error.retryable,
    report: error.report,
    cause: error,
  });
}

/** The video overview's `run` for defineStudioJob; deps replace its steps in tests. */
export function videoRun(deps: VideoDeps = {}): StudioRun {
  const buildContext =
    deps.buildContext ?? ((notebookId: string) => buildStudioContext({ notebookId }));
  const makeDeck = deps.generateDeck ?? ((options: DeckOptions) => generateDeck(options));
  const narrate =
    deps.generateNarration ?? ((options: NarrationOptions) => generateNarration(options));
  const renderSlides = deps.renderSlides ?? renderSlideImages;
  const speak = deps.speak ?? ((part, options) => speakPart(part, options));
  const encode = deps.encode ?? encodeVideo;
  const concurrency = deps.concurrency ?? RECORDING_CONCURRENCY;

  return async (output, { signal, progress, store }) => {
    const options = OPTION_SCHEMAS.video.parse(output.options);
    const { language, customize } = options;

    await progress(STEPS.slides);
    const context = await buildContext(output.notebookId);
    if (context.mode === "empty") {
      throw new JobError(MESSAGES.noSources, { retryable: false });
    }
    if (context.passages.length === 0) {
      throw new JobError(MESSAGES.tooLarge, { retryable: false });
    }
    // A short deck: a video of a few minutes.
    const deck = await makeDeck({
      context,
      length: "short",
      language,
      customize,
      signal,
    });

    await progress(STEPS.narration);
    const narration = await narrate({ deck, language, customize, signal });
    if (narration.length !== deck.slides.length) {
      throw new Error("The narration doesn't match the slides");
    }

    const markdown = deckToMarp(deck);
    try {
      verifyMarp(markdown, deck.slides);
    } catch (error) {
      if (error instanceof MarpCheckError) {
        throw new JobError(MESSAGES.unexpected, {
          retryable: false,
          report: true,
          cause: error,
        });
      }
      throw error;
    }
    await progress(STEPS.rendering);
    let pngs: Uint8Array[];
    try {
      // Marp's slide size, the video's: nothing to scale.
      pngs = await renderSlides(markdown, {
        slideCount: deck.slides.length,
        signal,
        imageScale: 1,
      });
    } catch (error) {
      if (error instanceof BrowserMissingError) {
        throw new JobError(MESSAGES.noBrowser, {
          retryable: false,
          report: true,
          cause: error,
        });
      }
      throw error;
    }

    // One progress write after the other, as recordings start and finish.
    const total = narration.length;
    let done = 0;
    let started = 0;
    let reported = Promise.resolve();
    const report = (slideSignal: AbortSignal) => {
      const step = STEPS.recording(started, total);
      const counts = { done, total };
      reported = reported.then(() => {
        slideSignal.throwIfAborted();
        return progress(step, counts);
      });
      return reported;
    };
    const wavs = await inOrder(narration, concurrency, signal, async (text, index, s) => {
      started = Math.max(started, index + 1);
      await report(s);
      s.throwIfAborted();
      let wav: Uint8Array;
      try {
        wav = await speak(
          { lines: [{ speaker: "host", text, style: "" }], chars: text.length },
          // The Brief's one calm voice: a narrator.
          { format: "brief", language, signal: s },
        );
      } catch (error) {
        throw speechFailure(error);
      }
      done++;
      if (done < total) await report(s);
      return wav;
    });

    await progress(STEPS.encoding, { done: total, total });
    let video: EncodeResult;
    try {
      video = await encode(
        pngs.map((png, index) => ({ png, wav: wavs[index]! })),
        { signal },
      );
    } catch (error) {
      if (error instanceof VideoTooLongError) {
        throw new JobError(MESSAGES.tooLong, { retryable: false, cause: error });
      }
      throw error;
    }

    const file = await store(video.mp4, { role: "mp4", contentType: "video/mp4" });
    const poster = await store(pngs[0]!, {
      role: "png",
      contentType: "image/png",
      index: 0,
    });
    const content: VideoContent = {
      language,
      durationSeconds: video.durationSeconds,
      slides: deck.slides.map((slide, index) => ({
        heading: slide.heading,
        narration: narration[index]!,
        startSeconds: video.segments[index]!.startSeconds,
        durationSeconds: video.segments[index]!.durationSeconds,
        citations: slide.citations,
      })),
      citations: deck.citations,
    };
    return {
      content,
      files: [file, poster],
      title: deck.title,
      sourceIds: [...new Set(context.passages.map((passage) => passage.sourceId))],
    };
  };
}

export function videoJob(deps: VideoDeps = {}, options: StudioJobOptions = {}) {
  return defineStudioJob("video", videoRun(deps), options);
}
