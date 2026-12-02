import type { Page } from "@playwright/test";

import { expect, guestNotebook, test } from "./fixtures";

// "Configure chat" (stored per notebook) and "Copy" on an answer, with the mock models:
// the mock answers "The sources answer this [1]." whatever the settings say (their way
// into the prompt is tested in src/lib/chat/answer.test.ts).

const INGESTED = { timeout: 30_000 };
const ANSWERED = { timeout: 20_000 };

async function addTextSource(page: Page, title: string) {
  const sources = page.getByRole("region", { name: "Sources" });
  await sources.getByRole("button", { name: "Add sources" }).click();
  const dialog = page.getByRole("dialog", { name: "Add sources" });
  await dialog.getByRole("tab", { name: "Text" }).click();
  await dialog.getByLabel("Title (optional)").fill(title);
  await dialog
    .getByRole("textbox", { name: "Text", exact: true })
    .fill("Plates move a few centimetres a year.");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog).toBeHidden();
  const row = sources.getByRole("listitem").filter({ hasText: title });
  await expect(row.getByRole("checkbox", { name: `Use ${title}` })).toBeEnabled(INGESTED);
}

test("the chat is configured per notebook, and an answer copies as text with its sources", async ({
  page,
  context,
}) => {
  await guestNotebook(page);
  await addTextSource(page, "Plate tectonics");
  const chat = page.getByRole("region", { name: "Chat" });

  await chat.getByRole("button", { name: "Configure chat" }).click();
  const dialog = page.getByRole("dialog", { name: "Configure chat" });
  await expect(dialog.getByRole("radio", { name: /^Default/ }).first()).toBeChecked();
  // The pills are labels of their radios: clicked as a user would.
  await dialog.getByText("Custom", { exact: true }).click();
  const instructions = dialog.getByLabel("How should the chat answer?");
  await expect(instructions).toBeFocused();
  // Custom without an instruction isn't one.
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "Describe how the chat should answer.",
  );
  await instructions.fill("Answer as a tutor for first-year students.");
  await expect(dialog).toContainText("42/500");
  await dialog.getByText("Longer", { exact: true }).click();
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Chat settings saved")).toBeVisible();

  // Stored: a reload opens it as saved.
  await page.reload();
  await chat.getByRole("button", { name: "Configure chat" }).click();
  await expect(dialog.getByRole("radio", { name: /^Custom/ })).toBeChecked();
  await expect(dialog.getByLabel("How should the chat answer?")).toHaveValue(
    "Answer as a tutor for first-year students.",
  );
  await expect(dialog.getByRole("radio", { name: "Longer" })).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // An answer, copied: the text with its marker, the source it cites after it.
  const origin = new URL(page.url()).origin;
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  const input = chat.getByRole("textbox", { name: "Ask about your sources" });
  await input.fill("How fast do plates move?");
  await input.press("Enter");
  const answer = chat.getByRole("article", { name: "Answer" }).first();
  await expect(answer.getByRole("button", { name: "Save to note" })).toBeVisible(
    ANSWERED,
  );
  await answer.getByRole("button", { name: "Copy" }).click();
  await expect(answer.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    "The sources answer this [1].\n\nSources:\n[1] Plate tectonics",
  );
});
