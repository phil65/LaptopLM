import "server-only";

import type { FetchedResource, GuardedFetchOptions } from "@/lib/fetch/guarded";
import { FetchRefused } from "@/lib/fetch/guarded";

// YouTube under AI_MOCK (E2E runs, local work without the network): the player's answer
// and a caption track, deterministic, in the shapes YouTube sends (./youtube.ts parses
// them as it parses the real ones). Never in production: AI_MOCK is refused there
// (src/lib/env.ts).

// A video whose caption track comes back empty, as YouTube's token wall answers.
export const MOCK_NO_CAPTIONS_VIDEO = "noCaptions0";

// Three minutes of a talk about tides, a cue every 10 seconds.
export const MOCK_CAPTIONS = [
  "Welcome to this short lecture about the tides.",
  "Twice a day the sea rises along the coast and falls again.",
  "The moon pulls on the oceans,",
  "and the water bulges on the side that faces it.",
  "A second bulge forms on the far side of the earth.",
  "As the earth turns, every coast passes through both bulges.",
  "That is why most places see two high tides a day.",
  "The sun pulls on the oceans too, but less than the moon.",
  "When sun and moon line up, their pulls add up.",
  "Those are the spring tides, with the highest high water.",
  "When they pull at right angles, the tides are weaker.",
  "Those are the neap tides, a week after the spring tides.",
  "The shape of a coast changes the tide a great deal.",
  "In the Bay of Fundy the water rises by sixteen metres.",
  "In the Mediterranean it barely rises at all.",
  "Tide tables predict all of this years in advance.",
  "Sailors and fishermen plan their days around them.",
  "Thank you for watching this lecture about the tides.",
];

function answer(url: string, body: unknown): FetchedResource {
  return {
    finalUrl: url,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    bytes: new TextEncoder().encode(JSON.stringify(body)),
    type: "text",
  };
}

function playerAnswer(url: string, videoId: string): FetchedResource {
  const base = `https://www.youtube.com/api/timedtext?v=${videoId}&caps=asr&fmt=srv3`;
  return answer(url, {
    playabilityStatus: { status: "OK" },
    videoDetails: {
      videoId,
      title: `Mock lecture ${videoId}`,
      author: "Mock Channel",
      lengthSeconds: String(MOCK_CAPTIONS.length * 10),
    },
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [
          {
            baseUrl: `${base}&lang=en`,
            languageCode: "en",
            name: { runs: [{ text: "English" }] },
          },
          {
            baseUrl: `${base}&kind=asr&lang=en`,
            languageCode: "en",
            kind: "asr",
            name: { runs: [{ text: "English (auto-generated)" }] },
          },
        ],
        audioTracks: [{ defaultCaptionTrackIndex: 0 }],
        defaultAudioTrackIndex: 0,
      },
    },
  });
}

function captionsAnswer(url: string): FetchedResource {
  return answer(url, {
    wireMagic: "pb3",
    events: MOCK_CAPTIONS.flatMap((text, index) => [
      { tStartMs: index * 10_000, dDurationMs: 9000, segs: [{ utf8: text }] },
      // The line breaks automatic captions carry between cues.
      { tStartMs: index * 10_000 + 9000, aAppend: 1, segs: [{ utf8: "\n" }] },
    ]),
  });
}

export async function mockYouTubeFetch(
  url: string,
  options: GuardedFetchOptions = {},
): Promise<FetchedResource> {
  options.signal?.throwIfAborted();
  const parsed = new URL(url);
  if (parsed.hostname !== "www.youtube.com") {
    throw new FetchRefused("unresolvable");
  }
  if (parsed.pathname === "/youtubei/v1/player" && options.post) {
    const { videoId } = JSON.parse(options.post.body) as { videoId: string };
    return playerAnswer(url, videoId);
  }
  if (parsed.pathname === "/api/timedtext") {
    if (parsed.searchParams.get("v") === MOCK_NO_CAPTIONS_VIDEO) {
      throw new FetchRefused("unsupported-type");
    }
    return captionsAnswer(url);
  }
  throw new FetchRefused(
    "http-error",
    "The site answered with an error (HTTP 404).",
    404,
  );
}
