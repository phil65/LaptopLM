import { describe, expect, test } from "bun:test";

import { NoImageGeneratedError } from "ai";

import {
  checkImage,
  InvalidImageError,
  isImageRefusal,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_SIDE,
} from "./image";
import { mockPng } from "./mock";

// The checks an image model's answer passes before it is stored (task 5.6): its type
// from the bytes, a readable size within bounds, not too many bytes.

function invalid(bytes: Uint8Array): unknown {
  try {
    checkImage(bytes);
  } catch (error) {
    return error;
  }
  return null;
}

// A JPEG's start: SOI, an APP0 segment, then a baseline frame header (SOF0).
function jpeg(width: number, height: number, frame = 0xc0): Uint8Array {
  return new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xe0,
    0x00,
    0x04,
    0x00,
    0x00,
    0xff,
    0xff, // a fill byte before the marker
    frame,
    0x00,
    0x11,
    0x08,
    height >> 8,
    height & 0xff,
    width >> 8,
    width & 0xff,
    0x03,
  ]);
}

function png(width: number, height: number): Uint8Array {
  const bytes = mockPng(2, 2, "x");
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

// A WebP file: RIFF, the chunk's name, its (unread) length, its first bytes.
const riff = (chunk: string, body: number[]) =>
  new Uint8Array([
    ...new TextEncoder().encode("RIFF"),
    0,
    0,
    0,
    0,
    ...new TextEncoder().encode(`WEBP${chunk}`),
    0,
    0,
    0,
    0,
    ...body,
    ...Array.from({ length: 16 }, () => 0),
  ]);

// A WebP file of `length` bytes: its header up to the chunk's name, the rest zeros.
const webpHead = (chunk: string, length: number) => {
  const bytes = new Uint8Array(length);
  bytes.set(new TextEncoder().encode(`RIFF\0\0\0\0WEBP${chunk}`));
  return bytes;
};

describe("checkImage", () => {
  test("PNG, JPEG and WebP: the type and pixels from the bytes", () => {
    expect(checkImage(mockPng(7, 5, "a"))).toEqual({
      contentType: "image/png",
      width: 7,
      height: 5,
    });
    expect(checkImage(jpeg(1376, 768))).toEqual({
      contentType: "image/jpeg",
      width: 1376,
      height: 768,
    });
    // A progressive frame (SOF2) counts, a DHT segment (0xc4) is skipped.
    expect(checkImage(jpeg(10, 20, 0xc2))).toMatchObject({ width: 10, height: 20 });
  });

  test("WebP: lossy, lossless and extended headers", () => {
    // VP8X: canvas width - 1 and height - 1, 24 bits each.
    expect(checkImage(riff("VP8X", [0, 0, 0, 0, 99, 0, 0, 49, 0, 0]))).toMatchObject({
      contentType: "image/webp",
      width: 100,
      height: 50,
    });
    // VP8L: 14 bits each after the signature byte.
    const bits = (100 - 1) | ((50 - 1) << 14);
    const lossless = [
      0x2f,
      bits & 0xff,
      (bits >> 8) & 0xff,
      (bits >> 16) & 0xff,
      bits >>> 24,
    ];
    expect(checkImage(riff("VP8L", lossless))).toMatchObject({ width: 100, height: 50 });
    // VP8: a frame tag, the start code, then width and height.
    const lossy = [0, 0, 0, 0x9d, 0x01, 0x2a, 100, 0, 50, 0];
    expect(checkImage(riff("VP8 ", lossy))).toMatchObject({ width: 100, height: 50 });
  });

  test("anything else is refused: HTML, SVG, text, a GIF, nothing", () => {
    for (const text of [
      "<html><body>x</body></html>",
      "<svg onload=alert(1)>",
      "hello",
    ]) {
      expect(invalid(new TextEncoder().encode(text))).toBeInstanceOf(InvalidImageError);
    }
    expect(invalid(new TextEncoder().encode("GIF89a\x01\x00\x01\x00"))).toBeInstanceOf(
      InvalidImageError,
    );
    expect(invalid(new Uint8Array())).toBeInstanceOf(InvalidImageError);
  });

  test("a truncated WebP header is refused, not a RangeError (review 5.6 #3)", () => {
    for (const [chunk, length] of [
      ["VP8X", 29],
      ["VP8L", 24],
      ["VP8 ", 29],
    ] as const) {
      expect(invalid(webpHead(chunk, length))).toBeInstanceOf(InvalidImageError);
    }
    // 30 bytes are a whole VP8X header: its canvas size is read (it threw a RangeError).
    const whole = webpHead("VP8X", 30);
    whole.set([99, 0, 0, 49, 0, 0], 24);
    expect(checkImage(whole)).toMatchObject({ width: 100, height: 50 });
  });

  test("a signature without a readable size is refused", () => {
    // The PNG signature alone; a JPEG that reaches its scan without a frame header.
    expect(invalid(mockPng(2, 2, "x").subarray(0, 8))).toBeInstanceOf(InvalidImageError);
    expect(invalid(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2, 0, 0]))).toBeInstanceOf(
      InvalidImageError,
    );
    // A segment length below 2 would loop in place.
    expect(invalid(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]))).toBeInstanceOf(
      InvalidImageError,
    );
  });

  test("bounds: pixels per side, bytes", () => {
    expect(checkImage(png(MAX_IMAGE_SIDE, 1))).toMatchObject({ width: MAX_IMAGE_SIDE });
    // A small file claiming a huge canvas: a decompression bomb for the browser.
    expect(invalid(png(MAX_IMAGE_SIDE + 1, 10))).toBeInstanceOf(InvalidImageError);
    expect(invalid(png(30_000, 30_000))).toBeInstanceOf(InvalidImageError);
    expect(invalid(png(0, 10))).toBeInstanceOf(InvalidImageError);
    expect(invalid(jpeg(10, 0))).toBeInstanceOf(InvalidImageError);
    const big = new Uint8Array(MAX_IMAGE_BYTES + 1);
    big.set(mockPng(2, 2, "x"));
    expect(invalid(big)).toBeInstanceOf(InvalidImageError);
  });
});

const empty = (finishReason: unknown) =>
  new NoImageGeneratedError({
    calls: [
      {
        images: [],
        warnings: [],
        response: { timestamp: new Date(0), modelId: "m", headers: undefined },
        providerMetadata: { google: { finishReason, images: [] } },
        usage: undefined,
      },
    ] as never,
    responses: [],
  });

describe("isImageRefusal", () => {
  test("Gemini's safety and policy reasons", () => {
    for (const reason of ["IMAGE_SAFETY", "PROHIBITED_CONTENT", "SAFETY", "BLOCKLIST"]) {
      expect(isImageRefusal(empty(reason))).toBe(true);
    }
  });

  test("other empty answers and other errors are not refusals", () => {
    expect(isImageRefusal(empty("STOP"))).toBe(false);
    expect(isImageRefusal(empty(null))).toBe(false);
    expect(isImageRefusal(new NoImageGeneratedError({ responses: [] }))).toBe(false);
    expect(isImageRefusal(new Error("IMAGE_SAFETY"))).toBe(false);
  });
});
