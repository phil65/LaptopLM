import "server-only";

import type { FileHandle } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32, createInflateRaw } from "node:zlib";

// What a file is, from its bytes: a server's Content-Type, an upload's type and its file
// name are claims, and an untrusted source makes them (one PDF came as `Content-Type: /`).
// Shared by the guarded fetch (which picks its size cap from the first bytes), uploads
// and extraction.

export type SniffedType =
  | "pdf"
  | "docx"
  | "pptx"
  | "png"
  | "jpeg"
  | "webp"
  | "gif"
  | "html"
  | "text"
  // Audio (task 8.3): transcribed, src/lib/ingest/extract/audio.ts.
  | "mp3"
  | "m4a"
  | "wav"
  | "ogg"
  | "webm";

// What the first bytes can tell: an Office file is a ZIP until its directory is read.
export type HeadType = Exclude<SniffedType, "docx" | "pptx"> | "zip";

export const CONTENT_TYPES: Record<SniffedType, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  html: "text/html",
  text: "text/plain",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
  webm: "audio/webm",
};

// How many bytes sniffHead looks at (the WHATWG MIME sniffing standard's resource header).
export const SNIFF_BYTES = 1445;

// Zip bombs. An Office file under the upload cap has a few hundred entries and some
// megabytes unpacked; these limits are far above that. The unpacked size is measured by
// inflating every entry (the directory's sizes are claims), and stops at the first limit.
export const MAX_ZIP_ENTRIES = 5000;
export const MAX_ZIP_UNCOMPRESSED = 200 * 1024 * 1024;
export const MAX_ZIP_ENTRY_UNCOMPRESSED = 100 * 1024 * 1024;
// The directory is read into memory: bounded before it is read.
const MAX_CENTRAL_DIRECTORY = 4 * 1024 * 1024;
// Office writes no archive comment; a short one is tolerated.
export const MAX_ZIP_COMMENT = 1024;

function startsWith(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  return signature.every((byte, index) => bytes[offset + index] === byte);
}

function ascii(text: string): number[] {
  return [...text].map((char) => char.charCodeAt(0));
}

// The WHATWG standard's HTML patterns: a tag name followed by whitespace or `>`.
const HTML_TAGS = [
  "!doctype html",
  "html",
  "head",
  "script",
  "iframe",
  "h1",
  "div",
  "font",
  "table",
  "a",
  "style",
  "title",
  "b",
  "body",
  "br",
  "p",
  "!--",
];

function isWhitespace(byte: number | undefined): boolean {
  return (
    byte === 0x09 || byte === 0x0a || byte === 0x0c || byte === 0x0d || byte === 0x20
  );
}

function looksLikeHtml(head: Uint8Array): boolean {
  let start = startsWith(head, [0xef, 0xbb, 0xbf]) ? 3 : 0;
  while (isWhitespace(head[start])) start++;
  if (head[start] !== 0x3c) return false;
  // Lowercase ASCII is enough: the patterns are ASCII. Whitespace as one space: the
  // standard takes only a space or `>` after the tag name, but pages written by templates
  // break the line there (`<html\n  lang="en">`, `<!DOCTYPE\nhtml>`), and read as text
  // their markup would be stored and chunked as it is.
  const text = new TextDecoder("latin1")
    .decode(head.subarray(start))
    .toLowerCase()
    .replaceAll(/[\t\n\f\r ]+/g, " ");
  // XHTML: an XML declaration, then the document.
  if (text.startsWith("<?xml")) return /<(!doctype html|html)[\s>]/.test(text);
  return HTML_TAGS.some((tag) => {
    if (!text.startsWith(`<${tag}`)) return false;
    const next = text.charCodeAt(tag.length + 1);
    // A comment needs no terminator.
    return tag === "!--" || next === 0x20 || next === 0x3e;
  });
}

// The standard's "binary data bytes": control characters that text never contains.
function looksLikeText(head: Uint8Array): boolean {
  return head.every(
    (byte) =>
      !(
        byte <= 0x08 ||
        byte === 0x0b ||
        (byte >= 0x0e && byte <= 0x1a) ||
        (byte >= 0x1c && byte <= 0x1f)
      ),
  );
}

// An MPEG audio frame header (Layer III, any version but the reserved one, a bitrate and
// a sample rate that exist): an MP3 without an ID3 tag starts with one. JPEG's FF D8 and
// AAC's ADTS (layer 0) don't pass.
function isMp3Frame(head: Uint8Array): boolean {
  const [sync, flags, rates] = [head[0], head[1], head[2]];
  if (sync !== 0xff || flags === undefined || rates === undefined) return false;
  return (
    (flags & 0xe0) === 0xe0 &&
    ((flags >> 3) & 0x03) !== 0x01 &&
    ((flags >> 1) & 0x03) === 0x01 &&
    rates >> 4 !== 0x0f &&
    rates >> 4 !== 0x00 &&
    ((rates >> 2) & 0x03) !== 0x03
  );
}

// An ID3v2 tag in front of an MP3's frames: "ID3", then its version (2 to 4) and a
// revision (a text that starts with "ID3" has a letter or a space there).
function isId3(head: Uint8Array): boolean {
  const version = head[3];
  return (
    startsWith(head, ascii("ID3")) &&
    version !== undefined &&
    version >= 2 &&
    version <= 4 &&
    head[4] === 0x00
  );
}

// The ISO base media brands of audio files (M4A, M4B) and of the MP4 files phones and
// browsers record audio into; ffmpeg reads only the audio stream (extract/audio.ts).
const MP4_BRANDS = new Set([
  "M4A ",
  "M4B ",
  "mp41",
  "mp42",
  "isom",
  "iso2",
  "iso5",
  "dash",
]);

// WebM: an EBML header whose DocType element (ID 0x4282, 4 bytes) says so; Matroska's
// other files are refused.
const WEBM_DOCTYPE = [0x42, 0x82, 0x84, ...ascii("webm")];

function isWebm(head: Uint8Array): boolean {
  if (!startsWith(head, [0x1a, 0x45, 0xdf, 0xa3])) return false;
  for (let at = 4; at < Math.min(head.length, 64); at++) {
    if (startsWith(head, WEBM_DOCTYPE, at)) return true;
  }
  return false;
}

// The type from the first bytes (at least SNIFF_BYTES of them, when the file has that
// many), or null for anything else.
export function sniffHead(head: Uint8Array): HeadType | null {
  if (head.length === 0) return null;
  if (startsWith(head, ascii("%PDF-"))) return "pdf";
  if (startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (startsWith(head, [0xff, 0xd8, 0xff])) return "jpeg";
  if (startsWith(head, ascii("GIF87a")) || startsWith(head, ascii("GIF89a")))
    return "gif";
  if (startsWith(head, ascii("RIFF")) && startsWith(head, ascii("WEBP"), 8))
    return "webp";
  if (startsWith(head, ascii("RIFF")) && startsWith(head, ascii("WAVE"), 8)) return "wav";
  if (startsWith(head, ascii("OggS"))) return "ogg";
  if (isId3(head) || isMp3Frame(head)) return "mp3";
  if (
    startsWith(head, ascii("ftyp"), 4) &&
    MP4_BRANDS.has(new TextDecoder("latin1").decode(head.subarray(8, 12)))
  ) {
    return "m4a";
  }
  if (isWebm(head)) return "webm";
  // A local file header: an archive with at least one entry.
  if (startsWith(head, [0x50, 0x4b, 0x03, 0x04])) return "zip";
  if (looksLikeHtml(head)) return "html";
  if (looksLikeText(head)) return "text";
  return null;
}

// Random access to a file's bytes: the ZIP directory sits at the end, so a file on disk
// is read in two small pieces instead of whole.
export type ByteSource = {
  size: number;
  read(position: number, length: number): Promise<Uint8Array>;
};

export function bytesSource(bytes: Uint8Array): ByteSource {
  return {
    size: bytes.length,
    read: async (position, length) => bytes.subarray(position, position + length),
  };
}

export async function fileSource(handle: FileHandle): Promise<ByteSource> {
  const { size } = await handle.stat();
  return {
    size,
    async read(position, length) {
      const buffer = new Uint8Array(Math.max(0, Math.min(length, size - position)));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      return buffer.subarray(0, bytesRead);
    },
  };
}

export type SniffFailure =
  | "unknown-type"
  | "not-office"
  | "zip-too-many-entries"
  | "zip-too-large"
  | "zip-unsupported"
  | "zip-corrupt";

export type SniffResult =
  | { ok: true; type: SniffedType; contentType: string }
  | { ok: false; reason: SniffFailure; message: string };

const MESSAGES: Record<SniffFailure, string> = {
  "unknown-type": "This file type isn't supported.",
  "not-office": "This archive isn't a Word or PowerPoint file.",
  "zip-too-many-entries": "This file has too many parts to be opened safely.",
  "zip-too-large": "This file unpacks to more than can be opened safely.",
  "zip-unsupported":
    "This Office file uses a format that isn't supported (encrypted, or ZIP64).",
  "zip-corrupt": "This file is damaged.",
};

class ZipRefused extends Error {
  constructor(readonly reason: SniffFailure) {
    super(reason);
  }
}

function fail(reason: SniffFailure): SniffResult {
  return { ok: false, reason, message: MESSAGES[reason] };
}

function ok(type: SniffedType): SniffResult {
  return { ok: true, type, contentType: CONTENT_TYPES[type] };
}

// The type of a whole file: the first bytes, and for a ZIP its central directory, which
// must be OOXML: `[Content_Types].xml` plus `word/document.xml` (DOCX) or
// `ppt/presentation.xml` (PPTX). Anything else that is a ZIP (a renamed .jar, .zip,
// .xlsx, .odt) is refused, and so is an archive that isn't plainly built or unpacks to
// too much.
export async function sniffFile(input: Uint8Array | ByteSource): Promise<SniffResult> {
  const source = input instanceof Uint8Array ? bytesSource(input) : input;
  const head = sniffHead(await source.read(0, SNIFF_BYTES));
  if (head === null) return fail("unknown-type");
  if (head !== "zip") return ok(head);
  try {
    const entries = await readZip(source);
    const names = new Set(entries.map((entry) => entry.name));
    if (!names.has("[Content_Types].xml")) return fail("not-office");
    const docx = names.has("word/document.xml");
    const pptx = names.has("ppt/presentation.xml");
    // Both, or neither: not a file a converter should guess about.
    if (docx === pptx) return fail("not-office");
    // Last: only an archive that would be converted is unpacked.
    await measureEntries(source, entries);
    return ok(docx ? "docx" : "pptx");
  } catch (error) {
    if (error instanceof ZipRefused) return fail(error.reason);
    throw error;
  }
}

// --- ZIP (APPNOTE.TXT, sections 4.3.7 to 4.3.16) ------------------------------------
//
// Strict rather than compatible: what Word, PowerPoint, LibreOffice and the usual
// libraries write is a plain archive, so anything unusual is refused instead of being
// interpreted (two readers interpreting it differently is how a check gets bypassed):
// no ZIP64, one end record that ends the file, a short comment, nothing in front, one
// disk, consistent counts, no duplicate names, entries that don't overlap and whose
// local headers agree with the directory, no encryption, deflate or stored only. Then
// every entry is inflated, counting bytes, never keeping them, and its length and CRC-32
// must match the directory's.

const EOCD = 0x06054b50;
const EOCD_SIZE = 22;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_EOCD = 0x06064b50;
const CENTRAL_HEADER = 0x02014b50;
const CENTRAL_HEADER_SIZE = 46;
const LOCAL_HEADER = 0x04034b50;
const LOCAL_HEADER_SIZE = 30;
const ZIP64_EXTRA = 0x0001;
const U16_MAX = 0xffff;
const U32_MAX = 0xffffffff;
const STORED = 0;
const DEFLATED = 8;
// Compressed bytes read and inflated at a time.
const READ_CHUNK = 64 * 1024;

type ZipEntry = {
  name: string;
  // The name's bytes, one character each (latin1): what the local header and the
  // duplicate check compare, whatever the encoding.
  rawName: string;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  headerOffset: number;
  // Where the entry's compressed data starts (after its local header).
  dataOffset: number;
};

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

async function readExactly(source: ByteSource, position: number, length: number) {
  if (position < 0 || position + length > source.size)
    throw new ZipRefused("zip-corrupt");
  const bytes = await source.read(position, length);
  if (bytes.length !== length) throw new ZipRefused("zip-corrupt");
  return bytes;
}

function findSignatures(data: DataView, signature: number): number[] {
  const found: number[] = [];
  for (let at = 0; at + 4 <= data.byteLength; at++) {
    if (data.getUint32(at, true) === signature) found.push(at);
  }
  return found;
}

type Directory = { entries: number; size: number; offset: number };

// The end record: exactly one in the last bytes the comment limit allows, ending the
// file. A ZIP64 locator or record, or a field at its ZIP64 marker, is refused.
async function readEnd(source: ByteSource): Promise<Directory> {
  const tailLength = Math.min(source.size, EOCD_SIZE + MAX_ZIP_COMMENT);
  const tailStart = source.size - tailLength;
  const data = view(await readExactly(source, tailStart, tailLength));
  if (
    findSignatures(data, ZIP64_LOCATOR).length > 0 ||
    findSignatures(data, ZIP64_EOCD).length > 0
  ) {
    throw new ZipRefused("zip-unsupported");
  }
  const found = findSignatures(data, EOCD);
  if (found.length !== 1) throw new ZipRefused("zip-corrupt");
  const at = found[0]!;
  if (at + EOCD_SIZE > tailLength) throw new ZipRefused("zip-corrupt");

  const disk = data.getUint16(at + 4, true);
  const directoryDisk = data.getUint16(at + 6, true);
  const entriesOnDisk = data.getUint16(at + 8, true);
  const entries = data.getUint16(at + 10, true);
  const size = data.getUint32(at + 12, true);
  const offset = data.getUint32(at + 16, true);
  const commentLength = data.getUint16(at + 20, true);
  if (
    [disk, directoryDisk, entriesOnDisk, entries].includes(U16_MAX) ||
    size === U32_MAX ||
    offset === U32_MAX
  ) {
    throw new ZipRefused("zip-unsupported");
  }
  // Split archives: never an Office file.
  if (disk !== 0 || directoryDisk !== 0 || entriesOnDisk !== entries) {
    throw new ZipRefused("zip-unsupported");
  }
  // Nothing after the comment, and the comment no longer than the window: with a longer
  // one the signature found here would be one inside the comment.
  if (tailStart + at + EOCD_SIZE + commentLength !== source.size) {
    throw new ZipRefused("zip-corrupt");
  }
  // The directory ends where the end record starts, and nothing precedes the archive
  // (which would shift every offset).
  if (offset + size !== tailStart + at) throw new ZipRefused("zip-corrupt");
  return { entries, size, offset };
}

function hasZip64Extra(data: DataView, start: number, end: number): boolean {
  let at = start;
  while (at < end) {
    if (at + 4 > end) throw new ZipRefused("zip-corrupt");
    const id = data.getUint16(at, true);
    const length = data.getUint16(at + 2, true);
    if (at + 4 + length > end) throw new ZipRefused("zip-corrupt");
    if (id === ZIP64_EXTRA) return true;
    at += 4 + length;
  }
  return false;
}

async function readDirectory(source: ByteSource, directory: Directory) {
  if (directory.entries > MAX_ZIP_ENTRIES) throw new ZipRefused("zip-too-many-entries");
  if (directory.size > MAX_CENTRAL_DIRECTORY)
    throw new ZipRefused("zip-too-many-entries");
  const bytes = await readExactly(source, directory.offset, directory.size);
  const data = view(bytes);
  const utf8 = new TextDecoder("utf-8");
  const latin1 = new TextDecoder("latin1");
  const entries: Omit<ZipEntry, "dataOffset">[] = [];
  let at = 0;
  // Entry by entry until the directory's bytes are used up: the end record's count is
  // checked against what's really there.
  while (at < bytes.length) {
    if (at + CENTRAL_HEADER_SIZE > bytes.length) throw new ZipRefused("zip-corrupt");
    if (data.getUint32(at, true) !== CENTRAL_HEADER) throw new ZipRefused("zip-corrupt");
    if (entries.length === MAX_ZIP_ENTRIES) throw new ZipRefused("zip-too-many-entries");

    const flags = data.getUint16(at + 8, true);
    const method = data.getUint16(at + 10, true);
    const crc = data.getUint32(at + 16, true);
    const compressedSize = data.getUint32(at + 20, true);
    const size = data.getUint32(at + 24, true);
    const nameLength = data.getUint16(at + 28, true);
    const extraLength = data.getUint16(at + 30, true);
    const commentLength = data.getUint16(at + 32, true);
    const diskStart = data.getUint16(at + 34, true);
    const headerOffset = data.getUint32(at + 42, true);
    const nameStart = at + CENTRAL_HEADER_SIZE;
    const extraStart = nameStart + nameLength;
    const next = extraStart + extraLength + commentLength;
    if (next > bytes.length) throw new ZipRefused("zip-corrupt");

    if (
      compressedSize === U32_MAX ||
      size === U32_MAX ||
      headerOffset === U32_MAX ||
      diskStart === U16_MAX ||
      hasZip64Extra(data, extraStart, extraStart + extraLength)
    ) {
      throw new ZipRefused("zip-unsupported");
    }
    if (diskStart !== 0) throw new ZipRefused("zip-unsupported");
    // Encrypted entries (bit 0; bit 6: strong encryption) can't be converted.
    if (flags & 0x41 || (method !== STORED && method !== DEFLATED)) {
      throw new ZipRefused("zip-unsupported");
    }
    if (method === STORED && compressedSize !== size) throw new ZipRefused("zip-corrupt");

    // Names are UTF-8 with flag bit 11 and CP437 without; the names checked here are
    // ASCII, the same in both (and in latin1, which stands in for CP437). Decoded as
    // UTF-8, a CP437 name would turn its other bytes into U+FFFD: no longer the local
    // header's, and two names could become one.
    const nameBytes = bytes.subarray(nameStart, extraStart);
    const rawName = latin1.decode(nameBytes);
    const name = flags & 0x800 ? utf8.decode(nameBytes) : rawName;
    entries.push({ name, rawName, method, crc, compressedSize, size, headerOffset });
    at = next;
  }
  if (entries.length !== directory.entries) throw new ZipRefused("zip-corrupt");
  if (new Set(entries.map((entry) => entry.rawName)).size !== entries.length) {
    throw new ZipRefused("zip-corrupt");
  }
  return entries;
}

// Each entry's local header must agree with the directory (signature, name, method),
// and the entries must lie one after the other, from the file's first byte to the
// directory: overlapping entries are a zip bomb's trick.
async function readLocalHeaders(
  source: ByteSource,
  entries: Omit<ZipEntry, "dataOffset">[],
  directoryOffset: number,
): Promise<ZipEntry[]> {
  const sorted = entries.toSorted((a, b) => a.headerOffset - b.headerOffset);
  // As rawName was made: one character per byte, so equal strings are equal bytes.
  const latin1 = new TextDecoder("latin1");
  const located: ZipEntry[] = [];
  let end = 0;
  for (const entry of sorted) {
    if (located.length === 0 ? entry.headerOffset !== 0 : entry.headerOffset < end) {
      throw new ZipRefused("zip-corrupt");
    }
    // oxlint-disable-next-line no-await-in-loop -- one header after another, in order
    const header = view(await readExactly(source, entry.headerOffset, LOCAL_HEADER_SIZE));
    if (header.getUint32(0, true) !== LOCAL_HEADER) throw new ZipRefused("zip-corrupt");
    if (header.getUint16(8, true) !== entry.method) throw new ZipRefused("zip-corrupt");
    const nameLength = header.getUint16(26, true);
    const extraLength = header.getUint16(28, true);
    // oxlint-disable-next-line no-await-in-loop -- as above
    const localName = await readExactly(
      source,
      entry.headerOffset + LOCAL_HEADER_SIZE,
      nameLength,
    );
    if (latin1.decode(localName) !== entry.rawName) throw new ZipRefused("zip-corrupt");
    const dataOffset = entry.headerOffset + LOCAL_HEADER_SIZE + nameLength + extraLength;
    end = dataOffset + entry.compressedSize;
    if (end > directoryOffset) throw new ZipRefused("zip-corrupt");
    located.push({ ...entry, dataOffset });
  }
  return located;
}

async function readZip(source: ByteSource): Promise<ZipEntry[]> {
  const directory = await readEnd(source);
  const entries = await readDirectory(source, directory);
  return readLocalHeaders(source, entries, directory.offset);
}

async function* compressed(source: ByteSource, entry: ZipEntry) {
  for (let done = 0; done < entry.compressedSize; done += READ_CHUNK) {
    const length = Math.min(READ_CHUNK, entry.compressedSize - done);
    // oxlint-disable-next-line no-await-in-loop -- a stream: one chunk after another
    yield await readExactly(source, entry.dataOffset + done, length);
  }
}

// zlib's errors for data that isn't valid deflate (Z_DATA_ERROR, Z_BUF_ERROR for a
// stream cut short).
function isZlibError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.startsWith("Z_");
}

// Inflates every entry, counting the bytes and their CRC-32 as they come, and stops at
// the first limit. Inflated data is never kept: each chunk is counted and dropped.
async function measureEntries(source: ByteSource, entries: ZipEntry[]): Promise<void> {
  let total = 0;
  for (const entry of entries) {
    let size = 0;
    let crc = 0;
    const count = (chunk: Uint8Array) => {
      size += chunk.length;
      total += chunk.length;
      if (size > MAX_ZIP_ENTRY_UNCOMPRESSED || total > MAX_ZIP_UNCOMPRESSED) {
        throw new ZipRefused("zip-too-large");
      }
      crc = crc32(chunk, crc);
    };
    if (entry.method === STORED) {
      // oxlint-disable-next-line no-await-in-loop -- entries one after another
      for await (const chunk of compressed(source, entry)) count(chunk);
    } else {
      try {
        // oxlint-disable-next-line no-await-in-loop -- as above
        await pipeline(
          Readable.from(compressed(source, entry)),
          createInflateRaw({ chunkSize: READ_CHUNK }),
          async (inflated: AsyncIterable<Uint8Array>) => {
            for await (const chunk of inflated) count(chunk);
          },
        );
      } catch (error) {
        if (isZlibError(error)) throw new ZipRefused("zip-corrupt");
        throw error;
      }
    }
    // What the directory claims must be what's there.
    if (size !== entry.size || crc !== entry.crc) throw new ZipRefused("zip-corrupt");
  }
}
