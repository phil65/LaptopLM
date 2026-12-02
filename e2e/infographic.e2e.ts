import type { Page } from "@playwright/test";

import { expect, guestNotebook, test } from "./fixtures";

// The infographic (task 5.6) through the real server and worker, with the mock models:
// its options, the brief written and the PNG drawn by the job, the viewer (the image
// from our file route under the CSP, full size on a click, the facts with their sources,
// the download).

// Ingestion and the jobs run in the worker, polled every 2 s.
const WORKER = { timeout: 30_000 };

async function addTextSource(page: Page, title: string) {
  const sources = page.getByRole("region", { name: "Sources" });
  await sources.getByRole("button", { name: "Add sources" }).click();
  const dialog = page.getByRole("dialog", { name: "Add sources" });
  await dialog.getByRole("tab", { name: "Text" }).click();
  await dialog.getByLabel("Title (optional)").fill(title);
  await dialog
    .getByRole("textbox", { name: "Text", exact: true })
    .fill("Solar modules got 40% cheaper since 2015; 1.2 TW are installed.");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog).toBeHidden();
  const row = sources.getByRole("listitem").filter({ hasText: title });
  await expect(row.getByRole("checkbox", { name: `Use ${title}` })).toBeEnabled(WORKER);
}

test("an infographic: customized, drawn, shown with its facts and sources", async ({
  page,
}) => {
  await guestNotebook(page);
  const studio = page.getByRole("region", { name: "Studio" });
  await addTextSource(page, "Solar power");

  await studio
    .getByRole("group", { name: "Infographic" })
    .getByRole("button", { name: "Customize" })
    .click();
  const dialog = page.getByRole("dialog", { name: "Customize infographic" });
  // The pills are labels of visually hidden radios: clicked as a user would.
  await dialog.getByText("Portrait", { exact: true }).click();
  await dialog.getByText("Detailed", { exact: true }).click();
  await dialog.getByRole("button", { name: "Generate" }).click();
  await expect(dialog).toBeHidden();

  const row = studio.getByRole("list", { name: "Studio outputs" }).getByRole("listitem");
  await expect(row).toHaveCount(1);
  // Ready with the brief's title (the mock's).
  await expect(row).toContainText("Mock title", WORKER);
  await expect(row).toContainText("Infographic · 1 source");
  await row.getByRole("button", { name: "Mock title", exact: true }).click();

  const view = studio.getByRole("article", { name: "Mock title" });
  await expect(view.getByText("AI-generated")).toBeVisible();
  // The image, loaded from our origin (the fixture fails on any CSP violation), in the
  // portrait's ratio, named by the brief.
  const zoom = view.getByRole("button", { name: "Show the infographic full size" });
  const image = zoom.locator("img");
  await expect(image).toHaveAttribute("alt", /^Infographic: Mock title\. /);
  await expect(image).toHaveAttribute("width", "72");
  await expect(image).toHaveAttribute("height", "96");
  await expect
    .poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth))
    .toBe(72);

  // The brief as text: its facts, each with the source it rests on.
  const facts = view.getByRole("region", { name: "Key facts" }).getByRole("listitem");
  await expect(facts).toHaveCount(3);
  await expect(
    facts.first().getByRole("button", { name: "Open Solar power at the passage" }),
  ).toBeVisible();

  // Full size in a dialog: fit to the window, then at its actual size; closed again.
  await zoom.click();
  const full = page.getByRole("dialog", { name: "Mock title" });
  await expect(full.getByRole("img")).toBeVisible();
  const actual = full.getByRole("button", { name: "Actual size" });
  await expect(actual).toHaveAttribute("aria-pressed", "false");
  await actual.click();
  await expect(actual).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(full).toBeHidden();

  // The download: the stored PNG, served as an image.
  const download = view.getByRole("link", { name: "Download" });
  const response = await page.request.get((await download.getAttribute("href"))!);
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toBe("image/png");
  expect(response.headers()["x-content-type-options"]).toBe("nosniff");
  const bytes = await response.body();
  expect([...bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
});
