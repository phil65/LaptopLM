import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mockSpeech } from "@/lib/ai/mock";
import { pcmToWav, SAMPLE_RATE } from "@/lib/audio/join";

import {
  encodeVideo,
  LEAD_SECONDS,
  PAUSE_SECONDS,
  VideoEncodeError,
  VideoTooLongError,
  wavDurationSeconds,
} from "./encode";

// The real ffmpeg (in the image, and on the CI runner host, as for the audio overview).

let base: string;
const savedTmpdir = process.env.TMPDIR;
beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "lm-video-"));
  process.env.TMPDIR = base;
});
afterAll(async () => {
  if (savedTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmpdir;
  await rm(base, { recursive: true, force: true });
});

// A PNG of one colour, at 1280 × 720 or another size.
function png(color: string, size = "1280x720"): Uint8Array {
  return new Uint8Array(
    execFileSync("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=c=${color}:s=${size}:d=1`,
      "-frames:v",
      "1",
      "-f",
      "image2",
      "-c:v",
      "png",
      "pipe:1",
    ]),
  );
}

const silence = (seconds: number) =>
  pcmToWav(new Uint8Array(Math.round(seconds * SAMPLE_RATE) * 2), {
    sampleRate: SAMPLE_RATE,
    channels: 1,
    bitsPerSample: 16,
  });

function probe(mp4: Uint8Array) {
  const out = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "stream=codec_name,width,height",
      "-of",
      "json",
      "-",
    ],
    { input: mp4 },
  );
  return (JSON.parse(out.toString()) as { streams: Record<string, unknown>[] }).streams;
}

const leftovers = async () =>
  (await readdir(base)).filter((name) => name.startsWith("laptoplm-video-"));

describe("wavDurationSeconds", () => {
  test("the data chunk over the byte rate, past chunks after it", () => {
    expect(wavDurationSeconds(silence(1.5))).toBeCloseTo(1.5, 5);
    // A chunk after the samples (Gemini's C2PA manifest) doesn't count.
    const wav = silence(1);
    const tail = new Uint8Array(wav.byteLength + 16);
    tail.set(wav);
    tail.set(new TextEncoder().encode("c2pa"), wav.byteLength);
    expect(wavDurationSeconds(tail)).toBeCloseTo(1, 5);
    expect(wavDurationSeconds(mockSpeech({ text: "x".repeat(15) }))).toBeCloseTo(1, 1);
  });

  test("a truncated fmt chunk or empty data: the module's error (review 5.5 #1, #3)", () => {
    const wav = silence(1);
    // RIFF, WAVE and a fmt header claiming 16 bytes, cut 2 bytes into the byte rate.
    expect(() => wavDurationSeconds(wav.subarray(0, 30))).toThrow(VideoEncodeError);
    const empty = silence(0);
    expect(empty.byteLength).toBe(44);
    expect(() => wavDurationSeconds(empty)).toThrow("without audio data");
  });

  test("not a WAV, or no audio in it", () => {
    expect(() => wavDurationSeconds(new Uint8Array(40))).toThrow(VideoEncodeError);
    expect(() => wavDurationSeconds(silence(1).subarray(0, 36))).toThrow(
      "without audio data",
    );
  });
});

describe("encodeVideo", () => {
  test("H.264 and AAC at 1280 × 720, faststart, each slide its narration plus pauses", async () => {
    const result = await encodeVideo([
      { png: png("white"), wav: silence(1) },
      // Another size is fitted in, letterboxed.
      { png: png("blue", "1920x1080"), wav: silence(2) },
    ]);
    const first = LEAD_SECONDS + 1 + PAUSE_SECONDS;
    const second = LEAD_SECONDS + 2 + PAUSE_SECONDS;
    expect(result.segments).toEqual([
      { startSeconds: 0, durationSeconds: first },
      { startSeconds: first, durationSeconds: second },
    ]);
    expect(result.durationSeconds).toBeCloseTo(first + second, 1);
    const streams = probe(result.mp4);
    expect(streams).toContainEqual({ codec_name: "h264", width: 1280, height: 720 });
    expect(streams).toContainEqual({ codec_name: "aac" });
    // faststart: the index before the media data, so it plays while it loads.
    const text = new TextDecoder("latin1").decode(result.mp4);
    expect(text.indexOf("moov")).toBeLessThan(text.indexOf("mdat"));
    expect(await leftovers()).toEqual([]);
  }, 60_000);

  test("over the cap: refused before ffmpeg runs", async () => {
    const error = await encodeVideo([{ png: png("white"), wav: silence(3) }], {
      maxDurationSeconds: 2,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VideoTooLongError);
    expect(await leftovers()).toEqual([]);
  });

  test("bad input: no slides, not a PNG, not a WAV", async () => {
    await expect(encodeVideo([])).rejects.toThrow("No slides");
    await expect(
      encodeVideo([{ png: new Uint8Array([1, 2, 3]), wav: silence(1) }]),
    ).rejects.toThrow("Slide 1 is not a PNG");
    await expect(
      encodeVideo([{ png: png("white"), wav: new Uint8Array(50) }]),
    ).rejects.toThrow("Not a WAV");
  });

  test("an abort stops ffmpeg and removes the folder", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    const encoding = encodeVideo(
      Array.from({ length: 6 }, () => ({ png: png("white"), wav: silence(20) })),
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(reason), 300);
    expect(await encoding.catch((caught: unknown) => caught)).toBe(reason);
    expect(await leftovers()).toEqual([]);
  }, 60_000);

  test("ffmpeg missing: a clear error of this module (review 5.5 #5)", async () => {
    const error = await encodeVideo([{ png: png("white"), wav: silence(1) }], {
      ffmpeg: join(base, "no-ffmpeg"),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VideoEncodeError);
    expect((error as Error).message).toContain("not installed");
  });
});
