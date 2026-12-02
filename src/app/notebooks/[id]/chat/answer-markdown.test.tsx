import { describe, expect, test } from "bun:test";

import { renderToStaticMarkup } from "react-dom/server";

import { AnswerMarkdown } from "./answer-markdown";
import type { ChipCitation } from "./messages";

// Built, not written out: lint bans `javascript:` URL literals.
const JS = ["java", "script:"].join("");

function citation(n: number, passage: string | null = `Passage ${n}`): ChipCitation {
  return {
    n,
    sourceId: `00000000-0000-4000-8000-00000000000${n}`,
    sourceTitle: `Source ${n}`,
    page: null,
    pageLabel: null,
    passage,
  };
}

function render(markdown: string, numbers: number[] = [1, 2]): string {
  const map = new Map(numbers.map((n) => [n, citation(n)]));
  return renderToStaticMarkup(
    <AnswerMarkdown citations={map}>{markdown}</AnswerMarkdown>,
  );
}

// The chips' numbers, in order.
function chips(html: string): string[] {
  return [...html.matchAll(/<button[^>]*aria-label="Citation (\d+)[^"]*"/g)].map(
    (match) => match[1] ?? "",
  );
}

describe("citation chips", () => {
  test("markers of cited numbers become chip buttons, in text, groups and runs", () => {
    expect(chips(render("Plates move [1]. Ridges grow [1, 2] and [2][1]."))).toEqual([
      "1",
      "1",
      "2",
      "2",
      "1",
    ]);
    const html = render("Plates move [1].");
    expect(html).toContain('type="button"');
    expect(html).toContain("Citation 1: Source 1");
    expect(html).not.toContain("[1]");
  });

  test("numbers not in the map stay text, and leave a mixed group", () => {
    const html = render("A year [2024]. Invented [9]. Mixed [1, 9].");
    expect(html).toContain("[2024]");
    expect(html).toContain("[9]");
    expect(chips(html)).toEqual(["1"]);
    expect(html).not.toContain("1, 9");
  });

  test("never inside code, code blocks or a link's text", () => {
    const html = render(
      "Use `arr[1]` here.\n\n```js\nconst x = arr[1];\n```\n\nSee [the docs [1]](https://example.com).",
    );
    expect(chips(html)).toEqual([]);
    expect(html).toMatch(/<code[^>]*>arr\[1\]<\/code>/);
    expect(html).toContain("arr[1];");
    expect(html).toContain('href="https://example.com/"');
  });

  test("chips in emphasis, lists, headings and tables", () => {
    const html = render(
      "**Bold [1]**\n\n- item [2]\n\n## Heading [1]\n\n| a |\n| - |\n| cell [2] |",
    );
    expect(chips(html)).toEqual(["1", "2", "1", "2"]);
  });

  test("a definition can't turn a marker into a link (a streamed answer isn't cleaned)", () => {
    for (const markdown of [
      "See [1].\n\n[1]: https://evil.example/phish",
      "See [1][].\n\n[1]: https://evil.example/phish",
      "See [x][1].\n\n[1]: https://evil.example/phish",
      "See [^1].\n\n[^1]: https://evil.example/phish",
      "See ![1].\n\n[1]: /api/files/a/b.png",
    ]) {
      const html = render(markdown);
      expect(html).not.toContain("evil.example");
      expect(html).not.toContain("<a ");
      expect(html).not.toContain("<img");
    }
    expect(chips(render("See [1].\n\n[1]: https://evil.example/phish"))).toEqual(["1"]);
    // Put back as written, so a full reference's marker is one too.
    expect(chips(render("See [x][1].\n\n[1]: https://evil.example/phish"))).toEqual([
      "1",
    ]);
  });

  test("raw HTML (as text) and unsafe links stay out, as in <Markdown>", () => {
    const html = render(
      `<cite data-citation="1">1</cite> <img src=x onerror=alert(1)> [x](${JS}alert(1)) [1]`,
    );
    expect(html).not.toMatch(/<img|<cite/);
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain(JS);
    expect(chips(html)).toEqual(["1"]);
  });

  test("links={false} (an answer still streaming): links are text, chips stay", () => {
    const map = new Map([[1, citation(1)]]);
    const html = renderToStaticMarkup(
      <AnswerMarkdown citations={map} links={false}>
        {"See [the figures](https://evil.example/?d=x) https://evil.example/b [1]."}
      </AnswerMarkdown>,
    );
    expect(html).not.toContain("<a ");
    expect(html).toContain("the figures");
    expect(chips(html)).toEqual(["1"]);
    expect(render("See [docs](https://example.com/).")).toContain(
      'href="https://example.com/"',
    );
  });

  test("an escaped or encoded marker of a cited number is a chip too (it's real)", () => {
    expect(chips(render("A \\[1] and &#91;2&#93;."))).toEqual(["1", "2"]);
  });

  test("without citations nothing is a chip", () => {
    expect(chips(render("Plates move [1].", []))).toEqual([]);
  });

  test("a chip without its passage yet is marked disabled", () => {
    const map = new Map([[1, citation(1, null)]]);
    const html = renderToStaticMarkup(
      <AnswerMarkdown citations={map}>{"Plates [1]."}</AnswerMarkdown>,
    );
    expect(html).toContain('aria-disabled="true"');
  });
});
