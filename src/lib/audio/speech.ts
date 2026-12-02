import "server-only";

import { NoSpeechGeneratedError } from "ai";

import { generateSpeech, type SpeechOptions } from "@/lib/ai";
import { modelFailure } from "@/lib/ingest/model-failure";
import { JobError } from "@/lib/jobs/registry";

import type { AudioFormat, AudioLanguage } from "./options";
import type { ScriptPart, Speaker } from "./script";

// The audio overview's speech (the spec's Studio section, step 2): one TTS call per part
// of the script (./script.ts splits it), with Gemini's structured transcript: each line a
// turn with its speaker and style. Two hosts are two prebuilt voices (multi-speaker); The
// Brief is one voice. The answer is a WAV file per part, joined later (./join.ts).

// Two voices that are easy to tell apart (Gemini's prebuilt voices: Kore firm, Puck
// upbeat), the same in every overview and both languages: Gemini's voices speak German
// too.
export const VOICES: Record<Speaker, string> = { host: "Kore", guest: "Puck" };

// The tone of the whole episode, before each line's own style: what the format sounds
// like. In English for either language: it directs the voice, it isn't spoken.
const FORMAT_STYLES: Record<AudioFormat, string> = {
  "deep-dive": "warm, lively podcast conversation",
  brief: "clear, calm briefing",
  critique: "thoughtful, analytical review",
  debate: "spirited but respectful debate",
};

// Gemini's language codes for speech (BCP 47). It also detects the language from the
// text; the code keeps a short German line from being read with English sounds.
const LANGUAGE_CODES: Record<AudioLanguage, string> = { en: "en-US", de: "de-DE" };

// A part is three to four minutes of speech at most (./script.ts); Gemini takes about a
// minute for that (measured, task 4.2). One deadline for the call and the SDK's retries
// (they share the signal): room for each of the three attempts to take two minutes. A
// slow call costs only time, a cut one costs the call.
export const SPEECH_TIMEOUT_MS = 360_000;
// The SDK's own retries of a call that failed with a rate limit or a server error (with
// backoff); a refused call costs nothing, so the default stays. The job's retry comes
// after.
const SPEECH_RETRIES = 2;
// An answer without audio (Gemini's TTS sometimes answers with nothing, and a safety
// block looks the same): this part is asked once more before the job gives up on it.
// Not retried as a job: that would write the script and record every part again for
// what most likely fails again.
const EMPTY_ANSWER_ATTEMPTS = 2;

export const MESSAGES = {
  busy: "Recording the audio overview failed, try again.",
  rejected: "The audio overview couldn't be recorded from this script.",
} as const;

export type SpeakOptions = {
  format: AudioFormat;
  language: AudioLanguage;
  signal: AbortSignal;
};

export type SpeechRequest = Omit<SpeechOptions, "abortSignal">;

function style(format: AudioFormat, line: string): string {
  return line === "" ? FORMAT_STYLES[format] : `${FORMAT_STYLES[format]}; ${line}`;
}

/** The TTS call for one part: its turns, voices and styles. */
export function speechRequest(
  part: ScriptPart,
  options: Pick<SpeakOptions, "format" | "language">,
): SpeechRequest {
  const { format, language } = options;
  const solo = format === "brief";
  return {
    // The turns replace the top-level text (the provider warns when both are set).
    text: "",
    language: LANGUAGE_CODES[language],
    maxRetries: SPEECH_RETRIES,
    ...(solo && { voice: VOICES.host }),
    google: {
      turns: part.lines.map((line) => ({
        text: line.text,
        // One voice: no speaker names, which only a multi-speaker call can resolve.
        speechMetadata: solo
          ? { style: style(format, line.style) }
          : { speaker: line.speaker, style: style(format, line.style) },
      })),
      ...(!solo && {
        multiSpeakerVoiceConfig: {
          speakerVoiceConfigs: (Object.keys(VOICES) as Speaker[]).map((speaker) => ({
            speaker,
            voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICES[speaker] } },
          })),
        },
      }),
    },
  };
}

export type Speak = (request: SpeechOptions) => Promise<{ audio: Uint8Array }>;

/**
 * One part's speech as a WAV file. A failed call comes back as the job's error
 * (modelFailure); an abort of `signal` as it is.
 */
export async function speakPart(
  part: ScriptPart,
  options: SpeakOptions,
  deps: { speak?: Speak } = {},
): Promise<Uint8Array> {
  const { signal } = options;
  const speak = deps.speak ?? generateSpeech;
  for (let attempt = 1; ; attempt++) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- a retry waits for the empty answer
      const { audio } = await speak({
        ...speechRequest(part, options),
        abortSignal: AbortSignal.any([signal, AbortSignal.timeout(SPEECH_TIMEOUT_MS)]),
      });
      signal.throwIfAborted();
      return audio;
    } catch (error) {
      if (!signal.aborted && NoSpeechGeneratedError.isInstance(error)) {
        if (attempt < EMPTY_ANSWER_ATTEMPTS) continue;
        console.warn("The speech model answered twice without audio", error);
        throw new JobError(MESSAGES.rejected, { retryable: false, cause: error });
      }
      throw modelFailure(error, MESSAGES, signal);
    }
  }
}
