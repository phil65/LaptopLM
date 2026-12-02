import { describe, expect, test } from "bun:test";

import type { FetchedResource, GuardedFetchOptions } from "@/lib/fetch/guarded";
import { FetchRefused } from "@/lib/fetch/guarded";

import { ExtractionError } from "./meta";
import {
  CaptionsUnreadable,
  YOUTUBE_MESSAGES,
  captionUrl,
  chooseTrack,
  parseJson3,
  youtubeTranscript,
  type CaptionTrack,
} from "./youtube";
import { MOCK_CAPTIONS, MOCK_NO_CAPTIONS_VIDEO, mockYouTubeFetch } from "./youtube-mock";

const ID = "abcdefghijk";
const CAPTIONS = "https://www.youtube.com/api/timedtext?v=abcdefghijk&fmt=srv3";

function json(url: string, body: unknown): FetchedResource {
  return {
    finalUrl: url,
    status: 200,
    headers: new Headers(),
    bytes: new TextEncoder().encode(
      typeof body === "string" ? body : JSON.stringify(body),
    ),
    type: "text",
  };
}

type Call = { url: string; options: GuardedFetchOptions | undefined };

// A fetch that answers the player with `player` and the captions with `captions`.
function youtube(player: unknown, captions: unknown | Error = { events: [] }) {
  const calls: Call[] = [];
  const fetch = async (url: string, options?: GuardedFetchOptions) => {
    calls.push({ url, options });
    if (url.includes("/youtubei/v1/player")) return json(url, player);
    if (captions instanceof Error) throw captions;
    return json(url, captions);
  };
  return { fetch, calls };
}

function playable(tracks: unknown[], details: Record<string, unknown> = {}) {
  return {
    playabilityStatus: { status: "OK" },
    videoDetails: { videoId: ID, title: "A talk", author: "A channel", ...details },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: tracks } },
  };
}

async function rateLimited(): Promise<FetchedResource> {
  throw new FetchRefused(
    "http-error",
    "The site answered with an error (HTTP 429).",
    429,
  );
}

async function failure(promise: Promise<unknown>): Promise<ExtractionError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ExtractionError) return error;
    throw error;
  }
  throw new Error("expected an ExtractionError");
}

const track = (languageCode: string, kind?: string): CaptionTrack => ({
  baseUrl: `${CAPTIONS}&lang=${languageCode}${kind ? `&kind=${kind}` : ""}`,
  languageCode,
  ...(kind && { kind }),
});

describe("chooseTrack", () => {
  const tracks = [track("en"), track("en", "asr"), track("de-DE"), track("ja")];

  test("the uploader's captions in the notebook's language first", () => {
    expect(chooseTrack(tracks, { language: "de" })?.languageCode).toBe("de-DE");
    expect(chooseTrack(tracks, { language: "ja-JP" })?.languageCode).toBe("ja");
  });

  test("else the video's own language, the uploader's before automatic ones", () => {
    expect(chooseTrack(tracks, { language: "fr" })).toEqual(track("en"));
    expect(chooseTrack(tracks)).toEqual(track("en"));
  });

  test("automatic captions in the language when there are no others", () => {
    const only = [track("fr"), track("de", "asr")];
    expect(chooseTrack(only, { language: "de" })).toEqual(track("de", "asr"));
    // The automatic track's language is the video's own.
    expect(chooseTrack(only)).toEqual(track("de", "asr"));
  });

  test("YouTube's default track names the language without an automatic one", () => {
    const manual = [track("fr"), track("es")];
    expect(chooseTrack(manual, { defaultTrack: manual[1] })?.languageCode).toBe("es");
    expect(chooseTrack(manual, {})?.languageCode).toBe("fr");
  });

  test("none without tracks", () => {
    expect(chooseTrack([])).toBeNull();
  });
});

describe("captionUrl", () => {
  test("YouTube's caption path, as JSON", () => {
    expect(captionUrl(`${CAPTIONS}&lang=en`)).toBe(
      "https://www.youtube.com/api/timedtext?v=abcdefghijk&fmt=json3&lang=en",
    );
  });

  test.each([
    "http://www.youtube.com/api/timedtext?v=x",
    "https://evil.example/api/timedtext?v=x",
    "https://www.youtube.com.evil.example/api/timedtext",
    "https://www.youtube.com:444/api/timedtext",
    "https://user@www.youtube.com/api/timedtext",
    "https://www.youtube.com/redirect?q=https://evil.example",
    "not a url",
  ])("anything else is refused: %s", (url) => {
    expect(captionUrl(url)).toBeNull();
  });
});

describe("parseJson3", () => {
  test("each event with text, at its start in seconds", () => {
    const cues = parseJson3(
      JSON.stringify({
        events: [
          { tStartMs: 0, dDurationMs: 211_879 },
          { tStartMs: 320, segs: [{ utf8: "[Music]" }] },
          { tStartMs: 18_790, aAppend: 1, segs: [{ utf8: "\n" }] },
          {
            tStartMs: 18_800,
            segs: [{ utf8: "We're" }, { utf8: " no", tOffsetMs: 239 }],
          },
        ],
      }),
    );
    expect(cues).toEqual([
      { start: 0.32, text: "[Music]" },
      { start: 18.8, text: "We're no" },
    ]);
  });

  test("null for what isn't a track", () => {
    expect(parseJson3("")).toBeNull();
    expect(parseJson3("<?xml version='1.0'?><timedtext/>")).toBeNull();
    expect(parseJson3(JSON.stringify({ events: "no" }))).toBeNull();
    expect(parseJson3(JSON.stringify({ events: [{ tStartMs: -1 }] }))).toBeNull();
  });

  test("an empty track has no cues", () => {
    expect(parseJson3(JSON.stringify({ wireMagic: "pb3" }))).toEqual([]);
  });
});

describe("youtubeTranscript", () => {
  test("asks the player as the Android app, then reads the chosen track", async () => {
    const { fetch, calls } = youtube(playable([track("en")]), {
      events: [
        { tStartMs: 1000, segs: [{ utf8: "Hello and welcome." }] },
        { tStartMs: 75_000, segs: [{ utf8: "Later on." }] },
      ],
    });
    const result = await youtubeTranscript(ID, { fetch });
    expect(result).toEqual({
      markdown: "[0:01] Hello and welcome.\n\n[1:15] Later on.",
      meta: { title: "A talk", author: "A channel", site: "YouTube", language: "en" },
      finalUrl: `https://www.youtube.com/watch?v=${ID}`,
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toStartWith("https://www.youtube.com/youtubei/v1/player");
    const body = JSON.parse(calls[0]!.options!.post!.body) as {
      context: { client: { clientName: string } };
      videoId: string;
    };
    expect(body.videoId).toBe(ID);
    expect(body.context.client.clientName).toBe("ANDROID");
    expect(calls[1]!.url).toContain("fmt=json3");
    expect(calls[1]!.options?.post).toBeUndefined();
  });

  test("an empty caption track (the token wall) is the clear message", async () => {
    const empty = new FetchRefused("unsupported-type");
    const { fetch } = youtube(playable([track("en")]), empty);
    const error = await failure(youtubeTranscript(ID, { fetch }));
    expect(error.message).toBe(YOUTUBE_MESSAGES.unreadable);
    expect(error.retryable).toBe(false);
  });

  test("a track without cues, or not a track, is the same message", async () => {
    for (const captions of [
      { wireMagic: "pb3" },
      "<timedtext/>",
      { events: [{ tStartMs: 0 }] },
    ]) {
      const { fetch } = youtube(playable([track("en")]), captions);
      expect((await failure(youtubeTranscript(ID, { fetch }))).message).toBe(
        YOUTUBE_MESSAGES.unreadable,
      );
    }
  });

  test("an answer without a playability status is YouTube's trouble, retried (review)", async () => {
    for (const player of [{}, { error: { code: 400, message: "Bad request" } }]) {
      const { fetch } = youtube(player);
      const error = await failure(youtubeTranscript(ID, { fetch }));
      expect(error.message).toBe(YOUTUBE_MESSAGES.busy);
      expect(error.retryable).toBe(true);
    }
  });

  test("the player's refusals are YouTube's, whatever the guarded fetch says (review)", async () => {
    for (const refusal of [
      new FetchRefused("bad-redirect"),
      new FetchRefused("unsupported-type"),
      new FetchRefused("http-error", "The site answered with an error (HTTP 403).", 403),
    ]) {
      const fetch = async (): Promise<FetchedResource> => {
        throw refusal;
      };
      expect((await failure(youtubeTranscript(ID, { fetch }))).message).toBe(
        YOUTUBE_MESSAGES.busy,
      );
    }
  });

  test("YouTube's default track counts in the list as sent, before filtering (review)", async () => {
    const bad = { baseUrl: "https://evil.example/api/timedtext", languageCode: "de" };
    const { fetch, calls } = youtube(
      {
        ...playable([bad, track("fr"), track("es")]),
        captions: {
          playerCaptionsTracklistRenderer: {
            captionTracks: [bad, track("fr"), track("es")],
            audioTracks: [{ defaultCaptionTrackIndex: 1 }],
            defaultAudioTrackIndex: 0,
          },
        },
      },
      { events: [{ tStartMs: 0, segs: [{ utf8: "Bonjour." }] }] },
    );
    await youtubeTranscript(ID, { fetch });
    expect(calls[1]!.url).toContain("lang=fr");
  });

  test("the caption track is read where it is, no redirect followed (review)", async () => {
    const { fetch, calls } = youtube(
      playable([track("en")]),
      new FetchRefused("bad-redirect"),
    );
    expect((await failure(youtubeTranscript(ID, { fetch }))).message).toBe(
      YOUTUBE_MESSAGES.unreadable,
    );
    expect(calls[1]!.options?.noRedirects).toBe(true);
  });

  test("a video without tracks has no captions", async () => {
    const { fetch, calls } = youtube({
      playabilityStatus: { status: "OK" },
      videoDetails: { videoId: ID },
    });
    expect((await failure(youtubeTranscript(ID, { fetch }))).message).toBe(
      YOUTUBE_MESSAGES.noCaptions,
    );
    expect(calls).toHaveLength(1);
  });

  test("a track elsewhere than YouTube's caption path is never fetched", async () => {
    const { fetch, calls } = youtube(
      playable([
        { baseUrl: "http://169.254.169.254/latest/meta-data", languageCode: "en" },
      ]),
    );
    expect((await failure(youtubeTranscript(ID, { fetch }))).message).toBe(
      YOUTUBE_MESSAGES.unreadable,
    );
    expect(calls).toHaveLength(1);
  });

  test("YouTube's bot check is the clear message, not a missing video", async () => {
    const { fetch } = youtube({
      playabilityStatus: {
        status: "LOGIN_REQUIRED",
        reason: "Sign in to confirm you’re not a bot",
      },
    });
    expect((await failure(youtubeTranscript(ID, { fetch }))).message).toBe(
      YOUTUBE_MESSAGES.unreadable,
    );
  });

  test("a video that can't be played is unavailable", async () => {
    for (const status of ["ERROR", "LOGIN_REQUIRED", "UNPLAYABLE"]) {
      const { fetch } = youtube({
        playabilityStatus: { status, reason: "Private video" },
      });
      expect((await failure(youtubeTranscript(ID, { fetch }))).message).toBe(
        YOUTUBE_MESSAGES.unavailable,
      );
    }
  });

  test("an answer that isn't the player's is retried", async () => {
    for (const player of ["<html>", { captions: "nope" }]) {
      const { fetch } = youtube(player);
      const error = await failure(youtubeTranscript(ID, { fetch }));
      expect(error.message).toBe(YOUTUBE_MESSAGES.busy);
      expect(error.retryable).toBe(true);
    }
  });

  test("the player refused (rate limit) is retried", async () => {
    const error = await failure(youtubeTranscript(ID, { fetch: rateLimited }));
    expect(error.retryable).toBe(true);
  });

  test("the notebook's language picks the track", async () => {
    const { fetch, calls } = youtube(playable([track("en"), track("de")]), {
      events: [{ tStartMs: 0, segs: [{ utf8: "Hallo." }] }],
    });
    const result = await youtubeTranscript(ID, { fetch, language: "de-AT" });
    expect(result.meta.language).toBe("de");
    expect(calls[1]!.url).toContain("lang=de");
  });

  test("the mock answers like YouTube, and fails the no-captions video", async () => {
    const result = await youtubeTranscript(ID, { fetch: mockYouTubeFetch });
    expect(result.meta.title).toBe(`Mock lecture ${ID}`);
    expect(result.markdown).toStartWith(`[0:00] ${MOCK_CAPTIONS[0]}`);
    expect(result.markdown).toContain("\n\n[2:40] Sailors and fishermen");
    const error = await failure(
      youtubeTranscript(MOCK_NO_CAPTIONS_VIDEO, { fetch: mockYouTubeFetch }),
    );
    expect(error.message).toBe(YOUTUBE_MESSAGES.unreadable);
  });

  test("captions that can't be read hand the video on to Gemini, with what the player knew", async () => {
    const bot = youtube({
      playabilityStatus: {
        status: "LOGIN_REQUIRED",
        reason: "Sign in to confirm you’re not a bot",
      },
    });
    const botError = await failure(youtubeTranscript(ID, { fetch: bot.fetch }));
    expect(botError).toBeInstanceOf(CaptionsUnreadable);
    expect((botError as CaptionsUnreadable).video).toEqual({
      seconds: null,
      title: null,
      author: null,
    });

    const none = youtube({
      playabilityStatus: { status: "OK" },
      videoDetails: {
        videoId: ID,
        title: "A talk",
        author: "A channel",
        lengthSeconds: "754",
      },
    });
    const noneError = await failure(youtubeTranscript(ID, { fetch: none.fetch }));
    expect(noneError).toBeInstanceOf(CaptionsUnreadable);
    expect((noneError as CaptionsUnreadable).video).toEqual({
      seconds: 754,
      title: "A talk",
      author: "A channel",
    });

    // A live stream's length is 0: unknown.
    const live = youtube(
      playable([track("en")], { lengthSeconds: "0" }),
      new FetchRefused("unsupported-type"),
    );
    const liveError = await failure(youtubeTranscript(ID, { fetch: live.fetch }));
    expect((liveError as CaptionsUnreadable).video.seconds).toBeNull();

    // A video that can't be played isn't Gemini's either.
    const gone = youtube({
      playabilityStatus: { status: "ERROR", reason: "Video unavailable" },
    });
    expect(
      await failure(youtubeTranscript(ID, { fetch: gone.fetch })),
    ).not.toBeInstanceOf(CaptionsUnreadable);
  });
});
