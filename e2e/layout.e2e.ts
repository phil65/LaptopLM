import type { Page } from "@playwright/test";

import { E2E_EXAMPLE } from "./example-notebook";
import { clickWhenHydrated, expect, guestNotebook, test } from "./fixtures";

// The workspace's layout (task 6.4): side columns that collapse to rails and stay so
// after a reload, a studio viewer expanded to two thirds of the width (Esc leaves it),
// and tabs instead of columns on a phone.

// Ingestion and the jobs run in the worker, polled every 2 s.
const WORKER = { timeout: 30_000 };
const SOURCE = "Plate tectonics";

function panels(page: Page) {
  return {
    sources: page.getByRole("region", { name: "Sources" }),
    chat: page.getByRole("region", { name: "Chat" }),
    studio: page.getByRole("region", { name: "Studio" }),
  };
}

async function addTextSource(page: Page) {
  const { sources } = panels(page);
  await sources.getByRole("button", { name: "Add sources" }).click();
  const dialog = page.getByRole("dialog", { name: "Add sources" });
  await dialog.getByRole("tab", { name: "Text" }).click();
  await dialog.getByLabel("Title (optional)").fill(SOURCE);
  await dialog
    .getByRole("textbox", { name: "Text", exact: true })
    .fill("The lithosphere is broken into plates that move over the mantle.");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog).toBeHidden();
  const row = sources.getByRole("listitem").filter({ hasText: SOURCE });
  await expect(row.getByRole("checkbox", { name: `Use ${SOURCE}` })).toBeEnabled(WORKER);
}

async function width(locator: ReturnType<Page["getByRole"]>): Promise<number> {
  return (await locator.boundingBox())?.width ?? 0;
}

test("the side columns collapse to rails, are remembered, and open again", async ({
  page,
}) => {
  await guestNotebook(page);
  const { sources, chat, studio } = panels(page);
  await addTextSource(page);
  const chatWidth = await width(chat);

  await sources.getByRole("button", { name: "Collapse sources" }).click();
  // The focus goes to the button that undoes it.
  await expect(sources.getByRole("button", { name: "Expand sources" })).toBeFocused();
  // That focus, after a click, opens no tooltip: once the pointer has gone, none stays
  // (exploration F13).
  await page.mouse.move(700, 450);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await expect(sources.getByRole("listitem")).toHaveCount(0);
  await expect(sources.getByRole("heading", { name: "Sources" })).toBeHidden();
  // The chat takes the room (after the columns' transition).
  await expect.poll(() => width(chat)).toBeGreaterThan(chatWidth + 100);
  // The rail's own shortcut still works.
  await sources.getByRole("button", { name: "Add sources" }).click();
  await expect(page.getByRole("dialog", { name: "Add sources" })).toBeVisible();
  await page.keyboard.press("Escape");

  // The studio's rail starts an output and opens the column to show it.
  await studio.getByRole("button", { name: "Collapse studio" }).click();
  await expect(studio.getByRole("group", { name: "Create" })).toBeHidden();
  await studio.getByRole("button", { name: "Quiz" }).click();
  await expect(studio.getByRole("group", { name: "Create" })).toBeVisible();
  // The focus isn't lost with the rail (review 6.4 #6).
  await expect(studio.getByRole("button", { name: "Collapse studio" })).toBeFocused();
  const rows = studio.getByRole("list", { name: "Studio outputs" }).getByRole("listitem");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("Quiz · 1 source");

  // Remembered in this browser: the sources are still collapsed after a reload.
  await page.reload();
  await expect(sources.getByRole("button", { name: "Expand sources" })).toBeVisible();
  await clickWhenHydrated(sources.getByRole("button", { name: "Expand sources" }));
  await expect(sources.getByRole("listitem").filter({ hasText: SOURCE })).toBeVisible();
  await expect(sources.getByRole("button", { name: "Collapse sources" })).toBeFocused();
  await page.reload();
  await expect(sources.getByRole("listitem").filter({ hasText: SOURCE })).toBeVisible();
  await expect(sources.getByRole("button", { name: "Expand sources" })).toHaveCount(0);
});

test("a viewer expands to two thirds of the width; Esc and Back leave it", async ({
  page,
}) => {
  await guestNotebook(page);
  const { sources, studio } = panels(page);
  await addTextSource(page);
  await studio
    .getByRole("group", { name: "Create" })
    .getByRole("button", { name: "Flashcards" })
    .click();
  const row = studio.getByRole("list", { name: "Studio outputs" }).getByRole("listitem");
  await expect(row).toContainText("Mock title", WORKER);
  await row.getByRole("button", { name: "Mock title", exact: true }).click();
  const viewer = studio.getByRole("article", { name: "Mock title" });
  await expect(viewer.getByText("Card 1 of 3", { exact: true })).toBeVisible();
  const narrow = await width(studio);

  await studio.getByRole("button", { name: "Expand view" }).click();
  await expect(studio.getByRole("button", { name: "Exit expanded view" })).toBeVisible();
  // The sources make room as a rail; the studio gets about two thirds.
  await expect(sources.getByRole("button", { name: "Expand sources" })).toBeVisible();
  await expect.poll(() => width(studio)).toBeGreaterThan(narrow * 1.8);
  // The viewer kept its place: the second card, still there after the change.
  await viewer.getByRole("button", { name: "Next" }).click();
  await expect(viewer.getByText("Card 2 of 3", { exact: true })).toBeVisible();

  // Esc in a text field is the field's: cancelling a title edit keeps the view
  // (review 6.4 #2).
  await page.getByRole("textbox", { name: "Notebook title" }).click();
  await page.keyboard.press("Escape");
  await expect(studio.getByRole("button", { name: "Exit expanded view" })).toBeVisible();

  await viewer.getByRole("button", { name: "Next" }).focus();
  await page.keyboard.press("Escape");
  await expect(studio.getByRole("button", { name: "Expand view" })).toBeVisible();
  await expect(sources.getByRole("listitem").filter({ hasText: SOURCE })).toBeVisible();
  await expect.poll(() => width(studio)).toBeLessThan(narrow + 20);
  await expect(viewer.getByText("Card 2 of 3", { exact: true })).toBeVisible();

  // Back to the grid from an expanded viewer: the column's width comes back too.
  await studio.getByRole("button", { name: "Expand view" }).click();
  await expect(sources.getByRole("button", { name: "Expand sources" })).toBeVisible();
  await studio.getByRole("button", { name: "Back to studio" }).click();
  await expect(studio.getByRole("group", { name: "Create" })).toBeVisible();
  await expect(sources.getByRole("button", { name: "Collapse sources" })).toBeVisible();
  // Not stored: the sources weren't collapsed by the user.
  await page.reload();
  await expect(sources.getByRole("listitem").filter({ hasText: SOURCE })).toBeVisible();
});

// An example (task 6.3) stays read-only in every layout: its rails offer only the way
// back, its tabs show the hint to make a copy.
const HINT = "Make a copy to chat and create.";

async function openExample(page: Page) {
  await page.goto("/sign-in");
  await clickWhenHydrated(page.getByRole("button", { name: "Try as guest" }));
  await expect(page).toHaveURL("/");
  await page.goto(`/notebooks/${E2E_EXAMPLE.id}`);
}

test("an example's rails offer nothing that writes", async ({ page }) => {
  await openExample(page);
  const { sources, studio } = panels(page);
  await clickWhenHydrated(sources.getByRole("button", { name: "Collapse sources" }));
  await studio.getByRole("button", { name: "Collapse studio" }).click();
  await expect(sources.getByRole("button", { name: "Expand sources" })).toBeVisible();
  await expect(sources.getByRole("button")).toHaveCount(1);
  await expect(studio.getByRole("button", { name: "Expand studio" })).toBeVisible();
  await expect(studio.getByRole("button")).toHaveCount(1);
  await studio.getByRole("button", { name: "Expand studio" }).click();
  await expect(studio.getByText(HINT)).toBeVisible();
});

test.describe("on a phone", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test("the columns are tabs, one at a time, with the keyboard too", async ({ page }) => {
    await guestNotebook(page);
    const { sources, chat, studio } = panels(page);
    const tabs = page.getByRole("tablist", { name: "Notebook" });
    const tab = (name: string) => tabs.getByRole("tab", { name });

    // The chat first; the others are there, hidden.
    await expect(tab("Chat")).toHaveAttribute("aria-selected", "true");
    await expect(chat).toBeVisible();
    await expect(sources).toBeHidden();
    await expect(studio).toBeHidden();
    await expect(page.getByRole("tabpanel")).toHaveCount(1);
    // No collapse buttons or expand view on a phone: each tab is the whole width.
    await expect(page.getByRole("button", { name: "Collapse sources" })).toHaveCount(0);

    await clickWhenHydrated(tab("Sources"));
    await expect(sources).toBeVisible();
    await expect(chat).toBeHidden();
    await addTextSource(page);

    // Arrow keys move along the tabs (and wrap), as a tab list's do.
    await tab("Sources").focus();
    await page.keyboard.press("ArrowLeft");
    await expect(tab("Studio")).toBeFocused();
    await expect(tab("Studio")).toHaveAttribute("aria-selected", "true");
    await expect(studio).toBeVisible();
    await expect(studio.getByRole("button", { name: "Quiz" })).toBeEnabled();
    await page.keyboard.press("Home");
    await expect(tab("Sources")).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("ArrowRight");
    await expect(tab("Chat")).toHaveAttribute("aria-selected", "true");
    await expect(chat).toBeVisible();

    // What a panel showed stays when its tab is left: the source opened, then back.
    await tab("Sources").tap();
    await sources.getByRole("button", { name: SOURCE, exact: true }).tap();
    await expect(sources.getByRole("article", { name: SOURCE })).toBeVisible();
    await tab("Chat").tap();
    await tab("Sources").tap();
    await expect(sources.getByRole("article", { name: SOURCE })).toBeVisible();
  });

  test("an example's tabs: read, with the hint to make a copy in each", async ({
    page,
  }) => {
    await openExample(page);
    const { sources, chat, studio } = panels(page);
    const tabs = page.getByRole("tablist", { name: "Notebook" });
    await expect(chat.getByText(HINT)).toBeVisible();
    await expect(
      chat.getByRole("textbox", { name: "Ask about your sources" }),
    ).toHaveCount(0);
    await clickWhenHydrated(tabs.getByRole("tab", { name: "Sources" }));
    await expect(sources.getByText(HINT)).toBeVisible();
    await expect(sources.getByRole("button", { name: "Add sources" })).toHaveCount(0);
    await tabs.getByRole("tab", { name: "Studio" }).tap();
    await expect(studio.getByText(HINT)).toBeVisible();
    await expect(
      studio.getByRole("group", { name: "Create" }).getByRole("button", { name: "Quiz" }),
    ).toBeDisabled();
  });
});
