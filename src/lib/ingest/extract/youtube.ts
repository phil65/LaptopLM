import "server-only";

import { z } from "zod";

import { aiEnv } from "@/lib/env";
import { FetchRefused, guardedFetch } from "@/lib/fetch/guarded";
import { youtubeWatchUrl } from "@/lib/youtube";

import { transcriptMarkdown, type Cue } from "../transcript";
import type { RawMeta } from "./meta";
import { ExtractionError } from "./meta";
import { mockYouTubeFetch } from "./youtube-mock";
import type { Fetcher } from "./url";
import { fetchUrl } from "./url";

// A YouTube video as a source (task 8.2): its captions, not its page (a watch page is a
// script that shows nothing to Readability). Two requests, both through the guarded
// fetch (the same address rules as any URL), without cookies:
//
// 1. YouTube's player API (`youtubei/v1/player`) with the Android app's client: the
//    answer names the video's title, channel and caption tracks. The web client's tracks
//    need a proof-of-origin token from data-center addresses (`exp=xpe` in their URLs)
//    and then come back empty; the Android client's don't (checked from the production
//    server on 2026-12-02, docs/reviews/2026-12-02-m8-media-sources.md).
// 2. The chosen track as JSON (`fmt=json3`): timed cues, which become the transcript
//    (../transcript.ts).
//
// Everything in both answers is the video's (untrusted): parsed with bounds, the track's
// URL accepted only on YouTube's own caption path, the text cleaned like any other.
//
// Captions that can't be read (YouTube's bot check, which answers most requests from the
// production server, an empty track, none at all) throw CaptionsUnreadable: Gemini reads
// the video then (./youtube-gemini.ts).

export const YOUTUBE_MESSAGES = {
  // The answer came, without captions in it (YouTube's token wall, or a damaged track).
  unreadable: "We couldn't read this video's captions.",
  noCaptions: "This video has no captions to read.",
  unavailable:
    "This video isn't available (it may be private, removed or age-restricted).",
  busy: "YouTube didn't answer as expected, try again later.",
} as const;

/** No captions to read; what the player said of the video, for Gemini to read it. */
export class CaptionsUnreadable extends ExtractionError {
  constructor(
    message: string,
    readonly video: {
      seconds: number | null;
      title: string | null;
      author: string | null;
    },
    options: { cause?: unknown } = {},
  ) {
    super(message, options);
    this.name = "CaptionsUnreadable";
  }
}

const NOTHING_KNOWN = { seconds: null, title: null, author: null };

// The video's length, title and channel from a player's answer that played.
function knownOf(answer: PlayerResponse): CaptionsUnreadable["video"] {
  const details = answer.videoDetails;
  const seconds = Number(details?.lengthSeconds);
  return {
    // Zero is a live stream's (or nothing said).
    seconds: Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null,
    title: details?.title ?? null,
    author: details?.author ?? null,
  };
}

const PLAYER_URL = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";
// The Android app's client, as youtube-transcript-api sends it: a current app version
// (an old one is refused with "update your app"). Bump it when YouTube refuses it.
const CLIENT = { clientName: "ANDROID", clientVersion: "20.10.38", hl: "en", gl: "US" };

// A video's tracks: a few dozen languages at most.
const MAX_TRACKS = 300;
// A cue is a few words; ten hours of captions are about 20,000 of them.
const MAX_EVENTS = 200_000;
const MAX_SEGMENTS = 200;
const MAX_LANGUAGE = 35;

const text = z.string().max(10_000);
const runs = z
  .object({
    simpleText: text.optional(),
    runs: z
      .array(z.object({ text: text.optional() }))
      .max(50)
      .optional(),
  })
  .optional();

const trackSchema = z.object({
  baseUrl: z.string().max(4096),
  languageCode: z.string().min(1).max(MAX_LANGUAGE),
  // "asr" for automatic captions; absent for the uploader's own.
  kind: z.string().max(20).optional(),
  name: runs,
});
export type CaptionTrack = z.infer<typeof trackSchema>;

// What's read of the player's answer; the rest (streams, ads, tracking) is ignored.
const playerSchema = z.object({
  playabilityStatus: z
    .object({ status: z.string().max(100), reason: text.optional() })
    .optional(),
  videoDetails: z
    .object({
      videoId: z.string().max(20).optional(),
      title: text.optional(),
      author: text.optional(),
      lengthSeconds: z.string().max(20).optional(),
    })
    .optional(),
  captions: z
    .object({
      playerCaptionsTracklistRenderer: z
        .object({
          captionTracks: z.array(trackSchema).max(MAX_TRACKS).optional(),
          audioTracks: z
            .array(z.object({ defaultCaptionTrackIndex: z.number().int().optional() }))
            .max(MAX_TRACKS)
            .optional(),
          defaultAudioTrackIndex: z.number().int().optional(),
        })
        .optional(),
    })
    .optional(),
});
export type PlayerResponse = z.infer<typeof playerSchema>;

const json3Schema = z.object({
  events: z
    .array(
      z.object({
        tStartMs: z.number().nonnegative().optional(),
        segs: z
          .array(z.object({ utf8: text.optional() }))
          .max(MAX_SEGMENTS)
          .optional(),
      }),
    )
    .max(MAX_EVENTS)
    .optional(),
});

export type YouTubeOptions = {
  signal?: AbortSignal;
  // The notebook's language (its sources' most common), whose captions come first.
  language?: string | null;
  // The seam for tests; production uses the guarded fetch (mock captions under AI_MOCK).
  fetch?: Fetcher;
};

export type YouTubeTranscript = {
  markdown: string;
  meta: RawMeta;
  finalUrl: string;
};

/** The guarded fetch, or deterministic captions under AI_MOCK (E2E runs, local work). */
export function youtubeFetcher(): Fetcher {
  return aiEnv().AI_MOCK ? mockYouTubeFetch : guardedFetch;
}

function primary(language: string): string {
  return language.toLowerCase().split(/[-_]/, 1)[0] ?? "";
}

/**
 * The track to read: the uploader's captions before automatic ones, in the notebook's
 * language if the video has it, else in the video's own (the automatic track's language,
 * or YouTube's default track's), else the first there is.
 */
export function chooseTrack(
  tracks: readonly CaptionTrack[],
  options: { language?: string | null; defaultTrack?: CaptionTrack } = {},
): CaptionTrack | null {
  if (tracks.length === 0) return null;
  const isAsr = (track: CaptionTrack) => track.kind === "asr";
  const original =
    tracks.find(isAsr)?.languageCode ??
    options.defaultTrack?.languageCode ??
    tracks[0]!.languageCode;
  const inLanguage = (language: string, asr: boolean) =>
    tracks.find(
      (track) =>
        isAsr(track) === asr && primary(track.languageCode) === primary(language),
    );
  const wanted = options.language ? [options.language, original] : [original];
  for (const language of wanted) {
    const found = inLanguage(language, false) ?? inLanguage(language, true);
    if (found) return found;
  }
  return tracks.find((track) => !isAsr(track)) ?? tracks[0]!;
}

/** The track's URL as JSON cues, if it is on YouTube's caption path; null otherwise. */
export function captionUrl(baseUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== "www.youtube.com" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/api/timedtext"
  ) {
    return null;
  }
  url.searchParams.set("fmt", "json3");
  return url.href;
}

/** The cues of a json3 track; null when it isn't one. */
export function parseJson3(body: string): Cue[] | null {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return null;
  }
  const parsed = json3Schema.safeParse(data);
  if (!parsed.success) return null;
  const cues: Cue[] = [];
  for (const event of parsed.data.events ?? []) {
    if (event.tStartMs === undefined || !event.segs) continue;
    const words = event.segs.map((seg) => seg.utf8 ?? "").join("");
    if (words.trim() !== "") cues.push({ start: event.tStartMs / 1000, text: words });
  }
  return cues;
}

// The player's answer, parsed. Whatever refuses it (a redirect, an empty answer, an
// error status: an outdated client version, a rate limit) is YouTube's, said as such;
// retried where the guarded fetch's refusal may pass later.
async function player(
  videoId: string,
  fetch: Fetcher,
  signal: AbortSignal | undefined,
): Promise<PlayerResponse> {
  let resource: Awaited<ReturnType<Fetcher>>;
  try {
    resource = await fetchUrl(PLAYER_URL, {
      fetch,
      signal,
      post: {
        body: JSON.stringify({ context: { client: CLIENT }, videoId }),
        contentType: "application/json",
      },
    });
  } catch (error) {
    if (!(error instanceof ExtractionError)) throw error;
    console.warn(`YouTube's player refused video ${videoId}`, error.message);
    throw new ExtractionError(YOUTUBE_MESSAGES.busy, {
      retryable: error.retryable,
      cause: error,
    });
  }
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder().decode(resource.bytes));
  } catch {
    throw new ExtractionError(YOUTUBE_MESSAGES.busy, { retryable: true });
  }
  const parsed = playerSchema.safeParse(data);
  if (!parsed.success) {
    console.warn("YouTube's player answer has an unexpected shape", parsed.error.message);
    throw new ExtractionError(YOUTUBE_MESSAGES.busy, { retryable: true });
  }
  return parsed.data;
}

// Statuses of a video that can't be played (and has no captions to give): private,
// removed, age-restricted (LOGIN_REQUIRED), not in this country.
const UNPLAYABLE = new Set([
  "ERROR",
  "UNPLAYABLE",
  "LOGIN_REQUIRED",
  "CONTENT_CHECK_REQUIRED",
]);

const BOT_CHECK = /\bbot\b/i;

/** The video's captions as a transcript, with its title and channel. */
export async function youtubeTranscript(
  videoId: string,
  options: YouTubeOptions = {},
): Promise<YouTubeTranscript> {
  const fetch = options.fetch ?? youtubeFetcher();
  const answer = await player(videoId, fetch, options.signal);
  // No status at all is no player's answer (an error envelope, a changed API).
  const status = answer.playabilityStatus?.status;
  if (status === undefined) {
    console.warn(`YouTube's player answer for ${videoId} has no playability status`);
    throw new ExtractionError(YOUTUBE_MESSAGES.busy, { retryable: true });
  }
  if (status !== "OK") {
    console.warn(
      `YouTube refused video ${videoId}: ${status}`,
      answer.playabilityStatus?.reason?.slice(0, 200) ?? "",
    );
    // YouTube's bot check answers LOGIN_REQUIRED too ("Sign in to confirm you're not a
    // bot"), for most videos asked for from a data-center address (the production
    // server's, measured 2026-12-02): the video is there, we just can't read it.
    const botCheck = BOT_CHECK.test(answer.playabilityStatus?.reason ?? "");
    if (UNPLAYABLE.has(status) && !botCheck) {
      throw new ExtractionError(YOUTUBE_MESSAGES.unavailable);
    }
    throw new CaptionsUnreadable(YOUTUBE_MESSAGES.unreadable, NOTHING_KNOWN);
  }
  const known = knownOf(answer);
  const list = answer.captions?.playerCaptionsTracklistRenderer;
  // YouTube's default track, by its index in the list as YouTube sent it.
  const defaultIndex =
    list?.audioTracks?.[list.defaultAudioTrackIndex ?? 0]?.defaultCaptionTrackIndex;
  const defaultTrack =
    defaultIndex == null ? undefined : list?.captionTracks?.[defaultIndex];
  const tracks = (list?.captionTracks ?? []).filter(
    (track) => captionUrl(track.baseUrl) !== null,
  );
  if ((list?.captionTracks?.length ?? 0) > 0 && tracks.length === 0) {
    console.warn(`YouTube video ${videoId}: no caption track on the caption path`);
    throw new CaptionsUnreadable(YOUTUBE_MESSAGES.unreadable, known);
  }
  const track = chooseTrack(tracks, { language: options.language, defaultTrack });
  if (!track) throw new CaptionsUnreadable(YOUTUBE_MESSAGES.noCaptions, known);

  let body: string;
  try {
    // Answered where it is: a redirect would leave YouTube's caption path (a consent or
    // "sorry" page).
    const resource = await fetch(captionUrl(track.baseUrl)!, {
      signal: options.signal,
      noRedirects: true,
    });
    body = new TextDecoder().decode(resource.bytes);
  } catch (error) {
    // An empty answer (sniffed as nothing): the token wall's answer.
    if (
      error instanceof FetchRefused &&
      (error.reason === "unsupported-type" || error.reason === "bad-redirect")
    ) {
      console.warn(`YouTube video ${videoId}: no caption track (${error.reason})`);
      throw new CaptionsUnreadable(YOUTUBE_MESSAGES.unreadable, known, { cause: error });
    }
    if (error instanceof FetchRefused) {
      throw new ExtractionError(YOUTUBE_MESSAGES.busy, { retryable: true, cause: error });
    }
    throw error;
  }
  const cues = parseJson3(body);
  if (cues === null || cues.length === 0) {
    console.warn(`YouTube video ${videoId}: no cues in the caption track`);
    throw new CaptionsUnreadable(YOUTUBE_MESSAGES.unreadable, known);
  }
  const markdown = transcriptMarkdown(cues);
  if (markdown === "") throw new CaptionsUnreadable(YOUTUBE_MESSAGES.unreadable, known);
  return {
    markdown,
    meta: {
      title: known.title,
      author: known.author,
      site: "YouTube",
      language: track.languageCode,
    },
    finalUrl: youtubeWatchUrl(videoId),
  };
}
