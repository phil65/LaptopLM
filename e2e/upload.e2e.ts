import type { Page } from "@playwright/test";

import { expect, test } from "./fixtures";

// The upload and file routes through the real server: the session check, the proxy and
// the headers as a browser gets them (the logic itself: src/lib/sources/files.test.ts).

const PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
);

async function guestNotebook(page: Page): Promise<string> {
  await page.goto("/sign-in");
  await page.getByRole("button", { name: "Try as guest" }).click();
  await expect(page).toHaveURL("/");
  await page.getByRole("button", { name: "New notebook" }).first().click();
  await expect(page).toHaveURL(/\/notebooks\/[0-9a-f-]{36}$/);
  return new URL(page.url()).pathname.split("/").at(-1)!;
}

test("a guest uploads a PDF and downloads it; nobody else can", async ({
  page,
  browser,
}) => {
  const notebookId = await guestNotebook(page);
  const uploadUrl = `/api/notebooks/${notebookId}/sources/upload`;

  const created = await page.request.post(uploadUrl, {
    multipart: {
      file: {
        name: "Plate tectonics – Überblick.pdf",
        mimeType: "text/html",
        buffer: PDF,
      },
    },
  });
  expect(created.status()).toBe(201);
  const source = await created.json();
  expect(source).toMatchObject({
    notebookId,
    kind: "file",
    status: "queued",
    title: "Plate tectonics – Überblick.pdf",
    // The bytes decide, not the part's claimed type.
    contentType: "application/pdf",
    size: PDF.length,
  });

  const refused = await page.request.post(uploadUrl, {
    multipart: {
      file: {
        name: "slides.pptx",
        mimeType: "application/zip",
        buffer: Buffer.from("PK\x03\x04junk"),
      },
    },
  });
  expect(refused.status()).toBe(415);
  expect(await refused.json()).toMatchObject({ error: "unsupported-type" });

  // A page elsewhere posting with the guest's cookie (CSRF).
  const crossSite = await page.request.post(uploadUrl, {
    headers: { origin: "https://evil.example" },
    multipart: { file: { name: "x.pdf", mimeType: "application/pdf", buffer: PDF } },
  });
  expect(crossSite.status()).toBe(403);
  expect(await crossSite.json()).toMatchObject({ error: "forbidden" });

  // From the page itself, as the app's UI will: the browser adds our own Origin.
  const fromPage = await page.evaluate(async (url) => {
    const form = new FormData();
    form.append("file", new File(["%PDF-1.4\n%%EOF\n"], "from-page.pdf"));
    const response = await fetch(url, { method: "POST", body: form });
    return response.status;
  }, uploadUrl);
  expect(fromPage).toBe(201);

  const file = await page.request.get(`/api/files/${source.id}`);
  expect(file.status()).toBe(200);
  expect(file.headers()).toMatchObject({
    "content-type": "application/pdf",
    "content-disposition":
      `attachment; filename="Plate tectonics _ _berblick.pdf"; ` +
      `filename*=UTF-8''Plate%20tectonics%20%E2%80%93%20%C3%9Cberblick.pdf`,
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store",
  });
  expect(await file.body()).toEqual(PDF);

  // Signed out: 401 from the proxy, before the route.
  const anonymous = await browser.newContext();
  expect((await anonymous.request.get(`/api/files/${source.id}`)).status()).toBe(401);
  // The upload route isn't behind the proxy (src/proxy.ts, STREAMED_BODY): its own
  // session check answers.
  const anonymousUpload = await anonymous.request.post(uploadUrl, {
    multipart: { file: { name: "x.pdf", mimeType: "application/pdf", buffer: PDF } },
  });
  expect(anonymousUpload.status()).toBe(401);
  expect(await anonymousUpload.json()).toMatchObject({ error: "unauthorized" });
  await anonymous.close();

  // Another guest: the same as a file or notebook that doesn't exist.
  const otherContext = await browser.newContext();
  const other = await otherContext.newPage();
  await guestNotebook(other);
  const theirs = await other.request.get(`/api/files/${source.id}`);
  expect(theirs.status()).toBe(404);
  expect(await theirs.json()).toEqual({ error: "not-found", message: "File not found" });
  const theirUpload = await other.request.post(uploadUrl, {
    multipart: { file: { name: "x.pdf", mimeType: "application/pdf", buffer: PDF } },
  });
  expect(theirUpload.status()).toBe(404);
  await otherContext.close();
});

const MB = 1024 * 1024;

const PDF_TAIL = Buffer.from("\nendstream\nendobj\ntrailer<</Root 1 0 R>>\n%%EOF\n");

function pdfHead(streamLength: number): Buffer {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n2 0 obj<</Length ${streamLength}>>stream\n`,
  );
}

// A PDF of about `size` bytes, made in memory (never a file in the repository): a catalog
// and one stream of padding. Only its first bytes decide its type (src/lib/sniff.ts), and
// nothing parses it here (no worker runs in E2E).
function largePdf(size: number): Buffer {
  const streamLength = size - 128;
  return Buffer.concat([
    pdfHead(streamLength),
    Buffer.alloc(streamLength, 0x20),
    PDF_TAIL,
  ]);
}

// Above the proxy's body buffer (proxyClientMaxBodySize, 10 MB) and within MAX_UPLOAD_MB
// (20): the route must get the whole body, so the proxy never runs for it.
test("uploads above 10 MB reach the route whole", async ({ page, baseURL }) => {
  const notebookId = await guestNotebook(page);
  const uploadUrl = `/api/notebooks/${notebookId}/sources/upload`;

  const pdf = largePdf(15 * MB);
  const created = await page.request.post(uploadUrl, {
    multipart: { file: { name: "large.pdf", mimeType: "application/pdf", buffer: pdf } },
  });
  expect(created.status()).toBe(201);
  expect(await created.json()).toMatchObject({
    contentType: "application/pdf",
    size: pdf.length,
  });

  // Above the cap, with a Content-Length: refused before the body is read.
  const tooLarge = await page.request.post(uploadUrl, {
    multipart: {
      file: {
        name: "too-large.pdf",
        mimeType: "application/pdf",
        buffer: largePdf(25 * MB),
      },
    },
  });
  expect(tooLarge.status()).toBe(413);
  expect(await tooLarge.json()).toMatchObject({ error: "too-large" });

  // Above the cap, chunked (no Content-Length): refused once the bytes pass the cap. A
  // proxy-buffered body would end at 10 MB and give a 400 for a cut-off upload.
  const boundary = "laptoplm-e2e-boundary";
  const parts = [
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; ` +
        `filename="chunked.pdf"\r\nContent-Type: application/pdf\r\n\r\n`,
    ),
    largePdf(25 * MB),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ];
  const body = Buffer.concat(parts);
  const cookies = await page.context().cookies();
  // Node's fetch: Playwright's request always sends a Content-Length. A streamed body
  // needs `duplex`, which the DOM's RequestInit type doesn't know yet.
  const init: RequestInit & { duplex: "half" } = {
    method: "POST",
    headers: {
      "content-type": `multipart/form-data; boundary=${boundary}`,
      cookie: cookies.map(({ name, value }) => `${name}=${value}`).join("; "),
    },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < body.length; at += MB) {
          controller.enqueue(body.subarray(at, at + MB));
        }
        controller.close();
      },
    }),
    duplex: "half",
  };
  // The server answers 413 and stops reading at the cap; with megabytes still unsent,
  // the socket may be reset before the client sees that answer. Either way the upload
  // was refused, which is what this checks.
  const chunked = await fetch(new URL(uploadUrl, baseURL), init).catch(
    (error: unknown) => {
      const code = (error as { cause?: { code?: string } }).cause?.code;
      expect(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"]).toContain(code);
      return null;
    },
  );
  if (chunked) {
    expect(chunked.status).toBe(413);
    expect(await chunked.json()).toMatchObject({ error: "too-large" });
  }
});
