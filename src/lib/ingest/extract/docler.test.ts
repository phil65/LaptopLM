import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { convertResponse, json, startDoclerMock } from "../../../../test/docler-mock";
import {
  DOCLER_MAX_PAGES,
  MESSAGES,
  converterFor,
  createDoclerClient,
  hasText,
  isTimeout,
} from "./docler";
import { ExtractionError } from "./meta";

const FIXTURES = fileURLToPath(new URL("../../../../test/fixtures/", import.meta.url));

let mock: Awaited<ReturnType<typeof startDoclerMock>>;
let pdf: Uint8Array;

// The client logs what docler said; the tests check what the user gets.
const quiet = [
  spyOn(console, "warn").mockImplementation(() => {}),
  spyOn(console, "error").mockImplementation(() => {}),
];

beforeAll(async () => {
  mock = await startDoclerMock();
  pdf = new Uint8Array(await readFile(FIXTURES + "pages/front-matter.pdf"));
});
afterAll(async () => {
  for (const spy of quiet) spy.mockRestore();
  await mock.close();
});
beforeEach(() => {
  mock.requests.length = 0;
});

const client = (
  overrides: { token?: string; timeoutMs?: number; maxPages?: number } = {},
) => createDoclerClient({ url: mock.url, token: "secret-token", ...overrides });

async function failure(promise: Promise<unknown>): Promise<ExtractionError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ExtractionError) return error;
    throw error;
  }
  throw new Error("expected an ExtractionError");
}

describe("converterFor", () => {
  test("docling for PDFs, markitdown for Word and PowerPoint, nothing else", () => {
    expect(converterFor("pdf")).toBe("docling");
    expect(converterFor("docx")).toBe("markitdown");
    expect(converterFor("pptx")).toBe("markitdown");
    expect(converterFor("png")).toBeNull();
    expect(converterFor("html")).toBeNull();
  });
});

describe("convert: answers too large to read (security review INPUT-5)", () => {
  const big = JSON.stringify(convertResponse("A sentence of text. ".repeat(500)));

  test("streamed past the cap: refused without reading the rest", async () => {
    mock.reply((_request, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      // Chunked, no Content-Length: only the bytes read count.
      res.write(big.slice(0, 2000));
      res.end(big.slice(2000));
    });
    const error = await failure(
      createDoclerClient({ url: mock.url, maxResponseBytes: 4096 }).convert(pdf, "pdf"),
    );
    expect(error.message).toBe(MESSAGES.tooMuchText);
    expect(error.retryable).toBe(false);
  });

  test("declared past the cap: refused before reading", async () => {
    mock.reply((_request, res) => json(res, 200, JSON.parse(big)));
    const error = await failure(
      createDoclerClient({ url: mock.url, maxResponseBytes: 4096 }).convert(pdf, "pdf"),
    );
    expect(error.message).toBe(MESSAGES.tooMuchText);
  });

  test("within the cap: read as before", async () => {
    mock.reply((_request, res) => json(res, 200, JSON.parse(big)));
    const document = await createDoclerClient({
      url: mock.url,
      maxResponseBytes: big.length,
    }).convert(pdf, "pdf");
    expect(document.markdown).toStartWith("A sentence of text.");
  });
});

describe("convert", () => {
  test("sends the PDF to docling with the token, a neutral name and no images", async () => {
    const markdown = (
      await readFile(FIXTURES + "pages/front-matter.docler.txt", "utf8")
    ).toString();
    mock.reply((_request, res) =>
      json(
        res,
        200,
        convertResponse(markdown, {
          author: "A. Author",
          created: "2026-01-02T00:00:00",
        }),
      ),
    );
    const document = await client().convert(pdf, "pdf");
    expect(document).toEqual({
      converter: "docling",
      markdown,
      // docler's title is the file name it was sent: no title.
      title: null,
      author: "A. Author",
      created: "2026-01-02T00:00:00",
    });
    expect(mock.requests).toEqual([
      {
        path: "/v1/convert",
        authorization: "Bearer secret-token",
        // docling reads the first pages only (security review LIMITS-3).
        converter: `{"type":"docling","page_range":"1-${DOCLER_MAX_PAGES}"}`,
        images: "none",
        fileName: "source.pdf",
        fileType: "application/pdf",
        fileSize: pdf.length,
      },
    ]);
  });

  test("a Word file goes to markitdown; a real title is kept", async () => {
    mock.reply((_request, res) =>
      json(
        res,
        200,
        convertResponse("# Fixture\n\nA small document.", { title: "Report" }),
      ),
    );
    const document = await client().convert(new Uint8Array([1, 2, 3]), "docx");
    expect(document.converter).toBe("markitdown");
    expect(document.title).toBe("Report");
    expect(mock.requests[0]?.converter).toBe('{"type":"markitdown"}');
    expect(mock.requests[0]?.fileName).toBe("source.docx");
  });

  test("a PDF's pages are capped as configured; Office files have no page range", async () => {
    await client({ maxPages: 3 }).convert(pdf, "pdf");
    await client({ maxPages: 3 }).convert(new Uint8Array([1, 2, 3]), "pptx");
    expect(mock.requests.map((request) => request.converter)).toEqual([
      '{"type":"docling","page_range":"1-3"}',
      '{"type":"markitdown"}',
    ]);
  });

  test("no Authorization header without a token", async () => {
    await client({ token: undefined }).convert(pdf, "pdf");
    expect(mock.requests[0]?.authorization).toBeUndefined();
  });

  test("a PDF without text: its own message", async () => {
    mock.reply((_request, res) =>
      json(
        res,
        200,
        convertResponse(
          '<!-- docler:page_break {"next_page":1} -->\n\n  \n<!-- docler:page_break {"next_page":2} -->',
        ),
      ),
    );
    const error = await failure(client().convert(pdf, "pdf"));
    expect(error.message).toBe(MESSAGES.noTextPdf);
    expect(error.retryable).toBe(false);
    const office = await failure(client().convert(pdf, "docx"));
    expect(office.message).toBe(MESSAGES.noText);
  });

  test.each([
    [503, MESSAGES.busy, true],
    [429, MESSAGES.busy, true],
    [502, MESSAGES.busy, true],
    [401, MESSAGES.unavailable, true],
    [413, MESSAGES.tooLarge, false],
    [500, MESSAGES.damaged, false],
    [400, MESSAGES.damaged, false],
    [422, MESSAGES.damaged, false],
  ])("HTTP %d: %s", async (status, message, retryable) => {
    mock.reply((_request, res) =>
      json(res, status, { detail: "Error during conversion: /app/x" }),
    );
    const error = await failure(client().convert(pdf, "pdf"));
    expect(error.message).toBe(message);
    expect(error.retryable).toBe(retryable);
    // docler's detail stays in the log, never in the user's message.
    expect(error.message).not.toContain("/app");
  });

  test("an encrypted PDF", async () => {
    mock.reply((_request, res) =>
      json(res, 400, { detail: "Error during conversion: PDF requires a password" }),
    );
    expect((await failure(client().convert(pdf, "pdf"))).message).toBe(
      MESSAGES.protected,
    );
  });

  test("an encrypted PDF, with a long error body (review of the M7 fixes)", async () => {
    const body = JSON.stringify({
      detail: "Error during conversion: PDF requires a password",
      traceback: "x".repeat(5000),
    });
    mock.reply((_request, res) => {
      res.writeHead(400, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
      });
      res.end(body);
    });
    expect((await failure(client().convert(pdf, "pdf"))).message).toBe(
      MESSAGES.protected,
    );
  });

  test("an answer in another shape", async () => {
    mock.reply((_request, res) => json(res, 200, { markdown: "# Text" }));
    const error = await failure(client().convert(pdf, "pdf"));
    expect(error.message).toBe(MESSAGES.unavailable);
    expect(error.retryable).toBe(true);
  });

  test("times out", async () => {
    mock.reply(() => {
      // Never answers.
    });
    const error = await failure(client({ timeoutMs: 100 }).convert(pdf, "pdf"));
    expect(error.message).toBe(MESSAGES.timeout);
    expect(isTimeout(error)).toBe(true);
    expect(isTimeout(new ExtractionError(MESSAGES.damaged))).toBe(false);
  });

  test("the caller's cancellation goes up as its own reason", async () => {
    mock.reply(() => {
      // Never answers.
    });
    const controller = new AbortController();
    const reason = new Error("job cancelled");
    setTimeout(() => controller.abort(reason), 50);
    await expect(
      client().convert(pdf, "pdf", { signal: controller.signal }),
    ).rejects.toBe(reason);
  });

  test("docler not reachable: busy, retried", async () => {
    const down = createDoclerClient({ url: "http://127.0.0.1:1" });
    const error = await failure(down.convert(pdf, "pdf"));
    expect(error.message).toBe(MESSAGES.busy);
    expect(error.retryable).toBe(true);
  });

  test("types docler doesn't get are refused before any request", async () => {
    const error = await failure(client().convert(pdf, "png"));
    expect(error.message).toBe(MESSAGES.unsupported);
    expect(mock.requests).toHaveLength(0);
  });
});

describe("hasText", () => {
  test("markers and whitespace alone are no text", () => {
    expect(hasText('<!-- docler:page_break {"next_page":1} -->\n\n')).toBe(false);
    expect(hasText('<!-- docler:page_break {"next_page":1} -->\nWords')).toBe(true);
  });
});
