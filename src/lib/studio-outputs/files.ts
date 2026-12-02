import "server-only";

import { eq } from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "@/lib/db";
import { NotFoundError, requireReadableNotebook } from "@/lib/notebooks/access";
import { contentDisposition, downloadName, errorResponse } from "@/lib/sources/files";
import * as defaultStorage from "@/lib/storage";
import type { ByteRange, Storage } from "@/lib/storage";

// GET /api/studio-outputs/[id]/files/[n] (the spec's Security section, "Access"): a
// studio output's n-th file, to the owner of its notebook only (or anyone, an example's).
// Generated from untrusted sources, so served like uploads: the type from the storage
// key's extension (never HTML), `nosniff`, and the files policy
// (src/lib/security-headers.ts) on the path. Audio, video and images are `inline`, since
// <audio>, <video> and <img> play them from here; a PDF or PPTX is a download. Single
// byte ranges, for seeking in audio and video.

// Types a browser plays or shows as media, without scripts: no PDF (its viewer runs
// scripts), no SVG (none is stored, the storage has no such extension).
const INLINE = new Set([
  "audio/mpeg",
  "video/mp4",
  "image/png",
  "image/jpeg",
  "image/webp",
]);

// A file's place in the output's list (a deck has a few dozen at most).
const POSITION = /^\d{1,4}$/;
const outputId = z.uuid();

export type RangeResult = ByteRange | "unsatisfiable" | null;

// A Range header (RFC 9110, 14.2) against a file of `size` bytes: the bytes [start, end)
// to send, "unsatisfiable" (416), or null to send the whole file. Only one range: a list
// of several, anything malformed, or another unit is ignored, as the RFC allows.
export function parseRange(header: string | null, size: number): RangeResult {
  if (header === null || size === 0) return null;
  // 15 digits: within Number's exact integers, and far above any stored file.
  const match = /^bytes=(\d{0,15})-(\d{0,15})$/i.exec(header.trim());
  if (!match) return null;
  const [, first = "", last = ""] = match;
  if (first === "" && last === "") return null;
  if (first === "") {
    // The last n bytes; all of them when the file is shorter.
    const suffix = Number(last);
    if (suffix === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size };
  }
  const start = Number(first);
  if (last !== "" && Number(last) < start) return null;
  if (start >= size) return "unsatisfiable";
  const end = last === "" ? size : Math.min(Number(last) + 1, size);
  return { start, end };
}

function notFound(): Response {
  return errorResponse("not-found", "File not found");
}

function fileName(
  title: string,
  file: schema.StudioOutputFile,
  contentType: string,
): string {
  const name = file.index === undefined ? title : `${title} (${file.index + 1})`;
  return downloadName(name, contentType);
}

export async function outputFileResponse(
  userId: string,
  id: string,
  position: string,
  request: Request,
  options: { storage?: Storage } = {},
): Promise<Response> {
  const storage = options.storage ?? defaultStorage;
  const parsed = outputId.safeParse(id);
  if (!parsed.success || !POSITION.test(position)) return notFound();
  const [row] = await getDb()
    .select({
      notebookId: schema.studioOutput.notebookId,
      title: schema.studioOutput.title,
      files: schema.studioOutput.files,
    })
    .from(schema.studioOutput)
    .where(eq(schema.studioOutput.id, parsed.data));
  if (!row) return notFound();
  try {
    await requireReadableNotebook(userId, row.notebookId);
  } catch (error) {
    if (error instanceof NotFoundError) return notFound();
    throw error;
  }
  const file = Array.isArray(row.files) ? row.files[Number(position)] : undefined;
  if (!file) return notFound();

  // The size first (a range needs it), from the same look that opens the file.
  const whole = await storage.get(file.key);
  if (!whole) return notFound();
  // No validators are sent, so an If-Range can't match: the whole file (RFC 9110, 13.1.5).
  const range = request.headers.has("if-range")
    ? null
    : parseRange(request.headers.get("range"), whole.size);

  const headers = new Headers({
    "Content-Type": whole.contentType,
    "Content-Disposition": contentDisposition(
      fileName(row.title, file, whole.contentType),
      INLINE.has(whole.contentType) ? "inline" : "attachment",
    ),
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store",
  });
  if (range === "unsatisfiable") {
    await whole.stream.cancel();
    headers.set("Content-Range", `bytes */${whole.size}`);
    return new Response(null, { status: 416, headers });
  }
  if (range === null) {
    headers.set("Content-Length", String(whole.size));
    return new Response(whole.stream, { headers });
  }
  await whole.stream.cancel();
  const part = await storage.get(file.key, { range });
  if (!part) return notFound();
  headers.set("Content-Length", String(range.end - range.start));
  headers.set("Content-Range", `bytes ${range.start}-${range.end - 1}/${whole.size}`);
  return new Response(part.stream, { status: 206, headers });
}
