import { describe, expect, test } from "bun:test";

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import type { FetchedResource } from "@/lib/fetch/guarded";
import { FetchRefused } from "@/lib/fetch/guarded";

import { ExtractionError } from "./meta";
import {
  MIN_TEXT_CHARS,
  NEEDS_JAVASCRIPT,
  extractHtml,
  fetchUrl,
  htmlToMarkdown,
} from "./url";

const FIXTURES = fileURLToPath(
  new URL("../../../../test/fixtures/extract/", import.meta.url),
);
const fixture = (name: string) => readFile(FIXTURES + name, "utf8");

function page(
  html: string,
  finalUrl = "https://site.example/page",
  status = 200,
): FetchedResource {
  return {
    finalUrl,
    status,
    headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
    bytes: new TextEncoder().encode(html),
    type: "html",
  };
}

function thrown(run: () => unknown): ExtractionError {
  try {
    run();
  } catch (error) {
    if (error instanceof ExtractionError) return error;
    throw error;
  }
  throw new Error("expected an ExtractionError");
}

describe("htmlToMarkdown: an article", async () => {
  const html = await fixture("article.html");
  const { markdown, meta, textLength } = htmlToMarkdown(
    html,
    "https://coastal.example/articles/tidal-power",
  );

  test("the article's text, without navigation and footer", () => {
    expect(markdown).toContain("Tidal turbines have been tested off the coast of Orkney");
    expect(markdown).toContain("## Costs and output");
    expect(markdown).not.toContain("About");
    expect(markdown).not.toContain("© Coastal Review");
    expect(textLength).toBeGreaterThan(MIN_TEXT_CHARS);
  });

  test("images become their alt text", () => {
    expect(markdown).toContain("A tidal turbine lifted out of the water");
    expect(markdown).not.toContain("turbine.jpg");
    expect(markdown).not.toContain("![");
  });

  test("links absolute (against <base>), parentheses encoded", () => {
    expect(markdown).toContain(
      "[full report](https://coastal.example/articles/report.pdf)",
    );
    expect(markdown).toContain(
      "[data portal](https://energy.example/data?year=2026&site=%28orkney%29)",
    );
  });

  test("tables as GitHub-flavoured Markdown", () => {
    expect(markdown).toContain(
      "| Site | Capacity (MW) |\n| --- | --- |\n| Orkney | 2.0 |\n| Pentland \\| Firth | 6.0 |",
    );
  });

  test("metadata from Readability and OpenGraph", () => {
    expect(meta).toEqual({
      title: "Tidal Power in the North Sea",
      author: "Mara Lindqvist",
      site: "Coastal Review",
      publishedAt: "2026-11-03T08:30:00+01:00",
      language: "en-gb",
    });
  });
});

describe("htmlToMarkdown: metadata fallbacks", () => {
  const body = `<article><p>${"Plain words in a plain paragraph. ".repeat(30)}</p></article>`;

  test("citation tags (papers) come first, authors as First Last", () => {
    const authors = ["Vaswani, Ashish", "Shazeer, Noam", "Parmar, Niki", "B", "C", "D"]
      .map((name) => `<meta name="citation_author" content="${name}">`)
      .join("");
    const { meta } = htmlToMarkdown(
      `<html><head><title>[1706.03762] Attention</title>
      <meta name="citation_title" content="Attention Is All You Need">${authors}
      <meta name="citation_date" content="2017/06/12"></head><body>${body}</body></html>`,
      "https://arxiv.example/abs/1",
    );
    expect(meta.title).toBe("Attention Is All You Need");
    expect(meta.author).toBe("Ashish Vaswani, Noam Shazeer, Niki Parmar, B, C et al.");
    expect(meta.publishedAt).toBe("2017/06/12");
  });

  test("no site name: the host; a profile URL is no author", () => {
    const { meta } = htmlToMarkdown(
      `<html><head><title>Plain</title>
      <meta property="article:author" content="https://social.example/someone"></head>
      <body>${body}</body></html>`,
      "https://www.blog.example/post",
    );
    expect(meta.site).toBe("blog.example");
    expect(meta.author).toBeNull();
    expect(meta.title).toBe("Plain");
  });
});

describe("htmlToMarkdown: a hostile page", async () => {
  const html = await fixture("hostile.html");
  const { markdown } = htmlToMarkdown(html, "https://hostile.example/");

  test("no script runs while parsing", () => {
    expect((globalThis as Record<string, unknown>).extractPwned).toBeUndefined();
  });

  test("no script, frame or image URL reaches the Markdown", () => {
    expect(markdown).not.toContain("extractPwned");
    expect(markdown).not.toContain("pixel.png");
    expect(markdown).not.toContain("x.png");
    // No image syntax that isn't escaped.
    expect(markdown).not.toMatch(/(?:^|[^\\])!\[/);
    expect(markdown).not.toContain("docler");
    expect(markdown).not.toContain("169.254");
    expect(markdown).not.toContain("svg text");
    // oxlint-disable-next-line no-script-url -- asserting that it is gone
    expect(markdown).not.toContain("javascript:");
    expect(markdown).not.toContain("data:");
  });

  test("alt texts as text, also when they look like Markdown", () => {
    expect(markdown).toContain("Chart of results");
    expect(markdown).toContain("Broken");
    expect(markdown).toContain("!\\[leak\\]");
  });

  test("unsafe links keep their text; mailto stays a link", () => {
    expect(markdown).toContain("a script link");
    expect(markdown).toContain("a data link");
    expect(markdown).toContain("[mail the editor](mailto:editor@example.org)");
    expect(markdown).toContain("a fragment");
    expect(markdown).not.toContain("#section");
  });

  test("HTML in the text stays text (Turndown escapes it)", () => {
    expect(markdown).toContain('<script\\>alert("x")</script\\>');
    expect(markdown).toContain("main content of the page");
  });
});

describe("htmlToMarkdown: MathML", () => {
  test("inline as code, block as a code block, TeX preferred", () => {
    const words = "Words around the formula, enough of them to make an article. ".repeat(
      10,
    );
    const { markdown } = htmlToMarkdown(
      `<html><body><article><p>${words} The weight <math><mi>a</mi><mi>ij</mi></math> is
      small.</p><p>${words}</p><math display="block" alttext="\\frac{1}{2}"><mn>1</mn></math>
      <p>${words}</p></article></body></html>`,
      "https://math.example/",
    );
    expect(markdown).toContain("The weight `aij` is small.");
    expect(markdown).toContain("```\n\\frac{1}{2}\n```");
  });
});

describe("extractHtml: too little text", () => {
  test("a page a script fills in", async () => {
    const html = await fixture("js-only.html");
    const error = thrown(() => extractHtml(page(html)));
    expect(error.message).toBe(NEEDS_JAVASCRIPT);
    expect(error.retryable).toBe(false);
  });

  test("the AWS WAF bot check (EUR-Lex, the European Parliament: HTTP 202)", async () => {
    const html = await fixture("waf-challenge.html");
    const error = thrown(() => extractHtml(page(html, "https://eur-lex.example/", 202)));
    expect(error.message).toBe(NEEDS_JAVASCRIPT);
  });

  test("an article passes", async () => {
    const result = extractHtml(page(await fixture("article.html")));
    expect(result.markdown).toContain("Orkney");
  });
});

const refuse = (error: FetchRefused) => () => Promise.reject(error);

describe("fetchUrl", () => {
  test.each([
    [new FetchRefused("blocked-address"), "This address can't be fetched.", false],
    [new FetchRefused("unresolvable"), "This site couldn't be found.", false],
    [new FetchRefused("timeout"), "The site took too long to answer.", true],
    [new FetchRefused("unreachable"), "This site couldn't be reached.", true],
    [new FetchRefused("http-error", "HTTP 404", 404), "HTTP 404", false],
    [new FetchRefused("http-error", "HTTP 503", 503), "HTTP 503", true],
    [new FetchRefused("http-error", "HTTP 429", 429), "HTTP 429", true],
  ])(
    "%p: the user's message, retried when it may pass",
    async (refusal, message, retryable) => {
      try {
        await fetchUrl("https://site.example/", { fetch: refuse(refusal) });
        throw new Error("expected a refusal");
      } catch (error) {
        expect(error).toBeInstanceOf(ExtractionError);
        expect((error as ExtractionError).message).toBe(message);
        expect((error as ExtractionError).retryable).toBe(retryable);
      }
    },
  );

  test("other errors (a cancelled job) pass through", async () => {
    const reason = new Error("cancelled");
    await expect(
      fetchUrl("https://site.example/", { fetch: () => Promise.reject(reason) }),
    ).rejects.toBe(reason);
  });
});
