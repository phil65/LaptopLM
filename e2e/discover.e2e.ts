import { expect, guestNotebook, test } from "./fixtures";

// "Discover sources" in the add-sources dialog, through the real server and worker: the
// mock web search (src/lib/ai/mock.ts) finds three pages of the E2E run's local site
// (test/e2e-site.ts) and proposes them plus one URL the search never returned, which the
// server drops. The two picked go through the URL add path and ingest.

// Ingestion runs in the worker: a few seconds for each, polled every 2.
const INGESTED = { timeout: 30_000 };

test("search the web, pick two results, add them; they ingest and aren't proposed again", async ({
  page,
}) => {
  await guestNotebook(page);
  const sources = page.getByRole("region", { name: "Sources" });

  await sources.getByRole("button", { name: "Add sources" }).click();
  const dialog = page.getByRole("dialog", { name: "Add sources" });
  const search = dialog.getByRole("searchbox", {
    name: "Search the web for new sources",
  });
  const searchButton = dialog.getByRole("button", { name: "Search", exact: true });
  await expect(searchButton).toBeDisabled();
  await search.fill("urban heat islands");
  await searchButton.click();

  const results = dialog.getByRole("list", { name: "Web results" });
  await expect(dialog.getByText("3 sources found. Pick what to add.")).toBeVisible();
  const items = results.getByRole("listitem");
  await expect(items).toHaveCount(3);
  // The made-up URL isn't shown.
  await expect(results.getByText("Mock made-up source")).toHaveCount(0);
  const first = items.filter({ hasText: "Mock source 1: urban heat islands" });
  await expect(first).toContainText("site.e2e.test");
  await expect(first).toContainText("Mock reason 1.");

  const addButton = dialog.getByRole("button", { name: /^Add selected/ });
  await expect(addButton).toBeDisabled();
  await dialog
    .getByRole("checkbox", { name: "Mock source 1: urban heat islands" })
    .check();
  await dialog
    .getByRole("checkbox", { name: "Mock source 3: urban heat islands" })
    .check();
  await expect(addButton).toHaveText("Add selected (2)");
  await addButton.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Added 2 websites")).toBeVisible();

  // Fetched from the local site through the guarded fetch: titled by their pages.
  for (const title of ["Discovered page 1", "Discovered page 3"]) {
    await expect(sources.getByRole("checkbox", { name: `Use ${title}` })).toBeEnabled(
      INGESTED,
    );
  }
  await expect(sources.getByRole("checkbox", { name: /^Use / })).toHaveCount(2);

  // Searched again: only the page the notebook doesn't have yet.
  await sources.getByRole("button", { name: "Add sources" }).click();
  await search.fill("urban heat islands");
  await searchButton.click();
  await expect(dialog.getByText("1 source found. Pick what to add.")).toBeVisible();
  await expect(results.getByRole("listitem")).toHaveCount(1);
  await expect(results).toContainText("Mock source 2: urban heat islands");
  await dialog.getByRole("button", { name: "Clear" }).click();
  await expect(results).toBeHidden();
  // The query goes with them, the field ready for the next (issue #5).
  await expect(search).toHaveValue("");
  await expect(search).toBeFocused();
});
