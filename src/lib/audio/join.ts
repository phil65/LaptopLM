import "server-only";

import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { residentBytes } from "@/lib/ingest/resident";

// Gemini 3.8's TTS answers with WAV files of 16-bit mono PCM at 24 kHz (measured
// 2026-12-02); the MP3 keeps rate and channels.
export const SAMPLE_RATE = 24_000;

// Bounds for one join: an overview is a handful of parts of a few minutes each, about
// 11 MB of WAV per five minutes. Far above that is a bug upstream, not a podcast.
const MAX_PARTS = 64;
const MAX_INPUT_BYTES = 256 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
// setTimeout's ceiling: larger values (and 0, NaN, Infinity) become 1 ms.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
// An overview is five minutes. The bound matters because a WAV's sample rate says how
// long its bytes play: a small file at a tiny rate decodes into hours of 24 kHz audio.
const DEFAULT_MAX_DURATION_SECONDS = 3600;
// What an error message keeps of a process's stderr (its last lines say what failed).
const STDERR_TAIL = 2000;
const MAX_STDOUT = 64 * 1024;
const RSS_POLL_MS = 50;

export class AudioJoinError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AudioJoinError";
  }
}

export type JoinOptions = {
  signal?: AbortSignal;
  // For each process (ffmpeg, then ffprobe).
  timeoutMs?: number;
  // Longer audio is an error; ffmpeg stops encoding just past it.
  maxDurationSeconds?: number;
  // Paths or names on PATH; the production image installs both (Debian's ffmpeg).
  ffmpeg?: string;
  ffprobe?: string;
};

export type JoinResult = { mp3: Uint8Array; durationSeconds: number };

// Each part is a WAV file with its own header, and Gemini's end with a C2PA chunk (about
// 7.6 KB of content credentials) after the samples. Concatenating the files' bytes would
// put headers and manifests into the audio as clicks and noise; ffmpeg decodes each part
// instead (its WAV demuxer reads only the data chunk) and its concat filter joins the
// samples.
export async function joinToMp3(
  parts: Uint8Array[],
  options: JoinOptions = {},
): Promise<JoinResult> {
  const {
    signal,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxDurationSeconds = DEFAULT_MAX_DURATION_SECONDS,
  } = options;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError(`timeoutMs must be an integer from 1 to ${MAX_TIMEOUT_MS}`);
  }
  if (!Number.isFinite(maxDurationSeconds) || maxDurationSeconds <= 0) {
    throw new RangeError("maxDurationSeconds must be a positive number");
  }
  const ffmpeg = options.ffmpeg ?? "ffmpeg";
  const ffprobe = options.ffprobe ?? "ffprobe";

  if (parts.length === 0) throw new AudioJoinError("No audio parts to join");
  if (parts.length > MAX_PARTS) {
    throw new AudioJoinError(
      `Too many audio parts (${parts.length}, at most ${MAX_PARTS})`,
    );
  }
  const total = parts.reduce((bytes, part) => bytes + part.byteLength, 0);
  if (total > MAX_INPUT_BYTES) throw new AudioJoinError("Audio parts too large to join");
  parts.forEach((part, i) => {
    // The demuxer is forced to WAV below as well; this gives the clearer error (raw PCM
    // needs pcmToWav first).
    if (!isWav(part)) throw new AudioJoinError(`Audio part ${i + 1} is not a WAV file`);
  });
  signal?.throwIfAborted();

  const dir = await mkdtemp(join(tmpdir(), "laptoplm-audio-"));
  try {
    // Server-made names only: nothing from the caller reaches a path or an argument.
    const paths = parts.map((_, i) => join(dir, `part-${i}.wav`));
    // allSettled: on a failed write, the others must finish before `finally` removes the
    // directory, or a late one recreates a file in it and the rm fails (ENOTEMPTY),
    // hiding the first error and leaving the directory behind.
    const writes = await Promise.allSettled(
      parts.map((part, i) => writeFile(paths[i]!, part)),
    );
    const failed = writes.find((write) => write.status === "rejected");
    if (failed) throw failed.reason;
    // -f wav: never probe the format. A probed input could be read as, say, an HLS
    // playlist, which makes ffmpeg open the files and URLs it lists.
    const inputs = paths.flatMap((path) => ["-f", "wav", "-i", path]);
    const output = join(dir, "out.mp3");
    const labels = parts.map((_, i) => `[${i}:a]`).join("");
    await runProcess(
      ffmpeg,
      [
        "-hide_banner",
        "-nostdin",
        "-loglevel",
        "error",
        ...inputs,
        "-filter_complex",
        `${labels}concat=n=${parts.length}:v=0:a=1[out]`,
        "-map",
        "[out]",
        "-ac",
        "1",
        "-ar",
        String(SAMPLE_RATE),
        // VBR, about 64 kbit/s at 24 kHz mono (measured): clear speech, small files.
        "-codec:a",
        "libmp3lame",
        "-q:a",
        "4",
        // Stop a little past the limit: the duration check below then sees it's too long.
        "-t",
        String(maxDurationSeconds + 1),
        "-map_metadata",
        "-1",
        "-f",
        "mp3",
        output,
      ],
      { signal, timeoutMs },
    );
    const durationSeconds = await probeDuration(ffprobe, output, { signal, timeoutMs });
    if (durationSeconds > maxDurationSeconds) {
      throw new AudioJoinError(`The joined audio is longer than ${maxDurationSeconds} s`);
    }
    const mp3 = new Uint8Array(await readFile(output));
    return { mp3, durationSeconds };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function probeDuration(
  ffprobe: string,
  path: string,
  options: { signal?: AbortSignal; timeoutMs: number },
): Promise<number> {
  const stdout = await runProcess(
    ffprobe,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "mp3",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      path,
    ],
    options,
  );
  const duration = Number.parseFloat(stdout.trim());
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new AudioJoinError(
      `ffprobe reported no duration: ${stdout.trim().slice(0, 200)}`,
    );
  }
  return duration;
}

const WAV_HEADER_BYTES = 44;

function isWav(bytes: Uint8Array): boolean {
  if (bytes.byteLength < WAV_HEADER_BYTES) return false;
  const ascii = (start: number) =>
    String.fromCharCode(...bytes.subarray(start, start + 4));
  return ascii(0) === "RIFF" && ascii(8) === "WAVE";
}

export type PcmFormat = { sampleRate: number; channels: number; bitsPerSample: number };

// Raw little-endian PCM (what Gemini's TTS answers with as audio/L16 when no WAV is asked
// for) in a canonical 44-byte WAV header.
export function pcmToWav(pcm: Uint8Array, format: PcmFormat): Uint8Array {
  const { sampleRate, channels, bitsPerSample } = format;
  if (![8, 16, 24, 32].includes(bitsPerSample)) {
    throw new RangeError(`Unsupported bits per sample: ${bitsPerSample}`);
  }
  if (!Number.isInteger(channels) || channels < 1 || channels > 8) {
    throw new RangeError(`Unsupported channel count: ${channels}`);
  }
  if (!Number.isInteger(sampleRate) || sampleRate < 1000 || sampleRate > 384_000) {
    throw new RangeError(`Unsupported sample rate: ${sampleRate}`);
  }
  const blockAlign = (channels * bitsPerSample) / 8;
  if (pcm.byteLength % blockAlign !== 0) {
    throw new RangeError("PCM data does not end on a whole sample frame");
  }
  // The RIFF size field is 32 bits.
  if (pcm.byteLength > 0xffff_ffff - 36)
    throw new RangeError("PCM data too large for WAV");

  const wav = new Uint8Array(WAV_HEADER_BYTES + pcm.byteLength);
  const view = new DataView(wav.buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + pcm.byteLength, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true); // byte rate
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  ascii(36, "data");
  view.setUint32(40, pcm.byteLength, true);
  wav.set(pcm, WAV_HEADER_BYTES);
  return wav;
}

// What ffmpeg and ffprobe get of the environment: the worker's holds the API keys and the
// database URL, which a decoder bug on a crafted file mustn't be able to read (security
// review, Gemini limits #7).
export function processEnv(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "production",
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    LANG: "C.UTF-8",
  };
}

// Runs a program (arguments as an array: no shell) and resolves with its stdout. Abort and
// timeout kill it; the promise settles only once it has exited, so the caller's cleanup
// never races a process still writing. The video overview's ffmpeg runs through it too.
//
// With `maxRssBytes` (decoders on untrusted files: src/lib/ingest/extract/audio.ts) the
// process is killed once its resident memory goes over it, polled as for the isolated
// parses (src/lib/ingest/isolated.ts).
export function runProcess(
  command: string,
  args: string[],
  {
    signal,
    timeoutMs,
    maxRssBytes,
  }: { signal?: AbortSignal; timeoutMs: number; maxRssBytes?: number },
): Promise<string> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: processEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const name = command.split("/").at(-1) ?? command;
    let stdout = "";
    let stderr = "";
    let stopped: unknown;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < MAX_STDOUT) stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL);
    });

    const stop = (reason: unknown) => {
      stopped ??= reason;
      child.kill("SIGKILL");
    };
    const onAbort = () => stop(signal!.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(
      () => stop(new AudioJoinError(`${name} timed out after ${timeoutMs} ms`)),
      timeoutMs,
    );
    const poll =
      maxRssBytes === undefined
        ? undefined
        : setInterval(() => {
            const rss = child.pid === undefined ? null : residentBytes(child.pid);
            if (rss !== null && rss > maxRssBytes) {
              stop(new AudioJoinError(`${name} used over ${maxRssBytes} bytes`));
            }
          }, RSS_POLL_MS);
    const done = () => {
      clearTimeout(timer);
      clearInterval(poll);
      signal?.removeEventListener("abort", onAbort);
    };

    child.on("error", (error: NodeJS.ErrnoException) => {
      done();
      reject(
        error.code === "ENOENT"
          ? new AudioJoinError(`${name} is not installed (not found: ${command})`, {
              cause: error,
            })
          : new AudioJoinError(`${name} could not be started: ${error.message}`, {
              cause: error,
            }),
      );
    });
    child.on("close", (code, killedBy) => {
      done();
      if (stopped !== undefined) reject(stopped);
      else if (code === 0) resolve(stdout);
      else {
        const tail = stderr.trim();
        const status = code === null ? `was killed (${killedBy})` : `exited with ${code}`;
        reject(new AudioJoinError(`${name} ${status}${tail ? `: ${tail}` : ""}`));
      }
    });
  });
}
