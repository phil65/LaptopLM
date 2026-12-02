import { describe, expect, test } from "bun:test";

import { Marp } from "@marp-team/marp-core";
import { parseHTML } from "linkedom";

import type { Deck, DeckSlide } from "./deck";
import {
  deckToMarp,
  inlineText,
  MARP_OPTIONS,
  MarpCheckError,
  noteComment,
  verifyMarp,
} from "./marp";

// The escaping is the boundary between the model's texts and Marp: each test renders with
// Marp Core itself, as marp-cli does, and looks at what came out.

const HOSTILE = [
  "<script>alert(1)</script>",
  '<img src="https://evil.example/x.png" onerror="alert(1)">',
  "![x](https://evil.example/x.png)",
  "![bg](https://evil.example/bg.png)",
  "[a link](javascript:alert(1))",
  "<https://evil.example/>",
  "https://evil.example/autolink",
  "www.evil.example",
  "---",
  "***",
  "___",
  "# A heading",
  "## Another",
  "1. numbered",
  "- a bullet",
  "+ plus",
  "> a quote",
  "```js\ncode\n```",
  "    indented code",
  "$x^2$ and $$y$$",
  "\\(x\\) \\[y\\]",
  ":smile: :+1:",
  "😄 emoji",
  "**bold** _em_ ~~strike~~ ==mark==",
  "a \\ backslash \\\\ two",
  "&amp; &lt;b&gt; &#60;i&#62;",
  "line\nbreak\r\nand\u2028separators\u2029too",
  "tab\there",
  "nul\u0000and\u0007bell",
  "zero\u200bwidth\u200djoin\u2060word",
  "<!-- _class: invert -->",
  "<!-- backgroundImage: url(https://evil.example/x.png) -->",
  "a --> b <!-- c",
  "Setext\n===",
  "Setext\n---",
  "| a | b |\n|---|---|\n| c | d |",
  "[^1]: footnote",
  "[ref]: https://evil.example/ref",
  "lone \ud800 surrogate",
];

// Notes that are YAML directives, or close the comment, as plain text.
const HOSTILE_NOTES = [
  "class: invert",
  "_class: invert",
  "backgroundImage: url(https://evil.example/x.png)",
  "style: section { display: none }",
  "theme: gaia",
  "paginate: false",
  "headingDivider: 2",
  "size: 4:3",
  "math: katex",
  "footer: ![x](https://evil.example/x.png)",
  "Key points:",
  "key:\tvalue",
  "a\nclass: invert",
  "class: invert\nmore text",
  "- class: invert",
  "- a\n- b",
  "[a, b]",
  "{class: invert}",
  '"class": invert',
  "'class': invert",
  "? class\n: invert",
  "&anchor class: invert",
  "!!map {class: invert}",
  "%YAML 1.2\n---\nclass: invert",
  "--- class: invert",
  "... class: invert",
  "a #comment: x",
  "it ends -->",
  "it ends --->",
  "it ends --",
  "-->",
  "<!-- nested -->",
  "--",
  "-",
  ":",
  "  class:   invert  ",
  ...HOSTILE,
];

function slide(overrides: Partial<DeckSlide> = {}): DeckSlide {
  return {
    kind: "content",
    heading: "Heading",
    subtitle: "",
    bullets: ["A bullet"],
    notes: "",
    citations: [],
    ...overrides,
  };
}

function deck(slides: DeckSlide[], title = "A deck"): Deck {
  return {
    title,
    language: "en",
    slides: [slide({ kind: "title", heading: title, bullets: [] }), ...slides],
    citations: [],
  };
}

type Rendered = { sections: Element[]; comments: string[][]; html: string };

const marp = new Marp({ ...MARP_OPTIONS, script: false });

function render(markdown: string): Rendered {
  const { html, comments } = marp.render(markdown);
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  return { sections: [...document.querySelectorAll("section")], comments, html };
}

// The text as a slide shows it: one line, without control and format characters.
function shown(text: string): string {
  return text
    .toWellFormed()
    .replaceAll(/[\p{Cc}\u2028\u2029]/gu, " ")
    .replaceAll(/\p{Cf}/gu, "")
    .replaceAll(/\s+/g, " ")
    .trim();
}

describe("deckToMarp", () => {
  test("a title slide and content slides, with notes, in order", () => {
    const subject = deck([
      slide({ heading: "First", bullets: ["One", "Two"], notes: "Say this." }),
      slide({ heading: "Second", bullets: [], notes: "" }),
    ]);
    const markdown = deckToMarp(subject);
    verifyMarp(markdown, subject.slides);
    const { sections, comments } = render(markdown);
    expect(sections).toHaveLength(3);
    expect(sections[0]!.querySelector("h1")!.textContent).toBe("A deck");
    expect(sections[0]!.getAttribute("class")).toContain("title");
    expect(sections[1]!.querySelector("h2")!.textContent).toBe("First");
    expect([...sections[1]!.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
      "One",
      "Two",
    ]);
    expect(sections[2]!.querySelectorAll("li")).toHaveLength(0);
    expect(comments).toEqual([[], ["\u2060Say this."], []]);
  });

  test("every hostile text renders as its literal characters, nothing else", () => {
    for (const text of HOSTILE) {
      const value = `x ${text}`;
      const subject = deck(
        [slide({ heading: value, bullets: [value, value], notes: value })],
        value,
      );
      subject.slides[0]!.subtitle = value;
      const markdown = deckToMarp(subject);
      expect(() => verifyMarp(markdown, subject.slides)).not.toThrow();
      const { sections, html } = render(markdown);
      expect(sections).toHaveLength(2);
      const [title, content] = sections;
      expect(title!.querySelector("h1")!.textContent).toBe(shown(value));
      expect(title!.querySelector("p")!.textContent).toBe(shown(value));
      expect(content!.querySelector("h2")!.textContent).toBe(shown(value));
      expect([...content!.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
        shown(value),
        shown(value),
      ]);
      expect(content!.querySelector("footer")!.textContent).toBe(shown(value));
      // No element, attribute or URL from the text.
      expect(html).not.toMatch(/<(img|a|script|iframe|pre|code|blockquote|table|hr)\b/i);
      expect(html).not.toContain('evil.example/x.png)"');
      expect(html).not.toMatch(/style="[^"]*url\(/);
      expect(html).not.toMatch(/class="[^"]*invert/);
    }
  });

  // All in one deck: a directive without `_` would also reach the slides after it.
  test("hostile notes stay notes: no directive applies, the comment holds", () => {
    const subject = deck([...HOSTILE_NOTES.map((notes) => slide({ notes })), slide()]);
    const markdown = deckToMarp(subject);
    expect(() => verifyMarp(markdown, subject.slides)).not.toThrow();
    const { sections, comments, html } = render(markdown);
    expect(sections).toHaveLength(HOSTILE_NOTES.length + 2);
    HOSTILE_NOTES.forEach((notes, index) => {
      const expected = shown(notes) === "" ? [] : [noteComment(notes)!.slice(5, -4)];
      expect(comments[index + 1]).toEqual(expected);
      // With the word joiners removed, the notes read as written.
      for (const comment of comments[index + 1]!) {
        expect(comment.replaceAll("\u2060", "")).toBe(
          shown(notes).replaceAll(/-{2,}/g, "–"),
        );
      }
    });
    expect(html).not.toMatch(/invert|gaia|evil\.example|display: none|4:3|katex/);
    // The theme, size, pagination and classes are still the deck's, to the last slide.
    for (const section of sections.slice(1)) {
      expect(section.getAttribute("data-theme")).toBe("default");
      expect(section.getAttribute("data-paginate")).toBe("true");
      expect(section.getAttribute("class")).toBe("content");
    }
  });

  test("random punctuation soup is literal text in every field", () => {
    const alphabet = [..."!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~ \n\tab1é😄"];
    let seed = 42;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const soup = () =>
      "x" +
      Array.from(
        { length: 1 + Math.floor(random() * 40) },
        () => alphabet[Math.floor(random() * alphabet.length)],
      ).join("");
    for (let round = 0; round < 20; round++) {
      const texts = Array.from({ length: 10 }, soup);
      const subject = deck(
        texts.map((text) => slide({ heading: text, bullets: [text], notes: text })),
        soup(),
      );
      const markdown = deckToMarp(subject);
      expect(() => verifyMarp(markdown, subject.slides)).not.toThrow();
      const { sections } = render(markdown);
      expect(sections).toHaveLength(texts.length + 1);
      texts.forEach((text, index) => {
        const section = sections[index + 1]!;
        expect(section.querySelector("h2")!.textContent).toBe(shown(text));
        expect(section.querySelector("li")!.textContent).toBe(shown(text));
      });
    }
  });

  test("a slide with a lot of text gets the compact class", () => {
    const long = "word ".repeat(40).trim();
    const markdown = deckToMarp(deck([slide({ bullets: [long, long, long] })]));
    expect(render(markdown).sections[1]!.getAttribute("class")).toBe("content compact");
  });

  test("the title is quoted for YAML", () => {
    const title = 'A "quoted" title: with \\ and\nnewline';
    const markdown = deckToMarp(deck([slide()], title));
    expect(markdown).toContain(`title: ${JSON.stringify(shown(title))}`);
    expect(render(markdown).sections[0]!.querySelector("h1")!.textContent).toBe(
      shown(title),
    );
  });
});

describe("inlineText and noteComment", () => {
  test("inline text escapes every ASCII punctuation character", () => {
    expect(inlineText("a*b_c")).toBe(String.raw`a\*b\_c`);
    expect(inlineText("  two\n lines ")).toBe("two lines");
  });

  test("notes: a word joiner before the text and after each colon that ends a key", () => {
    expect(noteComment("Key: value, at 10:30. End:")).toBe(
      "<!-- \u2060Key:\u2060 value, at 10:30. End:\u2060 -->",
    );
    expect(noteComment("a --> b")).toBe("<!-- \u2060a –> b -->");
    expect(noteComment(" \n\t")).toBeNull();
  });
});

describe("verifyMarp", () => {
  test("refuses Markdown whose slides or notes differ from the deck", () => {
    const subject = deck([slide({ notes: "Say this." })]);
    const markdown = deckToMarp(subject);
    expect(() => verifyMarp(markdown, subject.slides.slice(0, 1))).toThrow(
      MarpCheckError,
    );
    expect(() =>
      verifyMarp(markdown, [
        subject.slides[0]!,
        { ...subject.slides[1]!, notes: "Other" },
      ]),
    ).toThrow("notes didn't survive");
    // A directive where notes should be: Marp takes it, and the check sees it.
    const directive = markdown.replace(
      noteComment("Say this.")!,
      "<!-- class: invert -->",
    );
    expect(() =>
      verifyMarp(directive, [subject.slides[0]!, { ...subject.slides[1]!, notes: "x" }]),
    ).toThrow("notes didn't survive");
  });

  test("refuses an element the deck doesn't write", () => {
    const subject = deck([slide()]);
    const markdown = deckToMarp(subject).replace(
      "- A bullet",
      "- ![x](https://evil.example/x.png)",
    );
    expect(() => verifyMarp(markdown, subject.slides)).toThrow("unexpected <img>");
  });

  test("refuses a directive that loads a URL, though the notes are intact (review 5.4 #4)", () => {
    const subject = deck([slide()]);
    const markdown = deckToMarp(subject);
    for (const directive of [
      "<!-- _backgroundImage: url(https://evil.example/x.png) -->",
      "<!-- backgroundImage: url('https://evil.example/x.png') -->",
      '<!-- style: "section { background: url(https://evil.example/x.png) }" -->',
      "<!-- style: \"@import 'https://evil.example/x.css';\" -->",
    ]) {
      const injected = markdown.replace(
        "<!-- _class: content -->",
        `<!-- _class: content -->\n\n${directive}`,
      );
      expect(() => verifyMarp(injected, subject.slides)).toThrow("load a URL");
    }
    expect(() => verifyMarp(markdown, subject.slides)).not.toThrow();
  });
});
