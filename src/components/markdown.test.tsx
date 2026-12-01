import { describe, expect, test } from "bun:test";

import { readFile } from "node:fs/promises";
import { renderToStaticMarkup } from "react-dom/server";

import { Markdown, safeHref, safeImageSrc } from "./markdown";

const FIXTURES = new URL("../../test/fixtures/markdown/", import.meta.url);

async function render(fixture: string): Promise<string> {
  const markdown = await readFile(new URL(fixture, FIXTURES), "utf8");
  return renderToStaticMarkup(<Markdown>{markdown}</Markdown>);
}

// Every value of one attribute in the markup, entities as the browser would read them.
function attributes(html: string, tag: string, name: string): string[] {
  const values: string[] = [];
  for (const [element] of html.matchAll(new RegExp(`<${tag}\\b[^>]*>`, "g"))) {
    const match = new RegExp(`\\s${name}="([^"]*)"`).exec(element);
    if (match?.[1] !== undefined) values.push(match[1].replaceAll("&amp;", "&"));
  }
  return values;
}

// Built, not written out: lint bans `javascript:` URL literals.
const JS = ["java", "script:"].join("");
const VB = ["vb", "script:"].join("");
const SCRIPT_SCHEMES = [JS, VB, "data:"];

const hostile = await render("hostile.md");
const document = await render("document.md");

describe("hostile Markdown", () => {
  const html = hostile;

  test("no raw HTML gets through", () => {
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain("<span onmouseover");
    expect(html.toLowerCase()).not.toContain("onerror");
    expect(html.toLowerCase()).not.toContain("onmouseover");
    expect(html).not.toContain("raw script");
  });

  test("no image loads from elsewhere", () => {
    const sources = attributes(html, "img", "src");
    // Markdown itself percent-encodes the backslash: a path on our origin, not a host.
    expect(sources).toEqual([
      "/%5Cattacker.example/pixel.png",
      "/api/files/123e4567-e89b-12d3-a456-426614174000",
      "/img/figure.png",
    ]);
    // React preloads every server-rendered image: the same ones, nothing more.
    expect(attributes(html, "link", "href")).toEqual(sources);
    for (const src of sources) {
      expect(new URL(src, "https://ours.example").origin).toBe("https://ours.example");
    }
    expect(html).not.toContain("//attacker.example");
    // Refused images leave their alt text.
    for (const alt of [
      "secret summary",
      "protocol-relative",
      "dot-slash",
      "data image",
    ]) {
      expect(html).toContain(alt);
    }
  });

  test("no script or data URL anywhere", () => {
    const lower = html.toLowerCase();
    for (const scheme of SCRIPT_SCHEMES) {
      for (const attribute of ["href", "src"]) {
        expect(lower).not.toContain(`${attribute}="${scheme}`);
      }
    }
    for (const href of attributes(html, "a", "href")) {
      expect(href).toMatch(/^(?:https?:\/\/|mailto:)/);
    }
  });

  test("refused links keep their text, not their target", () => {
    for (const text of [
      "click me",
      "mixed case",
      "with a tab",
      "vb",
      "angle brackets",
      "entity colon",
      "encoded data",
      "reference link",
    ]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain('href="/notebooks/');
  });

  test("allowed links open in a new tab without referrer or opener", () => {
    const links = [...html.matchAll(/<a\b[^>]*>/g)].map(([element]) => element);
    expect(attributes(html, "a", "href")).toEqual([
      "https://example.com/page",
      "https://example.com/a?b=c",
      "https://example.org/auto",
      "http://www.example.net/",
      "mailto:someone@example.com",
    ]);
    for (const link of links) {
      expect(link).toContain('target="_blank"');
      expect(link).toContain('rel="noopener noreferrer nofollow"');
    }
  });
});

describe("a normal document", () => {
  const html = document;

  test("renders headings, lists, a GFM table and code", () => {
    expect(html).toMatch(/<h1[^>]*>Plate tectonics<\/h1>/);
    expect(html).toMatch(/<h2[^>]*>Overview<\/h2>/);
    expect(html).toMatch(/<h3[^>]*>Kinds of boundaries<\/h3>/);
    expect(html).toMatch(/<ul[^>]*>[\s\S]*<ol[^>]*>[\s\S]*Two oceanic plates/);
    expect(html).toMatch(/<table[^>]*>[\s\S]*<th[^>]*>Boundary<\/th>/);
    expect(html).toMatch(/<td[^>]*>San Andreas Fault<\/td>/);
    expect(html).toMatch(/<pre[^>]*><code class="[^"]*language-ts[^"]*">/);
    expect(html).toMatch(/<code[^>]*>code<\/code>/);
    expect(html).toContain("<strong>plates</strong>");
    expect(html).toMatch(/<blockquote[^>]*>/);
    expect(html).toContain("<del>Wrong</del>");
    expect(html).toMatch(/<input[^>]*type="checkbox"[^>]*disabled/);
  });

  test("footnotes link within the page, without a new tab", () => {
    const footnoteLinks = [...html.matchAll(/<a\b[^>]*href="#[^"]*"[^>]*>/g)];
    expect(footnoteLinks.length).toBeGreaterThan(0);
    for (const [link] of footnoteLinks) expect(link).not.toContain("target=");
  });
});

describe("safeHref", () => {
  test.each([
    ["https://example.com/x", "https://example.com/x"],
    ["  HTTP://Example.com  ", "http://example.com/"],
    ["mailto:a@example.com", "mailto:a@example.com"],
    ["#user-content-fn-1", "#user-content-fn-1"],
  ])("allows %p", (input, output) => {
    expect(safeHref(input)).toBe(output);
  });

  test.each([
    `${JS}alert(1)`,
    ` ${JS.toUpperCase()}alert(1)`,
    "java\nscript:alert(1)",
    `${VB}msgbox(1)`,
    "data:text/html,<b>x</b>",
    "file:///etc/passwd",
    "ftp://example.com/",
    "/notebooks/x",
    "//evil.example/",
    "relative/path",
    "",
  ])("refuses %p", (input) => {
    expect(safeHref(input)).toBeNull();
  });
});

describe("safeImageSrc", () => {
  test.each([
    ["/api/files/abc", "/api/files/abc"],
    ["/api/files/abc?w=1#x", "/api/files/abc?w=1#x"],
    ["figure.png", "/figure.png"],
    ["../up/x.png", "/up/x.png"],
  ])("allows %p", (input, output) => {
    expect(safeImageSrc(input)).toBe(output);
  });

  test.each([
    "https://attacker.example/?d=secret",
    "http://localhost:3000/api/files/abc",
    "//attacker.example/x.png",
    "/\\attacker.example/x.png",
    "\\\\attacker.example/x.png",
    "/.//attacker.example/x.png",
    "data:image/png;base64,AAAA",
    "blob:https://example.com/uuid",
    `${JS}alert(1)`,
    "",
    "   ",
  ])("refuses %p", (input) => {
    expect(safeImageSrc(input)).toBeNull();
  });
});
