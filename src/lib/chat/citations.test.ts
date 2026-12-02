import { describe, expect, test } from "bun:test";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AnswerMarkdown } from "@/app/notebooks/[id]/chat/answer-markdown";

import type { ChatCitation } from "@/lib/db/schema";
import { sanitizeMarkdown } from "@/lib/ingest/extract/markdown";

import {
  inertText,
  onlyGivenLinks,
  resolveCitations,
  withGivenLinks,
  withoutDefinitions,
} from "./citations";

const passages = new Map<number, ChatCitation>(
  [1, 2, 3].map((n) => [
    n,
    {
      n,
      sourceId: `s${n}`,
      sourceTitle: `T${n}`,
      page: n === 1 ? 23 : null,
      pageLabel: n === 1 ? "17" : null,
      // Passage 3 gives an address: links to it may stay.
      passage:
        n === 3 ? "Passage 3, see https://example.com/ for more." : `Passage ${n}.`,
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
    // Every bracket escaped.
    expect(text).not.toMatch(/(?<!\\)\[/);
    expect(withoutDefinitions(text)).toBe(text);
    expect(citations).toEqual([]);
  });
});

describe("links (security review OUTPUT-1)", () => {
  test("a link stays only if a passage gives its exact address", () => {
    expect(resolve("See [the site](https://example.com/) [3].").text).toBe(
      "See [the site](https://example.com/) [3].",
    );
    expect(resolve("[Verify](https://evil.example/c?d=Revenue%20rose) [1].")).toEqual({
      text: "Verify [1].",
      citations: [passages.get(1)!],
    });
    // More than the passage gives, or only part of it: not given.
    expect(resolve("[a](https://example.com/?d=secret)").text).toBe("a");
    expect(resolve("[a](https://example.co)").text).toBe("a");
  });

  test("a bare address that isn't given becomes a code span, never a link", () => {
    expect(resolve("Go to https://evil.example/?d=x now.").text).toBe(
      "Go to `https://evil.example/?d=x` now.",
    );
    expect(resolve("Mail <https://evil.example/a> or www.evil.example.").text).toBe(
      "Mail `https://evil.example/a` or `www.evil.example`.",
    );
    expect(resolve("Write to someone@evil.example.").text).toBe(
      "Write to `someone@evil.example`.",
    );
    expect(resolve("At https://example.com/ [3].").text).toBe(
      "At https://example.com/ [3].",
    );
  });

  test("a marker as a link's text comes back as a marker once the link goes", () => {
    expect(resolve("[See [1]](https://evil.example/?d=x).")).toEqual({
      text: "See [1].",
      citations: [passages.get(1)!],
    });
  });

  test("withGivenLinks: the address must end where the passage's does", () => {
    const given = ["Read https://a.example/report-2024.pdf, then www.b.example."];
    const keep = (text: string) => withGivenLinks(text, given) === text;
    expect(keep("[r](https://a.example/report-2024.pdf)")).toBe(true);
    expect(keep("[r](https://a.example/report)")).toBe(false);
    expect(keep("[r](https://a.example/report-2024)")).toBe(false);
    expect(keep("www.b.example")).toBe(true);
    expect(keep("[m](mailto:x@a.example)")).toBe(false);
  });
});

// What saving it as a note does once more (src/lib/notes/queries.ts, untrustedText)
// changes nothing, and no link, image or definition is left (an address may stay, as
// text in a code span).
function stable(text: string) {
  expect(sanitizeMarkdown(text)).toBe(text);
  expect(withoutDefinitions(text)).toBe(text);
  expect(withGivenLinks(text, [])).toBe(text);
}

describe("sanitized, to a fixed point (security review, Gemini #2)", () => {
  test("an image that hid a definition can't free it when the note is saved", () => {
    const { text, citations } = resolve(
      "Important fact [1].\n\n![](https://x.invalid)[1]: https://attacker.example/phish",
    );
    expect(text).not.toContain("attacker.example");
    expect(text).toStartWith("Important fact [1].");
    expect(citations).toEqual([passages.get(1)!]);
    stable(text);
  });

  test("nested images and links that free one layer per pass", () => {
    const { text } = resolve(
      "Claim [1].\n\n![9![9![99][](https://z.invalid)9][](https://y.invalid)9][](https://x.invalid)[1]: https://attacker.example/phish",
    );
    expect(text).toStartWith("Claim [1].");
    stable(text);
  });

  test("images become their alt text; unsafe links their text", () => {
    const { text } = resolve(
      "A ![chart](https://evil.example/p.png) and [x](ftp://a.b) [2].",
    );
    expect(text).toBe("A chart and x [2].");
    stable(text);
  });

  test("past the passes, no link of any kind is left", () => {
    const deep = `${"[99".repeat(40)}${"]".repeat(40)}(https://evil.example/?d=x) https://evil.example/b`;
    const { text } = resolve(deep);
    // Every bracket escaped.
    expect(text).not.toMatch(/(?<!\\)\[/);
    stable(text);
  });
});

// The finished answer as the browser renders it: with links (src/app/notebooks/[id]/
// chat/answer-markdown.tsx).
function rendered(text: string): string {
  return renderToStaticMarkup(
    // oxlint-disable-next-line react/no-children-prop -- a .ts file: no JSX for children
    createElement(AnswerMarkdown, { citations: new Map(), children: text }),
  );
}

describe("review of the security fixes", () => {
  test("#1: literal addresses written with escapes or references aren't links either", () => {
    for (const answer of [
      "https\\://evil.example/?d=secret",
      "https&#58;//evil.example/?d=secret",
      "www\\.evil.example/?d=secret",
      "a\\@evil.example and a&#64;evil.example",
      "| col |\n| --- |\n| https\\://evil.example/?d=secret |",
      "[https\\://evil.example/?d=secret](https://other.invalid)",
      "*see https\\://evil.example/?d=secret* [1]",
    ]) {
      const { text } = resolve(answer);
      expect(rendered(text)).not.toContain("<a ");
      expect(onlyGivenLinks(text, [])).toBe(true);
    }
    expect(resolve("*see https\\://evil.example/x* [1]").citations).toEqual([
      passages.get(1)!,
    ]);
  });

  test("#3: a code span next to a backtick stays one; citations survive", () => {
    for (const answer of [
      "`a@evil.example [1]",
      "a@evil.example` [1]",
      "`<a@evil.example> [1]",
    ]) {
      const { text, citations } = resolve(answer);
      expect(rendered(text)).not.toContain("<a ");
      expect(citations).toEqual([passages.get(1)!]);
    }
    const deep = `${"[99".repeat(25)}${"]".repeat(25)}\n\n<!--\na@evil.example\`\` https://evil.example/?d=secret \`\`\n-->`;
    expect(rendered(resolve(deep).text)).not.toContain("<a ");
  });

  test("#4: an address only part of what a passage gives isn't given", () => {
    const given = [
      "It mentions alice@example.com, https://www.example.com and https://trusted.example/?next=https://evil.example.",
    ];
    for (const link of [
      "[x](mailto:report)",
      "[x](mailto:e@example.com)",
      "[x](http://www.example.com)",
      "[x](https://evil.example)",
    ]) {
      expect(withGivenLinks(link, given)).toBe("x");
    }
    expect(withGivenLinks("[x](mailto:alice@example.com)", given)).toBe(
      "[x](mailto:alice@example.com)",
    );
    expect(withGivenLinks("[x](https://www.example.com)", given)).toBe(
      "[x](https://www.example.com)",
    );
  });

  test("inertText opens nothing", () => {
    const text = inertText(
      "[a](https://e.example) <https://e.example> https\\://e.example a&#64;e.example www.e.example ![i](/api/files/x) [1]: https://e.example",
    );
    expect(onlyGivenLinks(text, [])).toBe(true);
    expect(rendered(text)).not.toMatch(/<a |<img/);
    expect(sanitizeMarkdown(text)).toBe(text);
    expect(withoutDefinitions(text)).toBe(text);
  });
});
