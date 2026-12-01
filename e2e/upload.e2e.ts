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
