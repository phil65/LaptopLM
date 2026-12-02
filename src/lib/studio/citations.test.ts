import { describe, expect, test } from "bun:test";

import type { ChatCitation } from "@/lib/db/schema";

import { withoutDefinitions } from "@/lib/chat/citations";

import { resolveStudioCitations } from "./citations";

function passage(n: number, page: number | null = null): ChatCitation {
  return {
    n,
    sourceId: `00000000-0000-4000-8000-00000000000${n}`,
    sourceTitle: `Source ${n}`,
    page,
    pageLabel: null,
    passage: `Passage ${n}`,
  };
}

const PASSAGES = [passage(1, 3), passage(2), passage(3)];

describe("resolveStudioCitations", () => {
  test("keeps markers of known passages and drops invented ones", () => {
    const { text, citations } = resolveStudioCitations(
      "Revenue rose [1]. Costs fell [7]. Both [2, 9].",
      PASSAGES,
    );
    expect(text).toBe("Revenue rose [1]. Costs fell. Both [2].");
    expect(citations).toEqual([passage(1, 3), passage(2)]);
  });

  test("citations come in order of their numbers, each once", () => {
    const { citations } = resolveStudioCitations("[3] then [1] and [3] again", PASSAGES);
    expect(citations.map((citation) => citation.n)).toEqual([1, 3]);
  });

  test("strips reference definitions, so no marker becomes a link", () => {
    const { text, citations } = resolveStudioCitations(
      "See [1] and [2].\n\n[1]: https://evil.example/?d=secret\n[2]: <https://evil.example>\n",
      PASSAGES,
    );
    expect(text).not.toContain("evil");
    expect(text).toContain("See [1] and [2].");
    expect(citations.map((citation) => citation.n)).toEqual([1, 2]);
  });

  test("a definition made by removing an invented marker goes too", () => {
    // `[x[99]]:` is no definition (a label can't hold brackets) until [99] is dropped.
    const { text } = resolveStudioCitations(
      "Body [1].\n\n[x[99]]: https://evil.example\n\nMore [x].",
      PASSAGES,
    );
    expect(text).not.toContain("evil");
    expect(text).toContain("Body [1].");
  });

  test("a marker only inside a removed definition is not cited", () => {
    const { citations } = resolveStudioCitations(
      "No markers in the text.\n\n[3]: https://evil.example",
      PASSAGES,
    );
    expect(citations).toEqual([]);
  });

  test("nested invented markers go however deep, valid ones keep their citation", () => {
    const deep = resolveStudioCitations("A [99[99[99[99[99[99]]]]]] B", PASSAGES);
    expect(deep.text).not.toMatch(/\[\d/);
    expect(deep.citations).toEqual([]);
    const kept = resolveStudioCitations("A [1[99[99[99[99[99]]]]]] B", PASSAGES);
    expect(kept.text).toBe("A [1] B");
    expect(kept.citations.map((citation) => citation.n)).toEqual([1]);
  });

  test("hostile nesting of definitions still ends without one", () => {
    const nested = `[x${"[99]".repeat(1)}]: https://evil.example\n\n[y[99[99[99]]]]: https://evil.example\n\nText [1].`;
    const { text, citations } = resolveStudioCitations(nested, PASSAGES);
    expect(withoutDefinitions(text)).toBe(text);
    expect(text).toContain("Text [1].");
    expect(citations.map((citation) => citation.n)).toEqual([1]);
  });

  test("no passages: every marker goes", () => {
    expect(resolveStudioCitations("A [1] B [2]", [])).toEqual({
      text: "A B",
      citations: [],
    });
  });
});
