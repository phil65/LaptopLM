import type { Page } from "@playwright/test";

import { expect, guestNotebook, test } from "./fixtures";

// The usage indicator in the user menu (src/lib/usage/summary.ts): today's counts of the
// guest's quotas and their share of the AI budget, and the way there from a refusal.

const INGESTED = { timeout: 30_000 };

async function addTextSource(page: Page, title: string) {
  const sources = page.getByRole("region", { name: "Sources" });
  await sources.getByRole("button", { name: "Add sources" }).click();
  const dialog = page.getByRole("dialog", { name: "Add sources" });
  await dialog.getByRole("tab", { name: "Text" }).click();
  await dialog.getByLabel("Title (optional)").fill(title);
  await dialog
    .getByRole("textbox", { name: "Text", exact: true })
    .fill("Solar panels turn sunlight into electricity without moving parts.");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog).toBeHidden();
  const row = sources.getByRole("listitem").filter({ hasText: title });
  await expect(row.getByRole("checkbox", { name: `Use ${title}` })).toBeEnabled(INGESTED);
}

function left(usage: ReturnType<Page["getByRole"]>, label: string) {
  return usage.locator(`dt:text-is("${label}") + dd`);
}

test("the user menu shows what's left today; a refused output links there", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const notebookId = await guestNotebook(page);
  await addTextSource(page, "Solar power");

  await page.getByRole("button", { name: "Guest" }).click();
  // One menu item, named by the whole summary.
  const usage = page.getByRole("menuitem", {
    name: /^Usage today: AI budget \d+% used\./,
  });
  // The guest's defaults (src/lib/env.ts): one of three notebooks made, nothing else used.
  await expect(left(usage, "Notebooks")).toHaveText("2 of 3 left");
  await expect(left(usage, "Audio overviews")).toHaveText("3 of 3 left");
  await expect(left(usage, "Infographics")).toHaveText("3 of 3 left");
  await expect(left(usage, "Web searches")).toHaveText("5 of 5 left");
  await expect(left(usage, "Audio minutes")).toHaveText("30 of 30 left");
  await expect(usage.locator('[role="progressbar"]')).toBeVisible();
  await expect(usage).toContainText(/\d+% used/);
  await expect(usage).toContainText("Sign in with GitHub to raise these limits.");
  await expect(usage).toHaveAccessibleName(/Notebooks: 2 of 3 left\./);
  // Selecting it keeps the menu open.
  await usage.click();
  await expect(usage).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(usage).toBeHidden();

  // The day's three infographics, made and deleted (deleting doesn't give one back).
  const origin = new URL(page.url()).origin;
  for (let made = 0; made < 3; made++) {
    const created = await page.request.post(
      `/api/notebooks/${notebookId}/studio/outputs`,
      { data: { type: "infographic", options: {} }, headers: { origin } },
    );
    expect(created.status()).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const deleted = await page.request.delete(`/api/studio-outputs/${id}`, {
      headers: { origin },
    });
    expect(deleted.ok()).toBe(true);
  }

  // The fourth is refused, and the notice leads to the counts.
  const studio = page.getByRole("region", { name: "Studio" });
  await studio
    .getByRole("group", { name: "Infographic" })
    .getByRole("button", { name: "Infographic", exact: true })
    .click();
  const notice = studio.getByRole("alert").filter({ hasText: "3 infographics a day" });
  await expect(notice).toBeVisible();
  await notice.getByRole("button", { name: "See your usage" }).click();
  await expect(left(usage, "Infographics")).toHaveText("0 of 3 left");
});
