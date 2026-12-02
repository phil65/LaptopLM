import type { Page } from "@playwright/test";

import { clickWhenHydrated, expect, guestNotebook, test } from "./fixtures";

// The chat (task 2.5) with the mock models (src/lib/ai/mock.ts): the mock searches the
// sources for the whole question and answers "The sources answer this [1]." from the
// first passage. A short text source is one chunk, so passage 1 is all of it.

const INGESTED = { timeout: 30_000 };
const ANSWERED = { timeout: 20_000 };
const HIGHLIGHT = "laptoplm-passage";
const TEXT = "Plates move a few centimetres a year. Ridges create new crust.";

function panels(page: Page) {
  const chat = page.getByRole("region", { name: "Chat" });
  return {
    sources: page.getByRole("region", { name: "Sources" }),
    chat,
    input: chat.getByRole("textbox", { name: "Ask about your sources" }),
    questions: chat.getByRole("article", { name: "Question", exact: true }),
    answers: chat.getByRole("article", { name: "Answer" }),
  };
}

async function addTextSource(page: Page, title: string, text: string) {
  const { sources } = panels(page);
  await sources.getByRole("button", { name: "Add sources" }).click();
  const dialog = page.getByRole("dialog", { name: "Add sources" });
  await dialog.getByRole("tab", { name: "Text" }).click();
  await dialog.getByLabel("Title (optional)").fill(title);
  await dialog.getByRole("textbox", { name: "Text", exact: true }).fill(text);
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog).toBeHidden();
  const row = sources.getByRole("listitem").filter({ hasText: title });
  await expect(row.getByRole("checkbox", { name: `Use ${title}` })).toBeEnabled(INGESTED);
}

// The highlighted text in the source view, or null without a highlight.
function highlighted(page: Page) {
  return page.evaluate((name) => {
    const highlight = CSS.highlights.get(name);
    if (!highlight) return null;
    return [...highlight].map((range) => range.toString()).join("|");
  }, HIGHLIGHT);
}

test("a question is answered with a cited passage that opens its source; saved, reloaded, cleared", async ({
  page,
}) => {
  const notebookId = await guestNotebook(page);
  const { sources, chat, input, questions, answers } = panels(page);

  // Nothing to ask about yet.
  await expect(input).toBeDisabled();
  await expect(chat.getByText("Add a source to ask about it.")).toBeVisible();

  await addTextSource(page, "Plate tectonics", TEXT);
  await expect(chat.getByText("1 source", { exact: true })).toBeVisible();
  await expect(input).toBeEnabled();

  // Shift+Enter is a new line, Enter sends.
  await input.fill("How fast do");
  await input.press("Shift+Enter");
  await input.pressSequentially("plates move?");
  await expect(input).toHaveValue("How fast do\nplates move?");
  await input.press("Enter");
  await expect(input).toHaveValue("");
  await expect(questions).toHaveText(["How fast do\nplates move?"]);

  const answer = answers.first();
  await expect(answer).toContainText("The sources answer this", ANSWERED);
  await expect(answer.getByRole("button", { name: "Save to note" })).toBeVisible(
    ANSWERED,
  );
  // The search step, folded: the query and what it found.
  const step = answer.locator("details");
  await expect(step.locator("summary")).toContainText(
    "Searched: “How fast do plates move?”",
  );
  await expect(step.locator("summary")).toContainText("1 passage");
  await step.locator("summary").click();
  await expect(step.getByText("Plate tectonics", { exact: true })).toBeVisible();

  // The chip: its passage on hover, the source at the passage on click.
  const chip = answer.getByRole("button", { name: "Citation 1: Plate tectonics" });
  await expect(chip).toHaveText("1");
  await expect(answer).not.toContainText("[1]");
  await chip.hover();
  const card = page.locator('[data-slot="hover-card-content"]');
  await expect(card).toContainText("Plate tectonics");
  await expect(card).toContainText(TEXT);
  await chip.click();
  await expect(card).toBeHidden();
  // A click right after the pointer arrives, before the card's delay: it stays closed
  // (review 2.5 #5).
  await page.mouse.move(0, 0);
  await chip.click();
  await page.waitForTimeout(500);
  await expect(card).toBeHidden();
  const view = sources.getByRole("article", { name: "Plate tectonics" });
  await expect(view.getByRole("heading", { name: "Plate tectonics" })).toBeVisible();
  await expect.poll(() => highlighted(page)).toBe(TEXT);

  // Saved as a note: the panel's data lists it (the notes list is the notes UI's).
  await answer.getByRole("button", { name: "Save to note" }).click();
  await expect(page.getByText("Saved to notes")).toBeVisible();
  const response = await page.request.get(`/api/notebooks/${notebookId}/sources`);
  const { notes } = (await response.json()) as {
    notes: { kind: string; title: string }[];
  };
  expect(notes.map((note) => note.kind)).toEqual(["saved_answer"]);
  // Titled by its question (exploration F4).
  expect(notes.map((note) => note.title)).toEqual(["How fast do plates move?"]);

  // The server keeps the conversation.
  await page.reload();
  await expect(questions).toHaveText(["How fast do\nplates move?"]);
  await expect(answers).toHaveCount(1);
  await expect(
    answers.first().getByRole("button", { name: "Citation 1: Plate tectonics" }),
  ).toBeVisible();
  await expect(answers.first().locator("summary")).toContainText("1 passage");

  // Cleared, after a confirmation; it stays cleared.
  await chat.getByRole("button", { name: "Clear chat" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Clear the chat?" });
  await confirm.getByRole("button", { name: "Clear chat" }).click();
  await expect(confirm).toBeHidden();
  await expect(questions).toHaveCount(0);
  await expect(answers).toHaveCount(0);
  await page.reload();
  await expect(chat.getByRole("region", { name: "Suggested questions" })).toBeVisible(
    INGESTED,
  );
  await expect(questions).toHaveCount(0);
});

test("a suggested question, or one asked from elsewhere on the page, is sent", async ({
  page,
}) => {
  await guestNotebook(page);
  const { chat, questions, answers } = panels(page);
  await addTextSource(page, "Plate tectonics", TEXT);

  const suggested = chat.getByRole("region", { name: "Suggested questions" });
  const question = suggested.getByRole("button", { name: "Mock questions 1" });
  await expect(question).toBeVisible(INGESTED);
  await question.click();
  await expect(questions).toHaveText(["Mock questions 1"]);
  await expect(answers.first()).toContainText("The sources answer this", ANSWERED);
  // The suggestions are for an empty chat.
  await expect(suggested).toBeHidden();

  // Asked from elsewhere on the page (a studio viewer): sent as if typed.
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent("laptoplm:ask", { detail: { question: "What do ridges do?" } }),
    ),
  );
  await expect(questions).toHaveText(["Mock questions 1", "What do ridges do?"]);
  await expect(answers.nth(1)).toContainText("The sources answer this", ANSWERED);
});

test("after a refused or failed request, Try again answers the question once", async ({
  page,
}) => {
  const notebookId = await guestNotebook(page);
  const { chat, input, questions, answers } = panels(page);
  await addTextSource(page, "Plate tectonics", TEXT);

  // The first request: another answer is being written (409); the second fails on the
  // way (a 500 the server never saw): neither stored the question.
  let calls = 0;
  const url = `**/api/notebooks/${notebookId}/chat`;
  await page.route(url, async (route) => {
    calls += 1;
    if (calls === 1) {
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          error: "busy",
          message: "An answer is already being written.",
        }),
      });
      return;
    }
    await route.fulfill({ status: 500, body: "" });
  });

  await input.fill("How fast do plates move?");
  await input.press("Enter");
  const alert = chat.getByRole("alert");
  await expect(alert).toContainText("An answer is already being written.");
  await alert.getByRole("button", { name: "Try again" }).click();
  await expect(alert).toContainText("Something went wrong. Try again.");
  expect(calls).toBe(2);

  await page.unroute(url);
  await alert.getByRole("button", { name: "Try again" }).click();
  await expect(alert).toBeHidden();
  await expect(answers.first()).toContainText("The sources answer this", ANSWERED);
  await expect(questions).toHaveText(["How fast do plates move?"]);

  await page.reload();
  await expect(questions).toHaveText(["How fast do plates move?"]);
  await expect(answers).toHaveCount(1);
});

test.describe("on a touch screen", () => {
  // A phone: on a desktop with touch, Chromium still clicks after a cancelled touchstart.
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 412, height: 915 } });

  test("a tap on a chip opens the source at the passage (review 2.5 #2)", async ({
    page,
  }) => {
    await guestNotebook(page);
    const { sources, input, answers } = panels(page);
    // A phone: the columns are tabs (task 6.4).
    await clickWhenHydrated(page.getByRole("tab", { name: "Sources" }));
    await addTextSource(page, "Plate tectonics", TEXT);
    await page.getByRole("tab", { name: "Chat" }).tap();
    await input.fill("How fast do plates move?");
    await input.press("Enter");
    const answer = answers.first();
    await expect(answer.getByRole("button", { name: "Save to note" })).toBeVisible(
      ANSWERED,
    );
    await answer.getByRole("button", { name: "Citation 1: Plate tectonics" }).tap();
    // The chip brings its source's tab up.
    await expect(page.getByRole("tab", { name: "Sources" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(answer).toBeHidden();
    const view = sources.getByRole("article", { name: "Plate tectonics" });
    await expect(view.getByRole("heading", { name: "Plate tectonics" })).toBeVisible();
    await expect.poll(() => highlighted(page)).toBe(TEXT);
  });
});

test.describe("M2 milestone review", () => {
  test("a request that fails at once doesn't block the next question (#1)", async ({
    page,
  }) => {
    const notebookId = await guestNotebook(page);
    const { chat, input, questions, answers } = panels(page);
    await addTextSource(page, "Plate tectonics", TEXT);
    const url = `**/api/notebooks/${notebookId}/chat`;
    await page.route(url, (route) => route.abort("failed"), { times: 1 });
    await input.fill("How fast do plates move?");
    await input.press("Enter");
    await expect(chat.getByRole("alert")).toContainText("connection was lost");
    await input.fill("What do ridges do?");
    await input.press("Enter");
    await expect(answers.first()).toContainText("The sources answer this", ANSWERED);
    await expect(questions.last()).toHaveText("What do ridges do?");
  });

  test("a double click on Try again sends one request (#2)", async ({ page }) => {
    const notebookId = await guestNotebook(page);
    const { chat, input, questions, answers } = panels(page);
    await addTextSource(page, "Plate tectonics", TEXT);
    let calls = 0;
    await page.route(`**/api/notebooks/${notebookId}/chat`, async (route) => {
      calls += 1;
      if (calls === 1) await route.fulfill({ status: 500, body: "" });
      else await route.continue();
    });
    await input.fill("How fast do plates move?");
    await input.press("Enter");
    const alert = chat.getByRole("alert");
    await alert.getByRole("button", { name: "Try again" }).dblclick();
    await expect(answers.first()).toContainText("The sources answer this", ANSWERED);
    await expect(alert).toBeHidden();
    expect(calls).toBe(2);
    await expect(questions).toHaveCount(1);
  });

  test("a long unbroken paste keeps the input inside the chat (#3)", async ({ page }) => {
    await guestNotebook(page);
    const { chat, input } = panels(page);
    await addTextSource(page, "Plate tectonics", TEXT);
    await input.fill(`https://example.com/${"x".repeat(400)}`);
    const card = (await chat.boundingBox())!;
    const send = (await chat.getByRole("button", { name: "Send" }).boundingBox())!;
    expect(send.x + send.width).toBeLessThanOrEqual(card.x + card.width);
  });

  test("a chip opened with the keyboard shows its card again on the next focus (#4)", async ({
    page,
  }) => {
    await guestNotebook(page);
    const { input, answers } = panels(page);
    await addTextSource(page, "Plate tectonics", TEXT);
    await input.fill("How fast do plates move?");
    await input.press("Enter");
    const chip = answers
      .first()
      .getByRole("button", { name: "Citation 1: Plate tectonics" });
    await expect(
      answers.first().getByRole("button", { name: "Save to note" }),
    ).toBeVisible(ANSWERED);
    const card = page.locator('[data-slot="hover-card-content"]');
    await chip.focus();
    await expect(card).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(card).toBeHidden();
    await input.focus();
    await chip.focus();
    await expect(card).toBeVisible();
  });
});

test.describe("on a short screen", () => {
  test.use({ viewport: { width: 390, height: 420 } });

  test("an empty chat starts at the top of the summary (#6)", async ({ page }) => {
    await guestNotebook(page);
    const { chat } = panels(page);
    // Narrow: the columns are tabs (task 6.4).
    await clickWhenHydrated(page.getByRole("tab", { name: "Sources" }));
    await addTextSource(page, "Plate tectonics", TEXT);
    await page.getByRole("tab", { name: "Chat" }).click();
    await expect(chat.getByRole("region", { name: "Suggested questions" })).toBeVisible(
      INGESTED,
    );
    const scroller = chat.locator(".overflow-y-auto");
    const { top, overflows } = await scroller.evaluate((element) => ({
      top: element.scrollTop,
      overflows: element.scrollHeight > element.clientHeight,
    }));
    expect(overflows).toBe(true);
    expect(top).toBe(0);
  });
});
