import type { Page } from "@playwright/test";

import { expect, guestNotebook, test } from "./fixtures";

// The studio panel (task 3.5) through the real server and worker: a report streamed into
// a note, an output made by its job (the placeholder job, src/lib/studio-outputs/
// placeholder-job.ts, for types without their own yet: two steps of 2 s with mock
// models), opened, renamed and deleted, and the cap on outputs in progress.

// Ingestion and the jobs run in the worker, polled every 2 s.
const WORKER = { timeout: 30_000 };

function panels(page: Page) {
  return {
    sources: page.getByRole("region", { name: "Sources" }),
    studio: page.getByRole("region", { name: "Studio" }),
  };
}

async function addTextSource(page: Page, title: string) {
  const { sources } = panels(page);
  await sources.getByRole("button", { name: "Add sources" }).click();
  const dialog = page.getByRole("dialog", { name: "Add sources" });
  await dialog.getByRole("tab", { name: "Text" }).click();
  await dialog.getByLabel("Title (optional)").fill(title);
  await dialog
    .getByRole("textbox", { name: "Text", exact: true })
    .fill("The lithosphere is broken into plates that move over the mantle.");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog).toBeHidden();
  const row = sources.getByRole("listitem").filter({ hasText: title });
  await expect(row.getByRole("checkbox", { name: `Use ${title}` })).toBeEnabled(WORKER);
}

test("a report streams into a note; a custom one asks for its format", async ({
  page,
}) => {
  await guestNotebook(page);
  const { sources, studio } = panels(page);
  await addTextSource(page, "Plate tectonics");

  await studio.getByRole("button", { name: "Reports" }).click();
  await page.getByRole("menuitem", { name: "FAQ" }).click();
  const report = studio.getByRole("article", { name: "FAQ" });
  // The mock report, cited, rendered as Markdown.
  await expect(report.getByRole("heading", { name: "Mock report" })).toBeVisible();
  await expect(report).toContainText("Mock response from");
  await expect(report.getByText("Saved to your notes")).toBeVisible();
  await expect(page.getByText("FAQ saved to your notes")).toBeVisible();

  // In the notes, written and then indexed like any note.
  const notes = sources.getByRole("list", { name: "Notes" });
  const note = notes.getByRole("listitem").filter({ hasText: "FAQ" });
  await expect(note).toBeVisible();
  await expect(note).not.toContainText("Writing");
  await note.getByRole("button", { name: /^FAQ/ }).click();
  await expect(
    sources.getByRole("article", { name: /^FAQ/ }).getByRole("heading", {
      name: "Mock report",
    }),
  ).toBeVisible();
  await sources.getByRole("button", { name: "Back to sources" }).click();

  // A custom report: its format first.
  await studio.getByRole("button", { name: "Back to studio" }).click();
  await studio.getByRole("button", { name: "Reports" }).click();
  await page.getByRole("menuitem", { name: "Custom report…" }).click();
  const dialog = page.getByRole("dialog", { name: "Create report" });
  await expect(dialog.getByRole("radio", { name: /^Custom report/ })).toBeChecked();
  await dialog.getByRole("button", { name: "Generate" }).click();
  await expect(dialog.getByText("Describe the report's format.")).toBeVisible();
  await dialog
    .getByRole("textbox", { name: "Describe the format" })
    .fill("A one-page memo for the board");
  await dialog.getByRole("button", { name: "Generate" }).click();
  await expect(dialog).toBeHidden();
  const custom = studio.getByRole("article", { name: "Custom report" });
  await expect(custom.getByText("Saved to your notes")).toBeVisible();
  await expect(notes.getByRole("listitem")).toHaveCount(2);
});

test("an output goes from queued through its job's steps to ready, opens, is renamed and deleted", async ({
  page,
}) => {
  await guestNotebook(page);
  const { studio } = panels(page);
  const create = studio.getByRole("group", { name: "Create" });

  // Nothing ticked yet: nothing to make it from.
  await expect(studio.getByText("Tick at least one ready source")).toBeVisible();
  await expect(create.getByRole("button", { name: "Quiz" })).toBeDisabled();
  await addTextSource(page, "Plate tectonics");
  await expect(studio.getByText("Tick at least one ready source")).toBeHidden();

  // A data table needs its columns: the tile opens "Customize", which checks them.
  await create.getByRole("button", { name: "Data table" }).click();
  const dialog = page.getByRole("dialog", { name: "Customize data table" });
  // The pills are labels of visually hidden radios: clicked as a user would.
  await dialog.getByText("German", { exact: true }).click();
  await expect(dialog.getByRole("radio", { name: "German" })).toBeChecked();
  await dialog.getByRole("button", { name: "Generate" }).click();
  await expect(dialog.getByText("Describe the table's columns")).toBeVisible();
  await dialog.getByRole("textbox", { name: "Columns" }).fill("Plate, speed, direction");
  await dialog.getByRole("button", { name: "Generate" }).click();
  await expect(dialog).toBeHidden();

  const list = studio.getByRole("list", { name: "Studio outputs" });
  const row = list.getByRole("listitem");
  await expect(row).toHaveCount(1);
  // The job's steps as the list polls them, then ready with the job's title.
  await expect(row).toContainText(/Reading sources…|Writing 1\/2…/, WORKER);
  await expect(row).toContainText("Mock data table", WORKER);
  await expect(row).toContainText("Data table · 1 source");

  // Opened: the fallback viewer, with the job's file.
  await row.getByRole("button", { name: "Mock data table", exact: true }).click();
  const view = studio.getByRole("article", { name: "Mock data table" });
  await expect(view).toContainText("has no viewer here yet");
  const file = view.getByRole("link", { name: /^Image/ });
  const response = await page.request.get((await file.getAttribute("href"))!);
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toBe("image/png");
  await studio.getByRole("button", { name: "Back to studio" }).click();

  await row.getByRole("button", { name: "Actions for Mock data table" }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const rename = page.getByRole("dialog", { name: "Rename" });
  await rename.getByRole("textbox", { name: "Title" }).fill("Plate speeds");
  await rename.getByRole("button", { name: "Save" }).click();
  await expect(rename).toBeHidden();
  await expect(row).toContainText("Plate speeds");
  // On the server: a reload shows it too.
  await page.reload();
  await expect(row).toContainText("Plate speeds");

  await row.getByRole("button", { name: "Actions for Plate speeds" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Delete data table?" });
  await confirm.getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText("Deleted “Plate speeds”")).toBeVisible();
  await expect(list).toBeHidden();
  await expect(studio.getByText("Studio outputs are saved here")).toBeVisible();
});

test("over the cap on outputs in progress, the panel says so", async ({ page }) => {
  const notebookId = await guestNotebook(page);
  const { studio } = panels(page);
  await addTextSource(page, "Plate tectonics");

  // The server's answer at the cap (src/lib/studio-outputs/http.ts, tested there): the
  // real cap would need 20 outputs held in progress at once.
  const message =
    "At most 20 studio outputs can be in progress at once. Wait for some to finish.";
  await page.route(`**/api/notebooks/${notebookId}/studio/outputs`, (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 429, json: { error: "limit", message } })
      : route.fallback(),
  );
  await studio
    .getByRole("group", { name: "Create" })
    .getByRole("button", { name: "Mind map" })
    .click();
  const alert = studio.getByRole("alert").filter({ hasText: message });
  await expect(alert).toBeVisible();
  // Nothing was made.
  await expect(studio.getByRole("list", { name: "Studio outputs" })).toBeHidden();
  await alert.getByRole("button", { name: "Dismiss" }).click();
  await expect(alert).toBeHidden();
});

test("an output deleted elsewhere: opening it goes back, and the list drops it (review 3.5)", async ({
  page,
}) => {
  const notebookId = await guestNotebook(page);
  const { studio } = panels(page);
  await addTextSource(page, "Plate tectonics");
  await studio
    .getByRole("group", { name: "Create" })
    .getByRole("button", { name: "Infographic" })
    .click();
  const row = studio.getByRole("list", { name: "Studio outputs" }).getByRole("listitem");
  // Ready: the list stops polling.
  // The infographic's own job (task 5.6), with the mock models: the brief's title.
  await expect(row).toContainText("Mock title", WORKER);

  // Deleted in another tab.
  const list = await page.request.get(`/api/notebooks/${notebookId}/studio/outputs`);
  const [output] = (await list.json()) as { id: string }[];
  const deleted = await page.request.delete(`/api/studio-outputs/${output!.id}`);
  expect(deleted.status()).toBe(204);

  await row.getByRole("button", { name: "Mock title", exact: true }).click();
  await expect(studio.getByRole("list", { name: "Studio outputs" })).toBeHidden();
  await expect(studio.getByText("Studio outputs are saved here")).toBeVisible();
});

test("the audio tile's Customize opens the audio overview's own dialog", async ({
  page,
}) => {
  await guestNotebook(page);
  const { studio } = panels(page);
  await addTextSource(page, "Plate tectonics");
  await studio
    .getByRole("group", { name: "Audio overview" })
    .getByRole("button", { name: "Customize" })
    .click();
  const dialog = page.getByRole("dialog", { name: "Customize the audio overview" });
  await dialog.getByText("The Brief", { exact: true }).click();
  await dialog.getByRole("button", { name: "Generate" }).click();
  await expect(dialog).toBeHidden();
  const row = studio.getByRole("list", { name: "Studio outputs" }).getByRole("listitem");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Audio overview");
});
