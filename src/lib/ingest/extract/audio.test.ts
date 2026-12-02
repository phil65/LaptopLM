import { afterAll, describe, expect, test } from "bun:test";

import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { APICallError } from "ai";

import type { GenerateObjectOptions } from "@/lib/ai";
import { JobError } from "@/lib/jobs/registry";
import type { SniffedType } from "@/lib/sniff";
import { LimitError } from "@/lib/usage/errors";
import { withUsage } from "@/lib/usage/scope";

import {
  AUDIO_MESSAGES,
  decodeAudio,
  minutesReached,
  parseProbe,
  parseSegmentList,
  piecesCues,
  transcribeAudio,
} from "./audio";
import type { AudioTranscript } from "./audio-transcript";
import { extract } from "./index";
import { ExtractionError } from "./meta";

const AUDIO = fileURLToPath(new URL("../../../../test/fixtures/audio/", import.meta.url));
const fixture = (name: string) => new Uint8Array(readFileSync(AUDIO + name));

const scratch = mkdtempSync(join(tmpdir(), "laptoplm-audio-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// An ffprobe that claims what it's told: a file whose header lies about its length.
function lyingProbe(duration: number): string {
  const path = join(scratch, `ffprobe-${duration}`);
  writeFileSync(
    path,
    `#!/bin/sh\necho '{"streams":[{"codec_type":"audio"}],"format":{"duration":"${duration}"}}'\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

async function failure(promise: Promise<unknown>): Promise<JobError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof JobError) return error;
    throw error;
  }
  throw new Error("expected a JobError");
}

type Call = GenerateObjectOptions<AudioTranscript>;

// A transcriber that answers each piece with two segments, the second 5 s in.
function transcriber(answer?: (call: Call, index: number) => AudioTranscript) {
  const calls: Call[] = [];
  let active = 0;
  let most = 0;
  const generate = async (call: Call): Promise<AudioTranscript> => {
    const index = calls.length;
    calls.push(call);
    active++;
    most = Math.max(most, active);
    await new Promise((resolve) => setTimeout(resolve, 20));
    active--;
    return (
      answer?.(call, index) ?? {
        segments: [
          { start: "00:00", text: `Piece ${index} begins.` },
          { start: "00:01", text: `Piece ${index} goes on.` },
        ],
      }
    );
  };
  return { generate, calls, most: () => most };
}

describe("parsing ffmpeg's answers", () => {
  test("ffprobe's JSON: the duration and whether there's audio", () => {
    expect(
      parseProbe(
        '{"streams":[{"codec_type":"video"},{"codec_type":"audio"}],"format":{"duration":"12.5"}}',
      ),
    ).toEqual({ duration: 12.5, hasAudio: true });
    expect(parseProbe('{"streams":[{"codec_type":"video"}],"format":{}}')).toEqual({
      duration: null,
      hasAudio: false,
    });
    expect(parseProbe("not json")).toEqual({ duration: null, hasAudio: false });
    expect(parseProbe("null")).toEqual({ duration: null, hasAudio: false });
  });

  test("the segment list, only our own names", () => {
    expect(
      parseSegmentList(
        "part-000.mp3,0.000000,600.008000\npart-001.mp3,600.008000,661.5\n",
      ),
    ).toEqual([
      { name: "part-000.mp3", start: 0, end: 600.008 },
      { name: "part-001.mp3", start: 600.008, end: 661.5 },
    ]);
    for (const csv of ["../etc/passwd,0,1", "part-000.mp3,5,1", "part-000.mp3,a,b"]) {
      expect(() => parseSegmentList(csv)).toThrow();
    }
  });
});

describe("piecesCues", () => {
  test("times on the recording's clock, within the piece, never backwards", () => {
    const cues = piecesCues(
      { start: 600, end: 660 },
      {
        segments: [
          { start: "00:02", text: "First." },
          { start: "garbled", text: "Second." },
          { start: "00:01", text: "Third, earlier than the first." },
          { start: "09:00", text: "Past the end." },
          { start: "00:30", text: "   " },
        ],
      },
    );
    expect(cues).toEqual([
      { start: 602, text: "First." },
      { start: 602, text: "Second." },
      { start: 602, text: "Third, earlier than the first." },
      { start: 660, text: "Past the end." },
    ]);
  });
});

describe("decodeAudio", () => {
  test.each([
    ["mp3", "tone.mp3"],
    ["mp3", "tone-noid3.mp3"],
    ["m4a", "tone.m4a"],
    ["wav", "tone.wav"],
    ["ogg", "tone.ogg"],
    ["webm", "tone.webm"],
  ] as const)("%s (%s): MP3 pieces with their times", async (type, name) => {
    const pieces = await decodeAudio(fixture(name), type, { pieceSeconds: 1 });
    expect(pieces.length).toBeGreaterThanOrEqual(2);
    expect(pieces[0]!.start).toBe(0);
    expect(pieces.at(-1)!.end).toBeCloseTo(2, 0);
    for (const piece of pieces) {
      // MPEG audio frames (no ID3 tag, no metadata).
      expect(piece.bytes[0]).toBe(0xff);
    }
  });

  test("a file of another type than its bytes, or no audio, is unreadable", async () => {
    const error = await failure(decodeAudio(fixture("tone.ogg"), "mp3"));
    expect(error).toBeInstanceOf(ExtractionError);
    expect<string[]>([AUDIO_MESSAGES.unreadable, AUDIO_MESSAGES.noAudio]).toContain(
      error.message,
    );
    expect(error.retryable).toBe(false);
  });

  test("longer than the cap: refused by what the header claims", async () => {
    const error = await failure(
      decodeAudio(fixture("tone.wav"), "wav", { maxSeconds: 1 }),
    );
    expect(error.message).toBe(AUDIO_MESSAGES.tooLong);
  });

  test("exactly at the cap passes, the encoder's padding notwithstanding (review)", async () => {
    const pieces = await decodeAudio(fixture("tone.wav"), "wav", { maxSeconds: 2 });
    expect(pieces.at(-1)!.end).toBeGreaterThanOrEqual(2);
  });

  test("the length is what was encoded, not a container's offset (review)", async () => {
    // One second of audio set 2,000 s after a one-frame video: ffprobe claims 2,001 s.
    const pieces = await decodeAudio(fixture("delayed.m4a"), "m4a");
    expect(pieces).toHaveLength(1);
    expect(pieces[0]!.start).toBe(0);
    expect(pieces[0]!.end).toBeLessThan(2);
  });

  test("a header that claims less is caught by the decoded length", async () => {
    const error = await failure(
      decodeAudio(fixture("tone.wav"), "wav", {
        maxSeconds: 0.5,
        ffprobe: lyingProbe(0.25),
      }),
    );
    expect(error.message).toBe(AUDIO_MESSAGES.tooLong);
  });

  test("ffmpeg missing is ours to fix: retried and reported", async () => {
    const error = await failure(
      decodeAudio(fixture("tone.wav"), "wav", { ffprobe: "/nonexistent/ffprobe" }),
    );
    expect(error).not.toBeInstanceOf(ExtractionError);
    expect(error.retryable).toBe(true);
  });
});

const busy = () =>
  new APICallError({
    message: "busy",
    url: "https://example.invalid",
    requestBodyValues: {},
    statusCode: 503,
  });

describe("transcribeAudio", () => {
  test("each piece to the model, a few at a time; the times add up", async () => {
    const model = transcriber();
    const markdown = await transcribeAudio(fixture("tone.mp3"), "mp3", {
      generate: model.generate,
      pieceSeconds: 0.5,
    });
    expect(model.calls.length).toBeGreaterThanOrEqual(4);
    expect(model.most()).toBeLessThanOrEqual(3);
    expect(model.most()).toBeGreaterThan(1);
    const call = model.calls[0]!;
    expect(call).toMatchObject({
      model: "fast",
      name: "audio_transcript",
      temperature: 0,
    });
    const content = (
      call.prompt as { content: { type: string; mediaType?: string }[] }[]
    )[0]!.content;
    expect(content[1]).toMatchObject({ type: "file", mediaType: "audio/mpeg" });
    // Short pieces: one paragraph from 0:00, every piece's text in order.
    expect(markdown).toStartWith(
      "[0:00] Piece 0 begins. Piece 0 goes on. Piece 1 begins.",
    );
  });

  test("silence: no speech", async () => {
    const model = transcriber(() => ({ segments: [] }));
    const error = await failure(
      transcribeAudio(fixture("tone.wav"), "wav", { generate: model.generate }),
    );
    expect(error.message).toBe(AUDIO_MESSAGES.silent);
  });

  test("the owner's minutes are counted first; a refusal keeps the file", async () => {
    const counted: [string, number][] = [];
    const model = transcriber();
    await withUsage({ feature: "ingest-source", userId: "user-1" }, () =>
      transcribeAudio(fixture("tone.wav"), "wav", {
        generate: model.generate,
        takeMinutes: async (userId, seconds) => {
          counted.push([userId, seconds]);
          return ["row-1"];
        },
      }),
    );
    expect(counted).toHaveLength(1);
    expect(counted[0]![0]).toBe("user-1");
    expect(counted[0]![1]).toBeCloseTo(2, 0);

    const refused = transcriber();
    const error = await failure(
      withUsage({ feature: "ingest-source", userId: "user-1" }, () =>
        transcribeAudio(fixture("tone.wav"), "wav", {
          generate: refused.generate,
          takeMinutes: async () => {
            throw new LimitError("quota", "No more minutes today.");
          },
        }),
      ),
    );
    expect(error.message).toBe("No more minutes today.");
    expect(error).not.toBeInstanceOf(ExtractionError);
    expect(refused.calls).toHaveLength(0);
  });

  test("a failed transcription gives its minutes back (review)", async () => {
    const released: (string[] | null)[] = [];
    const model = transcriber(() => {
      throw new APICallError({
        message: "busy",
        url: "https://example.invalid",
        requestBodyValues: {},
        statusCode: 503,
      });
    });
    const error = await failure(
      withUsage({ feature: "ingest-source", userId: "user-1" }, () =>
        transcribeAudio(fixture("tone.wav"), "wav", {
          generate: model.generate,
          takeMinutes: async () => ["row-1", "row-2"],
          releaseMinutes: async (taken) => {
            released.push(taken);
          },
        }),
      ),
    );
    expect(error.message).toBe(AUDIO_MESSAGES.busy);
    expect(released).toEqual([["row-1", "row-2"]]);
  });

  test("a failure gives back only the minutes of pieces the model never got (security review)", async () => {
    // Piece 1 is refused unbilled; pieces 0 and 2 reached the model: a minute stays.
    const released: string[][] = [];
    const model = transcriber((_call, index) => {
      if (index === 1) throw busy();
      return { segments: [{ start: "00:00", text: "Fine." }] };
    });
    await failure(
      withUsage({ feature: "ingest-source", userId: "user-1" }, () =>
        transcribeAudio(fixture("tone.mp3"), "mp3", {
          generate: model.generate,
          pieceSeconds: 0.25,
          takeMinutes: async () => ["row-1", "row-2"],
          releaseMinutes: async (taken) => {
            released.push(taken ?? []);
          },
        }),
      ),
    );
    expect(released).toEqual([["row-2"]]);

    // A failure that may have been billed (a dropped connection): nothing comes back.
    const kept: string[][] = [];
    const dropped = transcriber(() => {
      throw new Error("socket hang up");
    });
    await failure(
      withUsage({ feature: "ingest-source", userId: "user-1" }, () =>
        transcribeAudio(fixture("tone.wav"), "wav", {
          generate: dropped.generate,
          takeMinutes: async () => ["row-1"],
          releaseMinutes: async (taken) => {
            kept.push(taken ?? []);
          },
        }),
      ),
    );
    expect(kept).toEqual([[]]);
  });

  test("every piece refused by the budget at once: every minute back (review)", async () => {
    const released: string[][] = [];
    const model = transcriber(() => {
      throw new LimitError("budget", "The demo's daily budget is used up.");
    });
    await failure(
      withUsage({ feature: "ingest-source", userId: "user-1" }, () =>
        transcribeAudio(fixture("tone.mp3"), "mp3", {
          generate: model.generate,
          pieceSeconds: 0.25,
          takeMinutes: async () => ["row-1", "row-2"],
          releaseMinutes: async (taken) => {
            released.push(taken ?? []);
          },
        }),
      ),
    );
    expect(model.calls.length).toBeGreaterThan(1);
    expect(released).toEqual([["row-1", "row-2"]]);
  });

  test("minutesReached: the reached pieces' minutes, rounded as they were taken", () => {
    expect(minutesReached(0, 5)).toBe(0);
    expect(minutesReached(0.5, 5)).toBe(1);
    expect(minutesReached(61, 5)).toBe(1);
    expect(minutesReached(125, 5)).toBe(3);
    expect(minutesReached(3600, 2)).toBe(2);
  });

  test("a failed piece stops the others and fails as the model's failure", async () => {
    const model = transcriber((call, index) => {
      if (index === 1) {
        throw new APICallError({
          message: "busy",
          url: "https://example.invalid",
          requestBodyValues: {},
          statusCode: 503,
        });
      }
      return { segments: [{ start: "00:00", text: "Fine." }] };
    });
    const error = await failure(
      transcribeAudio(fixture("tone.mp3"), "mp3", {
        generate: model.generate,
        pieceSeconds: 0.25,
      }),
    );
    expect(error.message).toBe(AUDIO_MESSAGES.busy);
    expect(error.retryable).toBe(true);
    // Pieces not started when it failed weren't sent.
    expect(model.calls.length).toBeLessThan(8);
  });

  test("an upload's extraction: the transcript with its times", async () => {
    const model = transcriber(() => ({
      segments: [
        { start: "00:00", text: "Hello." },
        { start: "00:01", text: "Goodbye." },
      ],
    }));
    const result = await extract(
      { kind: "file", bytes: fixture("tone.webm"), contentType: "audio/webm" },
      { audio: { generate: model.generate } },
    );
    expect(result.markdown).toBe("[0:00] Hello. Goodbye.");
    expect(result.meta).toMatchObject({
      contentType: "audio/webm",
      extraction: "audio:transcript",
    });
  });
});

test("every audio type has a demuxer", async () => {
  const types: SniffedType[] = ["mp3", "m4a", "wav", "ogg", "webm"];
  for (const type of types) {
    const error = await decodeAudio(new Uint8Array([1, 2, 3]), type).catch((e) => e);
    expect(error.message).not.toBe("This type of audio isn't supported.");
  }
});
