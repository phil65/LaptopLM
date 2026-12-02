import { describe, expect, test } from "bun:test";

import { APICallError, NoSpeechGeneratedError } from "ai";

import type { SpeechOptions } from "@/lib/ai";
import { JobError } from "@/lib/jobs/registry";

import type { ScriptPart } from "./script";
import { MESSAGES, speakPart, speechRequest, VOICES, type Speak } from "./speech";

const part: ScriptPart = {
  chars: 0,
  lines: [
    { speaker: "host", text: "Plates move.", style: "" },
    { speaker: "guest", text: "Really?", style: "surprised" },
  ],
};

const signal = () => new AbortController().signal;

function recording(answer: Uint8Array | Error = new Uint8Array([1, 2])) {
  const calls: SpeechOptions[] = [];
  const speak: Speak = async (request) => {
    calls.push(request);
    if (answer instanceof Error) throw answer;
    return { audio: answer };
  };
  return { calls, speak };
}

// What generateSpeech throws for an answer without audio.
const empty = () =>
  new NoSpeechGeneratedError({
    responses: [{ timestamp: new Date(0), modelId: "tts", headers: undefined }],
  });

function apiError(statusCode: number, message = "nope") {
  return new APICallError({
    message,
    url: "https://example.invalid",
    requestBodyValues: {},
    statusCode,
    isRetryable: statusCode >= 500 || statusCode === 429,
  });
}

describe("speechRequest", () => {
  test("two hosts: a turn per line with its speaker, two distinct voices", () => {
    const request = speechRequest(part, { format: "deep-dive", language: "en" });
    expect(request).toEqual({
      text: "",
      language: "en-US",
      maxRetries: 2,
      google: {
        turns: [
          {
            text: "Plates move.",
            speechMetadata: {
              speaker: "host",
              style: "warm, lively podcast conversation",
            },
          },
          {
            text: "Really?",
            speechMetadata: {
              speaker: "guest",
              style: "warm, lively podcast conversation; surprised",
            },
          },
        ],
        multiSpeakerVoiceConfig: {
          speakerVoiceConfigs: [
            {
              speaker: "host",
              voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } },
            },
            {
              speaker: "guest",
              voiceConfig: { prebuiltVoiceConfig: { voiceName: "Puck" } },
            },
          ],
        },
      },
    });
    expect(VOICES.host).not.toBe(VOICES.guest);
  });

  test("the style follows the format", () => {
    const styles = (["critique", "debate"] as const).map(
      (format) =>
        speechRequest(part, { format, language: "en" }).google?.turns?.[0]?.speechMetadata
          ?.style,
    );
    expect(styles).toEqual([
      "thoughtful, analytical review",
      "spirited but respectful debate",
    ]);
  });

  test("The Brief: one voice, no speaker names, no multi-speaker config", () => {
    const brief: ScriptPart = { chars: 0, lines: [part.lines[0]!] };
    const request = speechRequest(brief, { format: "brief", language: "de" });
    expect(request).toEqual({
      text: "",
      language: "de-DE",
      maxRetries: 2,
      voice: "Kore",
      google: {
        turns: [
          { text: "Plates move.", speechMetadata: { style: "clear, calm briefing" } },
        ],
      },
    });
  });
});

describe("speakPart", () => {
  test("the WAV of the call, with the job's signal and a timeout", async () => {
    const wav = new Uint8Array([0x52, 0x49, 0x46, 0x46]);
    const { calls, speak } = recording(wav);
    const audio = await speakPart(
      part,
      { format: "deep-dive", language: "en", signal: signal() },
      { speak },
    );
    expect(audio).toBe(wav);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.abortSignal).toBeInstanceOf(AbortSignal);
    expect(calls[0]!.abortSignal!.aborted).toBe(false);
  });

  test("a rate limit or server error: retryable, with the job's words", async () => {
    for (const status of [429, 503]) {
      const { speak } = recording(apiError(status));
      // oxlint-disable-next-line no-await-in-loop -- one status after the other
      const error = await speakPart(
        part,
        { format: "deep-dive", language: "en", signal: signal() },
        { speak },
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(JobError);
      expect(error).toMatchObject({ message: MESSAGES.busy, retryable: true });
    }
  });

  test("a request refused for its input: not retried", async () => {
    const { speak } = recording(apiError(400, "Request contains an invalid argument"));
    const error = await speakPart(
      part,
      { format: "deep-dive", language: "en", signal: signal() },
      { speak },
    ).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ message: MESSAGES.rejected, retryable: false });
  });

  test("an abort of the job goes up as it is, also when the call already answered", async () => {
    const controller = new AbortController();
    const reason = new Error("shutdown");
    const speak: Speak = async () => {
      controller.abort(reason);
      return { audio: new Uint8Array([1]) };
    };
    const error = await speakPart(
      part,
      { format: "deep-dive", language: "en", signal: controller.signal },
      { speak },
    ).catch((caught: unknown) => caught);
    expect(error).toBe(reason);
  });

  test("an answer without audio is asked for once more, then refused for good", async () => {
    let calls = 0;
    const once: Speak = async () => {
      calls++;
      if (calls === 1) throw empty();
      return { audio: new Uint8Array([7]) };
    };
    const options = { format: "deep-dive" as const, language: "en" as const };
    expect(
      await speakPart(part, { ...options, signal: signal() }, { speak: once }),
    ).toEqual(new Uint8Array([7]));
    expect(calls).toBe(2);

    calls = 0;
    const never: Speak = async () => {
      calls++;
      throw empty();
    };
    const error = await speakPart(
      part,
      { ...options, signal: signal() },
      { speak: never },
    ).catch((caught: unknown) => caught);
    expect(calls).toBe(2);
    expect(error).toBeInstanceOf(JobError);
    expect(error).toMatchObject({ message: MESSAGES.rejected, retryable: false });
  });
});
