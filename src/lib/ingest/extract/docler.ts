import "server-only";

import { z } from "zod";

import { doclerEnv } from "@/lib/env";
import type { SniffedType } from "@/lib/sniff";
import { CONTENT_TYPES } from "@/lib/sniff";

import { ExtractionError } from "./meta";

// The client of docler-api (docler 2.5.3, `POST /v1/convert`), which turns PDFs and Office
// files into Markdown. docling reads PDFs (with OCR) and marks page breaks with their
// physical page numbers; markitdown reads Word and PowerPoint. docler is our own service
// on the internal network, so this is a plain fetch, not the guarded one.

export type DoclerConverter = "docling" | "markitdown";

export const DOCLER_TIMEOUT_MS = 5 * 60_000;
// docler's answer is read up to this: the Markdown of a source at its size cap
// (MAX_SOURCE_CHARS in ./index.ts) as JSON, with room for escapes. A few hundred KB of
// compressed DOCX can unpack to a hundred MB of text (security review INPUT-5).
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
// The first pages docling reads of a PDF (DOCLER_MAX_PAGES): docler runs a conversion in
// a thread it can't stop, so after our timeout it would go on converting a huge scan
// while the next request starts another (security review LIMITS-3).
export const DOCLER_MAX_PAGES = 300;

const CONVERTERS: Partial<Record<SniffedType, DoclerConverter>> = {
  pdf: "docling",
  docx: "markitdown",
  pptx: "markitdown",
};

/** The converter for a sniffed type, null for what docler doesn't get. */
export function converterFor(type: SniffedType): DoclerConverter | null {
  return CONVERTERS[type] ?? null;
}

export type DoclerDocument = {
  converter: DoclerConverter;
  markdown: string;
  // The document's own metadata (a PDF's Info dictionary): untrusted, cleaned by the caller.
  title: string | null;
  author: string | null;
  created: string | null;
};

export type DoclerOptions = { signal?: AbortSignal };

export type DoclerClient = {
  convert(
    bytes: Uint8Array,
    type: SniffedType,
    options?: DoclerOptions,
  ): Promise<DoclerDocument>;
};

export type DoclerConfig = {
  url: string;
  token?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxPages?: number;
};

/** docler's converter configuration (the form's `converter` field) for the converter. */
export function converterConfig(
  converter: DoclerConverter,
  maxPages: number = DOCLER_MAX_PAGES,
): Record<string, unknown> {
  // docling takes a contiguous range as its own page range and reads nothing past it.
  return converter === "docling"
    ? { type: converter, page_range: `1-${maxPages}` }
    : { type: converter };
}

/** Whether a conversion failed because it took too long (it held docler all the while). */
export function isTimeout(error: unknown): boolean {
  return error instanceof ExtractionError && error.message === MESSAGES.timeout;
}

const RESPONSE = z.object({
  document: z.object({
    content: z.string(),
    title: z.string().nullish(),
    author: z.string().nullish(),
    created: z.string().nullish(),
  }),
});

// docler picks the parser by the file name's extension, so the upload gets a neutral name
// with the sniffed type's extension (never the user's file name, which docler would echo
// back as the title).
const FILE_NAMES: Partial<Record<SniffedType, string>> = {
  pdf: "source.pdf",
  docx: "source.docx",
  pptx: "source.pptx",
};

export const MESSAGES = {
  busy: "The converter is busy, try again.",
  unavailable: "The converter isn't available right now, try again later.",
  timeout: "Converting this document took too long.",
  tooLarge: "This file is too large to convert.",
  tooMuchText: "This document has too much text to add.",
  protected: "This PDF is password-protected.",
  damaged: "This document couldn't be converted. It may be damaged.",
  noTextPdf: "This PDF has no readable text.",
  noText: "This document has no readable text.",
  unsupported: "This type of file can't be converted.",
} as const;

// What docler says went wrong stays in the log: it can name internals (paths, hashes).
const MAX_LOGGED_DETAIL = 500;

// A body up to `max` bytes, as text; `complete` false when there was more (not read). A
// prefix keeps what fits (an error's detail); without, an answer too large is refused as
// soon as it says or shows so, and nothing of it is decoded.
async function readUpTo(
  response: Response,
  max: number,
  { prefix = false } = {},
): Promise<{ text: string; complete: boolean }> {
  const declared = Number(response.headers.get("content-length") ?? Number.NaN);
  const reader = response.body?.getReader();
  if (!reader) return { text: "", complete: true };
  if (!prefix && declared > max) {
    await reader.cancel();
    return { text: "", complete: false };
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- a stream is read chunk by chunk
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      // oxlint-disable-next-line no-await-in-loop -- once, on the way out
      await reader.cancel();
      if (!prefix) return { text: "", complete: false };
      chunks.push(value.subarray(0, value.byteLength - (size - max)));
      return { text: new TextDecoder().decode(Buffer.concat(chunks)), complete: false };
    }
    chunks.push(value);
  }
  return { text: new TextDecoder().decode(Buffer.concat(chunks)), complete: true };
}

async function detailOf(response: Response): Promise<string> {
  try {
    return (await readUpTo(response, MAX_LOGGED_DETAIL * 4, { prefix: true })).text.slice(
      0,
      MAX_LOGGED_DETAIL,
    );
  } catch {
    return "";
  }
}

async function failure(response: Response): Promise<ExtractionError> {
  const detail = await detailOf(response);
  const status = response.status;
  const log = (message: string) =>
    console.warn(`docler answered HTTP ${status}: ${message}`, detail);
  // 401 with a Bearer challenge is our token (a misconfiguration), 403 a docler without
  // one on a public address: the user can only wait for it to be fixed.
  if (status === 401 || status === 403) {
    console.error(`docler refused the request (HTTP ${status}): check DOCLER_API_TOKEN`);
    return new ExtractionError(MESSAGES.unavailable, { retryable: true });
  }
  if (status === 413) return new ExtractionError(MESSAGES.tooLarge);
  if (status === 429 || status === 502 || status === 503 || status === 504) {
    log("busy");
    return new ExtractionError(MESSAGES.busy, { retryable: true });
  }
  // 400: docler couldn't read the document (an encrypted PDF says so); 500: the converter
  // failed on it. Both come back the same on a retry.
  if (status === 400 && /password/i.test(detail)) {
    return new ExtractionError(MESSAGES.protected);
  }
  log("conversion failed");
  return new ExtractionError(MESSAGES.damaged);
}

/** Whether Markdown holds any text once docler's page-break markers are gone. */
export function hasText(markdown: string): boolean {
  return /\S/.test(markdown.replaceAll(/<!--\s*docler:page_break[^>]{0,250}-->/g, ""));
}

export function createDoclerClient(config: DoclerConfig): DoclerClient {
  const endpoint = new URL(
    "v1/convert",
    config.url.endsWith("/") ? config.url : `${config.url}/`,
  );
  const timeoutMs = config.timeoutMs ?? DOCLER_TIMEOUT_MS;
  const maxResponseBytes = config.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  const maxPages = config.maxPages ?? DOCLER_MAX_PAGES;

  return {
    async convert(bytes, type, options = {}) {
      const converter = converterFor(type);
      const fileName = FILE_NAMES[type];
      if (converter === null || fileName === undefined) {
        throw new ExtractionError(MESSAGES.unsupported);
      }
      const form = new FormData();
      // A copy: the Blob must not share a buffer the caller may still hand to pdf.js.
      form.append(
        "file",
        new Blob([bytes.slice()], { type: CONTENT_TYPES[type] }),
        fileName,
      );
      form.append("converter", JSON.stringify(converterConfig(converter, maxPages)));
      // The Markdown only: images from documents aren't used (an image source goes to
      // Gemini instead), and base64 data would only bloat the response.
      form.append("images", "none");

      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = options.signal
        ? AbortSignal.any([options.signal, timeout])
        : timeout;
      let response: Response;
      let body: unknown;
      try {
        response = await fetch(endpoint, {
          method: "POST",
          headers: config.token ? { authorization: `Bearer ${config.token}` } : {},
          body: form,
          signal,
        });
        if (!response.ok) throw await failure(response);
        const answer = await readUpTo(response, maxResponseBytes);
        if (!answer.complete) throw new ExtractionError(MESSAGES.tooMuchText);
        body = JSON.parse(answer.text);
      } catch (error) {
        if (error instanceof ExtractionError) throw error;
        // The caller's cancellation goes up as it is: the job decides what it means.
        if (options.signal?.aborted) throw options.signal.reason;
        if (timeout.aborted) {
          throw new ExtractionError(MESSAGES.timeout, { cause: error });
        }
        // Not reachable (restarting, overloaded) or a cut-off answer.
        console.warn("docler could not be reached", error);
        throw new ExtractionError(MESSAGES.busy, { retryable: true, cause: error });
      }

      const parsed = RESPONSE.safeParse(body);
      if (!parsed.success) {
        console.error("docler answered in an unexpected shape", parsed.error.message);
        throw new ExtractionError(MESSAGES.unavailable, { retryable: true });
      }
      const { content, title, author, created } = parsed.data.document;
      if (!hasText(content)) {
        throw new ExtractionError(type === "pdf" ? MESSAGES.noTextPdf : MESSAGES.noText);
      }
      return {
        converter,
        markdown: content,
        // docler falls back to the file name it was sent: that's no title.
        title: title === fileName ? null : (title ?? null),
        author: author ?? null,
        created: created ?? null,
      };
    },
  };
}

let defaultClient: DoclerClient | undefined;

// Built on first use from the environment, so importing this module needs no docler.
export function docler(): DoclerClient {
  if (!defaultClient) {
    const env = doclerEnv();
    defaultClient = createDoclerClient({
      url: env.DOCLER_URL,
      token: env.DOCLER_API_TOKEN,
      maxPages: env.DOCLER_MAX_PAGES,
    });
  }
  return defaultClient;
}
