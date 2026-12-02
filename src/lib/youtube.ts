// Which URLs are YouTube videos, and the link to one at a time. Shared by the server
// (ingestion takes a video's captions instead of its page) and the client (the icon, a
// citation's link); no server-only imports.

// A video ID: 11 characters of YouTube's URL-safe Base64.
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

const WATCH_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);
// The paths that name a video in their second segment.
const VIDEO_PATHS = new Set(["shorts", "live", "embed", "v", "e"]);

function asId(value: string | null | undefined): string | null {
  return value && VIDEO_ID.test(value) ? value : null;
}

/** Whether `value` is a video ID (and nothing else: no path, query or host in it). */
export function isVideoId(value: string): boolean {
  return VIDEO_ID.test(value);
}

/**
 * The video's ID for a link to it (`watch?v=`, `youtu.be/`, `shorts/`, `live/`,
 * `embed/`, with or without a timestamp), null for anything else: a channel, a playlist
 * without a video, another site.
 */
export function youtubeVideoId(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "" || url.port !== "") return null;
  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split("/").filter(Boolean);
  if (host === "youtu.be") return segments.length === 1 ? asId(segments[0]) : null;
  if (!WATCH_HOSTS.has(host)) return null;
  if (segments.length === 1 && segments[0] === "watch") {
    return asId(url.searchParams.get("v"));
  }
  if (segments.length === 2 && VIDEO_PATHS.has(segments[0]!)) return asId(segments[1]);
  return null;
}

/** The video's page, at `seconds` when given (whole seconds, as YouTube's `t` takes). */
export function youtubeWatchUrl(videoId: string, seconds?: number | null): string {
  const url = new URL("https://www.youtube.com/watch");
  url.searchParams.set("v", videoId);
  if (seconds != null && Number.isFinite(seconds)) {
    url.searchParams.set("t", `${Math.max(0, Math.floor(seconds))}s`);
  }
  return url.href;
}
