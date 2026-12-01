import "server-only";

// Pasted text and notes are stored as they are; every extraction path's Markdown passes
// through here too, so what reaches the database and the chunker is the same kind of text.

// Control characters other than tab and line feed: NUL, which Postgres refuses in text,
// and the rest, which no reader wants (a PDF's form feeds become line breaks first).
const CONTROL = /[^\P{Cc}\t\n]/gu;

/** Line endings normalized to \n, control characters removed, trimmed. */
export function normalizeText(text: string): string {
  return text
    .toWellFormed()
    .replaceAll(/\r\n?/g, "\n")
    .replaceAll("\f", "\n")
    .replaceAll(CONTROL, "")
    .replace(/^\uFEFF/, "")
    .trim();
}

// Bytes as text: a byte order mark wins (as in browsers), else the charset the server
// declared (Content-Type), else, for HTML only, the one the page declares in its first
// bytes (<meta charset>; a text file that mentions such a tag means nothing by it), else
// UTF-8. An unknown label falls back to UTF-8 rather than failing: a few wrong characters
// are better than no source.
export function decodeText(
  bytes: Uint8Array,
  contentType?: string | null,
  options: { html?: boolean } = {},
): string {
  const label =
    bomCharset(bytes) ??
    charsetOf(contentType ?? "") ??
    (options.html
      ? metaCharset(new TextDecoder("latin1").decode(bytes.subarray(0, 2048)))
      : null) ??
    "utf-8";
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(label);
  } catch {
    decoder = new TextDecoder("utf-8");
  }
  return decoder.decode(bytes);
}

function charsetOf(contentType: string): string | null {
  const match = /;\s*charset\s*=\s*"?([\w.:-]{1,40})"?/i.exec(contentType);
  return match?.[1] ?? null;
}

function metaCharset(head: string): string | null {
  const match = /<meta[^>]{0,200}?charset\s*=\s*["']?([\w.:-]{1,40})/i.exec(head);
  const label = match?.[1];
  if (label === undefined) return null;
  // The HTML standard: an ASCII <meta> can't be UTF-16, so such a label means UTF-8.
  return /^utf-16/i.test(label) ? "utf-8" : label;
}

function bomCharset(bytes: Uint8Array): string | null {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  return null;
}
