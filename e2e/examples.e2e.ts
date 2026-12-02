import { E2E_EXAMPLE } from "./example-notebook";
import { clickWhenHydrated, expect, test } from "./fixtures";

// The example notebooks (task 6.3): every guest sees them, opens one read-only and makes
// a copy to chat in. scripts/e2e.ts seeded E2E_EXAMPLE before the run.

const ANSWERED = { timeout: 20_000 };
const HINT = "Make a copy to chat and create.";

test("a guest opens an example read-only, makes a copy and asks it", async ({ page }) => {
  await page.goto("/sign-in");
  await clickWhenHydrated(page.getByRole("button", { name: "Try as guest" }));
  await expect(page).toHaveURL("/");

  // Above the guest's own (none yet).
  const examples = page.getByRole("region", { name: "Example notebooks" });
  const card = examples.getByRole("link", { name: E2E_EXAMPLE.title });
  await expect(card).toBeVisible();
  await expect(card).toContainText("1 source");
  await expect(examples.getByText("Example", { exact: true })).toBeVisible();
  await expect(examples.getByRole("button", { name: /^Actions for/ })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "No notebooks yet" })).toBeVisible();

  await card.click();
  await expect(page).toHaveURL(`/notebooks/${E2E_EXAMPLE.id}`);
  const sources = page.getByRole("region", { name: "Sources" });
  const chat = page.getByRole("region", { name: "Chat" });
  const studio = page.getByRole("region", { name: "Studio" });

  // Read: the title, the summary, the source and the note.
  await expect(page.getByRole("heading", { name: E2E_EXAMPLE.title })).toBeVisible();
  await expect(page.getByText("Example · read-only")).toBeVisible();
  await expect(chat.getByRole("article", { name: "Notebook summary" })).toBeVisible();
  // Nothing that writes: no title field, no adding, no menus, no chat input, no tiles.
  await expect(page.getByRole("textbox", { name: "Notebook title" })).toHaveCount(0);
  await expect(sources.getByRole("button", { name: "Add sources" })).toHaveCount(0);
  await expect(sources.getByRole("button", { name: "New note" })).toHaveCount(0);
  await expect(sources.getByText(HINT)).toBeVisible();
  const source = sources.getByRole("listitem").filter({ hasText: "Clean-room design" });
  await expect(
    source.getByRole("checkbox", { name: "Use Clean-room design" }),
  ).toBeDisabled();
  await expect(sources.getByRole("button", { name: /^Actions for/ })).toHaveCount(0);
  await expect(chat.getByRole("textbox", { name: "Ask about your sources" })).toHaveCount(
    0,
  );
  await expect(chat.getByText(HINT)).toBeVisible();
  await expect(
    studio.getByRole("group", { name: "Create" }).getByRole("button", { name: "Quiz" }),
  ).toBeDisabled();
  await expect(studio.getByText(HINT)).toBeVisible();

  // The source opens with its text, without its menu.
  await source.getByRole("button", { name: "Clean-room design", exact: true }).click();
  const view = sources.getByRole("article", { name: "Clean-room design" });
  await expect(view.getByRole("region", { name: "Full text" })).toContainText(
    "Phoenix Technologies",
  );
  await expect(sources.getByRole("button", { name: /^Actions for/ })).toHaveCount(0);
  await sources.getByRole("button", { name: "Back to sources" }).click();

  // The hand-written note opens to be read, not edited.
  await sources.getByRole("button", { name: "Questions to try", exact: true }).click();
  const note = sources.getByRole("article", { name: "Questions to try" });
  await expect(note).toContainText("Ask who cloned the IBM PC BIOS.");
  await expect(sources.getByRole("textbox")).toHaveCount(0);
  await sources.getByRole("button", { name: "Back to sources" }).click();

  // The copy: the guest's own notebook, with everything to change it.
  await clickWhenHydrated(page.getByRole("button", { name: "Make a copy" }).first());
  // Another notebook's page (the example's own matches the pattern too).
  await expect(page).toHaveURL(
    (url) =>
      /^\/notebooks\/[0-9a-f-]{36}$/.test(url.pathname) &&
      !url.pathname.endsWith(E2E_EXAMPLE.id),
  );
  await expect(page.getByRole("textbox", { name: "Notebook title" })).toHaveValue(
    E2E_EXAMPLE.title,
  );
  await expect(sources.getByRole("button", { name: "Add sources" })).toBeVisible();
  await expect(
    sources.getByRole("checkbox", { name: "Use Clean-room design" }),
  ).toBeEnabled();
  await expect(
    sources.getByRole("button", { name: "Questions to try", exact: true }),
  ).toBeVisible();

  // Asked straight away: the chunks came with their embeddings, nothing to ingest.
  const input = chat.getByRole("textbox", { name: "Ask about your sources" });
  await expect(input).toBeEnabled();
  await input.fill("Who cloned the IBM PC BIOS?");
  await input.press("Enter");
  const answer = chat.getByRole("article", { name: "Answer" }).first();
  await expect(answer).toContainText("The sources answer this", ANSWERED);
  await expect(
    answer.getByRole("button", {
      name: /^Citation 1: (Clean-room design|Questions to try)/,
    }),
  ).toBeVisible(ANSWERED);

  // Home: the copy is the guest's, the example is still there.
  await page.getByRole("link", { name: "Back to notebooks" }).click();
  await expect(page).toHaveURL("/");
  await expect(examples.getByRole("link", { name: E2E_EXAMPLE.title })).toBeVisible();
  const own = page.getByRole("button", { name: `Actions for ${E2E_EXAMPLE.title}` });
  await expect(own).toBeVisible();
});

test("an example's write routes refuse a guest: 404", async ({ page }) => {
  await page.goto("/sign-in");
  await clickWhenHydrated(page.getByRole("button", { name: "Try as guest" }));
  await expect(page).toHaveURL("/");
  // Same origin, with the guest's session: only the owner check stands in the way.
  const origin = new URL(page.url()).origin;
  const headers = { origin, "content-type": "application/json" };
  const chat = await page.request.post(`/api/notebooks/${E2E_EXAMPLE.id}/chat`, {
    headers,
    data: { trigger: "submit-message", message: { id: crypto.randomUUID(), text: "Hi" } },
  });
  expect(chat.status()).toBe(404);
  const output = await page.request.post(
    `/api/notebooks/${E2E_EXAMPLE.id}/studio/outputs`,
    { headers, data: { type: "quiz" } },
  );
  expect(output.status()).toBe(404);
  // Reading is allowed.
  const panel = await page.request.get(`/api/notebooks/${E2E_EXAMPLE.id}/sources`);
  expect(panel.status()).toBe(200);
});
