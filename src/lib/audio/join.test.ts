import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { AudioJoinError, joinToMp3, pcmToWav, runProcess, SAMPLE_RATE } from "./join";

const AMPLITUDE = 3000;

// 16-bit mono PCM of a sine wave.
function sinePcm(seconds: number, frequency: number): Uint8Array {
  const samples = Math.round(seconds * SAMPLE_RATE);
  const pcm = new Int16Array(samples);
  for (let i = 0; i < samples; i++) {
    pcm[i] = Math.round(
      AMPLITUDE * Math.sin((2 * Math.PI * frequency * i) / SAMPLE_RATE),
    );
  }
  return new Uint8Array(pcm.buffer);
}

const sineWav = (seconds: number, frequency: number) =>
  pcmToWav(sinePcm(seconds, frequency), {
    sampleRate: SAMPLE_RATE,
    channels: 1,
    bitsPerSample: 16,
  });

// The MP3 decoded back to 16-bit mono PCM at 24 kHz.
function decode(mp3: Uint8Array): Int16Array {
  const pcm = execFileSync(
    "ffmpeg",
    ["-hide_banner", "-loglevel", "error", "-f", "mp3", "-i", "pipe:0"].concat([
      "-f",
      "s16le",
      "-ac",
      "1",
      "-ar",
      String(SAMPLE_RATE),
      "pipe:1",
    ]),
    { input: mp3, maxBuffer: 64 * 1024 * 1024 },
  );
  return new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2);
}

function probe(mp3Path: string): { duration: number; codec: string; rate: number } {
  const out = execFileSync("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration:stream=codec_name,sample_rate",
    "-of",
    "json",
    mp3Path,
  ]).toString();
  const json = JSON.parse(out) as {
    format: { duration: string };
    streams: { codec_name: string; sample_rate: string }[];
  };
  return {
    duration: Number(json.format.duration),
    codec: json.streams[0]!.codec_name,
    rate: Number(json.streams[0]!.sample_rate),
  };
}

// Gemini 3.8 TTS ends each WAV with a "C2PA" chunk of about 7.6 KB (content
// credentials) after the data chunk, inside the RIFF size: measured 2026-12-02.
const withManifest = (wav: Uint8Array) => {
  const manifest = new Uint8Array(8 + 7656).fill(0x7f);
  manifest.set(new TextEncoder().encode("C2PA"), 0);
  new DataView(manifest.buffer).setUint32(4, 7656, true);
  const out = new Uint8Array(wav.byteLength + manifest.byteLength);
  out.set(wav, 0);
  out.set(manifest, wav.byteLength);
  new DataView(out.buffer).setUint32(4, out.byteLength - 8, true);
  return out;
};

const audioTempDirs = async () =>
  (await readdir(tmpdir())).filter((name) => name.startsWith("laptoplm-audio-"));

const scratch = await mkdtemp(join(tmpdir(), "laptoplm-join-test-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

// An "ffmpeg" that records its PID and arguments, then becomes the real ffmpeg reading
// its first input at real-time speed (-re), so a join takes as long as the audio.
async function slowFfmpeg(name: string) {
  const dir = join(scratch, name);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const path = join(dir, "ffmpeg");
  await writeFile(
    path,
    `#!/bin/sh\necho $$ > '${dir}/pid'\necho "$@" > '${dir}/args'\nexec ffmpeg -re "$@"\n`,
  );
  await chmod(path, 0o755);
  return {
    path,
    async started(): Promise<{ pid: number; partDir: string }> {
      for (let i = 0; i < 200; i++) {
        if (existsSync(join(dir, "args"))) {
          const pid = Number((await readFile(join(dir, "pid"), "utf8")).trim());
          const args = (await readFile(join(dir, "args"), "utf8")).trim().split(" ");
          const input = args[args.indexOf("-i") + 1]!;
          return { pid, partDir: dirname(input) };
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error("the ffmpeg wrapper never started");
    },
  };
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Security review (Gemini limits #7): ffmpeg reads crafted files; the worker's secrets
// stay out of its environment.
test("a program run for a job doesn't see the worker's secrets", async () => {
  process.env.LAPTOPLM_TEST_SECRET = "do-not-leak";
  try {
    const env = await runProcess("env", [], { timeoutMs: 5000 });
    expect(env).not.toContain("do-not-leak");
    expect(env).toContain("PATH=");
  } finally {
    delete process.env.LAPTOPLM_TEST_SECRET;
  }
});

describe("pcmToWav", () => {
  test("writes a canonical 44-byte header", () => {
    const pcm = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const wav = pcmToWav(pcm, { sampleRate: 24_000, channels: 1, bitsPerSample: 16 });
    const view = new DataView(wav.buffer);
    const ascii = (at: number) => new TextDecoder().decode(wav.subarray(at, at + 4));
    expect(wav.byteLength).toBe(44 + 8);
    expect(ascii(0)).toBe("RIFF");
    expect(view.getUint32(4, true)).toBe(36 + 8);
    expect(ascii(8)).toBe("WAVE");
    expect(ascii(12)).toBe("fmt ");
    expect(view.getUint32(16, true)).toBe(16);
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // channels
    expect(view.getUint32(24, true)).toBe(24_000);
    expect(view.getUint32(28, true)).toBe(48_000); // byte rate
    expect(view.getUint16(32, true)).toBe(2); // block align
    expect(view.getUint16(34, true)).toBe(16);
    expect(ascii(36)).toBe("data");
    expect(view.getUint32(40, true)).toBe(8);
    expect([...wav.subarray(44)]).toEqual([...pcm]);
  });

  test("stereo 24-bit at 48 kHz", () => {
    const wav = pcmToWav(new Uint8Array(12), {
      sampleRate: 48_000,
      channels: 2,
      bitsPerSample: 24,
    });
    const view = new DataView(wav.buffer);
    expect(view.getUint32(28, true)).toBe(48_000 * 6);
    expect(view.getUint16(32, true)).toBe(6);
  });

  test("ffprobe reads it as the format it says", async () => {
    const path = join(scratch, "probe.wav");
    await writeFile(path, sineWav(1.5, 440));
    const out = execFileSync("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "stream=codec_name,sample_rate,channels",
      "-show_entries",
      "format=duration",
      "-of",
      "json",
      path,
    ]).toString();
    const json = JSON.parse(out) as {
      streams: { codec_name: string; sample_rate: string; channels: number }[];
      format: { duration: string };
    };
    expect(json.streams[0]).toEqual({
      codec_name: "pcm_s16le",
      sample_rate: "24000",
      channels: 1,
    });
    expect(Number(json.format.duration)).toBeCloseTo(1.5, 3);
  });

  test("refuses a partial frame and odd formats", () => {
    const format = { sampleRate: 24_000, channels: 1, bitsPerSample: 16 };
    expect(() => pcmToWav(new Uint8Array(3), format)).toThrow(RangeError);
    expect(() => pcmToWav(new Uint8Array(4), { ...format, bitsPerSample: 12 })).toThrow(
      RangeError,
    );
    expect(() => pcmToWav(new Uint8Array(4), { ...format, channels: 0 })).toThrow(
      RangeError,
    );
    expect(() => pcmToWav(new Uint8Array(4), { ...format, sampleRate: 0 })).toThrow(
      RangeError,
    );
  });
});

// ffprobe's MP3 duration counts the encoder's delay and padding in some versions
// (7.1 on the CI runner: up to ~65 ms more), not in others (8.0); the sample counts
// below check the exact length.
function expectSeconds(actual: number, expected: number) {
  expect(Math.abs(actual - expected)).toBeLessThan(0.1);
}

describe("joinToMp3", () => {
  const lengths = [1.2, 2.5, 0.7];

  test("joins WAV parts of different lengths into one MP3 of their total length", async () => {
    const before = await audioTempDirs();
    const parts = [sineWav(1.2, 440), sineWav(2.5, 660), sineWav(0.7, 330)];
    const { mp3, durationSeconds } = await joinToMp3(parts);

    const total = lengths.reduce((a, b) => a + b, 0);
    expectSeconds(durationSeconds, total);
    // An ID3v2 tag (ffmpeg's encoder note) or straight an MP3 frame sync.
    const id3 = new TextDecoder().decode(mp3.subarray(0, 3)) === "ID3";
    expect(id3 || (mp3[0] === 0xff && (mp3[1]! & 0xe0) === 0xe0)).toBe(true);

    const path = join(scratch, "joined.mp3");
    await writeFile(path, mp3);
    const info = probe(path);
    expect(info.codec).toBe("mp3");
    expect(info.rate).toBe(SAMPLE_RATE);
    expectSeconds(info.duration, total);

    // Decoded, the samples add up to the parts' samples: no header became audio (each
    // would add 22 samples and, read as samples, values far above the sine's peak).
    const pcm = decode(mp3);
    const expected = lengths.reduce((n, s) => n + Math.round(s * SAMPLE_RATE), 0);
    // The encoder's delay and padding are trimmed by the decoder (LAME tag), up to a
    // frame's worth of slack.
    expect(Math.abs(pcm.length - expected)).toBeLessThan(1152);
    let peak = 0;
    for (const sample of pcm) peak = Math.max(peak, Math.abs(sample));
    expect(peak).toBeGreaterThan(AMPLITUDE * 0.8);
    expect(peak).toBeLessThan(AMPLITUDE * 1.5);

    expect(await audioTempDirs()).toEqual(before);
  });

  test("chunks after the audio (Gemini's C2PA manifest) stay out of it", async () => {
    const { mp3, durationSeconds } = await joinToMp3([
      withManifest(sineWav(1, 440)),
      withManifest(sineWav(1, 660)),
    ]);
    expectSeconds(durationSeconds, 2);
    const pcm = decode(mp3);
    // 7.6 KB read as audio would be 3,800 samples of near full scale (0x7f7f).
    expect(Math.abs(pcm.length - 2 * SAMPLE_RATE)).toBeLessThan(1152);
    let peak = 0;
    for (const sample of pcm) peak = Math.max(peak, Math.abs(sample));
    expect(peak).toBeLessThan(AMPLITUDE * 1.5);
  });

  test("a single part works", async () => {
    const { durationSeconds } = await joinToMp3([sineWav(1, 440)]);
    expectSeconds(durationSeconds, 1);
  });

  test("refuses no parts and non-WAV parts before starting ffmpeg", async () => {
    const pcm = sinePcm(0.5, 440);
    const playlist = new TextEncoder().encode(
      "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:10.0,\nfile:///etc/passwd\n#EXT-X-ENDLIST\n",
    );
    const noFfmpeg = { ffmpeg: "/nonexistent/ffmpeg" };
    await expect(joinToMp3([], noFfmpeg)).rejects.toThrow("No audio parts");
    await expect(joinToMp3([sineWav(0.5, 440), pcm], noFfmpeg)).rejects.toThrow(
      "Audio part 2 is not a WAV file",
    );
    await expect(joinToMp3([playlist], noFfmpeg)).rejects.toThrow(AudioJoinError);
  });

  test("a missing ffmpeg is a clear error, and the temp dir goes", async () => {
    const before = await audioTempDirs();
    await expect(
      joinToMp3([sineWav(0.5, 440)], { ffmpeg: "/nonexistent/ffmpeg" }),
    ).rejects.toThrow("ffmpeg is not installed");
    expect(await audioTempDirs()).toEqual(before);
  });

  test("an ffmpeg failure carries the end of its stderr", async () => {
    // Valid magic, then garbage where the fmt chunk should be.
    const broken = new Uint8Array(200).fill(0xab);
    broken.set(new TextEncoder().encode("RIFF"), 0);
    broken.set(new TextEncoder().encode("WAVE"), 8);
    const error = (await joinToMp3([sineWav(0.5, 440), broken]).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error).toBeInstanceOf(AudioJoinError);
    expect(error.message).toMatch(/^ffmpeg exited with \d+: [\s\S]*part-1\.wav/);
    expect(error.message.length).toBeLessThan(2200);
  });

  test("abort kills ffmpeg, rejects with the reason and removes the temp dir", async () => {
    const slow = await slowFfmpeg("abort");
    const controller = new AbortController();
    const joining = joinToMp3([sineWav(20, 440), sineWav(1, 660)], {
      ffmpeg: slow.path,
      signal: controller.signal,
    });
    const { pid, partDir } = await slow.started();
    expect(existsSync(partDir)).toBe(true);
    expect(isRunning(pid)).toBe(true);

    const started = performance.now();
    controller.abort(new Error("user cancelled"));
    await expect(joining).rejects.toThrow("user cancelled");
    expect(performance.now() - started).toBeLessThan(2000);
    expect(isRunning(pid)).toBe(false);
    expect(existsSync(partDir)).toBe(false);
  });

  test("an already aborted signal never starts ffmpeg", async () => {
    const before = await audioTempDirs();
    const signal = AbortSignal.abort(new Error("too late"));
    await expect(
      joinToMp3([sineWav(0.5, 440)], { ffmpeg: "/nonexistent/ffmpeg", signal }),
    ).rejects.toThrow("too late");
    expect(await audioTempDirs()).toEqual(before);
  });

  test("a timeout kills ffmpeg", async () => {
    const slow = await slowFfmpeg("timeout");
    const joining = joinToMp3([sineWav(20, 440)], { ffmpeg: slow.path, timeoutMs: 500 });
    const { pid, partDir } = await slow.started();
    await expect(joining).rejects.toThrow("ffmpeg timed out after 500 ms");
    expect(isRunning(pid)).toBe(false);
    expect(existsSync(partDir)).toBe(false);
  });

  test("refuses a timeout that isn't a usable number of milliseconds", async () => {
    // Review finding: setTimeout turns these into 1 ms, killing every join at once.
    for (const timeoutMs of [0, -1, Number.NaN, Infinity, 2 ** 31]) {
      await expect(joinToMp3([sineWav(0.5, 440)], { timeoutMs })).rejects.toThrow(
        RangeError,
      );
    }
  });

  test("audio longer than the limit is refused, before the MP3 is read", async () => {
    // Review finding: a small WAV at a tiny sample rate decodes into hours of audio.
    const before = await audioTempDirs();
    await expect(
      joinToMp3([sineWav(1, 440), sineWav(3, 660)], { maxDurationSeconds: 2 }),
    ).rejects.toThrow("longer than 2 s");
    // 100 kB at 1 kHz, 8-bit: 100 s; stopped at the limit, not encoded in full.
    const lowRate = pcmToWav(new Uint8Array(100_000).fill(128), {
      sampleRate: 1000,
      channels: 1,
      bitsPerSample: 8,
    });
    const started = performance.now();
    await expect(joinToMp3([lowRate], { maxDurationSeconds: 5 })).rejects.toThrow(
      "longer than 5 s",
    );
    expect(performance.now() - started).toBeLessThan(5000);
    expect(await audioTempDirs()).toEqual(before);
  });
});
