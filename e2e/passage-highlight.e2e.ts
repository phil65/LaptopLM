import type { Locator, Page } from "@playwright/test";

import { expect, guestNotebook, test } from "./fixtures";

// A cited passage opened in its source's view (task 2.2), as a citation chip will open
// it: by dispatching the open-source event (src/app/notebooks/[id]/sources/open-source.ts),
// which is the store's whole interface; no test hook in the app. The highlight is the CSS
// Custom Highlight API's, so it's read from CSS.highlights, not from the DOM.

const INGESTED = { timeout: 30_000 };
const HIGHLIGHT = "laptoplm-passage";
const EVENT = "laptoplm:open-source";

// Long enough that the passage near the end is out of view until scrolled to.
const FILLER = Array.from(
  { length: 40 },
  (_, index) =>
    `Paragraph ${index + 1} describes the mantle and the crust in some detail.`,
).join("\n\n");
const TEXT = `${FILLER}

## Key findings

Plates move a few **centimetres** a year, as [GPS measurements](https://example.com/gps) show.

- Subduction recycles oceanic crust.
- Ridges create new crust.`;

type Target = { sourceId: string; passage: string; page?: number; pageLabel?: string };

async function openAt(page: Page, target: Target) {
  await page.evaluate(
    ([name, detail]) => window.dispatchEvent(new CustomEvent(name, { detail })),
    [EVENT, target] as const,
  );
}

// The highlighted text, or null without a highlight.
function highlighted(page: Page) {
  return page.evaluate((name) => {
    const highlight = CSS.highlights.get(name);
    if (!highlight) return null;
    return [...highlight].map((range) => range.toString()).join("|");
  }, HIGHLIGHT);
}

// Whether the highlight's first line is inside the view's scrolling box, which has
// scrolled down to it.
function inView(view: Locator) {
  return view.evaluate((article, name) => {
    const scroller = article.parentElement!;
    const [range] = CSS.highlights.get(name) ?? [];
    if (!range) return false;
    const box = scroller.getBoundingClientRect();
    const line = (range as Range).getClientRects()[0]!;
    return scroller.scrollTop > 0 && line.top >= box.top && line.bottom <= box.bottom;
  }, HIGHLIGHT);
}

test("a cited passage opens its source scrolled to it, highlighted; a missing one is shown", async ({
  page,
}) => {
  const notebookId = await guestNotebook(page);
  const sources = page.getByRole("region", { name: "Sources" });

  await sources.getByRole("button", { name: "Add sources" }).click();
  const dialog = page.getByRole("dialog", { name: "Add sources" });
  await dialog.getByRole("tab", { name: "Text" }).click();
  await dialog.getByLabel("Title (optional)").fill("Plate tectonics");
  await dialog.getByRole("textbox", { name: "Text", exact: true }).fill(TEXT);
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog).toBeHidden();
  const row = sources.getByRole("listitem").filter({ hasText: "Plate tectonics" });
  await expect(row.getByRole("checkbox", { name: "Use Plate tectonics" })).toBeEnabled(
    INGESTED,
  );

  const response = await page.request.get(`/api/notebooks/${notebookId}/sources`);
  const { sources: listed } = (await response.json()) as {
    sources: { id: string; title: string }[];
  };
  const sourceId = listed[0]!.id;

  // The passage as the chunk holds it: raw Markdown, from a heading on.
  await openAt(page, {
    sourceId,
    passage:
      "## Key findings\n\nPlates move a few **centimetres** a year, as [GPS measurements](https://example.com/gps) show.\n\n- Subduction recycles",
    page: 23,
    pageLabel: "17",
  });
  const view = sources.getByRole("article", { name: "Plate tectonics" });
  await expect(view.getByRole("heading", { name: "Plate tectonics" })).toBeVisible();
  await expect(sources.getByText("p. 17 (PDF p. 23)")).toBeVisible();
  await expect
    .poll(() => highlighted(page))
    .toBe(
      "Key findings\nPlates move a few centimetres a year, as GPS measurements show.\n\nSubduction recycles",
    );
  await expect.poll(() => inView(view)).toBe(true);
  await expect(sources.getByRole("region", { name: "Cited passage" })).toBeHidden();

  // A source changed since the answer: the passage itself, with a note.
  await openAt(page, {
    sourceId,
    passage: "Plates **stand still** since the last re-index of this source.",
  });
  const cited = sources.getByRole("region", { name: "Cited passage" });
  await expect(cited).toContainText("The passage isn't in the current text.");
  await expect(cited.locator("strong")).toHaveText("stand still");
  await expect.poll(() => highlighted(page)).toBeNull();
  // Without a page (a text source), no page shown.
  await expect(sources.getByText("p. 17 (PDF p. 23)")).toBeHidden();

  // Found again, then back to the list: the highlight goes with the view.
  await openAt(page, { sourceId, passage: "Ridges create new crust." });
  await expect.poll(() => highlighted(page)).toBe("Ridges create new crust.");
  await expect(cited).toBeHidden();
  await sources.getByRole("button", { name: "Back to sources" }).click();
  await expect(row).toBeVisible();
  await expect.poll(() => highlighted(page)).toBeNull();
});
