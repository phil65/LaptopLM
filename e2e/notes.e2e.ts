import type { Download, Page } from "@playwright/test";

import { expect, guestNotebook, test } from "./fixtures";

// Notes in the sources panel (task 3.2) through the real server and worker: written in
// the editor, saved as the user goes, previewed, indexed for the chat like a source,
// renamed and deleted from the row's menu.

// Indexing runs in the worker: a save queues it 3 s later (REINDEX_DELAY_MS), polled
// every 2.
const INDEXED = { timeout: 30_000 };

function sourcesPanel(page: Page) {
  return page.getByRole("region", { name: "Sources" });
}

test("a note is written, saves itself, previews, gets indexed, is renamed and deleted", async ({
  page,
}) => {
  page.on("dialog", (dialog) => {
    throw new Error(`Unexpected dialog: ${dialog.message()}`);
  });
  await guestNotebook(page);
  const sources = sourcesPanel(page);

  await sources.getByRole("button", { name: "New note" }).click();
  const title = sources.getByRole("textbox", { name: "Note title" });
  const text = sources.getByRole("textbox", { name: "Note text" });
  await expect(title).toHaveValue("New note");
  // Ready to write in.
  await expect(text).toBeFocused();

  // The menu's Rename takes the user to the title field, its text selected (issue #5).
  await sources.getByRole("button", { name: "Actions for New note" }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await expect(title).toBeFocused();
  expect(
    await title.evaluate(
      (input: HTMLInputElement) => input.selectionEnd! - input.selectionStart!,
    ),
  ).toBe("New note".length);
  await title.fill("Field notes");
  await title.press("Enter");
  await expect(text).toBeFocused();
  await text.fill(
    "# Findings\n\n- **Basalt** at the ridge\n- <img src=x onerror=alert(1)> no HTML",
  );
  // After a pause in typing, without leaving the field.
  const status = sources.getByRole("status");
  await expect(status).toHaveText("Saved");

  await sources.getByRole("tab", { name: "Preview" }).click();
  const preview = sources.getByRole("tabpanel", { name: "Preview" });
  await expect(preview.getByRole("heading", { name: "Findings" })).toBeVisible();
  await expect(preview.locator("strong")).toHaveText("Basalt");
  // Raw HTML in a note is never rendered: it shows as the text it is.
  await expect(preview.getByText("<img src=x onerror=alert(1)> no HTML")).toBeVisible();
  await expect(preview.locator("img")).toHaveCount(0);

  // On the server: a reload opens it as saved.
  await page.reload();
  const notes = sources.getByRole("list", { name: "Notes" });
  const row = notes.getByRole("listitem").filter({ hasText: "Field notes" });
  await expect(row.getByRole("checkbox", { name: "Use Field notes" })).toBeEnabled(
    INDEXED,
  );
  // Notes stay apart from the sources until ticked (exploration F2).
  await expect(row.getByRole("checkbox", { name: "Use Field notes" })).not.toBeChecked();
  await row.getByRole("button", { name: "Field notes", exact: true }).click();
  await expect(text).toHaveValue(/^# Findings\n\n- \*\*Basalt\*\* at the ridge/);
  await expect(title).toHaveValue("Field notes");

  // Back right after typing: the editor saves as it closes.
  await text.focus();
  await page.keyboard.press("ControlOrMeta+End");
  await text.pressSequentially("\n- Pillow lava");
  await sources.getByRole("button", { name: "Back to sources" }).click();
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "Field notes", exact: true }).click();
  await expect(text).toHaveValue(/- Pillow lava$/);
  await sources.getByRole("button", { name: "Back to sources" }).click();

  // Saved again: indexed again, then usable.
  await expect(row.getByRole("checkbox", { name: "Use Field notes" })).toBeEnabled(
    INDEXED,
  );

  await row.getByRole("button", { name: "Actions for Field notes" }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const rename = page.getByRole("dialog", { name: "Rename note" });
  await rename.getByRole("textbox", { name: "Title" }).fill("Ridge notes");
  await rename.getByRole("button", { name: "Save" }).click();
  await expect(rename).toBeHidden();
  const renamed = notes.getByRole("listitem").filter({ hasText: "Ridge notes" });
  await expect(renamed).toBeVisible();

  await renamed.getByRole("button", { name: "Actions for Ridge notes" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Delete note?" });
  await confirm.getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText("Deleted “Ridge notes”")).toBeVisible();
  await expect(notes).toBeHidden();
  await expect(sources.getByText("Saved sources appear here")).toBeVisible();
});

test("notes and sources share one list; an emptied title comes back", async ({
  page,
}) => {
  await guestNotebook(page);
  const sources = sourcesPanel(page);

  await sources.getByRole("button", { name: "New note" }).click();
  const title = sources.getByRole("textbox", { name: "Note title" });
  await title.fill("");
  await sources.getByRole("textbox", { name: "Note text" }).click();
  await expect(page.getByText("The title can't be empty")).toBeVisible();
  await expect(title).toHaveValue("New note");
  await sources.getByRole("button", { name: "Back to sources" }).click();

  // A note without sources: the notes, then a way to add a source.
  const notes = sources.getByRole("list", { name: "Notes" });
  await expect(notes.getByRole("listitem")).toHaveCount(1);
  await expect(sources.getByText("No sources yet.")).toBeVisible();

  // The group folds away.
  const group = sources.getByRole("button", { name: /^Notes/ });
  await expect(group).toHaveAttribute("aria-expanded", "true");
  await group.click();
  await expect(notes).toBeHidden();
  await group.click();
  await expect(notes).toBeVisible();

  // A note starts unticked and isn't a source: ticked on purpose, the chat counts it
  // apart (exploration F2, F12).
  const checkbox = notes.getByRole("checkbox", { name: "Use New note" });
  await expect(checkbox).toBeEnabled(INDEXED);
  await expect(checkbox).not.toBeChecked();
  await expect(sources.getByText("None ready yet")).toBeVisible();
  const chat = page.getByRole("region", { name: "Chat" });
  await expect(chat.getByText("0 sources", { exact: true })).toBeVisible();
  await checkbox.click();
  await expect(checkbox).toBeChecked();
  await expect(chat.getByText("0 sources · 1 note", { exact: true })).toBeVisible();
  // Saved: a reload keeps it.
  await page.reload();
  await expect(checkbox).toBeChecked();
});

test("a note, and all of them, export as Markdown files", async ({ page }) => {
  await guestNotebook(page);
  const sources = sourcesPanel(page);

  await sources.getByRole("button", { name: "New note" }).click();
  await sources.getByRole("textbox", { name: "Note title" }).fill("Field notes");
  await sources
    .getByRole("textbox", { name: "Note text" })
    .fill("- **Basalt** at the ridge");
  await expect(sources.getByRole("status")).toHaveText("Saved");
  // From the editor's menu: what was typed is in the file.
  await sources
    .getByRole("textbox", { name: "Note text" })
    .pressSequentially("\n- Pillows");
  await sources.getByRole("button", { name: "Actions for Field notes" }).click();
  const [fromEditor] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("menuitem", { name: "Export as Markdown" }).click(),
  ]);
  expect(fromEditor.suggestedFilename()).toBe("Field notes.md");
  expect(await readDownload(fromEditor)).toBe(
    "# Field notes\n\n- **Basalt** at the ridge\n- Pillows\n",
  );
  await sources.getByRole("button", { name: "Back to sources" }).click();

  // From the list: the row's menu, and all of them at once.
  const notes = sources.getByRole("list", { name: "Notes" });
  const row = notes.getByRole("listitem").filter({ hasText: "Field notes" });
  await row.getByRole("button", { name: "Actions for Field notes" }).click();
  const [one] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("menuitem", { name: "Export as Markdown" }).click(),
  ]);
  expect(one.suggestedFilename()).toBe("Field notes.md");

  const [all] = await Promise.all([
    page.waitForEvent("download"),
    sources.getByRole("link", { name: "Export all notes" }).click(),
  ]);
  expect(all.suggestedFilename()).toBe("Untitled notebook · Notes.md");
  expect(await readDownload(all)).toBe(
    "# Untitled notebook\n\n---\n\n## Field notes\n\n- **Basalt** at the ridge\n- Pillows\n",
  );
  // Someone else's notebook: nothing to download.
  const response = await page.request.get(
    `/api/notebooks/${crypto.randomUUID()}/notes/markdown`,
  );
  expect(response.status()).toBe(404);
});

async function readDownload(download: Download): Promise<string> {
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}
