// Times in a recording (a YouTube video's captions, an audio file's transcript) as people
// read them: "4:05", "1:02:03". Shared by the server (transcripts, chunks) and the client
// (citations); no server-only imports.

// Ten hours: no transcript we make is longer (audio is capped at an hour, a video's
// captions at the source's size); larger is a broken value.
export const MAX_SECONDS = 10 * 60 * 60;

/** "m:ss" under an hour, "h:mm:ss" from one on; whole seconds, rounded down. */
export function formatTimestamp(seconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = String(total % 60).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}`
    : `${minutes}:${rest}`;
}

const TIMESTAMP = /^(?:(\d{1,2}):)?(\d{1,3}):(\d{2})(?:\.\d{1,3})?$/;

/**
 * Seconds of "m:ss", "mm:ss" or "h:mm:ss" (a fraction is dropped), null for anything
 * else: seconds past 59, minutes past 59 with hours, or past MAX_SECONDS.
 */
export function parseTimestamp(text: string): number | null {
  const match = TIMESTAMP.exec(text.trim());
  if (!match) return null;
  const hours = match[1] === undefined ? 0 : Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  if (seconds > 59 || (match[1] !== undefined && minutes > 59)) return null;
  const total = hours * 3600 + minutes * 60 + seconds;
  return total <= MAX_SECONDS ? total : null;
}

/** A start time as citations carry it: a whole number of seconds, or null. */
export function validSeconds(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_SECONDS
    ? value
    : null;
}
