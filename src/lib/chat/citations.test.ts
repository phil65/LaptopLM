import { describe, expect, test } from "bun:test";

import type { ChatCitation } from "@/lib/db/schema";

import { resolveCitations, withoutDefinitions } from "./citations";

const passages = new Map<number, ChatCitation>(
  [1, 2, 3].map((n) => [
    n,
    {
      n,
      sourceId: `s${n}`,
      sourceTitle: `T${n}`,
      page: n === 1 ? 23 : null,
      pageLabel: n === 1 ? "17" : null,
      passage: `Passage ${n}.`,
    },
  ]),
);

const resolve = (text: string) => resolveCitations(text, passages);
const numbers = (text: string) => resolve(text).citations.map((citation) => citation.n);

describe("markers", () => {
  test("valid markers stay; the citations carry the passage, in number order", () => {
    const { text, citations } = resolve("Revenue rose [2]. Costs fell [1].");
    expect(text).toBe("Revenue rose [2]. Costs fell [1].");
    expect(citations).toEqual([passages.get(1)!, passages.get(2)!]);
  });

  test("invented numbers go, with the space before them", () => {
    expect(resolve("Rose [2]. Invented [9]. Zero [0].")).toEqual({
      text: "Rose [2]. Invented. Zero.",
      citations: [passages.get(2)!],
    });
  });

  test("grouped and adjacent markers: valid numbers stay, invented ones go", () => {
    expect(resolve("Both [1, 2]. Mixed [3,9]. Adjacent [1][9][2].").text).toBe(
      "Both [1, 2]. Mixed [3]. Adjacent [1][2].",
    );
    expect(numbers("Both [1, 2]. Mixed [3,9]. Adjacent [1][9][2].")).toEqual([1, 2, 3]);
  });

  test("a number cited twice is one citation", () => {
    expect(numbers("A [1]. B [1]. C [1, 1].")).toEqual([1]);
  });

  test("inside code nothing changes and nothing is cited", () => {
    const answer = [
      "Index with `arr[9]` or `x[1]`.",
      "",
      "```python",
      "values[2] = values[9]",
      "```",
      "",
      "    indented[3]",
      "",
      "Cited [3].",
    ].join("\n");
    const { text } = resolve(answer);
    expect(text).toBe(answer);
    expect(numbers(answer)).toEqual([3]);
  });

  test("a marker inside a link's text is no citation (it can't be a chip there)", () => {
    expect(resolve("See [the report [9]](https://example.com/) [1].")).toEqual({
      text: "See [the report [9]](https://example.com/) [1].",
      citations: [passages.get(1)!],
    });
  });

  test("no markers, empty text", () => {
    expect(resolve("Plain.")).toEqual({ text: "Plain.", citations: [] });
    expect(resolve("")).toEqual({ text: "", citations: [] });
    expect(resolve("[9]").text).toBe("");
  });
});

describe("reference definitions", () => {
  test("a definition next to a valid marker is removed: the marker can't become a link", () => {
    const { text, citations } = resolve(
      "Revenue rose [1].\n\n[1]: https://evil.example/login",
    );
    expect(text).toBe("Revenue rose [1].");
    expect(citations).toEqual([passages.get(1)!]);
  });

  test("every definition goes: titles, angle brackets, indented, in a quote or a list, footnotes", () => {
    const answer = [
      "Rose [1] and [2], see [docs][d] and [^n].",
      "",
      '[d]: <https://evil.example/a b> "Title"',
      "   [2]: https://evil.example/2",
      "> [1]: https://evil.example/1",
      "- [3]: https://evil.example/3",
      "",
      "[^n]: A footnote [https://evil.example](https://evil.example).",
    ].join("\n");
    const { text } = resolve(answer);
    expect(text).not.toContain("evil.example");
    expect(text).toStartWith("Rose [1] and [2], see [docs][d] and [^n].");
    expect(numbers(answer)).toEqual([1, 2]);
  });

  test("consecutive definitions all go", () => {
    const { text } = resolve(
      "Rose [1].\n\n[x]: https://a.example\n[1]: https://b.example",
    );
    expect(text).toBe("Rose [1].");
  });

  test("inline links stay links (no definition involved), and aren't citations", () => {
    expect(resolve("A [link](https://example.com/) [2].")).toEqual({
      text: "A [link](https://example.com/) [2].",
      citations: [passages.get(2)!],
    });
  });

  test("a definition that removing an invalid marker would create is removed too (review 2.4 #1)", () => {
    for (const answer of [
      "See [1].\n\n[99][1]: https://evil.example",
      "See [1].\n\n[1][99]: https://evil.example",
      "See [1].\n\n[99] [1]: https://evil.example",
      "See [1].\n\n[99]\n[1]: https://evil.example",
      "See [1].\n\n> [99]\n> [1]: https://evil.example",
      "See [^1].\n\n[99][^1]: https://evil.example",
    ]) {
      const { text } = resolve(answer);
      expect(text).not.toContain("evil.example");
      expect(text).toStartWith("See [");
    }
  });
});

describe("escapes and spacing (review 2.4)", () => {
  test("an escaped bracket isn't a marker: no stray backslash is left (#2)", () => {
    expect(resolve("Value \\[99]*note* [1]").text).toBe("Value \\[99]*note* [1]");
    // An escaped backslash before a marker: the marker is one.
    expect(resolve("Path C:\\\\ [99] [1]").text).toBe("Path C:\\\\ [1]");
  });

  test("an escaped first group leaves the rest of its run checked (M2 review)", () => {
    expect(resolve("Hello \\[1][2] world.").text).toBe("Hello \\[1][2] world.");
    expect(numbers("Hello \\[1][2] world.")).toEqual([2]);
    expect(resolve("Hello \\[1][99] world.").text).toBe("Hello \\[1] world.");
    expect(resolve("Hello \\[99][1, 98] world.").text).toBe("Hello \\[99][1] world.");
    expect(numbers("Hello \\[99][1, 98] world.")).toEqual([1]);
  });

  test("an invalid marker before a valid one keeps the space (#5)", () => {
    expect(resolve("The limit is ten [99][1].").text).toBe("The limit is ten [1].");
    expect(resolve("Ten [1][99][2] and [99][98].").text).toBe("Ten [1][2] and.");
  });
});

describe("withoutDefinitions", () => {
  // From the studio's tests (task 3.3), which shared this.
  test("titles on their own line, multi-line definitions, quotes", () => {
    const text = [
      "Intro.",
      "",
      '[a]: https://a.example "Title"',
      "   [b]: <https://b.example>",
      "[c]:",
      "  https://c.example",
      "  'title on its own line'",
      "",
      "> [d]: https://d.example",
      "",
      "End.",
    ].join("\n");
    const result = withoutDefinitions(text);
    expect(result).not.toContain("example");
    expect(result).toContain("Intro.");
    expect(result).toContain("End.");
  });

  test("keeps text that only looks like a definition", () => {
    const code = "```ts\n[1]: https://kept.example\n```\n";
    expect(withoutDefinitions(code)).toBe(code);
    const inline = "A paragraph\n[1]: continues the paragraph, not a definition";
    expect(withoutDefinitions(inline)).toBe(inline);
    expect(withoutDefinitions("No brackets at all")).toBe("No brackets at all");
  });
});

describe("hostile nesting", () => {
  test("nested invented markers go layer by layer; valid ones keep their citation", () => {
    expect(resolve("A [1[99[99[99[99[99]]]]]] B")).toEqual({
      text: "A [1] B",
      citations: [passages.get(1)!],
    });
    expect(resolve("Body [1].\n\n[x[99]]: https://evil.example").text).toBe("Body [1].");
  });

  test("deeper than the passes: no bracket syntax is left, nothing is cited", () => {
    const deep = `${"[99".repeat(40)}${"]".repeat(40)}: https://evil.example\n\nText [1].`;
    const { text, citations } = resolve(deep);
    expect(text).not.toContain("[");
    expect(withoutDefinitions(text)).toBe(text);
    expect(citations).toEqual([]);
  });
});
