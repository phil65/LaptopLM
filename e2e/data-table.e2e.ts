import { readFile } from "node:fs/promises";

import type { Locator, Page } from "@playwright/test";

import { expect, guestNotebook, test } from "./fixtures";

// The data table (task 5.8) through the real server, worker and panel, with the mock
// models: the columns the user asked for, four rows citing the source's passage; the
// first row's first value is the passage's first line (here a CSV formula a hostile
// source planted), the second column's values are 10, 9, 100 and one missing.

// Ingestion and the jobs run in the worker, polled every 2 s.
const WORKER = { timeout: 30_000 };
const SOURCE = "Plate tectonics";
const FORMULA = '=HYPERLINK("evil.example","Click")';
const TEXT = `${FORMULA}\nThe lithosphere is broken into plates that move over the mantle.`;

function panels(page: Page) {
  return {
    sources: page.getByRole("region", { name: "Sources" }),
    studio: page.getByRole("region", { name: "Studio" }),
  };
}

async function addTextSource(page: Page) {
  const { sources } = panels(page);
  await sources.getByRole("button", { name: "Add sources" }).click();
  const dialog = page.getByRole("dialog", { name: "Add sources" });
  await dialog.getByRole("tab", { name: "Text" }).click();
  await dialog.getByLabel("Title (optional)").fill(SOURCE);
  await dialog.getByRole("textbox", { name: "Text", exact: true }).fill(TEXT);
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog).toBeHidden();
  const row = sources.getByRole("listitem").filter({ hasText: SOURCE });
  await expect(row.getByRole("checkbox", { name: `Use ${SOURCE}` })).toBeEnabled(WORKER);
}

// The first column's values, top to bottom, as shown.
function firstColumn(table: Locator) {
  return table.locator("tbody tr td:first-child").evaluateAll((cells) =>
    cells.map((cell) => {
      // The value without its chips' numbers.
      const copy = cell.cloneNode(true) as HTMLElement;
      for (const chip of copy.querySelectorAll("button")) chip.remove();
      return copy.textContent;
    }),
  );
}

test("a data table: the columns asked for, sorted, a chip opens the source, a safe CSV", async ({
  page,
}) => {
  await guestNotebook(page);
  const { sources, studio } = panels(page);
  await addTextSource(page);

  // The tile asks for the columns first.
  await studio
    .getByRole("group", { name: "Create" })
    .getByRole("button", { name: "Data table" })
    .click();
  const dialog = page.getByRole("dialog", { name: "Customize data table" });
  await dialog.getByRole("textbox", { name: "Columns" }).fill("Plate, speed");
  await dialog.getByRole("button", { name: "Generate" }).click();
  await expect(dialog).toBeHidden();

  const row = studio.getByRole("list", { name: "Studio outputs" }).getByRole("listitem");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Data table · 1 source");
  await expect(row).toContainText("Mock data table", WORKER);
  await row.getByRole("button", { name: "Mock data table", exact: true }).click();
  const view = studio.getByRole("article", { name: "Mock data table" });
  await expect(view.getByText("AI-generated")).toBeVisible();

  const table = view.getByRole("table");
  const headers = table.getByRole("columnheader");
  await expect(headers).toHaveText(["Plate", "speed"]);
  // The planted formula is shown as the text it is.
  await expect(table.getByRole("cell").first()).toContainText(FORMULA);
  await expect(table.getByText("Not in the sources")).toHaveCount(1);
  expect(await firstColumn(table)).toEqual([
    FORMULA,
    "Mock row 2",
    "Mock row 3",
    "Mock row 4",
  ]);

  // Sorted by speed: as numbers (9, 10, 100, not 10, 100, 9), the missing one last.
  const speed = headers.nth(1);
  await speed.getByRole("button").click();
  await expect(speed).toHaveAttribute("aria-sort", "ascending");
  expect(await firstColumn(table)).toEqual([
    "Mock row 2",
    FORMULA,
    "Mock row 3",
    "Mock row 4",
  ]);
  await speed.getByRole("button").click();
  await expect(speed).toHaveAttribute("aria-sort", "descending");
  expect(await firstColumn(table)).toEqual([
    "Mock row 3",
    FORMULA,
    "Mock row 2",
    "Mock row 4",
  ]);

  // The CSV, in the order shown, with the formula neutralized.
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    view.getByRole("button", { name: "Download CSV" }).click(),
  ]);
  expect(download.suggestedFilename()).toBe("mock-data-table.csv");
  const csv = await readFile((await download.path())!, "utf8");
  expect(csv).toBe(
    [
      '\uFEFF"Plate","speed","Sources"',
      `"Mock row 3","100","${SOURCE}"`,
      `"'=HYPERLINK(""evil.example"",""Click"")","10","${SOURCE}"`,
      `"Mock row 2","9","${SOURCE}"`,
      `"Mock row 4","","${SOURCE}"`,
      "",
    ].join("\r\n"),
  );

  // Back to the table's own order on a third click.
  await speed.getByRole("button").click();
  await expect(speed).not.toHaveAttribute("aria-sort");
  expect(await firstColumn(table)).toEqual([
    FORMULA,
    "Mock row 2",
    "Mock row 3",
    "Mock row 4",
  ]);

  // A value's chip opens its source at the passage.
  await table
    .getByRole("button", { name: `Source 1: open ${SOURCE} at the passage`, exact: true })
    .first()
    .click();
  await expect(sources.getByRole("article", { name: SOURCE })).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const highlight = CSS.highlights.get("laptoplm-passage");
        return highlight ? [...highlight].map((range) => range.toString()).join("") : "";
      }),
    )
    .toContain("lithosphere");
});

// A wide table scrolls in its own box: the page never scrolls sideways (exploration F6),
// at a desktop width and on a phone, where the studio is a tab.
for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`a wide table doesn't widen the page at ${viewport.width} px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await guestNotebook(page);
    const { studio } = panels(page);
    const phone = viewport.width < 1024;
    const tab = (name: string) =>
      page.getByRole("tablist", { name: "Notebook" }).getByRole("tab", { name });
    if (phone) await tab("Sources").click();
    await addTextSource(page);
    if (phone) await tab("Studio").click();

    await studio
      .getByRole("group", { name: "Create" })
      .getByRole("button", { name: "Data table" })
      .click();
    const dialog = page.getByRole("dialog", { name: "Customize data table" });
    await dialog
      .getByRole("textbox", { name: "Columns" })
      .fill("Plate, speed, direction, age, thickness, density, boundary, notes");
    await dialog.getByRole("button", { name: "Generate" }).click();
    await expect(dialog).toBeHidden();
    const row = studio
      .getByRole("list", { name: "Studio outputs" })
      .getByRole("listitem");
    await expect(row).toContainText("Mock data table", WORKER);
    await row.getByRole("button", { name: "Mock data table", exact: true }).click();
    const table = studio
      .getByRole("article", { name: "Mock data table" })
      .getByRole("table");
    await expect(table.getByRole("columnheader")).toHaveCount(8);

    const widths = await page.evaluate(() => ({
      page: document.documentElement.scrollWidth,
      window: window.innerWidth,
    }));
    expect(widths.page).toBeLessThanOrEqual(widths.window);
    // The table is wider than its box, which scrolls.
    const box = table.locator("xpath=..");
    expect(
      await box.evaluate((element) => element.scrollWidth > element.clientWidth),
    ).toBe(true);
  });
}
