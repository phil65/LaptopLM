import { describe, expect, test } from "bun:test";

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { pageAt, pageMap } from "./pages";

const FIXTURES = fileURLToPath(new URL("../../../test/fixtures/pages/", import.meta.url));

const marker = (page: number) => `<!-- docler:page_break {"next_page":${page}} -->`;

describe("pageMap", () => {
  test("text without markers has no pages", () => {
    const { text, pages } = pageMap("# Title\n\nSome text.");
    expect(text).toBe("# Title\n\nSome text.");
    expect(pages).toEqual([]);
    expect(pageAt(pages, 0)).toBeNull();
    expect(pageAt(pages, 5)).toBeNull();
  });

  test("empty input", () => {
    expect(pageMap("")).toEqual({ text: "", pages: [] });
    expect(pageMap(marker(1))).toEqual({ text: "", pages: [{ start: 0, page: 1 }] });
  });

  test("markers at the end leave no trailing separator or page", () => {
    const { text, pages } = pageMap(`${marker(1)}\nA.\n\n${marker(2)}\n\n${marker(3)}\n`);
    expect(text).toBe("A.");
    expect(pages).toEqual([{ start: 0, page: 1 }]);
  });

  test("removes the markers and maps pages in the cleaned text", () => {
    const markdown = `${marker(1)}\nOne.\n\n\n${marker(2)}\n\n\nTwo.\n\n\n${marker(3)}\n\n\nThree.`;
    const { text, pages } = pageMap(markdown);
    expect(text).toBe("One.\n\nTwo.\n\nThree.");
    expect(pages).toEqual([
      { start: 0, page: 1 },
      { start: 6, page: 2 },
      { start: 12, page: 3 },
    ]);
    expect(pageAt(pages, text.indexOf("One"))).toBe(1);
    expect(pageAt(pages, text.indexOf("Two"))).toBe(2);
    expect(pageAt(pages, text.indexOf("Three"))).toBe(3);
    expect(pageAt(pages, text.length)).toBe(3);
  });

  test("text before the first marker is page 1", () => {
    const { text, pages } = pageMap(`Cover.\n\n${marker(2)}\n\nNext.`);
    expect(text).toBe("Cover.\n\nNext.");
    expect(pageAt(pages, 0)).toBe(1);
    expect(pageAt(pages, text.indexOf("Next"))).toBe(2);
  });

  test("a page without text leaves no interval", () => {
    const { text, pages } = pageMap(
      `${marker(1)}\nA.\n\n${marker(2)}\n\n${marker(3)}\n\nB.`,
    );
    expect(text).toBe("A.\n\nB.");
    expect(pages).toEqual([
      { start: 0, page: 1 },
      { start: 4, page: 3 },
    ]);
  });

  test("a marker inside a line leaves one space", () => {
    const { text, pages } = pageMap(`end of one ${marker(2)} start of two`);
    expect(text).toBe("end of one start of two");
    expect(pageMap(`one${marker(2)}two`).text).toBe("onetwo");
    expect(pageAt(pages, text.indexOf("start"))).toBe(2);
  });

  test("a broken or absurd page number keeps the page it is on", () => {
    const markdown = [
      `${marker(1)}\nA.`,
      `<!-- docler:page_break {"next_page":"x"} -->`,
      "B.",
      `<!-- docler:page_break {broken} -->`,
      "C.",
      marker(999_999_999),
      "D.",
    ].join("\n\n");
    const { text, pages } = pageMap(markdown);
    expect(text).toBe("A.\n\nB.\n\nC.\n\nD.");
    expect(pageAt(pages, text.indexOf("D"))).toBe(1);
  });

  test("docler's output for a PDF with front matter", async () => {
    // docling's Markdown of test/fixtures/pages/front-matter.pdf (6 pages), as docler
    // returned it.
    const markdown = await readFile(FIXTURES + "front-matter.docler.txt", "utf8");
    const { text, pages } = pageMap(markdown);
    expect(text).not.toContain("docler:page_break");
    expect(text.startsWith("## Cover")).toBe(true);
    expect(pages.map((page) => page.page)).toEqual([1, 2, 3, 4, 5, 6]);
    for (const [phrase, page] of [
      ["Cover page without a number", 1],
      ["## Contents", 2],
      ["## Preface", 3],
      ["printed as 1.", 4],
      ["printed as 2.", 5],
      ["## Chapter Two", 6],
    ] as const) {
      expect(pageAt(pages, text.indexOf(phrase))).toBe(page);
    }
  });
});

describe("pageMap between markers", () => {
  test("markers without text between them leave no phantom page", () => {
    for (const markdown of [
      `A.${marker(2)}${marker(3)}\nB.`,
      `A. ${marker(2)} ${marker(3)}\nB.`,
    ]) {
      const { text, pages } = pageMap(markdown);
      expect(text).toBe("A.\n\nB.");
      expect(pages).toEqual([
        { start: 0, page: 1 },
        { start: 4, page: 3 },
      ]);
    }
  });

  test("a marker repeating the current page adds no interval", () => {
    expect(pageMap(`Intro ${marker(1)} more.`).pages).toEqual([{ start: 0, page: 1 }]);
  });

  test("a broken marker after a valid one keeps the page start on the next text", () => {
    const { text, pages } = pageMap(
      `A.${marker(2)}<!-- docler:page_break {broken} -->\nB.`,
    );
    expect(text).toBe("A.\n\nB.");
    expect(pages).toEqual([
      { start: 0, page: 1 },
      { start: 4, page: 2 },
    ]);
  });

  test("keeps the indentation of the first line after a break", () => {
    const list = pageMap(`- Parent\n${marker(2)}\n  - Child`);
    expect(list.text).toBe("- Parent\n\n  - Child");
    expect(pageAt(list.pages, list.text.indexOf("- Child"))).toBe(2);
    const code = pageMap(`\`\`\`py\ndef f():\n${marker(2)}\n    return 1\n\`\`\``);
    expect(code.text).toBe("```py\ndef f():\n\n    return 1\n```");
    expect(pageAt(code.pages, code.text.indexOf("    return"))).toBe(2);
    // Blank lines after a marker go, the indentation of the text after them stays.
    expect(pageMap(`A\n\n${marker(2)}\n \n\t\n\tB`).text).toBe("A\n\n\tB");
  });
});

describe("pageAt", () => {
  test("binary search over many pages", () => {
    const pages = Array.from({ length: 1000 }, (_, index) => ({
      start: index * 10,
      page: index + 1,
    }));
    expect(pageAt(pages, 0)).toBe(1);
    expect(pageAt(pages, 9)).toBe(1);
    expect(pageAt(pages, 10)).toBe(2);
    expect(pageAt(pages, 5555)).toBe(556);
    expect(pageAt(pages, 1_000_000)).toBe(1000);
    expect(pageAt(pages, -1)).toBeNull();
  });
});

describe("pageMap on hostile input", () => {
  test("long runs of whitespace and stray marker starts stay linear", () => {
    const markdown =
      " ".repeat(200_000) +
      "<!-- docler:page_break {".repeat(20_000) +
      "\n".repeat(200_000);
    const started = performance.now();
    pageMap(markdown);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
