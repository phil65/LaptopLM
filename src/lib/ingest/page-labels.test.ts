import { describe, expect, spyOn, test } from "bun:test";

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import {
  MAX_LABELLED_PAGES,
  closeQuietly,
  labelFor,
  labelsOf,
  normalizeLabel,
  readPageLabels,
} from "./page-labels";

const FIXTURES = fileURLToPath(new URL("../../../test/fixtures/pages/", import.meta.url));

// front-matter.pdf: 6 pages, /PageLabels "Cover" (a prefix only), ii-iii (Roman), 1-3;
// no-labels.pdf: the same pages without /PageLabels. Both written by reportlab and pypdf.
function fixture(name: string): Promise<Uint8Array> {
  return readFile(FIXTURES + name).then((buffer) => new Uint8Array(buffer));
}

describe("readPageLabels", () => {
  test("the printed labels of a PDF with front matter", async () => {
    const labels = await readPageLabels(await fixture("front-matter.pdf"));
    expect(labels).toEqual(["Cover", "ii", "iii", "1", "2", "3"]);
    expect(labelFor(labels, 4)).toBe("1");
    expect(labelFor(labels, 2)).toBe("ii");
  });

  test("leaves the caller's bytes usable", async () => {
    const bytes = await fixture("front-matter.pdf");
    await readPageLabels(bytes);
    expect(bytes.byteLength).toBeGreaterThan(0);
    expect(new TextDecoder().decode(bytes.subarray(0, 5))).toBe("%PDF-");
  });

  test("null without /PageLabels", async () => {
    expect(await readPageLabels(await fixture("no-labels.pdf"))).toBeNull();
  });

  test("null for bytes that are no PDF", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await readPageLabels(new TextEncoder().encode("not a pdf"))).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("labelFor", () => {
  test("by physical page, null where there is none", () => {
    const labels = ["i", null, "1"];
    expect(labelFor(labels, 1)).toBe("i");
    expect(labelFor(labels, 2)).toBeNull();
    expect(labelFor(labels, 3)).toBe("1");
    expect(labelFor(labels, 4)).toBeNull();
    expect(labelFor(labels, null)).toBeNull();
    expect(labelFor(null, 1)).toBeNull();
  });
});

describe("labelsOf", () => {
  test("refuses a document with more pages than the cap, without reading labels", async () => {
    let read = false;
    const document = {
      numPages: MAX_LABELLED_PAGES + 1,
      getPageLabels: () => {
        read = true;
        return Promise.resolve(["i"]);
      },
    };
    expect(await labelsOf(document)).toBeNull();
    expect(read).toBe(false);
  });

  test("reads the labels up to the cap", async () => {
    const document = {
      numPages: 2,
      getPageLabels: () => Promise.resolve(["i", "2"]),
    };
    expect(await labelsOf(document)).toEqual(["i", null]);
  });
});

describe("normalizeLabel", () => {
  test("strips control and bidi characters and collapses whitespace", () => {
    expect(normalizeLabel("A\u0000B", 1)).toBe("A B");
    expect(normalizeLabel(" x\r\n\ty ", 1)).toBe("x y");
    expect(normalizeLabel("\u202Eevil\u202C\u200E\u200F\u2066\u2069", 1)).toBe("evil");
    expect(normalizeLabel("A" + " ".repeat(40) + "B", 1)).toBe("A B");
  });

  test("cuts to 32 characters without splitting a surrogate pair", () => {
    expect(normalizeLabel("x".repeat(31) + "😀", 1)).toBe("x".repeat(31) + "😀");
    expect(normalizeLabel("x".repeat(32) + "😀", 1)).toBe("x".repeat(32));
    expect(normalizeLabel("😀".repeat(40), 1)).toBe("😀".repeat(32));
    // A lone surrogate (an invalid label string) becomes a replacement character.
    expect(normalizeLabel("a\uD83Db", 1)).toBe("a\uFFFDb");
    expect(normalizeLabel("x".repeat(31) + " y", 1)).toBe("x".repeat(31));
  });

  test("a huge label (pdf.js writes what /St asks for) is cut before it is cleaned (Gemini input audit #1)", () => {
    const huge = "M".repeat(20_000_000);
    const started = performance.now();
    expect(normalizeLabel(huge, 1)).toBe("M".repeat(32));
    expect(performance.now() - started).toBeLessThan(50);
  });

  test("null when empty or the same as the page number", () => {
    expect(normalizeLabel(" \u0000 ", 1)).toBeNull();
    expect(normalizeLabel(" 7 ", 7)).toBeNull();
    expect(normalizeLabel("vii", 7)).toBe("vii");
  });
});

describe("closeQuietly", () => {
  test("a failing destroy does not reject", async () => {
    await closeQuietly({ destroy: () => Promise.reject(new Error("broken transport")) });
    await closeQuietly({
      destroy: () => {
        throw new Error("thrown at once");
      },
    });
    await closeQuietly(undefined);
  });
});
