import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

import { createAi } from "@/lib/ai";
import { mockModels } from "@/lib/ai/mock";
import type { Transport } from "@/lib/fetch/guarded";
import { guardedFetch } from "@/lib/fetch/guarded";
import { pageMap } from "@/lib/ingest/pages";

import { convertResponse, json, startDoclerMock } from "../../../../test/docler-mock";
import { createDoclerClient } from "./docler";
import type { ExtractOptions } from "./index";
import {
  ExtractionError,
  MAX_SOURCE_CHARS,
  TOO_COMPLEX,
  TOO_LONG,
  extract,
  documentTitle,
  firstHeading,
  markdownTitle,
  pageCountOf,
} from "./index";
import { NEEDS_JAVASCRIPT, TOO_LARGE } from "./url";

const FIXTURES = fileURLToPath(new URL("../../../../test/fixtures/", import.meta.url));

// The web: a local server, reached through the guarded fetch's test seam (it resolves
// site.test to it and allows its loopback address).
type Handler = (req: IncomingMessage, res: ServerResponse) => void;
const routes = new Map<string, Handler>();
const web = createServer((req, res) => {
  const handler = routes.get(req.url ?? "");
  if (handler) handler(req, res);
  else res.writeHead(404).end("missing");
});
let port = 0;
const transport: Transport = {
  resolve: async () => [{ address: "127.0.0.1", family: 4 }],
  isAllowed: (address) => address === "127.0.0.1",
  timeoutMs: 2000,
};
function serve(
  path: string,
  contentType: string,
  body: string | Uint8Array,
  status = 200,
) {
  routes.set(path, (_req, res) => {
    res.writeHead(status, { "content-type": contentType }).end(body);
  });
  return `http://site.test:${port}${path}`;
}

let docler: Awaited<ReturnType<typeof startDoclerMock>>;
let pdf: Uint8Array;
let doclerMarkdown: string;
let options: ExtractOptions;

beforeAll(async () => {
  await new Promise<void>((resolve) => web.listen(0, "127.0.0.1", resolve));
  port = (web.address() as AddressInfo).port;
  docler = await startDoclerMock();
  pdf = new Uint8Array(await readFile(FIXTURES + "pages/front-matter.pdf"));
  doclerMarkdown = await readFile(FIXTURES + "pages/front-matter.docler.txt", "utf8");
  const ai = createAi(mockModels());
  options = {
    fetch: (url, rest) => guardedFetch(url, rest, transport),
    docler: createDoclerClient({ url: docler.url, token: "token" }),
    generate: ai.generateText.bind(ai),
  };
});
afterAll(async () => {
  web.closeAllConnections();
  web.close();
  await docler.close();
});
beforeEach(() => {
  docler.requests.length = 0;
  docler.reply((_request, res) => json(res, 200, convertResponse(doclerMarkdown)));
});

// pdf.js waiting for good on a crafted PDF.
const stalled = () => new Promise<never>(() => {});

describe("extract: files", () => {
  test("a small PDF through docler: Markdown with page markers, pages, labels", async () => {
    const result = await extract(
      { kind: "file", bytes: pdf, contentType: "application/pdf" },
      options,
    );
    expect(docler.requests).toHaveLength(1);
    expect(docler.requests[0]?.converter).toBe('{"type":"docling","page_range":"1-300"}');
    // The markers stay for the chunker's page map (task 1.4).
    expect(result.markdown).toContain('<!-- docler:page_break {"next_page":6} -->');
    expect(pageMap(result.markdown).pages.at(-1)?.page).toBe(6);
    expect(result.meta).toEqual({
      // docler's title was its file name; the first heading stands in.
      title: "Cover",
      author: null,
      site: null,
      publishedAt: null,
      language: null,
      contentType: "application/pdf",
      pageCount: 6,
      extraction: "docler:docling",
      finalUrl: null,
    });
    expect(result.pageLabels).toEqual(["Cover", "ii", "iii", "1", "2", "3"]);
  });

  test("a Word file through markitdown, no page count", async () => {
    docler.reply((_request, res) =>
      json(
        res,
        200,
        convertResponse("# Fixture\n\nA small document.", {
          title: "Report",
          author: "Ann",
        }),
      ),
    );
    const bytes = new Uint8Array(await readFile(FIXTURES + "sniff/document.docx"));
    const result = await extract(
      {
        kind: "file",
        bytes,
        contentType:
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      },
      options,
    );
    expect(result.markdown).toBe("# Fixture\n\nA small document.");
    expect(result.meta).toMatchObject({
      title: "Report",
      author: "Ann",
      pageCount: null,
      extraction: "docler:markitdown",
    });
    expect(result.pageLabels).toBeUndefined();
  });

  test("an image through Gemini (mock models)", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
    const result = await extract(
      { kind: "file", bytes: png, contentType: "image/png" },
      options,
    );
    expect(result.markdown).toBe("Mock response from mock-fast.");
    expect(result.meta.extraction).toBe("gemini");
    expect(result.meta.contentType).toBe("image/png");
    expect(docler.requests).toHaveLength(0);
  });

  test("a type that isn't an upload's", async () => {
    await expect(
      extract({ kind: "file", bytes: pdf, contentType: "application/zip" }, options),
    ).rejects.toBeInstanceOf(ExtractionError);
  });
});

describe("extract: review fixes", () => {
  test("an empty /Title doesn't hide the first heading (review 8)", async () => {
    docler.reply((_request, res) =>
      json(res, 200, convertResponse(doclerMarkdown, { title: "  " })),
    );
    const result = await extract(
      { kind: "file", bytes: pdf, contentType: "application/pdf" },
      options,
    );
    expect(result.meta.title).toBe("Cover");
  });

  test("an editor's placeholder title gives way to the first heading (task 6.4)", async () => {
    docler.reply((_request, res) =>
      json(
        res,
        200,
        convertResponse("## **The AI Act in brief**\n\nIt applies from 2026.", {
          title: "Microsoft Word - draft_v3.docx",
        }),
      ),
    );
    const result = await extract(
      { kind: "file", bytes: pdf, contentType: "application/pdf" },
      options,
    );
    expect(result.meta.title).toBe("The AI Act in brief");
  });

  test("titles that say nothing", () => {
    for (const title of [
      "Microsoft Word - report.docx",
      "Microsoft PowerPoint - deck",
      "PowerPoint Presentation",
      "Untitled",
      "untitled document",
      "Untitled 2",
      "Presentation1",
      "report_final.pdf",
      "Abstract",
      "Table of Contents",
      "1. Introduction",
      "**Executive summary**",
      "12",
      " ",
      null,
      undefined,
    ]) {
      expect(documentTitle(title)).toBeNull();
    }
    expect(documentTitle("**Guidelines on prohibited AI practices**")).toBe(
      "Guidelines on prohibited AI practices",
    );
    expect(documentTitle("Cover")).toBe("Cover");
    // Real titles that only look like the placeholders, and emphasis inside (review 6.4).
    expect(documentTitle("Microsoft Excel 365 Formulas Guide")).toBe(
      "Microsoft Excel 365 Formulas Guide",
    );
    expect(documentTitle("Untitled Goose Game: Design Postmortem")).toBe(
      "Untitled Goose Game: Design Postmortem",
    );
    expect(documentTitle("Notes on *Homo sapiens*")).toBe("Notes on *Homo sapiens*");
    expect(documentTitle("Using **Docling**")).toBe("Using **Docling**");
    expect(documentTitle("Guide to `useSyncExternalStore`")).toBe(
      "Guide to `useSyncExternalStore`",
    );
    expect(documentTitle("_**The AI Act**_")).toBe("The AI Act");
    expect(documentTitle("Summary of the AI Act")).toBe("Summary of the AI Act");
  });

  test("docler's failure is the one the user sees, also beside the labels", async () => {
    using _ = spyOn(console, "warn").mockImplementation(() => {});
    docler.reply((_request, res) => json(res, 503, { detail: "busy" }));
    // Not a PDF pdf.js can read: the labels fail too, quietly.
    const broken = new TextEncoder().encode("%PDF-1.7\nbroken");
    for (const bytes of [pdf, broken]) {
      const error = await extract(
        { kind: "file", bytes, contentType: "application/pdf" },
        options,
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ExtractionError);
      expect((error as ExtractionError).message).toBe(
        "The converter is busy, try again.",
      );
    }
  });

  test("labels that never come: a bounded wait, and a cancellation ends it (M1 review)", async () => {
    const input = { kind: "file" as const, bytes: pdf, contentType: "application/pdf" };
    const begun = Date.now();
    const result = await extract(input, {
      ...options,
      pageLabels: stalled,
      labelsTimeoutMs: 50,
    });
    expect(Date.now() - begun).toBeLessThan(2000);
    expect(result.pageLabels).toBeUndefined();
    expect(result.meta.pageCount).toBe(6);

    const cancel = new AbortController();
    const reason = new Error("lease lost");
    const pending = extract(input, {
      ...options,
      signal: cancel.signal,
      pageLabels: async () => {
        // docler is done by then (it answers at once); the job is cancelled.
        setTimeout(() => cancel.abort(reason), 100);
        return stalled();
      },
    }).catch((e: unknown) => e);
    expect(await pending).toBe(reason);
  });

  test("Gemini's Markdown is sanitized (review 4)", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
    const result = await extract(
      { kind: "file", bytes: png, contentType: "image/png" },
      {
        ...options,
        generate: async () =>
          "# Slide\n\n![diagram](https://attacker.example/pixel.png) [click](javascript:alert(1))",
      },
    );
    expect(result.markdown).toBe("# Slide\n\ndiagram click");
  });

  test("a text URL's Markdown is sanitized (review 4)", async () => {
    const url = serve(
      "/evil.md",
      "text/plain",
      "# Notes\n\n![x](https://attacker.example/p.png) and [ok](https://example.org/)",
    );
    const result = await extract({ kind: "url", url }, options);
    expect(result.markdown).toBe("# Notes\n\nx and [ok](https://example.org/)");
  });

  test("the user's own text stays as it is", async () => {
    const text = "My note ![x](https://example.org/x.png)";
    expect((await extract({ kind: "text", text })).markdown).toBe(text);
  });

  test("a 5 MB one-line Markdown file: its title is read from the start (review 2)", () => {
    const huge = `# ${"A".repeat(5 * 1024 * 1024)}`;
    const started = performance.now();
    const title = markdownTitle(huge);
    expect(performance.now() - started).toBeLessThan(50);
    expect(title!.length).toBeLessThanOrEqual(4096);
  });
});

// A PDF whose page tree claims `pages` pages (one leaf, shared) and whose /PageLabels ask
// for Roman numerals from `start`: pdf.js writes `start / 1000` Ms per page.
function labelBomb(pages: number, start: number): Uint8Array {
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R /PageLabels << /Nums [0 << /S /R /St ${start} >>] >> >>`,
    `<< /Type /Pages /Count ${pages} /Kids [${"3 0 R ".repeat(pages)}] >>`,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>",
  ];
  let out = "%PDF-1.7\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("");
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

// Counts timer ticks while `run` runs: work in the test's own thread would stop them.
async function ticking<T>(run: () => Promise<T>): Promise<{ result: T; ticks: number }> {
  let ticks = 0;
  const ticker = setInterval(() => ticks++, 20);
  try {
    return { result: await run(), ticks };
  } finally {
    clearInterval(ticker);
  }
}

const failed = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected an ExtractionError");
    },
    (error: unknown) => error as ExtractionError,
  );

describe("extract: parsing in child processes (security review INPUT-2 to 5)", () => {
  test("Markdown that takes micromark's memory fails the source, not the worker", async () => {
    using _ = spyOn(console, "warn").mockImplementation(() => {});
    // 10 KB of nested quotes: over a gigabyte in micromark within a second.
    const url = serve("/quotes.md", "text/plain", ">".repeat(10_000) + " [a](x)");
    const { result: error, ticks } = await ticking(() =>
      failed(
        extract(
          { kind: "url", url },
          { ...options, isolation: { maxRssBytes: 256 * 1024 * 1024 } },
        ),
      ),
    );
    expect(error).toBeInstanceOf(ExtractionError);
    expect(error.message).toBe(TOO_COMPLEX);
    expect(error.retryable).toBe(false);
    expect(ticks).toBeGreaterThan(5);
  });

  test("Markdown that takes micromark long fails at the timeout", async () => {
    using _ = spyOn(console, "warn").mockImplementation(() => {});
    const url = serve("/slow.md", "text/plain", ">".repeat(5000) + " [a](x)");
    const error = await failed(
      extract({ kind: "url", url }, { ...options, isolation: { timeoutMs: 200 } }),
    );
    expect(error.message).toBe(TOO_COMPLEX);
  });

  test("a page that keeps Readability busy fails at the timeout", async () => {
    using _ = spyOn(console, "warn").mockImplementation(() => {});
    // Within the DOM limits: 480 levels around 1,000 paragraphs take Readability 20 s.
    const html = `<html><body>${"<div>".repeat(480)}${"<p>Some words in a paragraph.</p>".repeat(1000)}${"</div>".repeat(480)}</body></html>`;
    const url = serve("/deep.html", "text/html", html);
    const { result: error, ticks } = await ticking(() =>
      failed(
        extract({ kind: "url", url }, { ...options, isolation: { timeoutMs: 1000 } }),
      ),
    );
    expect(error.message).toBe(TOO_LARGE);
    expect(ticks).toBeGreaterThan(10);
  });

  test(`more than ${MAX_SOURCE_CHARS} characters of text fail as too long`, async () => {
    const url = serve(
      "/long.txt",
      "text/plain",
      "word ".repeat(MAX_SOURCE_CHARS / 5 + 1),
    );
    const error = await failed(extract({ kind: "url", url }, options));
    expect(error.message).toBe(TOO_LONG);
  });

  test("page labels that take pdf.js' memory are left out; the PDF converts", async () => {
    using _ = spyOn(console, "warn").mockImplementation(() => {});
    // 3 KB: pdf.js builds 500 labels of 100,000 Ms each (400 MB).
    const bytes = labelBomb(500, 100_000_000);
    const result = await extract(
      { kind: "file", bytes, contentType: "application/pdf" },
      { ...options, isolation: { maxRssBytes: 200 * 1024 * 1024 } },
    );
    expect(result.pageLabels).toBeUndefined();
    expect(result.meta.pageCount).toBe(6);
  });

  test("the labels are stopped when docler fails", async () => {
    using _ = spyOn(console, "warn").mockImplementation(() => {});
    docler.reply((_request, res) => json(res, 503, { detail: "busy" }));
    let stopped: AbortSignal | undefined;
    const error = await failed(
      extract(
        { kind: "file", bytes: pdf, contentType: "application/pdf" },
        {
          ...options,
          pageLabels: (_pdf, signal) => {
            stopped = signal;
            return stalled();
          },
        },
      ),
    );
    expect(error.message).toBe("The converter is busy, try again.");
    expect(stopped?.aborted).toBe(true);
  });
});

describe("extract: text", () => {
  test("as is: trimmed, line endings normalized", async () => {
    const result = await extract({ kind: "text", text: "\r\n  Notes\r\n\r\n- one\r\n" });
    expect(result.markdown).toBe("Notes\n\n- one");
    expect(result.meta).toMatchObject({ extraction: "text", contentType: "text/plain" });
  });

  test("empty text fails", async () => {
    await expect(extract({ kind: "text", text: " \n\t " })).rejects.toThrow(
      "This text is empty.",
    );
  });
});

describe("extract: URLs", () => {
  test("an article through Readability", async () => {
    const url = serve(
      "/article",
      "text/html; charset=utf-8",
      await readFile(FIXTURES + "extract/article.html", "utf8"),
    );
    const result = await extract({ kind: "url", url }, options);
    expect(result.markdown).toContain("Tidal turbines have been tested");
    expect(result.meta).toEqual({
      title: "Tidal Power in the North Sea",
      author: "Mara Lindqvist",
      site: "Coastal Review",
      publishedAt: "2026-11-03",
      language: "en-GB",
      contentType: "text/html",
      pageCount: null,
      extraction: "readability",
      finalUrl: url,
    });
  });

  test("a page that needs JavaScript", async () => {
    const url = serve(
      "/app",
      "text/html",
      await readFile(FIXTURES + "extract/js-only.html", "utf8"),
    );
    await expect(extract({ kind: "url", url }, options)).rejects.toThrow(
      NEEDS_JAVASCRIPT,
    );
  });

  test("the bot check's HTTP 202 counts as a page that needs JavaScript", async () => {
    const url = serve(
      "/waf",
      "text/html",
      await readFile(FIXTURES + "extract/waf-challenge.html", "utf8"),
      202,
    );
    await expect(extract({ kind: "url", url }, options)).rejects.toThrow(
      NEEDS_JAVASCRIPT,
    );
  });

  test("a text URL, as is; a Markdown heading is its title", async () => {
    const url = serve(
      "/notes.md",
      "text/plain",
      "# Field notes\r\n\r\nShort, and fine.\r\n",
    );
    const result = await extract({ kind: "url", url }, options);
    expect(result.markdown).toBe("# Field notes\n\nShort, and fine.");
    expect(result.meta).toMatchObject({
      title: "Field notes",
      site: "site.test",
      contentType: "text/plain",
      extraction: "text",
      finalUrl: url,
    });
  });

  test("a PDF behind a URL (whatever its Content-Type says) goes to docler", async () => {
    const url = serve("/paper", "/", pdf);
    const result = await extract({ kind: "url", url }, options);
    expect(docler.requests).toHaveLength(1);
    expect(result.meta).toMatchObject({
      contentType: "application/pdf",
      extraction: "docler:docling",
      pageCount: 6,
      site: "site.test",
      finalUrl: url,
    });
    expect(result.pageLabels).toHaveLength(6);
  });

  test("a refused fetch is the source's error", async () => {
    const url = serve("/gone", "text/html", "gone", 404);
    const error = await extract({ kind: "url", url }, options).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ExtractionError);
    expect((error as ExtractionError).message).toBe(
      "The site answered with an error (HTTP 404).",
    );
    expect((error as ExtractionError).retryable).toBe(false);
  });
});

describe("helpers", () => {
  test("pageCountOf: the highest marker", () => {
    expect(pageCountOf(doclerMarkdown)).toBe(6);
    expect(pageCountOf("no markers")).toBeNull();
    expect(pageCountOf('<!-- docler:page_break {"next_page":9999999} -->')).toBeNull();
  });

  test("firstHeading and markdownTitle", () => {
    expect(firstHeading("Licence text.\n\n## Attention Is All You Need\n\nBody")).toBe(
      "Attention Is All You Need",
    );
    expect(firstHeading(`${"x".repeat(4000)}\n# Late`)).toBeNull();
    expect(markdownTitle("\n# Title\ntext")).toBe("Title");
    expect(markdownTitle("text\n# Title")).toBeNull();
  });
});
