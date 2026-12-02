import { describe, expect, test } from "bun:test";

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { type Chunk, chunk } from "./chunk";
import { pageAt, pageMap } from "./pages";

const FIXTURES = fileURLToPath(new URL("../../../test/fixtures/pages/", import.meta.url));

// Small targets keep the texts short: 25 tokens are 100 characters, 5 tokens 20.
const SMALL = { targetTokens: 25, overlapTokens: 5 };

function sentence(index: number): string {
  return `Sentence number ${index} says something.`;
}

function section(title: string, first: number): string {
  return `## ${title}\n\n${sentence(first)} ${sentence(first + 1)}\n\n${sentence(first + 2)}`;
}

function marker(next: number): string {
  return `\n\n<!-- docler:page_break {"next_page":${next}} -->\n\n`;
}

// Three sentences, numbered by page: 10-12 on page 1, 20-22 on page 2, ...
function pageText(number: number): string {
  return Array.from({ length: 3 }, (_, index) => sentence(number * 10 + index)).join(" ");
}

// Thirty sentences, numbered 100-129 on page 1, 200-229 on page 2, ...
function longPage(number: number): string {
  return Array.from({ length: 30 }, (_, index) => sentence(number * 100 + index)).join(
    " ",
  );
}

// A seeded generator (an LCG): the same documents on every run.
function random(seed: number) {
  let state = seed >>> 0;
  return (limit: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 16) % limit;
  };
}

function expectExactOffsets(text: string, chunks: Chunk[]) {
  for (const part of chunks) {
    expect(text.slice(part.start, part.end)).toBe(part.text);
    expect(part.text.trim()).toBe(part.text);
    expect(part.text.length).toBeGreaterThan(0);
  }
  for (let index = 1; index < chunks.length; index++) {
    const [before, after] = [chunks[index - 1] as Chunk, chunks[index] as Chunk];
    // Forward, without gaps of text: overlapping or separated by whitespace only.
    expect(after.start).toBeGreaterThan(before.start);
    expect(after.end).toBeGreaterThan(before.end);
    if (after.start > before.end) {
      expect(text.slice(before.end, after.start).trim()).toBe("");
    }
  }
  if (chunks.length > 0) {
    expect(text.slice(0, (chunks[0] as Chunk).start).trim()).toBe("");
    expect(text.slice((chunks.at(-1) as Chunk).end).trim()).toBe("");
  }
}

describe("chunk", () => {
  test("empty input gives no chunks", () => {
    expect(chunk("", [])).toEqual([]);
    expect(chunk(" \n\n \t\n", [])).toEqual([]);
  });

  test("a short text is one chunk without pages", () => {
    const text = "# Title\n\nA short paragraph.\n";
    expect(chunk(text, [])).toEqual([
      {
        text: "# Title\n\nA short paragraph.",
        start: 0,
        end: 27,
        page: null,
        endPage: null,
      },
    ]);
  });

  test("splits on headings first", () => {
    const text = [section("One", 1), section("Two", 4), section("Three", 7)].join("\n\n");
    const chunks = chunk(text, [], { targetTokens: 50, overlapTokens: 5 });
    expect(chunks.map((part) => part.text.split("\n")[0])).toEqual([
      "## One",
      "## Two",
      "## Three",
    ]);
    // No overlap into a new section.
    expect(chunks[1]?.text).not.toContain("Sentence number 3");
    expectExactOffsets(text, chunks);
  });

  test("small sections join, and a heading never ends a chunk", () => {
    const text = `# A\n\nShort.\n\n# B\n\nShort too.\n\n# C\n\n${"Long text here. ".repeat(10).trim()}`;
    const chunks = chunk(text, [], SMALL);
    expect(chunks[0]?.text).toStartWith("# A\n\nShort.\n\n# B");
    for (const part of chunks) {
      expect(part.text.split("\n").at(-1)).not.toMatch(/^#/);
    }
    expectExactOffsets(text, chunks);
  });

  test("then paragraphs, with overlap at a sentence start", () => {
    const paragraphs = Array.from(
      { length: 6 },
      (_, index) => `${sentence(index * 2)} ${sentence(index * 2 + 1)}`,
    );
    const text = paragraphs.join("\n\n");
    const chunks = chunk(text, [], { targetTokens: 30, overlapTokens: 12 });
    expect(chunks.length).toBeGreaterThan(2);
    for (let index = 1; index < chunks.length; index++) {
      const [before, after] = [chunks[index - 1] as Chunk, chunks[index] as Chunk];
      expect(after.start).toBeLessThan(before.end);
      expect(after.text).toStartWith("Sentence number");
      // The overlap is the previous chunk's end, at most overlapTokens * 4 characters.
      expect(before.end - after.start).toBeLessThanOrEqual(48);
      expect(before.text.endsWith(text.slice(after.start, before.end))).toBe(true);
    }
    expectExactOffsets(text, chunks);
  });

  test("a huge paragraph is split by sentences, then words, then hard cuts", () => {
    const sentences = Array.from({ length: 200 }, (_, index) => sentence(index)).join(
      " ",
    );
    const words = Array.from({ length: 300 }, (_, index) => `word${index}`).join(" ");
    const blob = "x".repeat(450);
    const text = `${sentences}\n\n${words}\n\n${blob}`;
    const chunks = chunk(text, [], SMALL);
    for (const part of chunks) {
      expect(part.text.length).toBeLessThanOrEqual(100 + 20);
    }
    // Each chunk starts at a sentence, or in the overlap (at a word: a sentence is longer
    // than the 20 characters of overlap here).
    for (let index = 1; index < chunks.length; index++) {
      const [before, after] = [chunks[index - 1] as Chunk, chunks[index] as Chunk];
      if (after.start >= before.end && after.text.includes("Sentence")) {
        expect(after.text).toMatch(/^Sentence/);
      }
    }
    const wordChunks = chunks.filter((part) => /^word\d/.test(part.text));
    expect(wordChunks.length).toBeGreaterThan(10);
    // The last one carries its overlap into the first cut of the x's.
    for (const part of wordChunks)
      expect(part.text).toMatch(/^word\d+( word\d+)*(\n\nx+)?$/);
    // Hard cuts of 100, without overlap (no word start to begin one at).
    const xs = chunks.filter((part) => part.text.includes("x"));
    expect(xs.map((part) => part.text.replace(/^[^x]*/, "").length)).toEqual([
      100, 100, 100, 100, 50,
    ]);
    expectExactOffsets(text, chunks);
  });

  test("a long list is split between items", () => {
    const text = Array.from(
      { length: 30 },
      (_, index) => `- Item ${index} of the list`,
    ).join("\n");
    const chunks = chunk(text, [], SMALL);
    expect(chunks.length).toBeGreaterThan(3);
    for (const part of chunks) expect(part.text).toMatch(/^(- Item|Item|of|the|list)/);
    expectExactOffsets(text, chunks);
  });

  test("keeps a code block and a table whole, up to twice the target", () => {
    const code = "```ts\n" + "const value = 1;\n".repeat(9) + "```";
    const table = "| a | b |\n|---|---|\n" + "| 1 | 2 |\n".repeat(15);
    const text = `Intro text.\n\n${code}\n\n${table.trim()}\n\nOutro text.`;
    const chunks = chunk(text, [], SMALL);
    // Whole, in one chunk each (the code's chunk opens with the intro's overlap).
    expect(chunks.filter((part) => part.text.includes(code))).toHaveLength(1);
    expect(chunks.map((part) => part.text)).toContain(table.trim());
    // No overlap starts inside them.
    for (const part of chunks) expect(part.text).not.toMatch(/^(const|\| 1)/);
    expectExactOffsets(text, chunks);
  });

  test("a code block beyond twice the target is split between lines", () => {
    const code = "```\n" + "line of code\n".repeat(40) + "```";
    const chunks = chunk(code, [], SMALL);
    expect(chunks.length).toBeGreaterThan(1);
    for (const part of chunks) {
      expect(part.text.length).toBeLessThanOrEqual(200);
      expect(part.text).toMatch(/^(```|line of code)/);
    }
    expectExactOffsets(code, chunks);
  });

  test("an unclosed fence runs to the end", () => {
    const text = "Before.\n\n```\nunclosed\n\n# not a heading";
    expect(chunk(text, []).map((part) => part.text)).toEqual([text]);
  });

  test("never splits a surrogate pair", () => {
    const text = "😀".repeat(120);
    const chunks = chunk(text, [], SMALL);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map((part) => part.text).join("")).toBe(text);
    for (const part of chunks) expect(part.text).not.toMatch(/^[\uDC00-\uDFFF]/);
  });

  test("the defaults: about 800 tokens with 100 of overlap", () => {
    const text = Array.from({ length: 40 }, (_, index) =>
      Array.from({ length: 6 }, (_item, inner) => sentence(index * 6 + inner)).join(" "),
    ).join("\n\n");
    const chunks = chunk(text, []);
    expect(chunks.length).toBeGreaterThan(2);
    for (const part of chunks.slice(0, -1)) {
      expect(part.text.length).toBeGreaterThan(2400);
      expect(part.text.length).toBeLessThanOrEqual(3600);
    }
    for (let index = 1; index < chunks.length; index++) {
      const overlap = (chunks[index - 1] as Chunk).end - (chunks[index] as Chunk).start;
      expect(overlap).toBeGreaterThan(0);
      expect(overlap).toBeLessThanOrEqual(400);
    }
    expectExactOffsets(text, chunks);
  });
});

describe("chunk edge cases from review", () => {
  test("hard splits of long code lines and table rows stay trimmed and non-blank", () => {
    const code = `\`\`\`\na${" ".repeat(500)}b\n\`\`\``;
    const row = `| c${" ".repeat(500)}d |`;
    const table = `| h | i |\n|---|---|\n${row}`;
    const glued = "```\n" + "z".repeat(450) + "\n```";
    for (const text of [code, table, glued]) {
      const chunks = chunk(text, [], SMALL);
      expect(chunks.length).toBeGreaterThan(0);
      for (const part of chunks) expect(part.text.length).toBeLessThanOrEqual(200 + 20);
      expectExactOffsets(text, chunks);
    }
  });

  test("no prose overlap into a heading that comes with a size cut", () => {
    const text = "Intro sentence.\n\n## " + "Long heading ".repeat(7).trim();
    const chunks = chunk(text, [], SMALL);
    expect(chunks.map((part) => part.text)).toEqual([
      "Intro sentence.",
      "## " + "Long heading ".repeat(7).trim(),
    ]);
  });

  test("an inline code span at a line start opens no fence", () => {
    // Read as a fence, it would run to the end: one code chunk (it fits twice the target).
    const text = "```foo``` is a token.\n\n# Next\n\nMore text.";
    const chunks = chunk(text, [], { targetTokens: 20, overlapTokens: 0 });
    expect(chunks.map((part) => part.text)).toEqual([
      "```foo``` is a token.",
      "# Next\n\nMore text.",
    ]);
  });

  test("a fence closes only on the same fence, alone on its line", () => {
    // Inside a four-backtick fence: an opening fence with an info string, a fence with
    // text after it and a shorter fence close nothing; the fence of four does.
    const block = "````md\nExample:\n```ts\nconst a = 1;\n``` trailing\n```\n````  \t";
    const text = `${block}\n\n# After\n\nText.`;
    const chunks = chunk(text, [], { targetTokens: 20, overlapTokens: 0 });
    expect(chunks[0]?.text).toBe(block.trimEnd());
    expect(chunks.at(-1)?.text).toBe("# After\n\nText.");
    // A tilde fence is not closed by backticks, nor by a shorter fence.
    const tilde = "~~~~\n```\n~~~\n~~~~";
    expect(chunk(`${tilde}\n\n# H`, [], { targetTokens: 10 })[0]?.text).toBe(tilde);
  });
});

describe("chunk with pages", () => {
  test("each chunk gets the page where its own text starts, across breaks", () => {
    // Pages of three sentences, about 110 characters each; chunks of about 100.
    const markdown = [1, 2, 3, 4]
      .map((number) => marker(number) + pageText(number))
      .join("");
    const { text, pages } = pageMap(markdown);
    const chunks = chunk(text, pages, SMALL);
    expect(chunks.length).toBeGreaterThan(4);
    expect(chunks.some((part, index) => part.start < (chunks[index - 1]?.end ?? 0))).toBe(
      true,
    );
    for (const [index, part] of chunks.entries()) {
      // After the overlap, the text the chunk adds: what a citation of it points at.
      const before = chunks[index - 1];
      const own =
        before === undefined || part.start >= before.end
          ? part.text
          : text.slice(before.end, part.end).trimStart();
      expect(part.page).toBe(pageAt(pages, part.end - own.length));
      // Sentences 10-12 are on page 1, 20-22 on page 2, ...
      const first = /^Sentence number (\d+)/.exec(own)?.[1];
      if (first !== undefined)
        expect(Math.floor(Number(first) / 10)).toBe(part.page as number);
      // And the page its last sentence is on (exploration F5).
      const last = /Sentence number (\d+)\D*$/.exec(part.text)?.[1];
      if (last !== undefined) {
        expect(Math.floor(Number(last) / 10)).toBe(part.endPage as number);
      }
      expect(part.endPage!).toBeGreaterThanOrEqual(part.page!);
    }
    expect(new Set(chunks.map((part) => part.page))).toEqual(new Set([1, 2, 3, 4]));
    expectExactOffsets(text, chunks);
  });

  test("an overlap from the page before doesn't move a chunk there (M1 review)", () => {
    // Continuous prose, no headings: each chunk opens with the last sentences of the one
    // before, which are on the previous page.
    const { text, pages } = pageMap(
      [1, 2, 3].map((n) => marker(n) + longPage(n)).join(""),
    );
    const chunks = chunk(text, pages, { targetTokens: 300, overlapTokens: 50 });
    const second = chunks.find((part) => part.end > (pages[1]?.start ?? 0) + 200);
    expect(second).toBeDefined();
    expect(pageAt(pages, second!.start)).toBe(1);
    expect(second!.page).toBe(2);
  });

  test("null pages without markers", () => {
    const text = Array.from({ length: 20 }, (_, index) => sentence(index)).join(" ");
    const chunks = chunk(text, pageMap(text).pages, SMALL);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((part) => part.page === null)).toBe(true);
  });

  test("docler's output for a PDF with front matter", async () => {
    const { text, pages } = pageMap(
      await readFile(FIXTURES + "front-matter.docler.txt", "utf8"),
    );
    const chunks = chunk(text, pages, { targetTokens: 30, overlapTokens: 0 });
    expect(chunks.map((part) => [part.text.split("\n")[0], part.page])).toEqual([
      ["## Cover", 1],
      ["## Contents", 2],
      ["## Preface", 3],
      ["## Chapter One", 4],
      ["## Chapter One, continued", 5],
      ["## Chapter Two", 6],
    ]);
    expectExactOffsets(text, chunks);
  });
});

describe("chunk on any input", () => {
  const parts = [
    () => "# Heading",
    () => "## A subheading",
    () => sentence(1),
    () => `${sentence(2)} ${sentence(3)}`,
    () => "- item one\n- item two\n  - nested item",
    () => "```js\nconst a = 1;\n\nconst b = 2;\n```",
    () => "| a | b |\n|---|---|\n| 1 | 2 |",
    () => "word ".repeat(150).trim(),
    () => "y".repeat(250),
    () => "Ünïcödé 😀 ".repeat(20).trim(),
    () => ". . . . ...... !!! ??",
    () => "   ",
    () => "   an indented paragraph\n\t\twith a tab",
    () => "  ```\n  indented code\n  ```",
  ];

  test("offsets slice back exactly and cover all the text", () => {
    const next = random(42);
    for (let round = 0; round < 300; round++) {
      const blocks = Array.from({ length: 1 + next(25) }, () =>
        (parts[next(parts.length)] as () => string)(),
      );
      const separators = ["\n\n", "\n", "\n\n\n"];
      const text = blocks.reduce(
        (all, block) => all + (separators[next(separators.length)] as string) + block,
        "",
      );
      const targetTokens = 5 + next(60);
      const overlapTokens = next(20);
      const chunks = chunk(text, [], { targetTokens, overlapTokens });
      expectExactOffsets(text, chunks);
      const max = targetTokens * 4;
      for (const part of chunks) {
        // Code and tables up to twice the target, a heading on top, the overlap in front.
        expect(part.text.length).toBeLessThanOrEqual(3 * max + overlapTokens * 4);
      }
    }
  });

  test("a tiny target with emoji ends", () => {
    const chunks = chunk("😀😀😀", [], { targetTokens: 0.25, overlapTokens: 0 });
    expect(chunks.map((part) => part.text)).toEqual(["😀", "😀", "😀"]);
  });

  test("large and hostile input stays fast", () => {
    const book = Array.from(
      { length: 2000 },
      (_, index) =>
        `## Section ${index}\n\n${Array.from({ length: 8 }, (_item, inner) => sentence(inner)).join(" ")}\n\n- a\n- b`,
    ).join("\n\n");
    const hostile = `${".".repeat(200_000)}\n\n${" ".repeat(200_000)}x\n\n${"|".repeat(100_000)}`;
    const started = performance.now();
    const chunks = chunk(book + "\n\n" + hostile, []);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(chunks.length).toBeGreaterThan(100);
  });
});
