import { describe, expect, test } from "bun:test";

import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";

import { Markdown } from "@/components/markdown";

import {
  findPassage,
  firstSentence,
  pageDisplay,
  passageText,
  textNodes,
} from "./passage";

// The view's text as the browser has it: the source through the real renderer, its text
// nodes as the highlight walks them.
function rendered(source: string): string[] {
  const { document } = parseHTML(
    `<!doctype html><html><body>${renderToStaticMarkup(<Markdown>{source}</Markdown>)}</body></html>`,
  );
  return textNodes(document.body).map((node) => node.data);
}

// What a match covers in the view's text, and how it was found.
function highlighted(source: string, passage: string) {
  const segments = rendered(source);
  const match = findPassage(segments, passage);
  if (!match) return null;
  const { start, end } = match;
  let text = "";
  for (let index = start.segment; index <= end.segment; index++) {
    const segment = segments[index] ?? "";
    const from = index === start.segment ? start.offset : 0;
    const to = index === end.segment ? end.offset : segment.length;
    text += segment.slice(from, to);
  }
  return { kind: match.kind, text };
}

const SOURCE = `# Annual report

Some introduction that comes first.

## Key findings

Sales rose **12%** in the third quarter, driven by [new markets](https://example.com/markets).

- Europe grew fastest.
- Asia followed with *steady* gains.

| Region | Growth |
| --- | --- |
| Europe | 18% |
| Asia | 9% |

The outlook stays positive. Costs are expected to fall next year.`;

describe("passageText: what the renderer shows", () => {
  test("no heading marks, emphasis, list markers or link targets", () => {
    expect(
      passageText(
        "## Key findings\n\nSales rose **12%**, see [the markets](https://example.com).\n\n- One\n- *Two*",
      ),
    ).toBe("Key findings\nSales rose 12%, see the markets.\nOne\nTwo");
  });

  test("a table: cells apart, rows on their own lines", () => {
    expect(passageText("| Region | Growth |\n| --- | --- |\n| Europe | 18% |")).toBe(
      "Region Growth\nEurope 18%",
    );
  });

  test("raw HTML as its text; no footnote calls or refused URLs; a refused image's alt text", () => {
    expect(
      passageText(
        'Before <b>bold</b> after.[^1]\n\n![a chart](https://evil.example/x.png) ![](/api/files/a.png "own")\n\n[^1]: The note.',
      ),
    ).toBe("Before <b>bold</b> after.\na chart");
  });

  test("a passage after an HTML block is found in the view (security review OUTPUT-4)", () => {
    const source =
      "Intro.\n\n<div>\nPlates move over the mantle at a few centimetres a year.\n</div>\n\nEnd.";
    const passage =
      "<div>\nPlates move over the mantle at a few centimetres a year.\n</div>";
    expect(highlighted(source, passage)?.text).toContain("Plates move over the mantle");
  });

  test("whitespace collapsed inside a block", () => {
    expect(passageText("One\ntwo   three\n\n\nFour")).toBe("One two three\nFour");
  });
});

describe("findPassage in the rendered view", () => {
  test("a prefix match never ends inside a surrogate pair (M2 milestone review)", () => {
    // 𝑥 and 𝑦 share their high surrogate (U+D835): a prefix through it must stop before it.
    const shared = "The variable in the long formula of section three is ";
    const match = highlighted(`${shared}𝑥 here.`, `${shared}𝑦 there and more words.`);
    expect(match?.kind).toBe("prefix");
    expect(match?.text.isWellFormed()).toBe(true);
    expect(match?.text).toBe(shared.trimEnd());
  });

  test("a passage starting with a heading", () => {
    expect(
      highlighted(SOURCE, "## Key findings\n\nSales rose **12%** in the third quarter"),
    ).toEqual({
      kind: "exact",
      text: "Key findings\nSales rose 12% in the third quarter",
    });
  });

  test("a passage starting with bold, ending with a link and its full stop", () => {
    expect(
      highlighted(
        "Intro.\n\n**Sales rose** sharply, driven by [new markets](https://example.com).",
        "**Sales rose** sharply, driven by [new markets](https://example.com).",
      ),
    ).toEqual({ kind: "exact", text: "Sales rose sharply, driven by new markets." });
  });

  test("a passage starting with a list", () => {
    expect(
      highlighted(SOURCE, "- Europe grew fastest.\n- Asia followed with *steady* gains."),
    ).toEqual({
      kind: "exact",
      // Between the items, the newline React keeps between the <li>s.
      text: "Europe grew fastest.\nAsia followed with steady gains.",
    });
  });

  test("a passage starting with a link", () => {
    expect(
      highlighted(
        "See [the report](https://example.com/r) for the numbers. More text.",
        "[the report](https://example.com/r) for the numbers.",
      ),
    ).toEqual({ kind: "exact", text: "the report for the numbers." });
  });

  test("a passage starting with a table", () => {
    expect(
      highlighted(
        SOURCE,
        "| Region | Growth |\n| --- | --- |\n| Europe | 18% |\n| Asia | 9% |\n\nThe outlook stays positive.",
      ),
    ).toEqual({
      kind: "exact",
      text: "RegionGrowthEurope18%Asia9%\nThe outlook stays positive.",
    });
  });

  test("rows of a large table cut into a chunk without its header", () => {
    expect(highlighted(SOURCE, "| Europe | 18% |\n| Asia | 9% |")).toEqual({
      kind: "exact",
      text: "Europe18%Asia9",
    });
  });

  test("a passage that has changed since: its longest prefix found", () => {
    expect(
      highlighted(
        SOURCE,
        "The outlook stays positive. Costs are expected to rise sharply next year.",
      ),
    ).toEqual({
      kind: "prefix",
      text: "The outlook stays positive. Costs are expected to",
    });
  });

  test("a short first sentence still found when the rest changed", () => {
    expect(
      highlighted(SOURCE, "Europe grew fastest. Nothing of this is in the text anymore."),
    ).toEqual({ kind: "sentence", text: "Europe grew fastest." });
  });

  test("a passage no longer in the text", () => {
    expect(
      highlighted(SOURCE, "Revenue doubled after the merger with a competitor."),
    ).toBeNull();
    expect(highlighted(SOURCE, "")).toBeNull();
  });

  test("a heading alone that also shows elsewhere is too short to guess from", () => {
    expect(highlighted(SOURCE, "## Outlook\n\nEverything changed.")).toBeNull();
  });

  test("footnotes: the call's number and the notes at the end are skipped", () => {
    const source =
      "A claim with a note.[^n] And more after it.\n\n[^n]: The note itself.";
    expect(highlighted(source, "A claim with a note.[^n] And more after it.")).toEqual({
      kind: "exact",
      text: "A claim with a note. And more after it.",
    });
  });

  test("the first occurrence wins", () => {
    const match = findPassage(
      ["Same sentence here.", "Same sentence here."],
      "Same sentence here.",
    );
    expect(match?.start).toEqual({ segment: 0, offset: 0 });
  });

  test("letters outside the basic plane map back to their text node", () => {
    const match = findPassage(
      ["Intro. ", "Math 𝑥 and ümlauts äre fine here."],
      "Math 𝑥 and ümlauts äre fine here.",
    );
    expect(match).toEqual({
      kind: "exact",
      start: { segment: 1, offset: 0 },
      end: { segment: 1, offset: "Math 𝑥 and ümlauts äre fine here.".length },
    });
  });
});

test("firstSentence: up to the first full stop, else the first line", () => {
  expect(firstSentence("Sales rose. Costs fell.")).toBe("Sales rose.");
  expect(firstSentence("Key findings\nSales rose.")).toBe("Key findings");
  expect(firstSentence("Version 1.5 shipped. Then more.")).toBe("Version 1.5 shipped.");
});

test("pageDisplay: the printed label with the PDF page, else the PDF page", () => {
  expect(pageDisplay(23, "17")).toBe("p. 17 (PDF p. 23)");
  expect(pageDisplay(23, "xvii")).toBe("p. xvii (PDF p. 23)");
  expect(pageDisplay(23, null)).toBe("PDF p. 23");
  expect(pageDisplay(23, "23")).toBe("PDF p. 23");
  expect(pageDisplay(null, null)).toBeNull();
  expect(pageDisplay(undefined, undefined)).toBeNull();
});

test("pageDisplay: a passage across a page break names both pages (exploration F5)", () => {
  expect(pageDisplay(29, "21", { endPage: 30, endPageLabel: "22" })).toBe(
    "pp. 21–22 (PDF pp. 29–30)",
  );
  expect(pageDisplay(29, null, { endPage: 30, endPageLabel: null })).toBe(
    "PDF pp. 29–30",
  );
  expect(pageDisplay(29, "29", { endPage: 30, endPageLabel: "30" })).toBe(
    "PDF pp. 29–30",
  );
  // A label for one end only: the PDF pages, which are certain.
  expect(pageDisplay(8, "vii", { endPage: 9, endPageLabel: null })).toBe("PDF pp. 8–9");
  // The same page, or none given: as before.
  expect(pageDisplay(29, "21", { endPage: 29, endPageLabel: "21" })).toBe(
    "p. 21 (PDF p. 29)",
  );
  expect(pageDisplay(29, "21", {})).toBe("p. 21 (PDF p. 29)");
});

test("pageDisplay: a recording's time where a page would be", () => {
  expect(pageDisplay(null, null, { seconds: 754 })).toBe("12:34");
  expect(pageDisplay(null, null, { seconds: 0 })).toBe("0:00");
  expect(pageDisplay(null, null, { seconds: 3725 })).toBe("1:02:05");
  expect(pageDisplay(null, null, { seconds: null })).toBeNull();
});
