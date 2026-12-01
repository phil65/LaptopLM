import { describe, expect, test } from "bun:test";

import { decodeText, normalizeText } from "./text";

describe("normalizeText", () => {
  test("normalizes line endings, drops control characters, trims", () => {
    expect(
      normalizeText("\uFEFF\r\n  Title\r\nline\rnext\u0000\u0007\tend\fpage 2  \n\n"),
    ).toBe("Title\nline\nnext\tend\npage 2");
  });

  test("lone surrogates become replacement characters", () => {
    expect(normalizeText("a\uD800b")).toBe("a\uFFFDb");
  });
});

describe("decodeText", () => {
  const latin1 = new Uint8Array([0x47, 0x72, 0xfc, 0xdf, 0x65]); // "Grüße" in ISO-8859-1

  test("UTF-8 by default", () => {
    expect(decodeText(new TextEncoder().encode("Grüße"))).toBe("Grüße");
  });

  test("the server's charset", () => {
    expect(decodeText(latin1, "text/plain; charset=ISO-8859-1")).toBe("Grüße");
  });

  test("a page's <meta charset>", () => {
    const head = new TextEncoder().encode('<html><head><meta charset="windows-1252">');
    const bytes = new Uint8Array([...head, ...latin1]);
    expect(decodeText(bytes, "text/html", { html: true })).toBe(
      '<html><head><meta charset="windows-1252">Grüße',
    );
  });

  test("<meta charset> only counts for HTML (review 7)", () => {
    const note = new TextEncoder().encode(
      'A note on <meta charset="windows-1252">: Grüße',
    );
    expect(decodeText(note, "text/plain")).toBe(
      'A note on <meta charset="windows-1252">: Grüße',
    );
    expect(decodeText(note)).toBe('A note on <meta charset="windows-1252">: Grüße');
  });

  test("a utf-16 label in <meta> means UTF-8 (the HTML standard)", () => {
    const page = new TextEncoder().encode('<html><head><meta charset="utf-16">Grüße');
    expect(decodeText(page, "text/html", { html: true })).toBe(
      '<html><head><meta charset="utf-16">Grüße',
    );
  });

  test("a byte order mark wins over a wrong claim", () => {
    const bytes = new Uint8Array([0xff, 0xfe, 0x48, 0x00, 0x69, 0x00]);
    expect(decodeText(bytes, "text/plain; charset=utf-8")).toBe("Hi");
    expect(decodeText(bytes, "text/html", { html: true })).toBe("Hi");
  });

  test("an unknown label falls back to UTF-8", () => {
    expect(
      decodeText(new TextEncoder().encode("ok"), "text/plain; charset=x-nonsense"),
    ).toBe("ok");
  });
});
