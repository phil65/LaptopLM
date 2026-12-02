import "server-only";

import type { SniffedType } from "@/lib/sniff";
import { CONTENT_TYPES } from "@/lib/sniff";
import { dbMeter, metered, type Meter } from "@/lib/usage/meter";
import { pagesCost } from "@/lib/usage/prices";
import { captureScope } from "@/lib/usage/scope";

import {
  IsolationError,
  isolatedHtml,
  isolatedMarkdown,
  isolatedPageLabels,
} from "../isolated";
import {
  AUDIO_EXTRACTION,
  YOUTUBE_EXTRACTION,
  YOUTUBE_GEMINI_EXTRACTION,
} from "../transcript";
import type { AudioOptions } from "./audio";
import { isAudio, transcribeAudio } from "./audio";
import type { DoclerClient } from "./docler";
import { converterFor, DOCLER_MAX_PAGES, docler, isTimeout } from "./docler";
import type { Generate } from "./image";
import { isTranscribable, transcribeImage } from "./image";
import type { Extraction, RawMeta } from "./meta";
import {
  ExtractionError,
  MAX_PAGE_COUNT,
  MAX_TITLE,
  boundedPrefix,
  cleanMeta,
  firstText,
} from "./meta";
import { cleanConvertedText } from "./converted-text";
import { decodeText, normalizeText } from "./text";
import { documentTitle, earlyTitle } from "./title";
import type { Fetcher } from "./url";
import { TOO_LARGE, extractHtml, fetchUrl, hostOf } from "./url";
import { CaptionsUnreadable, youtubeFetcher, youtubeTranscript } from "./youtube";
import type { GeminiVideoOptions } from "./youtube-gemini";
import { geminiTranscript } from "./youtube-gemini";
import { youtubeVideoId } from "@/lib/youtube";

export { documentTitle, earlyTitle } from "./title";

export type { Extraction, ExtractionMeta } from "./meta";
export { ExtractionError } from "./meta";

// Extraction for the ingestion job (task 1.6): a source in, its Markdown and metadata out,
// by the sniffed type. Files: PDF and Office through docler, images through Gemini, text
// as is, audio transcribed (./audio.ts). URLs: the guarded fetch, then the same by what
// came back, with HTML through Readability; a YouTube video's captions instead of its
// page (./youtube.ts), or Gemini's transcript of it when there are none to read
// (./youtube-gemini.ts). Failures the user should see are ExtractionErrors; a cancelled job's signal
// rejects with its own reason.

export type ExtractInput =
  // An upload, its type as sniffed when it was stored (the source's content_type).
  | { kind: "file"; bytes: Uint8Array; contentType: string }
  // `language`: the notebook's (its sources' most common), for a video's captions.
  | { kind: "url"; url: string; language?: string | null }
  // Pasted text and notes.
  | { kind: "text"; text: string };

export type ExtractOptions = {
  signal?: AbortSignal;
  // Seams for tests; production uses the defaults.
  fetch?: Fetcher;
  docler?: DoclerClient;
  // Where the conversion's pages are reserved (the daily budget by default).
  meter?: Meter;
  generate?: Generate;
  // Stopped through the signal once the conversion is done or failed.
  pageLabels?: (
    pdf: Uint8Array,
    signal: AbortSignal,
  ) => Promise<(string | null)[] | null>;
  labelsTimeoutMs?: number;
  // Limits of the parses in child processes (../isolated.ts' defaults otherwise).
  isolation?: { timeoutMs?: number; maxRssBytes?: number };
  // The transcription's seams (its model, the minutes' count, the decoders).
  audio?: Omit<AudioOptions, "signal">;
  // Gemini's reading of a YouTube video (its model calls, the minutes).
  youtube?: Omit<GeminiVideoOptions, "signal" | "known" | "fetch">;
};

// pdf.js reads the labels while docler converts, which takes longer; a crafted PDF can keep
// pdf.js waiting after docler is done, or computing and allocating for good (security
// review INPUT-3): it runs in a child process (../isolated.ts), killed at this timeout, at
// its memory limit, or when the conversion fails.
export const LABELS_TIMEOUT_MS = 30_000;

// A source's text, at most (NotebookLM's own limit is 500,000 words, about this many
// characters): beyond it, sanitizing, chunking and embedding one source would take the
// worker's memory and minutes of its time (security review INPUT-5).
export const MAX_SOURCE_CHARS = 3_000_000;
export const TOO_LONG = "This source has too much text (more than 3 million characters).";
export const TOO_COMPLEX = "This source is too large or too complex to read.";

// The labels, or null once `ms` have passed; a cancellation rejects with its reason.
function labelsWithin(
  labels: Promise<(string | null)[] | null>,
  ms: number,
  signal: AbortSignal | undefined,
): Promise<(string | null)[] | null> {
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancelled);
    };
    const cancelled = () => {
      done();
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      done();
      console.warn(`The PDF's page labels took over ${ms} ms; going on without them`);
      resolve(null);
    }, ms);
    if (signal?.aborted) return cancelled();
    signal?.addEventListener("abort", cancelled, { once: true });
    labels.then(
      (value) => {
        done();
        resolve(value);
      },
      () => {
        done();
        resolve(null);
      },
    );
  });
}

const TYPES_BY_CONTENT_TYPE = new Map<string, SniffedType>(
  Object.entries(CONTENT_TYPES).map(([type, contentType]) => [
    contentType,
    type as SniffedType,
  ]),
);

const EMPTY_TEXT = "This text is empty.";

// docling's markers carry the physical page numbers, one per page (blank ones too, since
// docler 2.5.3): the highest is the page count.
const PAGE_MARKER =
  /<!--\s*docler:page_break\s*\{\s*"next_page"\s*:\s*(\d{1,7})\s*\}\s*-->/g;

export function pageCountOf(markdown: string): number | null {
  let highest = 0;
  for (const match of markdown.matchAll(PAGE_MARKER)) {
    const page = Number(match[1]);
    if (page <= MAX_PAGE_COUNT && page > highest) highest = page;
  }
  return highest === 0 ? null : highest;
}

// A conversion counts per page against the daily budget (src/lib/usage/prices.ts says
// why). Before it, the pages are guessed from the size, high (a text PDF's page is about
// 50 to 100 KB); after it, docling's markers count them, and a document without (Word,
// PowerPoint through markitdown) counts a page per 3,000 characters of its Markdown.
const BYTES_PER_PAGE_GUESS = 50 * 1024;
const CHARS_PER_PAGE = 3000;

function guessPages(bytes: number): number {
  return Math.min(MAX_PAGE_COUNT, Math.max(1, Math.ceil(bytes / BYTES_PER_PAGE_GUESS)));
}

export function convertedPages(markdown: string): number {
  return (
    pageCountOf(markdown) ?? Math.max(1, Math.ceil(markdown.length / CHARS_PER_PAGE))
  );
}

type Converted = {
  markdown: string;
  meta: RawMeta;
  extraction: string;
  pageLabels?: (string | null)[];
};

// Bytes of a known type (an upload, or what a URL sent that isn't a page).
async function convertBytes(
  bytes: Uint8Array,
  type: SniffedType,
  options: ExtractOptions,
  contentType: string | null = null,
): Promise<Converted> {
  if (type === "text") {
    const text = decodeText(bytes, contentType);
    return { markdown: text, meta: { title: markdownTitle(text) }, extraction: "text" };
  }
  if (isAudio(type)) {
    const markdown = await transcribeAudio(bytes, type, {
      ...options.audio,
      signal: options.signal,
    });
    return { markdown, meta: {}, extraction: AUDIO_EXTRACTION };
  }
  if (isTranscribable(type)) {
    const markdown = await transcribeImage(bytes, type, {
      signal: options.signal,
      generate: options.generate,
    });
    return { markdown, meta: {}, extraction: "gemini" };
  }
  const converter = converterFor(type);
  if (converter === null)
    throw new ExtractionError("This type of content isn't supported.");
  // The labels while docler converts: both read the same bytes, pdf.js its own copy. The
  // labels are an extra and never fail the source (readPageLabels returns null rather than
  // rejecting; the catch keeps it so): docler's error is the one the user sees, and
  // nothing waits for the labels when docler fails.
  const labelsTimeoutMs = options.labelsTimeoutMs ?? LABELS_TIMEOUT_MS;
  const readLabels =
    options.pageLabels ??
    ((pdf: Uint8Array, signal: AbortSignal) =>
      isolatedPageLabels(pdf, {
        timeoutMs: labelsTimeoutMs,
        maxRssBytes: options.isolation?.maxRssBytes,
        signal,
      }));
  // Ends the labels' child once they are no longer waited for.
  const labelsDone = new AbortController();
  const labelsSignal = options.signal
    ? AbortSignal.any([options.signal, labelsDone.signal])
    : labelsDone.signal;
  let labels: Promise<(string | null)[] | null> = Promise.resolve(null);
  const client = options.docler ?? docler();
  const estimate = pagesCost(guessPages(bytes.byteLength));
  let document: Awaited<ReturnType<DoclerClient["convert"]>>;
  let pageLabels: (string | null)[] | null;
  try {
    document = await metered(
      options.meter ?? dbMeter,
      { model: "docler", estimate, scope: captureScope() },
      // Both started once the pages are reserved, docler's request in the same tick as
      // the labels' child (which gets its own copy of the bytes).
      () => {
        if (type === "pdf") labels = readLabels(bytes, labelsSignal).catch(() => null);
        return client.convert(bytes, type, { signal: options.signal });
      },
      (converted) => {
        const units = convertedPages(converted.markdown);
        return { cost: pagesCost(units), units };
      },
      // Refused or failed: docler's own CPU, briefly; nothing worth counting. Timed out:
      // it held docler (and the worker) for minutes, and docler may still be at it, so it
      // counts as guessed: slow documents use up the user's share instead of being free
      // to send again and again (security review LIMITS-3).
      // At least the pages docling may read: a small file can hold slow pages too.
      (error) => ({
        cost: isTimeout(error) ? Math.max(estimate, pagesCost(DOCLER_MAX_PAGES)) : 0,
      }),
    );
    pageLabels = await labelsWithin(labels, labelsTimeoutMs, options.signal);
  } finally {
    labelsDone.abort();
  }
  // Image placeholders out, LaTeX's accents composed (exploration F8).
  const markdown = cleanConvertedText(document.markdown);
  return {
    markdown,
    meta: {
      // An empty /Title doesn't hide the heading.
      title: firstText(MAX_TITLE, documentTitle(document.title), earlyTitle(markdown)),
      author: document.author,
      publishedAt: document.created,
      pageCount: converter === "docling" ? pageCountOf(markdown) : null,
    },
    extraction: `docler:${document.converter}`,
    ...(pageLabels ? { pageLabels } : {}),
  };
}

// A parse in a child process (../isolated.ts) that ran over its time or memory, or died:
// the input made it, so the source fails for good, with `message`.
async function isolatedOr<T>(message: string, parse: () => Promise<T>): Promise<T> {
  try {
    return await parse();
  } catch (error) {
    if (!(error instanceof IsolationError)) throw error;
    console.warn("An isolated parse failed", error.message);
    throw new ExtractionError(message, { cause: error });
  }
}

// Everything but the user's own text is untrusted Markdown: a page, a document, a model's
// transcription of an image. It is sanitized once here, whichever path made it, in a
// child process: micromark has inputs that take it hours (security review INPUT-2).
async function finish(
  converted: Converted,
  type: SniffedType,
  finalUrl: string | null,
  options: Pick<ExtractOptions, "signal" | "isolation"> & { own?: boolean } = {},
): Promise<Extraction> {
  const text = normalizeText(converted.markdown);
  if (text.length > MAX_SOURCE_CHARS) throw new ExtractionError(TOO_LONG);
  const markdown = options.own
    ? text
    : await isolatedOr(TOO_COMPLEX, () =>
        isolatedMarkdown(text, { ...options.isolation, signal: options.signal }),
      );
  if (markdown === "") {
    throw new ExtractionError(type === "text" ? EMPTY_TEXT : "This source has no text.");
  }
  return {
    markdown,
    meta: cleanMeta(converted.meta, {
      contentType: CONTENT_TYPES[type],
      extraction: converted.extraction,
      finalUrl,
    }),
    ...(converted.pageLabels ? { pageLabels: converted.pageLabels } : {}),
  };
}

// A Markdown file's title is its first top-level heading, when it starts with one. Only
// the start is read: a 5 MB file of one line is no title (cleanMeta caps it anyway).
export function markdownTitle(text: string): string | null {
  const first = boundedPrefix(text, 4096).trimStart().split("\n", 1)[0] ?? "";
  return /^# \S/.test(first) ? first.slice(2) : null;
}

export async function extract(
  input: ExtractInput,
  options: ExtractOptions = {},
): Promise<Extraction> {
  switch (input.kind) {
    case "text":
      // The user's own: as is, not sanitized (the renderer still applies its rules).
      return finish(
        { markdown: input.text, meta: {}, extraction: "text" },
        "text",
        null,
        {
          own: true,
        },
      );
    case "file": {
      const type = TYPES_BY_CONTENT_TYPE.get(input.contentType.split(";")[0]!.trim());
      if (type === undefined || type === "html") {
        throw new ExtractionError("This type of file isn't supported.");
      }
      return finish(
        await convertBytes(input.bytes, type, options, input.contentType),
        type,
        null,
        options,
      );
    }
    case "url": {
      const videoId = youtubeVideoId(input.url);
      if (videoId !== null) {
        const fetch = options.fetch ?? youtubeFetcher();
        let video;
        let extraction = YOUTUBE_EXTRACTION;
        try {
          video = await youtubeTranscript(videoId, {
            signal: options.signal,
            language: input.language,
            fetch,
          });
        } catch (error) {
          if (!(error instanceof CaptionsUnreadable)) throw error;
          console.warn(`YouTube video ${videoId}: ${error.message} Gemini reads it.`);
          video = await geminiTranscript(videoId, {
            ...options.youtube,
            signal: options.signal,
            known: error.video,
            fetch,
          });
          extraction = YOUTUBE_GEMINI_EXTRACTION;
        }
        return finish(
          { markdown: video.markdown, meta: video.meta, extraction },
          "text",
          video.finalUrl,
          options,
        );
      }
      const resource = await fetchUrl(input.url, {
        signal: options.signal,
        fetch: options.fetch,
      });
      const site = hostOf(resource.finalUrl);
      if (resource.type === "html") {
        // In a child process too: Readability takes minutes on some pages within the DOM
        // limits (security review INPUT-4).
        const page = await extractHtml(resource, (html, pageUrl) =>
          isolatedOr(TOO_LARGE, () =>
            isolatedHtml(html, pageUrl, { ...options.isolation, signal: options.signal }),
          ),
        );
        return finish(
          { markdown: page.markdown, meta: page.meta, extraction: "readability" },
          "html",
          resource.finalUrl,
          options,
        );
      }
      let converted: Converted;
      if (resource.type === "text") {
        const text = decodeText(resource.bytes, resource.headers.get("content-type"));
        converted = {
          markdown: text,
          meta: { title: markdownTitle(text) },
          extraction: "text",
        };
      } else {
        converted = await convertBytes(resource.bytes, resource.type, options);
      }
      return finish(
        { ...converted, meta: { site, ...converted.meta } },
        resource.type,
        resource.finalUrl,
        options,
      );
    }
  }
}
