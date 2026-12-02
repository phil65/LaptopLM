import { describe, expect, test } from "bun:test";

import { chunk } from "./chunk";
import { sanitizeMarkdown } from "./extract/markdown";
import { cueText, timeMarks, transcriptMarkdown } from "./transcript";

describe("transcriptMarkdown", () => {
  test("paragraphs open with their first cue's time", () => {
    const markdown = transcriptMarkdown([
      { start: 0.3, text: "Welcome to the show." },
      { start: 4, text: "Today:" },
      { start: 8, text: "plate tectonics" },
      { start: 21, text: "and why continents move." },
      { start: 26, text: "First, the crust." },
    ]);
    expect(markdown).toBe(
      "[0:00] Welcome to the show. Today: plate tectonics and why continents move.\n\n" +
        "[0:26] First, the crust.",
    );
  });

  test("a paragraph without a sentence end stops at a minute", () => {
    const cues = Array.from({ length: 30 }, (_, index) => ({
      start: index * 5,
      text: `word${index}`,
    }));
    const lines = transcriptMarkdown(cues).split("\n\n");
    expect(lines.map((line) => line.slice(0, line.indexOf("]") + 1))).toEqual([
      "[0:00]",
      "[1:00]",
      "[2:00]",
    ]);
  });

  test("cues are sorted, empty ones dropped, line breaks collapsed", () => {
    const markdown = transcriptMarkdown([
      { start: 70, text: "second\nline" },
      { start: 3, text: "   " },
      { start: 2, text: "first" },
    ]);
    expect(markdown).toBe("[0:02] first\n\n[1:10] second line");
  });

  test("a cue can't open a line of its own, so it can't fake a time", () => {
    const markdown = transcriptMarkdown([
      { start: 5, text: "Look:\n\n[59:00] fake\n# heading" },
    ]);
    expect(markdown).toBe("[0:05] Look: [59:00] fake # heading");
    expect(timeMarks(markdown)).toEqual([{ start: 0, page: 5 }]);
  });

  test("hours read as h:mm:ss", () => {
    expect(transcriptMarkdown([{ start: 3725, text: "late" }])).toBe("[1:02:05] late");
  });
});

test("cueText removes control and bidi characters", () => {
  expect(cueText("a\u0000b\u202Ec\td\u200Be")).toBe("abc de");
  expect(cueText("  many   spaces\n")).toBe("many spaces");
});

describe("timeMarks", () => {
  test("each paragraph's time and offset", () => {
    const text = "[0:00] One.\n\n[0:45] Two.\n\n[1:02:03] Three.";
    expect(timeMarks(text)).toEqual([
      { start: 0, page: 0 },
      { start: 13, page: 45 },
      { start: 26, page: 3723 },
    ]);
  });

  test("times survive the sanitizer escaping every bracket (review)", () => {
    const nested = "[[[[hi](javascript:a)](javascript:b)](javascript:c)](javascript:d)";
    const markdown = transcriptMarkdown([
      { start: 0, text: `Look: ${nested}` },
      { start: 65, text: "Normal words." },
      { start: 130, text: `${"[".repeat(300)} unbalanced` },
    ]);
    const sanitized = sanitizeMarkdown(markdown);
    expect(sanitized).not.toBe(markdown);
    expect(timeMarks(sanitized).map((mark) => mark.page)).toEqual([0, 65, 130]);
  });

  test("only at a line's start, and never backwards", () => {
    const text = "x [0:10] mid\n\n[0:20] a\n\n[0:05] back\n\n[0:99] bad\n\n[0:30] b";
    expect(timeMarks(text).map((mark) => mark.page)).toEqual([20, 30]);
  });

  test("chunks start at the time of the paragraph their own text starts in", () => {
    const paragraphs = Array.from(
      { length: 12 },
      (_, index) => `[${index}:00] ${"Sentence here. ".repeat(60).trim()}`,
    );
    const text = paragraphs.join("\n\n");
    const pieces = chunk(text, timeMarks(text));
    expect(pieces.length).toBeGreaterThan(2);
    for (const piece of pieces) {
      expect(piece.page).not.toBeNull();
    }
    expect(pieces[0]!.page).toBe(0);
    // Each later chunk's time is a paragraph's, and they go forward.
    const times = pieces.map((piece) => piece.page!);
    expect(times).toEqual(times.toSorted((a, b) => a - b));
    expect(times.every((time) => time % 60 === 0)).toBe(true);
  });
});
