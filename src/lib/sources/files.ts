import "server-only";

import { createWriteStream, openAsBlob } from "node:fs";
import { mkdtemp, open, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";

import { Busboy } from "@fastify/busboy";
import { and, count, eq, isNotNull, ne, sql } from "drizzle-orm";
import { z } from "zod";

import { getDb, schema, type Db } from "@/lib/db";
import { enqueueIngest } from "@/lib/ingest/queue";
import type { Tx } from "@/lib/jobs/queue";
import {
  NotFoundError,
  requireNotebook,
  requireReadableNotebook,
} from "@/lib/notebooks/access";
import {
  CONTENT_TYPES,
  fileSource,
  sniffFile,
  type SniffedType,
  type SniffResult,
} from "@/lib/sniff";
import * as defaultStorage from "@/lib/storage";
import type { Storage } from "@/lib/storage";
import { LimitError, limitResponse } from "@/lib/usage/errors";
import {
  admitAiRequest,
  quotasFor,
  userTier,
  withSignInHint,
  type AdmitOptions,
  type Tier,
} from "@/lib/usage/limits";

// Uploads and the files behind them (the spec's Security section, "Uploads" and
// "Access"). The route handlers only check the session and hand the request over, so
// everything here is tested without a Next.js request.

// What the upload accepts: the spec's allowlist. HTML comes in as a URL. Not GIF: Gemini
// doesn't read it and docler has no converter for it, so it could only ever fail after
// the upload (security review INPUT, in passing). Audio is transcribed (task 8.3). Text
// and Markdown files, as NotebookLM
// takes them (exploration F13): text has no signature, so only under a text file's name;
// anything else that merely reads as text (a .csv, a damaged .pdf) isn't one.
const UPLOAD_TYPES = new Set<SniffedType>([
  "pdf",
  "docx",
  "pptx",
  "png",
  "jpeg",
  "webp",
  "mp3",
  "m4a",
  "wav",
  "ogg",
  "webm",
]);
const TEXT_EXTENSIONS = new Set([".txt", ".md", ".markdown"]);
// Names of the binary types above: a file named so whose bytes are none of them is a
// damaged one, not an unknown type.
const CLAIMED_TYPES: Record<string, string> = {
  ".pdf": "PDF",
  ".docx": "Word file",
  ".pptx": "PowerPoint file",
  ".png": "PNG image",
  ".jpg": "JPEG image",
  ".jpeg": "JPEG image",
  ".webp": "WebP image",
  ".mp3": "MP3 file",
  ".m4a": "M4A file",
  ".wav": "WAV file",
  ".ogg": "OGG file",
  ".oga": "OGG file",
  ".opus": "OGG file",
  ".webm": "WebM file",
};
export const UPLOAD_TYPES_MESSAGE =
  "Upload a PDF, a Word or PowerPoint file, a text or Markdown file, an image (PNG, JPEG, WebP) or audio (MP3, M4A, WAV, OGG, WebM).";

function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return dot === -1 ? "" : filename.slice(dot).toLowerCase();
}

/**
 * Whether an upload's sniffed bytes are taken, given its name: the stored content type,
 * or the message the user sees.
 */
export function uploadType(
  result: SniffResult,
  filename: string,
): { ok: true; contentType: string } | { ok: false; message: string } {
  const extension = extensionOf(filename);
  if (result.ok) {
    if (UPLOAD_TYPES.has(result.type))
      return { ok: true, contentType: result.contentType };
    // Markdown too is read as text (its Markdown is kept): one type for extraction. One
    // that opens with HTML (a README's `<div align="center">`, a comment) sniffs as HTML;
    // under a text file's name it's text too (sanitized as every source, served as an
    // attachment with nosniff).
    if (
      (result.type === "text" || result.type === "html") &&
      TEXT_EXTENSIONS.has(extension)
    ) {
      return { ok: true, contentType: CONTENT_TYPES.text };
    }
  } else if (result.reason !== "unknown-type") {
    // It says why (a zip bomb unpacks to too much, a .jar isn't Office).
    return { ok: false, message: result.message };
  }
  const claimed = CLAIMED_TYPES[extension];
  return {
    ok: false,
    message: claimed
      ? `This file isn't a readable ${claimed}. It may be damaged.`
      : UPLOAD_TYPES_MESSAGE,
  };
}

// The multipart framing around the one file: the boundaries, the part's headers, a short
// preamble or epilogue. A body above the cap plus this can't hold a file within the cap,
// whether its Content-Length says so or its bytes do.
const MULTIPART_OVERHEAD = 64 * 1024;
// A client that sends nothing for this long is gone (or stalling on purpose), and one
// upload may take at most the deadline: each holds a request, a file and a directory.
const IDLE_TIMEOUT_MS = 30_000;
const UPLOAD_DEADLINE_MS = 10 * 60_000;
// The part's headers (a long file name, its content type); busboy's default is 80 KiB.
const MAX_PART_HEADERS = 16 * 1024;
const MAX_TITLE_LENGTH = 200;
const FILE_FIELD = "file";

export type ErrorCode =
  | "bad-request"
  | "not-found"
  | "timeout"
  | "too-large"
  | "unsupported-type"
  | "limit-reached";

const STATUS: Record<ErrorCode, number> = {
  "bad-request": 400,
  "not-found": 404,
  timeout: 408,
  "too-large": 413,
  "unsupported-type": 415,
  "limit-reached": 422,
};

// A refusal the client can show: `message` is for the user.
export class UploadError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "UploadError";
  }
}

export function errorResponse(code: ErrorCode, message: string): Response {
  return Response.json({ error: code, message }, { status: STATUS[code] });
}

function tooLarge(maxBytes: number, tier: Tier = "user"): UploadError {
  const mb = Math.floor(maxBytes / (1024 * 1024));
  return new UploadError(
    "too-large",
    withSignInHint(`Files can be at most ${mb} MB.`, tier),
  );
}

// Security review LIMITS-5: the files' disk is shared with the server's other services,
// so all of a user's uploads together have a cap (failed ones included, until removed).
function storageFull(maxStorageBytes: number, tier: Tier): LimitError {
  const mb = Math.floor(maxStorageBytes / (1024 * 1024));
  return new LimitError(
    "quota",
    withSignInHint(
      `Your uploaded files can take at most ${mb} MB together. Remove a source first.`,
      tier,
    ),
  );
}

/** The bytes of the files stored for the user's sources (copies' shared ones too). */
export async function storedBytes(db: Db | Tx, userId: string): Promise<number> {
  const [row] = await db
    .select({ bytes: sql`coalesce(sum(${schema.source.size}), 0)`.mapWith(Number) })
    .from(schema.source)
    .innerJoin(schema.notebook, eq(schema.notebook.id, schema.source.notebookId))
    .where(and(eq(schema.notebook.ownerId, userId), isNotNull(schema.source.fileKey)));
  return row?.bytes ?? 0;
}

function limitReached(maxSources: number, tier: Tier = "user"): UploadError {
  return new UploadError(
    "limit-reached",
    withSignInHint(`A notebook can have at most ${maxSources} sources.`, tier),
  );
}

// Bidi controls (U+061C, U+200E/F, U+202A to U+202E, U+2066 to U+2069) would let a name
// show as something else ("invoice‮fdp.exe"); zero-width characters and the BOM hide
// in it. Control characters can't go on one line (and Postgres rejects NUL).
export const INVISIBLE = /[\p{Cc}\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/gu;

// The file name as a display title, and nothing else: it never reaches the file system
// (storage keys are made by the server) and never decides the type (the bytes do).
export function titleFromFilename(filename: string): string {
  const cleaned = filename
    .normalize("NFC")
    .replaceAll(INVISIBLE, " ")
    .replaceAll(/\s+/gu, " ")
    .trim();
  // By code points, so a cut never splits a surrogate pair.
  const title = [...cleaned].slice(0, MAX_TITLE_LENGTH).join("").trim();
  return title || "Untitled file";
}

const EXTENSIONS: Partial<Record<string, string>> = {
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "text/plain": "txt",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/wav": "wav",
  "audio/ogg": "ogg",
  "audio/webm": "webm",
  "video/mp4": "mp4",
};

// The name a download is saved under: the title, with the extension of what the file
// really is. A PDF uploaded as "notes.html" is saved as "notes.html.pdf", so opening the
// download can't run it as a page (a PDF can be an HTML polyglot).
export function downloadName(title: string, contentType: string): string {
  const extension = EXTENSIONS[contentType];
  if (!extension) return title;
  const lower = title.toLowerCase();
  const matches =
    lower.endsWith(`.${extension}`) || (extension === "jpg" && lower.endsWith(".jpeg"));
  return matches ? title : `${title}.${extension}`;
}

// RFC 6266 with RFC 8187's UTF-8 name, and a plain ASCII one for clients without it.
// encodeURIComponent leaves `'()*` alone, which the extended value must encode. `inline`
// only for types a browser plays or shows without running anything (generated media).
export function contentDisposition(
  name: string,
  disposition: "attachment" | "inline" = "attachment",
): string {
  // Whatever title the name came from: no bidi controls or invisible characters in the
  // name the browser saves under (the UTF-8 one).
  const filename = name.replaceAll(INVISIBLE, " ").replaceAll(/\s+/gu, " ").trim();
  // Path separators too (RFC 6266 4.3): a title can contain them.
  const fallback = filename.replaceAll(/[^\x20-\x7e]|["\\%/:]/g, "_");
  const encoded = encodeURIComponent(filename).replaceAll(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

type Received = { path: string; filename: string; size: number };

type Timing = { idleMs: number; deadlineMs: number };

// The request's one file, streamed to `path`. The whole body is metered: one whose
// Content-Length is over the cap is refused before a byte is read, and one without
// (chunked) or that lies is stopped as soon as it passes the cap, whatever the bytes are
// (a preamble whose boundary never comes, a skipped part, an endless epilogue). A body
// that stalls, takes too long or whose client goes away is dropped. Nothing is buffered
// beyond the parser's chunks. Every way out first stops and awaits the write, so the
// caller can remove the directory.
async function receive(
  request: Request,
  path: string,
  maxBytes: number,
  timing: Timing,
): Promise<Received> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!/^multipart\/form-data\s*;/i.test(contentType)) {
    throw new UploadError("bad-request", "Send the file as multipart/form-data.");
  }
  const maxBody = maxBytes + MULTIPART_OVERHEAD;
  const length = Number(request.headers.get("content-length") ?? Number.NaN);
  if (length > maxBody) throw tooLarge(maxBytes);
  if (!request.body) throw new UploadError("bad-request", "The upload is empty.");

  let parser;
  try {
    parser = Busboy({
      headers: { "content-type": contentType },
      // One part, the file: a second file, or any field, is refused.
      limits: {
        files: 1,
        fields: 0,
        parts: 1,
        fileSize: maxBytes,
        headerSize: MAX_PART_HEADERS,
      },
    });
  } catch (error) {
    // No boundary in the content type.
    throw new UploadError("bad-request", "The upload is malformed.", { cause: error });
  }

  // Aborted on the first failure of any kind; stops reading and writing alike.
  const controller = new AbortController();
  let refusal: UploadError | undefined;
  let diskError: unknown;
  const refuse = (error: UploadError) => {
    if (controller.signal.aborted) return;
    refusal = error;
    controller.abort(error);
  };

  const stalled = () =>
    refuse(new UploadError("timeout", "The upload stalled. Try again."));
  let idle = setTimeout(stalled, timing.idleMs);
  const deadline = setTimeout(
    () => refuse(new UploadError("timeout", "The upload took too long. Try again.")),
    timing.deadlineMs,
  );
  const clientGone = () => controller.abort(request.signal.reason);
  if (request.signal.aborted) clientGone();
  request.signal.addEventListener("abort", clientGone);

  let received = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      clearTimeout(idle);
      idle = setTimeout(stalled, timing.idleMs);
      received += chunk.length;
      if (received > maxBody) {
        refuse(tooLarge(maxBytes));
        callback(refusal);
        return;
      }
      callback(null, chunk);
    },
  });

  let written: Promise<void> | undefined;
  let filename = "";
  parser.on("file", (field, stream, name) => {
    if (controller.signal.aborted) {
      stream.resume();
      return;
    }
    if (field !== FILE_FIELD) {
      stream.resume();
      refuse(
        new UploadError("bad-request", `Send the file in the field "${FILE_FIELD}".`),
      );
      return;
    }
    // Browsers send `"` and line breaks in a file name as %22, %0D and %0A (the HTML
    // standard's multipart encoding); busboy leaves them encoded.
    filename = name.replaceAll("%22", '"').replaceAll(/%0[AD]/g, " ");
    stream.on("limit", () => refuse(tooLarge(maxBytes)));
    // wx: the path is this upload's own, in its own directory; 0600: only us.
    written = pipeline(stream, createWriteStream(path, { flags: "wx", mode: 0o600 }), {
      signal: controller.signal,
    });
    // A failing disk (ENOSPC, EACCES, EMFILE) stops the reading too, and is our fault,
    // not the client's. Until awaited below, the rejection mustn't count as unhandled.
    written.catch((error: unknown) => {
      if (controller.signal.aborted) return;
      diskError = error;
      controller.abort(error);
    });
  });
  const oneFile = () =>
    refuse(new UploadError("bad-request", "Send exactly one file per upload."));
  parser.on("filesLimit", oneFile);
  parser.on("fieldsLimit", oneFile);
  parser.on("partsLimit", oneFile);

  try {
    await pipeline(
      // The web stream as Node's: busboy is a Node stream. Destroying it cancels the
      // body, also while a read is pending.
      Readable.fromWeb(request.body as unknown as NodeReadableStream<Uint8Array>),
      meter,
      parser,
      { signal: controller.signal },
    );
    await written;
  } catch (error) {
    controller.abort(error);
    // Settled before the caller removes the directory: an open or a flush still under
    // way would recreate the file in it.
    await written?.catch(() => {});
    if (diskError !== undefined) throw diskError;
    if (refusal) throw refusal;
    // Cut off (the client went away) or not multipart after all.
    throw new UploadError("bad-request", "The upload was incomplete or malformed.", {
      cause: error,
    });
  } finally {
    clearTimeout(idle);
    clearTimeout(deadline);
    request.signal.removeEventListener("abort", clientGone);
  }
  if (refusal) throw refusal;
  if (!written) throw new UploadError("bad-request", "The upload has no file.");
  // What reached the disk, whatever the parser counted.
  const { size } = await stat(path);
  if (size > maxBytes) throw tooLarge(maxBytes);
  return { path, filename, size };
}

async function sniffUpload(
  path: string,
  filename: string,
): Promise<{ contentType: string }> {
  const handle = await open(path, "r");
  try {
    const taken = uploadType(await sniffFile(await fileSource(handle)), filename);
    if (!taken.ok) throw new UploadError("unsupported-type", taken.message);
    return { contentType: taken.contentType };
  } finally {
    await handle.close();
  }
}

async function sourceCount(db: Db | Tx, notebookId: string): Promise<number> {
  const [row] = await db
    .select({ count: count() })
    .from(schema.source)
    // Notes have their own limit (src/lib/notes/queries.ts).
    .where(and(eq(schema.source.notebookId, notebookId), ne(schema.source.kind, "note")));
  return row?.count ?? 0;
}

export type UploadOptions = {
  storage?: Storage;
  maxBytes?: number;
  maxSources?: number;
  maxStorageBytes?: number;
  idleMs?: number;
  deadlineMs?: number;
  // Where the upload's temporary directory goes (the system's by default).
  tempDir?: string;
  // The rate limit's and the budget's values; the settings otherwise.
  admit?: AdmitOptions;
};

export type SourceJson = Omit<schema.Source, "fileKey">;

// The storage key stays on the server: it names a file, and only the owner-checked file
// route serves it.
function toJson(row: schema.Source): SourceJson {
  const { fileKey: _, ...rest } = row;
  return rest;
}

// POST /api/notebooks/[id]/sources/upload, after the session check. The notebook is
// checked first, then the file is received, checked and stored, and the source and its
// ingest job are written in one transaction that holds the notebook's row: concurrent
// uploads queue up on that lock, so the source limit holds. The stored file is removed
// when anything after storing it fails, and the temporary one always.
export async function createFileSource(
  userId: string,
  notebookId: string,
  request: Request,
  options: UploadOptions = {},
): Promise<schema.Source> {
  const storage = options.storage ?? defaultStorage;
  // The user's: guests have smaller ones (src/lib/usage/limits.ts).
  const tier = await userTier(userId);
  const quotas = quotasFor(tier);
  const maxBytes = options.maxBytes ?? quotas.maxUploadBytes;
  const maxSources = options.maxSources ?? quotas.maxSourcesPerNotebook;
  const maxStorage = options.maxStorageBytes ?? quotas.maxStorageBytes;

  const notebook = await requireNotebook(userId, notebookId);
  // Early, without the lock, so a full notebook doesn't take the whole upload first; the
  // check that counts is the one in the transaction.
  if ((await sourceCount(getDb(), notebook.id)) >= maxSources) {
    throw limitReached(maxSources, tier);
  }
  if ((await storedBytes(getDb(), userId)) >= maxStorage) {
    throw storageFull(maxStorage, tier);
  }
  // Ingesting it is model calls: the user's rate and today's budget (a LimitError), also
  // before the upload is taken.
  await admitAiRequest(userId, "sources", { tier, ...options.admit });

  const dir = await mkdtemp(join(options.tempDir ?? tmpdir(), "laptoplm-upload-"));
  try {
    const received = await receive(request, join(dir, "file"), maxBytes, {
      idleMs: options.idleMs ?? IDLE_TIMEOUT_MS,
      deadlineMs: options.deadlineMs ?? UPLOAD_DEADLINE_MS,
    }).catch((error: unknown) => {
      // A guest reads where the larger limit is.
      if (error instanceof UploadError && error.code === "too-large") {
        throw tooLarge(maxBytes, tier);
      }
      throw error;
    });
    const { contentType } = await sniffUpload(received.path, received.filename);
    // A Blob backed by the file: copied to storage, not read into memory.
    const stored = await storage.put(await openAsBlob(received.path), { contentType });
    try {
      return await getDb().transaction(async (tx) => {
        const [locked] = await tx
          .select({ id: schema.notebook.id })
          .from(schema.notebook)
          .where(
            and(eq(schema.notebook.id, notebook.id), eq(schema.notebook.ownerId, userId)),
          )
          .for("update");
        // Deleted since the check above.
        if (!locked) throw new NotFoundError();
        if ((await sourceCount(tx, notebook.id)) >= maxSources) {
          throw limitReached(maxSources, tier);
        }
        // Per user, across their notebooks: uploads to two notebooks at once take turns.
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`storage:${userId}`}, 0))`,
        );
        if ((await storedBytes(tx, userId)) + stored.size > maxStorage) {
          throw storageFull(maxStorage, tier);
        }
        const [row] = await tx
          .insert(schema.source)
          .values({
            notebookId: notebook.id,
            kind: "file",
            status: "queued",
            title: titleFromFilename(received.filename),
            contentType,
            size: stored.size,
            fileKey: stored.key,
          })
          .returning();
        await enqueueIngest(tx, row!);
        return row!;
      });
    } catch (error) {
      // A failing removal must not hide why the upload failed.
      await storage.remove(stored.key).catch((removeError: unknown) => {
        console.error("Could not remove an orphaned upload:", removeError);
      });
      throw error;
    }
  } finally {
    // Never instead of the upload's own outcome: a leftover directory is only logged.
    await rm(dir, { recursive: true, force: true }).catch((error: unknown) => {
      console.error("Could not remove an upload's temporary directory:", error);
    });
  }
}

// The route's answer: 201 with the source, or the refusal as JSON. Anything else is a bug
// and propagates (a 500, reported).
export async function uploadResponse(
  userId: string,
  notebookId: string,
  request: Request,
  options: UploadOptions = {},
): Promise<Response> {
  try {
    const row = await createFileSource(userId, notebookId, request, options);
    return Response.json(toJson(row), { status: 201 });
  } catch (error) {
    if (error instanceof UploadError) return errorResponse(error.code, error.message);
    if (error instanceof LimitError) return limitResponse(error);
    if (error instanceof NotFoundError) return errorResponse("not-found", error.message);
    throw error;
  }
}

const sourceId = z.uuid();

function notFound(): Response {
  return errorResponse("not-found", "File not found");
}

// GET /api/files/[sourceId], after the session check: the file of a source in one of the
// user's notebooks or an example, as a download. Stored files come from anyone, so they are never shown
// inline under our origin: `attachment`, and `nosniff` so the browser keeps the type.
export async function fileResponse(
  userId: string,
  id: string,
  options: { storage?: Storage } = {},
): Promise<Response> {
  const storage = options.storage ?? defaultStorage;
  const parsed = sourceId.safeParse(id);
  if (!parsed.success) return notFound();
  const [row] = await getDb()
    .select({
      notebookId: schema.source.notebookId,
      kind: schema.source.kind,
      title: schema.source.title,
      fileKey: schema.source.fileKey,
    })
    .from(schema.source)
    .where(eq(schema.source.id, parsed.data));
  // Only uploads are served: a key on another kind of source (generated audio, say) is
  // none of this route's business.
  if (row?.kind !== "file" || !row.fileKey) return notFound();
  try {
    await requireReadableNotebook(userId, row.notebookId);
  } catch (error) {
    if (error instanceof NotFoundError) return notFound();
    throw error;
  }
  const file = await storage.get(row.fileKey);
  if (!file) return notFound();
  // The storage's type for the key's extension: the one the upload sniffed, and never
  // HTML, whatever the database says.
  return new Response(file.stream, {
    headers: {
      "Content-Type": file.contentType,
      "Content-Length": String(file.size),
      "Content-Disposition": contentDisposition(
        downloadName(row.title, file.contentType),
      ),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    },
  });
}
