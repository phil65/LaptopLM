import { describe, expect, test } from "bun:test";

import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { deflateRawSync } from "node:zlib";

import { DOCX, bomb, u16, u32, zip, type Entry } from "../../test/zip";

import {
  MAX_ZIP_COMMENT,
  MAX_ZIP_ENTRIES,
  fileSource,
  sniffFile,
  sniffHead,
} from "./sniff";

const FIXTURES = fileURLToPath(new URL("../../test/fixtures/sniff/", import.meta.url));
const AUDIO = fileURLToPath(new URL("../../test/fixtures/audio/", import.meta.url));

// document.docx and slides.pptx: written by pandoc; renamed-jar.pptx: a real `jar cf`
// archive under an Office name.
function fixture(name: string): Promise<Uint8Array> {
  return readFile(FIXTURES + name).then((buffer) => new Uint8Array(buffer));
}

const encoder = new TextEncoder();

function bytes(...parts: (string | number[])[]): Uint8Array {
  return new Uint8Array(
    parts.flatMap((part) =>
      typeof part === "string" ? Array.from(encoder.encode(part)) : part,
    ),
  );
}

const MIB = 1024 * 1024;

// A name with one byte that isn't UTF-8 (a CP437 umlaut, as written without flag bit 11).
function cp437(prefix: string, byte: number, suffix: string): Uint8Array {
  return new Uint8Array([...encoder.encode(prefix), byte, ...encoder.encode(suffix)]);
}

// A central directory entry's uncompressed size, rewritten in place: a header that lies.
function withDeclaredSize(
  archive: Uint8Array,
  entryName: string,
  size: number,
): Uint8Array {
  const copy = archive.slice();
  const data = new DataView(copy.buffer);
  const name = encoder.encode(entryName);
  for (let at = 0; at + 46 <= copy.length; at++) {
    if (data.getUint32(at, true) !== 0x02014b50) continue;
    const length = data.getUint16(at + 28, true);
    const found = copy.subarray(at + 46, at + 46 + length);
    if (length === name.length && found.every((byte, index) => byte === name[index])) {
      data.setUint32(at + 24, size, true);
      return copy;
    }
  }
  throw new Error(`No entry ${entryName}`);
}

function refused(reason: string) {
  return { ok: false, reason };
}

describe("sniffHead", () => {
  test.each([
    ["pdf", bytes("%PDF-1.7\n%âã\n1 0 obj")],
    ["png", bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])],
    ["jpeg", bytes([0xff, 0xd8, 0xff, 0xe0, 0, 16], "JFIF")],
    ["gif", bytes("GIF89a", [1, 0, 1, 0])],
    ["gif", bytes("GIF87a", [1, 0, 1, 0])],
    ["webp", bytes("RIFF", [0x24, 0, 0, 0], "WEBPVP8 ")],
    ["zip", bytes([0x50, 0x4b, 0x03, 0x04, 20, 0])],
    ["html", bytes("<!DOCTYPE html><html><head>")],
    ["html", bytes([0xef, 0xbb, 0xbf], "\n  <html lang=en>")],
    ["html", bytes("<HTML>\n<BODY>")],
    ["html", bytes("<!-- generated -->\n<div>")],
    [
      "html",
      bytes('<?xml version="1.0"?>\n<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0//EN">'),
    ],
    ["text", bytes("# Notes\n\nPlain text, Markdown, umlauts: äöü.\n")],
    ["text", bytes("<abbr> is not one of the HTML patterns\n")],
    // A template's line breaks after the tag name (M1 review): the standard wants a space
    // or `>`, but read as text, the page's markup would be stored and chunked as is.
    ["html", bytes('<html\n  lang="en">\n<head>')],
    ["html", bytes("<!DOCTYPE\nhtml>\n<html>")],
    ["html", bytes("<!doctype\thtml>")],
    ["html", bytes("<body\r\n>")],
  ] as const)("%s", (type, head) => {
    expect(sniffHead(head)).toBe(type);
  });

  test("binary data and nothing are no type", () => {
    expect(sniffHead(new Uint8Array())).toBeNull();
    expect(sniffHead(bytes([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]))).toBeNull(); // ELF
    expect(sniffHead(bytes("text with a NUL", [0], "byte"))).toBeNull();
    // An empty ZIP has no local file header: nothing an Office file could be.
    expect(sniffHead(bytes([0x50, 0x4b, 0x05, 0x06, 0, 0]))).toBeNull();
    // RIFF that is neither WebP nor WAV: an AVI.
    expect(sniffHead(bytes("RIFF", [0, 0, 0, 0], "AVI LIST"))).toBeNull();
  });

  test.each([
    ["mp3", "tone.mp3"],
    ["mp3", "tone-noid3.mp3"],
    ["m4a", "tone.m4a"],
    ["wav", "tone.wav"],
    ["ogg", "tone.ogg"],
    ["webm", "tone.webm"],
  ] as const)("audio: %s (%s, written by ffmpeg)", async (type, name) => {
    const file = await readFile(AUDIO + name);
    expect(sniffHead(new Uint8Array(file).subarray(0, 1445))).toBe(type);
    expect(await sniffFile(new Uint8Array(file))).toMatchObject({ ok: true, type });
  });

  test("what only looks like audio isn't", () => {
    // Text that starts like a tag, a JPEG and AAC's ADTS frames, Matroska that isn't WebM,
    // MP4 of a brand outside the list (QuickTime).
    expect(sniffHead(bytes("ID3 tags are metadata.\n"))).toBe("text");
    expect(sniffHead(bytes([0xff, 0xd8, 0xff, 0xe0, 0, 16]))).toBe("jpeg");
    expect(sniffHead(bytes([0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc]))).toBeNull();
    expect(sniffHead(bytes([0xff, 0xfb, 0xf0, 0x00]))).toBeNull();
    expect(
      sniffHead(bytes([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x88], "matroska")),
    ).toBeNull();
    expect(sniffHead(bytes([0, 0, 0, 0x14], "ftypqt  ", [0, 0, 0, 0]))).toBeNull();
  });

  test("the claimed type plays no part: a PDF is a PDF", () => {
    // The bytes are all sniffHead gets; a `Content-Type: /` never reaches it.
    expect(sniffHead(bytes("%PDF-1.4"))).toBe("pdf");
  });
});

describe("sniffFile", () => {
  test("real Office files", async () => {
    expect(await sniffFile(await fixture("document.docx"))).toEqual({
      ok: true,
      type: "docx",
      contentType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
    expect(await sniffFile(await fixture("slides.pptx"))).toMatchObject({
      ok: true,
      type: "pptx",
    });
  });

  test("a renamed .jar is refused", async () => {
    expect(await sniffFile(await fixture("renamed-jar.pptx"))).toMatchObject(
      refused("not-office"),
    );
  });

  test("other ZIPs are refused", async () => {
    // Content types but no Word or PowerPoint part: an .xlsx.
    const xlsx = zip([
      { name: "[Content_Types].xml", data: "<Types/>" },
      { name: "xl/workbook.xml", data: "<workbook/>" },
    ]);
    expect(await sniffFile(xlsx)).toMatchObject(refused("not-office"));
    // A document part without content types.
    expect(await sniffFile(zip([{ name: "word/document.xml" }]))).toMatchObject(
      refused("not-office"),
    );
    // Both: refused rather than guessed.
    const both = zip([...DOCX, { name: "ppt/presentation.xml" }]);
    expect(await sniffFile(both)).toMatchObject(refused("not-office"));
  });

  test("the writer's DOCX passes, so each refusal below is about its one flaw", async () => {
    expect(await sniffFile(zip(DOCX))).toMatchObject({ ok: true, type: "docx" });
    const stored = DOCX.map((entry) => ({ ...entry, method: 0 }));
    expect(await sniffFile(zip(stored, { comment: "short" }))).toMatchObject({
      ok: true,
      type: "docx",
    });
  });

  test("entry names in CP437 (no UTF-8 flag) pass, also two that differ only there (M1 review)", async () => {
    // "word/media/Übersicht.png" and "…/Ä.png", "…/Ö.png" as an older Windows tool writes
    // them: CP437 0x9A, 0x8E, 0x99, invalid as UTF-8.
    const archive = zip([
      ...DOCX,
      { name: cp437("word/media/", 0x9a, "bersicht.png"), data: "png" },
      { name: cp437("word/media/", 0x8e, ".png"), data: "a" },
      { name: cp437("word/media/", 0x99, ".png"), data: "o" },
    ]);
    expect(await sniffFile(archive)).toMatchObject({ ok: true, type: "docx" });
    // The same bytes twice are still a duplicate.
    const twice = zip([
      ...DOCX,
      { name: cp437("word/media/", 0x8e, ".png"), data: "a" },
      { name: cp437("word/media/", 0x8e, ".png"), data: "b" },
    ]);
    expect(await sniffFile(twice)).toMatchObject(refused("zip-corrupt"));
  });

  describe("zip bombs: the inflated bytes are measured", () => {
    test("an entry over 100 MiB, with an honest header", async () => {
      const archive = zip([...DOCX, bomb("word/media/zeros.bin", 101 * MIB)]);
      // About 100 KB on disk.
      expect(archive.length).toBeLessThan(200_000);
      expect(await sniffFile(archive)).toMatchObject(refused("zip-too-large"));
    });

    test("entries over 200 MiB in total", async () => {
      const zeros = bomb("word/media/0.bin", 70 * MIB);
      const archive = zip([
        ...DOCX,
        zeros,
        { ...zeros, name: "word/media/1.bin" },
        { ...zeros, name: "word/media/2.bin" },
      ]);
      expect(await sniffFile(archive)).toMatchObject(refused("zip-too-large"));
    });

    test("a header that understates or overstates the size", async () => {
      // Claims 1 KB, inflates to 1 MiB.
      const small = { ...bomb("word/media/zeros.bin", MIB), size: 1024 };
      expect(await sniffFile(zip([...DOCX, small]))).toMatchObject(
        refused("zip-corrupt"),
      );
      // A real DOCX whose document claims 300 MB.
      const real = await fixture("document.docx");
      const big = withDeclaredSize(real, "word/document.xml", 300 * MIB);
      expect(await sniffFile(big)).toMatchObject(refused("zip-corrupt"));
    });

    test("a wrong CRC-32", async () => {
      const entries = [...DOCX.slice(0, 2), { ...DOCX[2]!, crc: 1234 }];
      expect(await sniffFile(zip(entries))).toMatchObject(refused("zip-corrupt"));
    });

    test("data that isn't deflate, or is cut short", async () => {
      const garbage = { ...DOCX[2]!, compressed: bytes([1, 2, 3, 4, 5, 6, 7, 8, 9]) };
      expect(await sniffFile(zip([...DOCX.slice(0, 2), garbage]))).toMatchObject(
        refused("zip-corrupt"),
      );
      const whole = deflateRawSync(encoder.encode("<w:document/>".repeat(100)));
      const cut = { ...DOCX[2]!, compressed: whole.subarray(0, 10) };
      expect(await sniffFile(zip([...DOCX.slice(0, 2), cut]))).toMatchObject(
        refused("zip-corrupt"),
      );
    });
  });

  test("too many entries are refused, also when the end record understates them", async () => {
    const many: Entry[] = [
      ...DOCX,
      ...Array.from({ length: MAX_ZIP_ENTRIES }, (_, index) => ({
        name: `x/${index}`,
        method: 0,
      })),
    ];
    expect(await sniffFile(zip(many))).toMatchObject(refused("zip-too-many-entries"));
    // Counted in the directory itself.
    expect(await sniffFile(zip(many, { declaredEntries: 3 }))).toMatchObject(
      refused("zip-too-many-entries"),
    );
    // Within the limit, a wrong count is a damaged file.
    expect(await sniffFile(zip(DOCX, { declaredEntries: 2 }))).toMatchObject(
      refused("zip-corrupt"),
    );
  });

  describe("ZIP64 is refused, in any form", () => {
    test("a ZIP64 locator", async () => {
      expect(await sniffFile(zip(DOCX, { zip64: "locator" }))).toMatchObject(
        refused("zip-unsupported"),
      );
    });

    test("the end record's markers", async () => {
      expect(await sniffFile(zip(DOCX, { zip64: "markers" }))).toMatchObject(
        refused("zip-unsupported"),
      );
    });

    test("an entry's markers or ZIP64 extra field", async () => {
      const marker = { ...DOCX[2]!, size: 0xffffffff };
      expect(await sniffFile(zip([...DOCX.slice(0, 2), marker]))).toMatchObject(
        refused("zip-unsupported"),
      );
      // Sizes in the header, and a ZIP64 extra field beside them.
      const extra = { ...DOCX[2]!, extra: [...u16(1), ...u16(8), ...u32(13), ...u32(0)] };
      expect(await sniffFile(zip([...DOCX.slice(0, 2), extra]))).toMatchObject(
        refused("zip-unsupported"),
      );
    });
  });

  describe("the end record must end the file", () => {
    test("a comment length that doesn't match", async () => {
      expect(
        await sniffFile(zip(DOCX, { comment: "hello", commentLength: 10 })),
      ).toMatchObject(refused("zip-corrupt"));
      expect(
        await sniffFile(zip(DOCX, { comment: "hello", commentLength: 2 })),
      ).toMatchObject(refused("zip-corrupt"));
    });

    test("bytes after the archive", async () => {
      expect(await sniffFile(zip(DOCX, { trailing: bytes("junk") }))).toMatchObject(
        refused("zip-corrupt"),
      );
    });

    test("two end records", async () => {
      // A second, fake one inside the comment.
      const fake = String.fromCharCode(0x50, 0x4b, 0x05, 0x06) + "\0".repeat(18);
      expect(await sniffFile(zip(DOCX, { comment: fake }))).toMatchObject(
        refused("zip-corrupt"),
      );
    });

    test("a comment over 1 KiB", async () => {
      const long = "x".repeat(MAX_ZIP_COMMENT + 1);
      expect(await sniffFile(zip(DOCX, { comment: long }))).toMatchObject(
        refused("zip-corrupt"),
      );
      expect(
        await sniffFile(zip(DOCX, { comment: "x".repeat(MAX_ZIP_COMMENT) })),
      ).toMatchObject({ ok: true, type: "docx" });
    });
  });

  test("encrypted entries and other compression methods are refused", async () => {
    const encrypted = zip([...DOCX.slice(0, 2), { ...DOCX[2]!, flags: 1 }]);
    expect(await sniffFile(encrypted)).toMatchObject(refused("zip-unsupported"));
    const lzma = zip([...DOCX.slice(0, 2), { ...DOCX[2]!, method: 14 }]);
    expect(await sniffFile(lzma)).toMatchObject(refused("zip-unsupported"));
  });

  test("an archive that isn't plainly built is refused", async () => {
    const real = await fixture("document.docx");
    // Cut off: no end record.
    expect(await sniffFile(real.subarray(0, real.length - 30))).toMatchObject(
      refused("zip-corrupt"),
    );
    // Data in front shifts every offset.
    const prefixed = zip(DOCX, { prefix: bytes([0x50, 0x4b, 0x03, 0x04], "junk") });
    expect(await sniffFile(prefixed)).toMatchObject(refused("zip-corrupt"));
    // Only a local header.
    expect(await sniffFile(bytes([0x50, 0x4b, 0x03, 0x04, 20, 0, 0, 0]))).toMatchObject(
      refused("zip-corrupt"),
    );
    // The same name twice.
    expect(await sniffFile(zip([...DOCX, DOCX[2]!]))).toMatchObject(
      refused("zip-corrupt"),
    );
    // Two directory entries pointing at one local header: overlapping entries.
    const shared = zip([...DOCX, { name: "word/other.xml", data: "x", headerOffset: 0 }]);
    expect(await sniffFile(shared)).toMatchObject(refused("zip-corrupt"));
    // A local header that disagrees with the directory.
    const disagreeing = zip([...DOCX.slice(0, 2), { ...DOCX[2]!, localMethod: 0 }]);
    expect(await sniffFile(disagreeing)).toMatchObject(refused("zip-corrupt"));
  });

  test("other types pass through, unknown ones are refused", async () => {
    expect(await sniffFile(bytes("%PDF-1.7\n"))).toEqual({
      ok: true,
      type: "pdf",
      contentType: "application/pdf",
    });
    expect(await sniffFile(bytes("RIFF", [0, 0, 0, 0], "WEBPVP8 "))).toMatchObject({
      type: "webp",
      contentType: "image/webp",
    });
    expect(await sniffFile(bytes([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]))).toEqual({
      ok: false,
      reason: "unknown-type",
      message: "This file type isn't supported.",
    });
  });

  test("reads a file on disk through its handle", async () => {
    const dir = await mkdtemp(join(tmpdir(), "laptoplm-sniff-"));
    const path = join(dir, "big.docx");
    // Larger than a read: entries span several chunks.
    const media = crypto.getRandomValues(new Uint8Array(60_000));
    await writeFile(
      path,
      zip([
        ...DOCX,
        { name: "word/media/a.bin", data: media, method: 0 },
        { name: "word/media/b.bin", data: new Uint8Array(300_000).fill(7) },
      ]),
    );
    const handle = await open(path);
    try {
      expect(await sniffFile(await fileSource(handle))).toMatchObject({
        ok: true,
        type: "docx",
      });
    } finally {
      await handle.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
