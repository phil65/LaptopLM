import { describe, expect, test } from "bun:test";

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import type { FetchedResource } from "@/lib/fetch/guarded";
import { FetchRefused } from "@/lib/fetch/guarded";

import { sanitizeMarkdown } from "./markdown";
import { ExtractionError } from "./meta";
import {
  EMPTY_PAGE,
  MAX_DEPTH,
  MAX_TAGS,
  MIN_TEXT_CHARS,
  NEEDS_JAVASCRIPT,
  TOO_LARGE,
  extractHtml,
  fetchUrl,
  htmlToMarkdown,
  withoutLeadingNavigation,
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

async function rejected(run: () => Promise<unknown>): Promise<ExtractionError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof ExtractionError) return error;
    throw error;
  }
  throw new Error("expected an ExtractionError");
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
      publishedAt: "2026-11-03",
      language: "en-GB",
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
    expect(meta.publishedAt).toBe("2017-06-12");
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

// Enough text for Readability to call it an article.
const PROSE = `<p>${"Plain words in a plain paragraph, nothing more. ".repeat(20)}</p>`;
const articleOf = (inner: string, head = "") =>
  `<html><head>${head}</head><body><article>${PROSE}<p>${inner}</p>${PROSE}</article></body></html>`;

describe("htmlToMarkdown: a `!` before a link (review 1)", () => {
  test("the `!` stays, escaped", () => {
    const { markdown } = htmlToMarkdown(
      articleOf('Look!<a href="https://attacker.example/pixel.png">chart</a>'),
      "https://site.example/",
    );
    expect(markdown).toContain("Look\\![chart](https://attacker.example/pixel.png)");
  });

  test.each([
    ['!<a href="https://attacker.example/pixel.png">chart</a>'],
    ['<img alt="!"><a href="https://attacker.example/pixel.png">chart</a>'],
  ])("%s stays a link, never an image", (inner) => {
    const { markdown } = htmlToMarkdown(articleOf(inner), "https://site.example/");
    expect(markdown).toContain("[chart](https://attacker.example/pixel.png)");
    expect(markdown).not.toMatch(/(?:^|[^\\])!\[/);
    // What the renderer would parse: no image node.
    expect(sanitizeMarkdown(markdown)).toBe(markdown);
  });
});

describe("htmlToMarkdown: a wiki's chrome (exploration F8)", () => {
  test("[edit] links and reference marks go, the text stays", () => {
    const { markdown } = htmlToMarkdown(
      `<html><body><article>${PROSE}<h2><span class="mw-headline">History</span><span class="mw-editsection"><span class="mw-editsection-bracket">[</span><a href="/edit">edit</a><span class="mw-editsection-bracket">]</span></span></h2><p>Built in 1810.<sup class="reference" id="cite_ref-26"><a href="#cite_note-26">[26]</a></sup> Still standing.</p>${PROSE}</article></body></html>`,
      "https://en.wikipedia.org/wiki/Bell_Rock_Lighthouse",
    );
    expect(markdown).toContain("History");
    expect(markdown).toContain("Built in 1810. Still standing.");
    expect(markdown).not.toContain("edit");
    expect(markdown).not.toContain("26");
  });
});

describe("htmlToMarkdown: size and depth (review 3)", () => {
  test(`more than ${MAX_DEPTH} levels: refused at once, not retried`, () => {
    const started = performance.now();
    const error = thrown(() =>
      htmlToMarkdown(
        `<html><body>${"<div>".repeat(20_000)}text</body></html>`,
        "https://x.example/",
      ),
    );
    expect(error.message).toBe(TOO_LARGE);
    expect(error.retryable).toBe(false);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  test("too many tags: refused before linkedom builds them (security review INPUT-4)", () => {
    const started = performance.now();
    const error = thrown(() =>
      htmlToMarkdown(
        `<html><body>${"<a>".repeat(2 * MAX_TAGS)}</body></html>`,
        "https://x.example/",
      ),
    );
    expect(error.message).toBe(TOO_LARGE);
    expect(performance.now() - started).toBeLessThan(300);
  });

  test("at the limit it still converts", () => {
    const { markdown } = htmlToMarkdown(
      `<html><body><article>${"<div>".repeat(MAX_DEPTH - 10)}${PROSE}</article></body></html>`,
      "https://x.example/",
    );
    expect(markdown).toContain("Plain words");
  });
});

describe("htmlToMarkdown: metadata candidates are cleaned first (review 8)", () => {
  test("empty and unreadable values don't hide the next", () => {
    const { meta } = htmlToMarkdown(
      `<html lang=""><head><title>   </title>
      <meta property="og:title" content="The real title">
      <meta property="og:locale" content="en_GB">
      <meta name="citation_date" content="forthcoming">
      <meta property="article:published_time" content="2026-11-03">
      <meta name="author" content="Ann Example"></head>
      <body><article><p class="byline">   </p>${PROSE}${PROSE}</article></body></html>`,
      "https://site.example/",
    );
    expect(meta.title).toBe("The real title");
    expect(meta.language).toBe("en-GB");
    expect(meta.publishedAt).toBe("2026-11-03");
    expect(meta.author).toBe("Ann Example");
  });
});

describe("htmlToMarkdown: links (review 10)", () => {
  test("a backslash in a target is encoded, the link stays whole", () => {
    const { markdown } = htmlToMarkdown(
      articleOf('<a href="https://example.com/?q=\\">click</a> and after (this)'),
      "https://site.example/",
    );
    expect(markdown).toContain("[click](https://example.com/?q=%5C) and after (this)");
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
    const error = await rejected(() => extractHtml(page(html)));
    expect(error.message).toBe(NEEDS_JAVASCRIPT);
    expect(error.retryable).toBe(false);
  });

  test("the AWS WAF bot check (EUR-Lex, the European Parliament: HTTP 202)", async () => {
    const html = await fixture("waf-challenge.html");
    const error = await rejected(() =>
      extractHtml(page(html, "https://eur-lex.example/", 202)),
    );
    expect(error.message).toBe(NEEDS_JAVASCRIPT);
  });

  test.each([
    [
      "a long <noscript>",
      `<noscript>${"Please enable JavaScript to use this site. ".repeat(30)}</noscript>`,
    ],
    [
      "a <select> of many options",
      `<form><select>${Array.from({ length: 200 }, (_, i) => `<option>Country ${i}</option>`).join("")}</select></form>`,
    ],
  ])("%s isn't article text (review 9)", async (_name, filler) => {
    const html = `<html><head><script src="/app.js"></script></head><body><article><p>Sign in to continue.</p>${filler}</article></body></html>`;
    const error = await rejected(() => extractHtml(page(html)));
    expect(error.message).toBe(NEEDS_JAVASCRIPT);
  });

  test("an article passes", async () => {
    const result = await extractHtml(page(await fixture("article.html")));
    expect(result.markdown).toContain("Orkney");
  });
});

// Issue #1: a short page is only a page that needs JavaScript when it shows signs of it.
describe("extractHtml: short pages", () => {
  const example = `<!doctype html><html lang="en"><head><title>Example Domain</title>
    <style>body{margin:15vh auto}</style></head><body><div><h1>Example Domain</h1>
    <p>This domain is for use in documentation examples without needing permission.
    Avoid use in operations.<p><a href="https://iana.org/domains/example">Learn more</a>
    </div></body></html>`;

  test("a short static page (example.com) keeps its text", async () => {
    const result = await extractHtml(page(example, "https://example.com/"));
    expect(result.clientRendered).toBe(false);
    expect(result.markdown).toContain("documentation examples");
    expect(result.meta.title).toBe("Example Domain");
  });

  test("a script beside enough text of its own isn't a shell", async () => {
    const html = example.replace(
      "</head>",
      `<script src="https://analytics.example/a.js"></script>
       <script type="application/ld+json">{"@type":"WebSite"}</script></head>`,
    );
    const result = await extractHtml(page(html, "https://example.com/"));
    expect(result.markdown).toContain("documentation examples");
  });

  test("data scripts alone are no code", async () => {
    const html = `<html><head><script type="application/ld+json">{"a":1}</script></head>
      <body><p>Opening hours: Monday to Friday, nine to five.</p></body></html>`;
    const result = await extractHtml(page(html));
    expect(result.markdown).toContain("Opening hours");
  });

  test("an empty app root with scripts needs JavaScript, whatever text is beside it", async () => {
    const html = `<html><head><script src="/main.js"></script></head><body>
      <header>${"Products Pricing Docs Blog Company Careers ".repeat(4)}</header>
      <div id="__next"></div></body></html>`;
    const error = await rejected(() => extractHtml(page(html)));
    expect(error.message).toBe(NEEDS_JAVASCRIPT);
  });

  test("a body of scripts and a loading line needs JavaScript", async () => {
    const html = `<html><body><p>Loading…</p><script>start()</script></body></html>`;
    const error = await rejected(() => extractHtml(page(html)));
    expect(error.message).toBe(NEEDS_JAVASCRIPT);
  });

  test("many inline scripts don't add up to text (Gemini review 2)", async () => {
    const pushes = Array.from(
      { length: 120 },
      () => `<script>self.__next_f.push([1,"x"])</script>`,
    ).join("\n");
    const html = `<html><body><p>Loading…</p>\n${pushes}</body></html>`;
    const error = await rejected(() => extractHtml(page(html)));
    expect(error.message).toBe(NEEDS_JAVASCRIPT);
  });

  test("an app root with only a loading line beside a long menu (review 3)", async () => {
    const html = `<html><head><script src="/main.js"></script></head><body>
      <nav>${"Products Pricing Docs Blog Company Careers ".repeat(4)}</nav>
      <div id="root"><p>Loading…</p></div></body></html>`;
    const error = await rejected(() => extractHtml(page(html)));
    expect(error.message).toBe(NEEDS_JAVASCRIPT);
  });

  test("a short page answered with 202 is a bot check (review 3)", async () => {
    const html = `<html><body><p>${"Checking your browser before you go on. ".repeat(4)}</p></body></html>`;
    const error = await rejected(() =>
      extractHtml(page(html, "https://waf.example/", 202)),
    );
    expect(error.message).toBe(NEEDS_JAVASCRIPT);
  });

  test("a page without text says so", async () => {
    const error = await rejected(() =>
      extractHtml(page("<html><head><title>Nothing</title></head><body></body></html>")),
    );
    expect(error.message).toBe(EMPTY_PAGE);
    expect(error.retryable).toBe(false);
  });
});

const refuse = (error: FetchRefused) => () => Promise.reject(error);

describe("fetchUrl", () => {
  test.each([
    [
      new FetchRefused("blocked-address"),
      "Local and private addresses aren't allowed.",
      false,
    ],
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

describe("navigation left at the top", () => {
  const abstract =
    "> Abstract: The dominant sequence transduction models are based on complex " +
    "recurrent or convolutional neural networks.";

  test("a line of short links goes (arXiv's View PDF and HTML links)", () => {
    const markdown = [
      "[View PDF](https://arxiv.org/pdf/1706.03762) [HTML (experimental)](https://arxiv.org/html/1706.03762v7)",
      abstract,
      "| Comments: | 15 pages, 5 figures |",
    ].join("\n\n");
    expect(withoutLeadingNavigation(markdown)).toBe(
      [abstract, "| Comments: | 15 pages, 5 figures |"].join("\n\n"),
    );
    // Separators between them, and up to three such lines.
    expect(
      withoutLeadingNavigation(
        [
          "[Home](https://a.example/) | [News](https://a.example/n) | [Sport](https://a.example/s)",
          "[Share](https://a.example/sh)  [Print](https://a.example/p)",
          abstract,
        ].join("\n\n"),
      ),
    ).toBe(abstract);
  });

  test("what may be content stays", () => {
    for (const markdown of [
      // One link alone: the article's own title or a real reference.
      `[Attention Is All You Need](https://arxiv.org/abs/1706.03762)\n\n${abstract}`,
      // Words besides the links.
      `See [the PDF](https://a.example/p) and [the code](https://a.example/c).\n\n${abstract}`,
      // A link text too long for a menu item.
      `[A survey of attention mechanisms in neural networks](https://a.example/1) [More](https://a.example/2)\n\n${abstract}`,
      // Links further down.
      `${abstract}\n\n[View PDF](https://a.example/p) [HTML](https://a.example/h)`,
      // A byline of linked names between dots or commas (review of this package, 7).
      `[Alice Smith](https://a.example/alice) · [Bob Jones](https://a.example/bob)\n\n${abstract}`,
      `[Alice Smith](https://a.example/alice), [Bob Jones](https://a.example/bob)\n\n${abstract}`,
      // Nothing but links: never the whole text.
      "[View PDF](https://a.example/p) [HTML](https://a.example/h)",
    ]) {
      expect(withoutLeadingNavigation(markdown)).toBe(markdown);
    }
  });

  test("a long first paragraph is no menu, and is looked at in linear time (review, 2)", () => {
    for (const block of [
      "\\[".repeat(100_000),
      "[a](x".repeat(40_000),
      "[".repeat(200_000),
    ]) {
      const markdown = `${block}\n\n${abstract}`;
      const started = performance.now();
      expect(withoutLeadingNavigation(markdown)).toBe(markdown);
      expect(performance.now() - started).toBeLessThan(100);
    }
  });

  test("in the conversion: an arXiv abstract page starts with the abstract", () => {
    // The shape of https://arxiv.org/abs/1706.03762 (2026-12-02), shortened.
    const html = `<html><head><title>[1706.03762] Attention Is All You Need</title></head>
      <body><div id="content-inner"><div id="abs">
        <div class="dateline">[Submitted on 12 Jun 2017 (<a href="https://arxiv.org/abs/1706.03762v1">v1</a>)]</div>
        <h1 class="title mathjax"><span class="descriptor">Title:</span>Attention Is All You Need</h1>
        <div class="authors"><span class="descriptor">Authors:</span><a href="https://arxiv.org/search/cs?query=Vaswani">Ashish Vaswani</a></div>
        <a class="mobile-submission-download" href="/pdf/1706.03762">View PDF</a>
        <a class="mobile-submission-download" href="https://arxiv.org/html/1706.03762v7">HTML (experimental)</a>
        <blockquote class="abstract mathjax"><span class="descriptor">Abstract:</span>${"The dominant sequence transduction models are based on recurrent networks. ".repeat(8)}</blockquote>
        <div class="metatable"><table><tr><td>Comments:</td><td>15 pages, 5 figures</td></tr></table></div>
      </div></div></body></html>`;
    const { markdown } = htmlToMarkdown(html, "https://arxiv.org/abs/1706.03762");
    expect(markdown).not.toContain("View PDF");
    expect(markdown).toStartWith("> Abstract:The dominant sequence");
  });
});
