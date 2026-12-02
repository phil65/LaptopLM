import "server-only";

import { formatTimestamp, parseTimestamp } from "@/lib/timestamps";

import type { PageStart } from "./pages";

// A recording's text (a YouTube video's captions, an audio file's transcript) as a
// source's Markdown: paragraphs, each opened by its start time ("[4:05] …"). The times
// stay in the text, where the reader and the model see them, and are read back from it
// after sanitizing (which may shift offsets, never lines): each chunk then starts at the
// time of the paragraph its own text starts in.
//
// Only this module writes a line's start: a cue's text has its line breaks collapsed, so
// nothing a video or a model says can open a line, and with it fake a time.

/** A piece of a recording's text and where it starts, in seconds. */
export type Cue = { start: number; text: string };

// The extraction paths whose Markdown is a transcript (src/lib/ingest/job.ts).
export const YOUTUBE_EXTRACTION = "youtube:captions";
// A video without readable captions, transcribed by Gemini (extract/youtube-gemini.ts).
export const YOUTUBE_GEMINI_EXTRACTION = "youtube:gemini";
export const AUDIO_EXTRACTION = "audio:transcript";
export const TIMED_EXTRACTIONS: ReadonlySet<string> = new Set([
  YOUTUBE_EXTRACTION,
  YOUTUBE_GEMINI_EXTRACTION,
  AUDIO_EXTRACTION,
]);

// A paragraph ends at the first sentence end after MIN seconds, or at MAX whatever: a
// citation lands within a minute of what it cites, and paragraphs stay readable.
const MIN_PARAGRAPH_SECONDS = 20;
const MAX_PARAGRAPH_SECONDS = 60;
const SENTENCE_END = /[.!?…]["'”’)\]]*$/;

// Control characters (NUL included, which Postgres refuses) and the bidi controls that
// would reorder the text around them; line breaks and tabs become spaces with the rest.
const UNPRINTABLE = /[\p{Cc}\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu;

/** A cue's text on one line, without control characters. */
export function cueText(text: string): string {
  return text
    .toWellFormed()
    .replaceAll(/\s+/g, " ")
    .replaceAll(UNPRINTABLE, "")
    .replaceAll(/ {2,}/g, " ")
    .trim();
}

/**
 * The cues as paragraphs, each opened by "[m:ss] " (its first cue's start), separated by
 * blank lines. Empty cues are left out; cues are taken in order of their start.
 */
export function transcriptMarkdown(cues: readonly Cue[]): string {
  const sorted = cues
    .map((cue) => ({ start: Math.max(0, cue.start), text: cueText(cue.text) }))
    .filter((cue) => cue.text !== "" && Number.isFinite(cue.start))
    .toSorted((a, b) => a.start - b.start);
  const paragraphs: string[] = [];
  let start = 0;
  let words: string[] = [];
  const flush = () => {
    if (words.length > 0)
      paragraphs.push(`[${formatTimestamp(start)}] ${words.join(" ")}`);
    words = [];
  };
  for (const cue of sorted) {
    if (words.length > 0 && cue.start - start >= MAX_PARAGRAPH_SECONDS) flush();
    if (words.length === 0) start = cue.start;
    words.push(cue.text);
    if (cue.start - start >= MIN_PARAGRAPH_SECONDS && SENTENCE_END.test(cue.text)) {
      flush();
    }
  }
  flush();
  return paragraphs.join("\n\n");
}

// A paragraph's time at the start of its line, its brackets maybe escaped (once or more): the sanitizer
// escapes brackets where it gives up on a paragraph's links (or on all of them), and the
// times must survive that (review). Only this module starts a line, so the escaped form
// is ours too.
const LINE_TIME = /^\\*\[((?:\d{1,2}:)?\d{1,3}:\d{2})\\*\] /gm;

/**
 * Where each paragraph's time starts in the (sanitized) transcript, as the chunker takes
 * pages: `page` is the time in seconds. A time earlier than the one before is skipped
 * (only this module writes them, in order).
 */
export function timeMarks(text: string): PageStart[] {
  const marks: PageStart[] = [];
  for (const match of text.matchAll(LINE_TIME)) {
    const seconds = parseTimestamp(match[1]!);
    if (seconds === null) continue;
    const last = marks.at(-1);
    if (last && seconds < last.page) continue;
    marks.push({ start: match.index, page: seconds });
  }
  return marks;
}
