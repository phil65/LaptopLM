import { describe, expect, spyOn, test } from "bun:test";

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { labelFor, readPageLabels } from "./page-labels";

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
