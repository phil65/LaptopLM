import { describe, expect, test } from "bun:test";

import { answerCopyText, plainText } from "./copy-text";
import type { ChipCitation } from "./messages";

function citation(n: number, overrides: Partial<ChipCitation> = {}): ChipCitation {
  return {
    n,
    sourceId: `00000000-0000-4000-8000-00000000000${n}`,
    sourceTitle: `Source ${n}`,
    page: null,
    pageLabel: null,
    passage: "…",
    ...overrides,
  };
}

describe("plainText", () => {
  test("the syntax goes, the citation markers stay", () => {
    expect(
      plainText("## Findings\n\nThe **ridge** is *young* [1][2], `basalt` [3, 4]."),
    ).toBe("Findings\n\nThe ridge is young [1][2], basalt [3, 4].");
  });

  test("lists keep their markers and nesting, quotes theirs", () => {
    expect(
      plainText("- one [1]\n- two\n  - deeper\n\n1. first\n2. second\n\n> quoted\n> on"),
    ).toBe("- one [1]\n- two\n  - deeper\n\n1. first\n2. second\n\n> quoted\n> on");
  });

  test("links as text and URL, code as is, a table's cells apart", () => {
    expect(
      plainText(
        "See [the report](https://example.org/r) or <https://example.org>.\n\n```\nx = 1\n```\n\n| a | b |\n| - | - |\n| 1 | 2 |",
      ),
    ).toBe(
      "See the report (https://example.org/r) or https://example.org.\n\nx = 1\n\na\tb\n1\t2",
    );
  });

  test("an empty table cell keeps its column", () => {
    expect(plainText("| a | b | c |\n| - | - | - |\n| 1 |   | 3 |")).toBe(
      "a\tb\tc\n1\t\t3",
    );
  });

  test("raw HTML is copied as the text it shows", () => {
    expect(plainText("a <b>bold</b> claim")).toBe("a <b>bold</b> claim");
  });
});

describe("answerCopyText", () => {
  test("the cited sources follow, with where in them", () => {
    const citations = new Map([
      [2, citation(2, { page: 4, pageLabel: "4" })],
      [1, citation(1, { seconds: 75 })],
      // Not in the text (a marker the answer lost): not listed.
      [3, citation(3)],
    ]);
    expect(answerCopyText("Rises **fast** [1][2], then [2].", citations)).toBe(
      "Rises fast [1][2], then [2].\n\nSources:\n[1] Source 1, 1:15\n[2] Source 2, PDF p. 4",
    );
  });

  test("groups count: [1, 3]", () => {
    const citations = new Map([
      [1, citation(1)],
      [3, citation(3)],
    ]);
    expect(answerCopyText("Both [1, 3].", citations)).toBe(
      "Both [1, 3].\n\nSources:\n[1] Source 1\n[3] Source 3",
    );
  });

  test("without citations: the text alone", () => {
    expect(answerCopyText("The sources don't cover this.", new Map())).toBe(
      "The sources don't cover this.",
    );
  });
});
