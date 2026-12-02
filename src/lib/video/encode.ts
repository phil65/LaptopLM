import "server-only";

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AudioJoinError, runProcess } from "@/lib/audio/join";

// The video overview's MP4 (the spec's Studio section): each slide's PNG shown while its
// narration plays, a short pause after it, the slides faded in and out, joined with
// ffmpeg into one H.264 + AAC file for the web (1280 × 720, faststart so it plays while
// it loads). One ffmpeg run over all slides, in a temporary directory removed afterwards;
// arguments as an array, every path server-made (as ./audio/join.ts does).

export class VideoEncodeError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "VideoEncodeError";
  }
}

export const WIDTH = 1280;
export const HEIGHT = 720;
const FPS = 25;
// Silence before each narration and after it, so a slide is seen before it's talked
// about and the voice doesn't run from one slide into the next.
export const LEAD_SECONDS = 0.3;
export const PAUSE_SECONDS = 0.7;
const FADE_SECONDS = 0.3;
// A video overview is a few minutes; far above that is a bug upstream.
export const DEFAULT_MAX_DURATION_SECONDS = 600;
const MAX_SEGMENTS = 30;
const MAX_INPUT_BYTES = 256 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export type VideoSegment = { png: Uint8Array; wav: Uint8Array };

export type EncodeOptions = {
  signal?: AbortSignal;
  // For each process (ffmpeg, then ffprobe).
  timeoutMs?: number;
  maxDurationSeconds?: number;
  ffmpeg?: string;
  ffprobe?: string;
};

export type EncodeResult = {
  mp4: Uint8Array;
  durationSeconds: number;
  // Where each slide starts and how long it's shown, in the MP4's time.
  segments: { startSeconds: number; durationSeconds: number }[];
};

const ascii = (bytes: Uint8Array, start: number) =>
  String.fromCharCode(...bytes.subarray(start, start + 4));

/**
 * How long a WAV plays: its data chunk's size over the byte rate in its fmt chunk. The
 * chunks are walked (Gemini's WAVs end with a C2PA chunk after the samples).
 */
export function wavDurationSeconds(wav: Uint8Array): number {
  if (wav.byteLength < 12 || ascii(wav, 0) !== "RIFF" || ascii(wav, 8) !== "WAVE") {
    throw new VideoEncodeError("Not a WAV file");
  }
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  let byteRate = 0;
  let offset = 12;
  while (offset + 8 <= wav.byteLength) {
    const id = ascii(wav, offset);
    const size = view.getUint32(offset + 4, true);
    // The byte rate is the fmt body's bytes 8 to 12 (offset + 16 to + 20).
    if (id === "fmt " && size >= 16 && offset + 20 <= wav.byteLength) {
      byteRate = view.getUint32(offset + 16, true);
    }
    if (id === "data") {
      if (byteRate <= 0) throw new VideoEncodeError("A WAV file without its format");
      // A streamed WAV may claim more than it has: what's there plays.
      const bytes = Math.min(size, wav.byteLength - offset - 8);
      if (bytes <= 0) throw new VideoEncodeError("A WAV file without audio data");
      return bytes / byteRate;
    }
    // Chunks are padded to an even size.
    offset += 8 + size + (size % 2);
  }
  throw new VideoEncodeError("A WAV file without audio data");
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const isPng = (bytes: Uint8Array) =>
  bytes.byteLength > PNG_MAGIC.length && PNG_MAGIC.every((byte, i) => bytes[i] === byte);

// Seconds as ffmpeg's arguments take them: fixed decimals, never an exponent.
const seconds = (value: number) => value.toFixed(3);

/** Joins the slides and their narrations into one MP4. */
export async function encodeVideo(
  segments: readonly VideoSegment[],
  options: EncodeOptions = {},
): Promise<EncodeResult> {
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
  if (segments.length === 0) throw new VideoEncodeError("No slides to make a video of");
  if (segments.length > MAX_SEGMENTS) {
    throw new VideoEncodeError(
      `Too many slides (${segments.length}, at most ${MAX_SEGMENTS})`,
    );
  }
  const bytes = segments.reduce(
    (sum, { png, wav }) => sum + png.byteLength + wav.byteLength,
    0,
  );
  if (bytes > MAX_INPUT_BYTES)
    throw new VideoEncodeError("The slides and audio are too large");

  // Each slide's time: the lead, its narration, the pause.
  const durations = segments.map((segment, i) => {
    if (!isPng(segment.png)) throw new VideoEncodeError(`Slide ${i + 1} is not a PNG`);
    return LEAD_SECONDS + wavDurationSeconds(segment.wav) + PAUSE_SECONDS;
  });
  const total = durations.reduce((sum, value) => sum + value, 0);
  if (total > maxDurationSeconds) {
    throw new VideoTooLongError(total, maxDurationSeconds);
  }
  signal?.throwIfAborted();

  const dir = await mkdtemp(join(tmpdir(), "laptoplm-video-"));
  try {
    const pngs = segments.map((_, i) => join(dir, `slide-${i}.png`));
    const wavs = segments.map((_, i) => join(dir, `narration-${i}.wav`));
    // allSettled: on a failed write, the others finish before `finally` removes the
    // directory.
    const writes = await Promise.allSettled(
      segments.flatMap((segment, i) => [
        writeFile(pngs[i]!, segment.png),
        writeFile(wavs[i]!, segment.wav),
      ]),
    );
    const failed = writes.find((write) => write.status === "rejected");
    if (failed) throw failed.reason;

    // Formats are forced (never probed): -f image2 with no pattern, -f wav.
    const inputs = segments.flatMap((_, i) => [
      "-f",
      "image2",
      "-pattern_type",
      "none",
      "-loop",
      "1",
      "-framerate",
      String(FPS),
      "-t",
      seconds(durations[i]!),
      "-i",
      pngs[i]!,
      "-f",
      "wav",
      "-i",
      wavs[i]!,
    ]);
    const filters = durations.map((duration, i) => {
      const video =
        `[${2 * i}:v]scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=decrease,` +
        `pad=${WIDTH}:${HEIGHT}:(ow-iw)/2:(oh-ih)/2:color=white,setsar=1,fps=${FPS},` +
        `format=yuv420p,fade=t=in:st=0:d=${FADE_SECONDS},` +
        `fade=t=out:st=${seconds(duration - FADE_SECONDS)}:d=${FADE_SECONDS}[v${i}]`;
      const audio =
        `[${2 * i + 1}:a]aresample=24000,aformat=channel_layouts=mono,` +
        `adelay=${Math.round(LEAD_SECONDS * 1000)}:all=1,` +
        `apad=whole_dur=${seconds(duration)},atrim=0:${seconds(duration)}[a${i}]`;
      return `${video};${audio}`;
    });
    const labels = durations.map((_, i) => `[v${i}][a${i}]`).join("");
    const output = join(dir, "video.mp4");
    await run(
      ffmpeg,
      [
        "-hide_banner",
        "-nostdin",
        "-loglevel",
        "error",
        ...inputs,
        "-filter_complex",
        `${filters.join(";")};${labels}concat=n=${segments.length}:v=1:a=1[v][a]`,
        "-map",
        "[v]",
        "-map",
        "[a]",
        // Slides are still images: `stillimage` and a moderate quality keep a few
        // minutes at a few MB.
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-tune",
        "stillimage",
        "-crf",
        "26",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "96k",
        "-ac",
        "1",
        "-ar",
        "24000",
        // Stop a little past the limit: the duration check below then sees it.
        "-t",
        seconds(maxDurationSeconds + 1),
        "-movflags",
        "+faststart",
        "-map_metadata",
        "-1",
        "-f",
        "mp4",
        output,
      ],
      { signal, timeoutMs },
    );
    const durationSeconds = await probeDuration(ffprobe, output, { signal, timeoutMs });
    if (durationSeconds > maxDurationSeconds + 0.5) {
      throw new VideoTooLongError(durationSeconds, maxDurationSeconds);
    }
    const mp4 = new Uint8Array(await readFile(output));
    let start = 0;
    const timeline = durations.map((duration) => {
      const segment = { startSeconds: start, durationSeconds: duration };
      start += duration;
      return segment;
    });
    return { mp4, durationSeconds, segments: timeline };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export class VideoTooLongError extends VideoEncodeError {
  constructor(
    readonly durationSeconds: number,
    readonly maxDurationSeconds: number,
  ) {
    super(
      `The video would be ${Math.round(durationSeconds)} s long, more than ${maxDurationSeconds} s`,
    );
    this.name = "VideoTooLongError";
  }
}

// The shared runner's failures (not installed, timed out, exited with an error) as this
// module's; an abort's reason stays as it is.
async function run(
  command: string,
  args: string[],
  options: { signal?: AbortSignal; timeoutMs: number },
): Promise<string> {
  try {
    return await runProcess(command, args, options);
  } catch (error) {
    if (error instanceof AudioJoinError) {
      throw new VideoEncodeError(error.message, { cause: error });
    }
    throw error;
  }
}

async function probeDuration(
  ffprobe: string,
  path: string,
  options: { signal?: AbortSignal; timeoutMs: number },
): Promise<number> {
  const stdout = await run(
    ffprobe,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "mp4",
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
    throw new VideoEncodeError(
      `ffprobe reported no duration: ${stdout.trim().slice(0, 200)}`,
    );
  }
  return duration;
}
