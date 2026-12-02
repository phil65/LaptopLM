import type { Page } from "@playwright/test";

import { expect, guestNotebook, test } from "./fixtures";

// The quiz and flashcards (task 5.3) through the real server, worker and panel, with the
// mock models: the mock's quiz has three questions, each with the correct option
// "Mock text N" and the wrong ones "Mock text N 1" to "N 3" (shuffled by the server, so
// found by name, not position), all citing the source's first passage; the flashcards
// are "Mock front N" / "Mock back N".

// Ingestion and the jobs run in the worker, polled every 2 s.
const WORKER = { timeout: 30_000 };
const SOURCE = "Plate tectonics";
const TEXT = "The lithosphere is broken into plates that move over the mantle.";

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

// The source view's highlighted text, or null without a highlight.
function highlighted(page: Page) {
  return page.evaluate(() => {
    const highlight = CSS.highlights.get("laptoplm-passage");
    if (!highlight) return null;
    return [...highlight].map((range) => range.toString()).join("|");
  });
}

// The one output in the list, once its job is done, opened.
async function openReady(page: Page, type: string) {
  const { studio } = panels(page);
  const row = studio.getByRole("list", { name: "Studio outputs" }).getByRole("listitem");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(`${type} · 1 source`);
  await expect(row).toContainText("Mock title", WORKER);
  await row.getByRole("button", { name: "Mock title", exact: true }).click();
  return studio.getByRole("article", { name: "Mock title" });
}

test("a quiz: a hint, a wrong and a right answer with their explanations, the score, a retry", async ({
  page,
}) => {
  await guestNotebook(page);
  const { sources, studio } = panels(page);
  await addTextSource(page);

  // Made with options: the tile's Customize, the pills clicked as a user would.
  await studio
    .getByRole("group", { name: "Quiz", exact: true })
    .getByRole("button", { name: "Customize" })
    .click();
  const dialog = page.getByRole("dialog", { name: "Customize quiz" });
  await dialog.getByText("Fewer", { exact: true }).click();
  await dialog.getByText("Hard", { exact: true }).click();
  await expect(dialog.getByRole("radio", { name: "Hard" })).toBeChecked();
  await dialog.getByRole("button", { name: "Generate" }).click();
  await expect(dialog).toBeHidden();
  const quiz = await openReady(page, "Quiz");

  // Question 1: the hint, then a wrong answer.
  await expect(quiz.getByText("Question 1 of 3")).toBeVisible();
  await expect(quiz.getByText("Mock question 1")).toBeVisible();
  const options = quiz.getByRole("list").getByRole("button");
  await expect(options).toHaveCount(4);
  await quiz.getByRole("button", { name: "Hint" }).click();
  await expect(quiz.getByText("Mock hint 1")).toBeVisible();
  await quiz.getByRole("button", { name: /Mock text 1 1$/ }).click();
  const feedback = quiz.locator("output");
  await expect(feedback).toContainText("Not quite. The answer is Mock text 1.");
  await expect(feedback).toContainText("Mock explanation 1 1");
  await expect(feedback).toContainText("Mock explanation 1");
  await expect(
    quiz.getByRole("button", { name: /Mock text 1 \(correct answer\)$/ }),
  ).toBeVisible();
  // An answer is final: the other options are aria-disabled (still focusable), and a
  // click on one (forced: Playwright waits for enabled ones) changes nothing.
  await expect(quiz.getByRole("button", { name: /Mock text 1 2$/ })).toBeDisabled();
  await quiz.getByRole("button", { name: /Mock text 1 2$/ }).click({ force: true });
  await expect(feedback).toContainText("Not quite.");

  // Where the answer comes from: the source opens at the passage.
  await quiz.getByRole("button", { name: `Open ${SOURCE} at the passage` }).click();
  await expect(sources.getByRole("article", { name: SOURCE })).toBeVisible();
  // Found in the source's text: highlighted with the CSS Custom Highlight API (as in
  // passage-highlight.e2e.ts), not shown apart as a missing passage.
  await expect.poll(() => highlighted(page)).toBe(TEXT);
  await expect(sources.getByRole("region", { name: "Cited passage" })).toBeHidden();

  // Question 2 takes the focus; a right answer.
  await quiz.getByRole("button", { name: "Next question" }).click();
  await expect(quiz.getByText("Question 2 of 3")).toBeVisible();
  await expect(page.locator(":focus")).toContainText("Mock question 2");
  // On a short window the feedback comes in below the fold: it's scrolled to
  // (exploration F13).
  const viewport = page.viewportSize()!;
  await page.setViewportSize({ width: viewport.width, height: 480 });
  await quiz.getByRole("button", { name: /Mock text 2$/ }).click();
  await expect(feedback).toContainText("Right!");
  await expect(feedback).toBeInViewport({ ratio: 1 });
  await page.setViewportSize(viewport);
  await quiz.getByRole("button", { name: "Next question" }).click();

  // Question 3 with the keyboard: Tab to an option, Enter.
  await expect(quiz.getByText("Question 3 of 3")).toBeVisible();
  await quiz.getByRole("button", { name: /Mock text 3$/ }).focus();
  await page.keyboard.press("Enter");
  await expect(feedback).toContainText("Right!");
  await quiz.getByRole("button", { name: "See score" }).click();

  await expect(quiz.getByText("2 / 3")).toBeVisible();
  await quiz.getByRole("button", { name: "Retry" }).click();
  await expect(quiz.getByText("Question 1 of 3")).toBeVisible();
  await expect(options.first()).not.toHaveAttribute("aria-disabled", "true");
});

test("flashcards: flipped and paged with the keyboard, shuffled", async ({ page }) => {
  await guestNotebook(page);
  const { studio } = panels(page);
  await addTextSource(page);

  await studio
    .getByRole("group", { name: "Flashcards", exact: true })
    .getByRole("button", { name: "Flashcards", exact: true })
    .click();
  const cards = await openReady(page, "Flashcards");

  await expect(cards.getByText("Card 1 of 3", { exact: true })).toBeVisible();
  const card = cards.getByRole("button", { name: "Front Mock front 1" });
  await card.focus();
  // The side that turned up is announced.
  const live = cards.locator("[aria-live=polite]");
  await page.keyboard.press("Space");
  await expect(cards.getByRole("button", { name: "Back Mock back 1" })).toBeFocused();
  await expect(live).toHaveText("Back: Mock back 1");
  await expect(
    cards.getByRole("button", { name: `Open ${SOURCE} at the passage` }),
  ).toBeVisible();

  // The next card shows its front.
  await page.keyboard.press("ArrowRight");
  await expect(cards.getByText("Card 2 of 3", { exact: true })).toBeVisible();
  await expect(cards.getByRole("button", { name: "Front Mock front 2" })).toBeFocused();
  await expect(live).toHaveText("Card 2 of 3, front: Mock front 2");
  await page.keyboard.press("Enter");
  await expect(cards.getByRole("button", { name: "Back Mock back 2" })).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await expect(cards.getByText("Card 1 of 3", { exact: true })).toBeVisible();

  // The buttons too: past the last card there is none.
  await cards.getByRole("button", { name: "Next", exact: true }).click();
  await cards.getByRole("button", { name: "Next", exact: true }).click();
  await expect(cards.getByText("Card 3 of 3", { exact: true })).toBeVisible();
  const next = cards.getByRole("button", { name: "Next", exact: true });
  await expect(next).toBeDisabled();
  await expect(next).toBeFocused();
  await next.click({ force: true });
  await expect(cards.getByText("Card 3 of 3", { exact: true })).toBeVisible();

  // Shuffled: from the first card of a new order; "In order" hands focus to "Shuffle".
  await cards.getByRole("button", { name: "Shuffle" }).click();
  await expect(cards.getByText("Card 1 of 3", { exact: true })).toBeVisible();
  const inOrder = cards.getByRole("button", { name: "In order" });
  await inOrder.click();
  await expect(inOrder).toBeHidden();
  await expect(cards.getByRole("button", { name: "Shuffle" })).toBeFocused();
  await expect(cards.getByRole("button", { name: "Front Mock front 1" })).toBeVisible();
});
