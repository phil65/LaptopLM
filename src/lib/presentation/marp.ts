import "server-only";

import { Marp } from "@marp-team/marp-core";

import type { Deck, DeckSlide } from "./deck";

// The deck's Marp Markdown (the spec's Studio section: Marp, HTML off). The model never
// writes Markdown for it: its texts are data, and this module writes all the syntax.
// Each text is one line with every ASCII punctuation character backslash-escaped, so
// CommonMark reads it as literal characters: no heading, list, link, image (which would
// load a URL), emphasis, HTML, slide break, math or emoji shortcode can come out of it.
// Speaker notes go into HTML comments, which Marp keeps as the slide's notes (in the
// PPTX) unless they parse as YAML directives (`class: invert`, `backgroundImage:
// url(…)`, `style: …`): noteComment makes sure they can't. verifyMarp checks the result
// with Marp itself before anything is rendered.

// Marp Core's constructor options, for the renderer (marp-cli's config) and verifyMarp
// alike. No HTML, no emoji images (twemoji comes from a CDN), no math (MathJax, and `$`
// is common in text), no autolinks.
export const MARP_OPTIONS = {
  html: false,
  emoji: { shortcode: false, unicode: false },
  math: false,
  markdown: { linkify: false, breaks: false },
  looseYAML: false,
} as const;

// Every ASCII punctuation character: CommonMark lets a backslash escape each of them.
const PUNCTUATION = /[!-/:-@[-`{-~]/g;
// Control characters and line or paragraph separators become spaces; format characters
// (zero-width ones, soft hyphens, bidi controls) go: nothing a slide's text needs.
const BREAKING = /[\p{Cc}\u2028\u2029]/gu;
const FORMAT = /\p{Cf}/gu;
const WORD_JOINER = "\u2060";

/** A text as one line, without control characters. */
function oneLine(text: string): string {
  return text
    .toWellFormed()
    .replaceAll(BREAKING, " ")
    .replaceAll(FORMAT, "")
    .replaceAll(/\s+/g, " ")
    .trim();
}

/** A plain text as Markdown that renders exactly as the text, on one line. */
export function inlineText(text: string): string {
  return oneLine(text).replaceAll(PUNCTUATION, String.raw`\$&`);
}

/**
 * Speaker notes as a Marp comment, or null for none. Marp parses a comment's text as
 * YAML (js-yaml's failsafe schema), and a mapping or a sequence is taken as directives.
 * Plain text is a mapping only through a `: ` (or a `:` at the end) and a sequence only
 * through a leading indicator (`- `, `[`, `{`): a word joiner (invisible, not
 * whitespace to YAML or to JavaScript's trim) after each such colon and before the
 * text keeps it a scalar. A `--` becomes a dash, so no `-->` can end the comment early.
 */
export function noteComment(notes: string): string | null {
  const line = oneLine(notes)
    .replaceAll(/-{2,}/g, "–")
    .replaceAll(/:(?= |$)/g, `:${WORD_JOINER}`);
  if (line === "") return null;
  return `<!-- ${WORD_JOINER}${line} -->`;
}

/** A YAML double-quoted string (JSON's is one) for a front matter value. */
function yamlString(text: string): string {
  return JSON.stringify(oneLine(text));
}

// A light, plain look on Marp's default theme (light whatever the browser prefers: the
// theme follows color-scheme): content slides start at the top (their headings stay in
// place from slide to slide), the title slide stays centered, slides with a lot of text
// get a smaller font. The default theme lays a slide out as a block, so align-content
// places it.
const STYLE = `
section { color-scheme: light; font-size: 30px; padding: 64px 80px; }
section.content { align-content: start; }
section.content h2 { margin-bottom: 0.6em; color: #1e3a5f; }
section.compact { font-size: 25px; }
section.title h1 { font-size: 60px; color: #1e3a5f; }
section.title p { font-size: 30px; color: #555; }
section li + li { margin-top: 0.35em; }
footer { color: #888; }
`;

// A slide with more text than this (its bullets' characters) gets the smaller font.
const COMPACT_CHARS = 450;

function slideMarkdown(slide: DeckSlide): string {
  const parts: string[] = [];
  if (slide.kind === "title") {
    // Spot directives (this slide only): no page number or footer on the title slide.
    parts.push(
      "<!-- _class: title -->",
      "<!-- _paginate: false -->",
      '<!-- _footer: "" -->',
    );
    parts.push(`# ${inlineText(slide.heading)}`);
    const subtitle = inlineText(slide.subtitle);
    if (subtitle !== "") parts.push(subtitle);
  } else {
    const chars = slide.bullets.reduce((total, bullet) => total + bullet.length, 0);
    parts.push(`<!-- _class: content${chars > COMPACT_CHARS ? " compact" : ""} -->`);
    parts.push(`## ${inlineText(slide.heading)}`);
    const bullets = slide.bullets.map(inlineText).filter((bullet) => bullet !== "");
    if (bullets.length > 0) parts.push(bullets.map((bullet) => `- ${bullet}`).join("\n"));
  }
  const notes = noteComment(slide.notes);
  if (notes !== null) parts.push(notes);
  return parts.join("\n\n");
}

/** The deck as Marp Markdown: one slide per deck slide, in order. */
export function deckToMarp(deck: Pick<Deck, "title" | "language" | "slides">): string {
  const frontMatter = [
    "---",
    "marp: true",
    "theme: default",
    "size: 16:9",
    "paginate: true",
    `lang: ${deck.language === "de" ? "de" : "en"}`,
    `title: ${yamlString(deck.title)}`,
    // Rendered as Markdown on every slide, so escaped as such too.
    `footer: ${yamlString(inlineText(deck.title))}`,
    "style: |",
    ...STYLE.trim()
      .split("\n")
      .map((line) => `  ${line}`),
    "---",
  ].join("\n");
  const slides = deck.slides.map(slideMarkdown);
  return `${frontMatter}\n\n${slides.join("\n\n---\n\n")}\n`;
}

export class MarpCheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MarpCheckError";
  }
}

// What a slide's HTML may contain: Marp's own wrappers and what slideMarkdown writes.
const ALLOWED_TAGS = new Set([
  "div",
  "svg",
  "foreignobject",
  "section",
  "header",
  "footer",
  "h1",
  "h2",
  "p",
  "ul",
  "li",
]);
const TAG = /<\/?([a-zA-Z][\w-]*)/g;
// A URL in a slide's style (a background image directive) or the CSS (a `style`
// directive's @import or url()): the default theme's own are data: URIs.
const URL_IN_CSS = /url\(\s*(?!['"]?data:)|@import/i;
let checker: Marp | undefined;

/**
 * Renders the Markdown with Marp Core (in process, no browser) and checks what came
 * out: one section per slide, each slide's notes exactly its comment's text, no element
 * but the ones slideMarkdown writes, and no URL in the HTML's styles or the CSS (what a
 * directive such as `backgroundImage` or `style` would add). A difference means the
 * escaping missed something: the job fails rather than render it.
 */
export function verifyMarp(markdown: string, slides: readonly DeckSlide[]): void {
  // One instance, made on first use (that takes a while): render is synchronous and
  // keeps nothing from one call to the next that matters here.
  checker ??= new Marp({ ...MARP_OPTIONS, script: false });
  const { html, css, comments } = checker.render(markdown);
  if (comments.length !== slides.length) {
    throw new MarpCheckError(
      `Marp made ${comments.length} slides of a deck with ${slides.length}`,
    );
  }
  slides.forEach((slide, index) => {
    const comment = noteComment(slide.notes);
    const expected = comment === null ? [] : [comment.slice(5, -4)];
    const actual = comments[index] ?? [];
    if (actual.length !== expected.length || actual[0] !== expected[0]) {
      throw new MarpCheckError(`Slide ${index + 1}'s notes didn't survive as notes`);
    }
  });
  for (const [, name] of html.matchAll(TAG)) {
    if (!ALLOWED_TAGS.has(name!.toLowerCase())) {
      throw new MarpCheckError(`Marp's HTML has an unexpected <${name}> element`);
    }
  }
  const styles = [...html.matchAll(/style="([^"]*)"/g)].map((match) => match[1]!);
  if (styles.some((style) => /url\(/i.test(style)) || URL_IN_CSS.test(css)) {
    throw new MarpCheckError("Marp's styles load a URL");
  }
}
