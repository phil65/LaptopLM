import type { Page } from "@playwright/test";

import { expect, guestNotebook, test } from "./fixtures";

// The sources panel through the real server and worker (scripts/e2e.ts runs it with mock
// models and a docler mock): adding sources, their ingestion as the list polls it, the
// source view, and the notebook summary in the chat column. The mock models answer
// "Mock summary", "Mock topics 1", "Mock questions 1", "Mock title" (src/lib/ai/mock.ts).

// Ingestion runs in the worker: a few seconds for each, polled every 2.
const INGESTED = { timeout: 30_000 };

const PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
);

function panels(page: Page) {
  return {
    sources: page.getByRole("region", { name: "Sources" }),
    chat: page.getByRole("region", { name: "Chat" }),
  };
}

test("a text source becomes ready, opens with its guide, and the notebook gets a summary", async ({
  page,
}) => {
  await guestNotebook(page);
  const { sources, chat } = panels(page);

  await expect(sources.getByText("Saved sources appear here")).toBeVisible();
  await expect(chat.getByText("Add a source to get started")).toBeVisible();

  await sources.getByRole("button", { name: "Add sources" }).click();
  const dialog = page.getByRole("dialog", { name: "Add sources" });
  await dialog.getByRole("tab", { name: "Text" }).click();
  // Nothing to add without text, a title alone or blanks (issue #5).
  const add = dialog.getByRole("button", { name: "Add", exact: true });
  await expect(add).toBeDisabled();
  await dialog.getByLabel("Title (optional)").fill("Plate tectonics");
  const textField = dialog.getByRole("textbox", { name: "Text", exact: true });
  await textField.fill("  \n ");
  await expect(add).toBeDisabled();
  await textField.fill(
    "The lithosphere is broken into plates that move over the mantle.",
  );
  await add.click();
  await expect(dialog).toBeHidden();

  // Ready: its checkbox can be used (disabled while it's queued or processing).
  const row = sources.getByRole("listitem").filter({ hasText: "Plate tectonics" });
  await expect(row.getByRole("checkbox", { name: "Use Plate tectonics" })).toBeEnabled(
    INGESTED,
  );
  await expect(row.getByRole("checkbox", { name: "Use Plate tectonics" })).toBeChecked();

  await row.getByRole("button", { name: "Plate tectonics", exact: true }).click();
  const view = sources.getByRole("article", { name: "Plate tectonics" });
  await expect(view.getByRole("heading", { name: "Plate tectonics" })).toBeVisible();
  const guide = view.getByRole("region", { name: "Source guide" });
  await expect(guide).toContainText("Mock summary");
  const topic = guide.getByRole("button", { name: "Mock topics 1" });
  await expect(topic).toBeVisible();
  await expect(view.getByRole("region", { name: "Full text" })).toContainText(
    "The lithosphere is broken into plates",
  );

  // A topic becomes the chat input's draft, not sent.
  await topic.click();
  await expect(page.getByText("Saved for the chat")).toBeVisible();
  await expect(chat.getByRole("textbox", { name: "Ask about your sources" })).toHaveValue(
    "Tell me about Mock topics 1",
  );

  await sources.getByRole("button", { name: "Back to sources" }).click();
  await expect(row).toBeVisible();

  const summary = chat.getByRole("article", { name: "Notebook summary" });
  await expect(summary).toContainText("Mock summary", INGESTED);
  const question = chat.getByRole("button", { name: "Mock questions 1" });
  await expect(question).toBeVisible();
  // The summary named the untitled notebook; the header follows without a reload.
  await expect(page.getByRole("textbox", { name: "Notebook title" })).toHaveValue(
    "Mock title",
  );

  // The home card: the new title and the real count.
  await page.getByRole("link", { name: "Back to notebooks" }).click();
  await expect(page.getByRole("link", { name: /Mock title/ })).toContainText("1 source");
});

test("errors per URL line and per file; a PDF is converted; a dropped file uploads", async ({
  page,
}) => {
  await guestNotebook(page);
  const { sources } = panels(page);

  await sources.getByRole("button", { name: "Add sources" }).click();
  const dialog = page.getByRole("dialog", { name: "Add sources" });
  await dialog.getByRole("tab", { name: "Websites" }).click();
  await dialog
    .getByLabel("Website URLs")
    .fill("https://example.com/article\n\nftp://example.com/file");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  // Numbered as typed, blank lines included; nothing is added.
  await expect(
    dialog.getByText("Line 3: Enter a URL starting with http(s)://"),
  ).toBeVisible();
  await expect(dialog.getByText(/^Line 1/)).toHaveCount(0);
  // A local address is refused as it's added, not fetched and failed (exploration F13).
  await dialog.getByLabel("Website URLs").fill("http://localhost:3000/admin");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(
    dialog.getByText("Line 1: Local and private addresses aren't allowed."),
  ).toBeVisible();

  await dialog.getByRole("tab", { name: "Upload" }).click();
  await dialog.getByLabel("Choose files to upload").setInputFiles([
    { name: "Field report.pdf", mimeType: "application/pdf", buffer: PDF },
    // A text file is taken as text (exploration F13), a CSV isn't.
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("plain text") },
    { name: "data.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2") },
    // A PDF by name only: the server sniffs the bytes and refuses it as damaged.
    { name: "fake.pdf", mimeType: "application/pdf", buffer: Buffer.from("not a pdf") },
  ]);
  const uploads = dialog.getByRole("list", { name: "Uploads" });
  const uploaded = uploads.getByRole("listitem");
  await expect(uploaded.filter({ hasText: "Field report.pdf" })).toContainText("Added");
  await expect(uploaded.filter({ hasText: "notes.txt" })).toContainText("Added");
  await expect(uploaded.filter({ hasText: "data.csv" })).toContainText(
    "Upload a PDF, Word or PowerPoint file",
  );
  await expect(uploaded.filter({ hasText: "fake.pdf" }).getByRole("alert")).toHaveText(
    /This file isn't a readable PDF\. It may be damaged\./,
  );
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // The docler mock converts it.
  const row = sources.getByRole("listitem").filter({ hasText: "Field report.pdf" });
  await expect(row.getByRole("checkbox", { name: "Use Field report.pdf" })).toBeEnabled(
    INGESTED,
  );
  await expect(sources.getByRole("listitem").filter({ hasText: "fake.pdf" })).toHaveCount(
    0,
  );
  const text = sources.getByRole("listitem").filter({ hasText: "notes.txt" });
  await expect(text.getByRole("checkbox", { name: /^Use notes/ })).toBeEnabled(INGESTED);
  await row.getByRole("button", { name: "Field report.pdf", exact: true }).click();
  const view = sources.getByRole("article", { name: "Field report.pdf" });
  await expect(view.getByRole("region", { name: "Full text" })).toContainText(
    "Converted document",
  );
  await expect(view.getByText("PDF", { exact: true })).toBeVisible();
  const download = view.getByRole("link", { name: "Download" });
  await expect(download).toHaveAttribute("href", /^\/api\/files\/[0-9a-f-]{36}$/);
  const file = await page.request.get((await download.getAttribute("href"))!);
  expect(await file.body()).toEqual(PDF);
  await sources.getByRole("button", { name: "Back to sources" }).click();

  // Dropped onto the panel: the drop zone shows while dragging, the upload starts.
  const files = await page.evaluateHandle(() => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File(["%PDF-1.4\n%dropped\n%%EOF\n"], "Dropped.pdf", {
        type: "application/pdf",
      }),
    );
    return transfer;
  });
  await sources.dispatchEvent("dragenter", { dataTransfer: files });
  await expect(sources.getByText("Drop files to add them")).toBeVisible();
  await sources.dispatchEvent("drop", { dataTransfer: files });
  await expect(sources.getByText("Drop files to add them")).toBeHidden();
  await expect(
    dialog.getByRole("list", { name: "Uploads" }).getByRole("listitem").filter({
      hasText: "Dropped.pdf",
    }),
  ).toContainText("Added");
  await page.keyboard.press("Escape");
  await expect(sources.getByRole("checkbox", { name: "Use Dropped.pdf" })).toBeEnabled(
    INGESTED,
  );
});

test("a failed source shows why and retries; rename, note, select, remove", async ({
  page,
}) => {
  await guestNotebook(page);
  const { sources } = panels(page);

  // Valid as a URL, but `.invalid` never resolves (RFC 6761): the job fails it.
  await sources.getByRole("button", { name: "Add sources" }).click();
  const dialog = page.getByRole("dialog", { name: "Add sources" });
  await dialog.getByRole("tab", { name: "Websites" }).click();
  await dialog.getByLabel("Website URLs").fill("http://unknown.invalid/private");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog).toBeHidden();
  const failed = sources.getByRole("listitem").filter({ hasText: "unknown.invalid" });
  await expect(failed.getByText("This site couldn't be found.")).toBeVisible(INGESTED);
  await failed.getByRole("button", { name: /^Retry/ }).click();
  // Queued again, then failed again.
  await expect(failed.getByText("This site couldn't be found.")).toBeVisible(INGESTED);

  await sources.getByRole("button", { name: "Add sources" }).click();
  await dialog.getByRole("tab", { name: "Text" }).click();
  await dialog
    .getByRole("textbox", { name: "Text", exact: true })
    .fill("Notes on subduction zones");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  const row = sources.getByRole("listitem").filter({ hasText: "Notes on subduction" });
  const checkbox = row.getByRole("checkbox", { name: /^Use / });
  await expect(checkbox).toBeEnabled(INGESTED);

  // Only ready sources count: the failed one is never selectable, nor counted.
  await checkbox.click();
  await expect(checkbox).not.toBeChecked();
  await expect(sources.getByText("0 of 1 source selected")).toBeVisible();
  await sources.getByRole("checkbox", { name: "Select all" }).click();
  await expect(checkbox).toBeChecked();
  await page.reload();
  await expect(checkbox).toBeChecked();

  await row.getByRole("button", { name: /^Actions for/ }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const rename = page.getByRole("dialog", { name: "Rename source" });
  await rename.getByRole("textbox", { name: "Title" }).fill("Subduction");
  await rename.getByRole("button", { name: "Save" }).click();
  await expect(rename).toBeHidden();
  const renamed = sources.getByRole("listitem").filter({ hasText: "Subduction" });
  await expect(renamed).toBeVisible();

  await renamed.getByRole("button", { name: "Actions for Subduction" }).click();
  await page.getByRole("menuitem", { name: "Add note" }).click();
  const note = page.getByRole("dialog", { name: "Note on this source" });
  await note.getByRole("textbox", { name: "Note" }).fill("From a lecture");
  await note.getByRole("button", { name: "Save" }).click();
  await expect(note).toBeHidden();
  await renamed
    .getByRole("button", { name: /Subduction/ })
    .first()
    .click();
  await expect(sources.getByText("From a lecture")).toBeVisible();

  // Removed from its open view: the view closes without loading the removed source
  // again (issue #2: a trailing GET /api/sources/<id> answered 404).
  const missing: string[] = [];
  page.on("response", (response) => {
    if (response.status() === 404 && new URL(response.url()).pathname.startsWith("/api/"))
      missing.push(response.url());
  });
  await sources.getByRole("button", { name: "Actions for Subduction" }).click();
  await page.getByRole("menuitem", { name: "Remove" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Remove source?" });
  await confirm.getByRole("button", { name: "Remove" }).click();
  await expect(confirm).toBeHidden();
  await expect(sources.getByRole("button", { name: "Back to sources" })).toBeHidden();
  await expect(renamed).toHaveCount(0);
  await expect(failed).toBeVisible();
  // Long enough for a revalidation that would follow the list's reload.
  await page.waitForTimeout(1000);
  expect(missing).toEqual([]);
});
