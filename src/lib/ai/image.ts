import "server-only";

import { NoImageGeneratedError } from "ai";

// What an image model's answer must be before anything stores or serves it (the
// infographic, task 5.6), and what one image costs.

// Per image, for the budget (task 6.1): Gemini's Nano Banana 2.1 (gemini-nano-banana-2.1)
// through OpenRouter's images endpoint, measured 2026-12-02: $0.0458 for one 1K image
// (1,120 image tokens at $30/M, 1,237 thinking tokens at $7.5/M, a short prompt at
// $1.5/M), and the brief's prompt is a few hundred tokens more. Gemini's own API bills
// the same tokens at the same prices (its free tier allows no image calls). Rounded up.
export const IMAGE_PRICE_USD = 0.05;

// A 1K image is 0.4 to 0.7 MB (measured: JPEG from OpenRouter); 2K and 4K aren't asked
// for. Far above that, an answer is broken or not what we asked for.
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
// Pixels per side: a small file can claim a huge canvas (a decompression bomb for the
// browser that shows it). 1K images are about 1,400 px on their long side.
export const MAX_IMAGE_SIDE = 4096;

export type ImageType = "image/png" | "image/jpeg" | "image/webp";

export type ImageInfo = { contentType: ImageType; width: number; height: number };

/** Thrown for an answer that isn't a PNG, JPEG or WebP of a sane size. */
export class InvalidImageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidImageError";
  }
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function startsWith(bytes: Uint8Array, signature: readonly number[], at = 0): boolean {
  return signature.every((byte, index) => bytes[at + index] === byte);
}

function ascii(bytes: Uint8Array, at: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(at, at + length));
}

// PNG: the IHDR chunk comes first, its width and height big-endian.
function pngSize(bytes: Uint8Array): [number, number] | null {
  if (bytes.length < 24 || ascii(bytes, 12, 4) !== "IHDR") return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return [view.getUint32(16), view.getUint32(20)];
}

// JPEG: the segments after SOI up to the first start of frame (SOF0 to SOF15 but DHT,
// JPG and DAC), whose height and width follow its precision byte.
function jpegSize(bytes: Uint8Array): [number, number] | null {
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1]!;
    // Fill bytes before a marker.
    if (marker === 0xff) {
      at++;
      continue;
    }
    // Markers without a length: TEM, RST0 to RST7.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    // EOI or SOS before any frame header: no size.
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
    if (length < 2) return null;
    const frame =
      marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (frame) {
      if (at + 9 > bytes.length) return null;
      const height = (bytes[at + 5]! << 8) | bytes[at + 6]!;
      const width = (bytes[at + 7]! << 8) | bytes[at + 8]!;
      return [width, height];
    }
    at += 2 + length;
  }
  return null;
}

const uint24 = (bytes: Uint8Array, at: number) =>
  bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16);

// WebP: the RIFF container's first chunk, lossy (VP8), lossless (VP8L) or extended
// (VP8X, the canvas size). Each header ends by byte 30.
function webpSize(bytes: Uint8Array): [number, number] | null {
  if (bytes.length < 30) return null;
  const chunk = ascii(bytes, 12, 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (chunk === "VP8X") return [1 + uint24(bytes, 24), 1 + uint24(bytes, 27)];
  if (chunk === "VP8L") {
    if (bytes[20] !== 0x2f) return null;
    const bits = view.getUint32(21, true);
    return [1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff)];
  }
  if (chunk === "VP8 ") {
    if (!startsWith(bytes, [0x9d, 0x01, 0x2a], 23)) return null;
    return [view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff];
  }
  return null;
}

/**
 * The image's type and size from its bytes (an answer's media type is a claim), or an
 * InvalidImageError: not a PNG, JPEG or WebP, no readable size, too large in bytes or
 * pixels.
 */
export function checkImage(bytes: Uint8Array): ImageInfo {
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new InvalidImageError(`The image has ${bytes.length} bytes, too many`);
  }
  let contentType: ImageType;
  let read: (bytes: Uint8Array) => [number, number] | null;
  if (startsWith(bytes, PNG)) {
    contentType = "image/png";
    read = pngSize;
  } else if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
    contentType = "image/jpeg";
    read = jpegSize;
  } else if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") {
    contentType = "image/webp";
    read = webpSize;
  } else {
    throw new InvalidImageError("The answer is not a PNG, JPEG or WebP image");
  }
  // A header cut short is a broken answer, whichever read noticed it.
  let size: [number, number] | null;
  try {
    size = read(bytes);
  } catch {
    size = null;
  }
  if (!size) throw new InvalidImageError(`The ${contentType} has no readable size`);
  const [width, height] = size;
  if (width < 1 || height < 1 || width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE) {
    throw new InvalidImageError(`The image is ${width}×${height} pixels, out of bounds`);
  }
  return { contentType, width, height };
}

// Gemini's reasons for an answer without an image that the same prompt gets again
// (IMAGE_SAFETY, PROHIBITED_CONTENT, SAFETY, BLOCKLIST, IMAGE_PROHIBITED_CONTENT, ...).
const REFUSALS = /SAFETY|PROHIBITED|BLOCK|RECITATION|SPII/;

/**
 * Whether a NoImageGeneratedError is a refusal of the prompt: a content filter's finish
 * reason in a call's Google metadata. Other empty answers may pass on another attempt.
 */
export function isImageRefusal(error: unknown): boolean {
  if (!NoImageGeneratedError.isInstance(error)) return false;
  return (error.calls ?? []).some((call) => {
    const google = call.providerMetadata?.google as
      { finishReason?: unknown } | undefined;
    return typeof google?.finishReason === "string" && REFUSALS.test(google.finishReason);
  });
}
