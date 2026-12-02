import type { Page, Response, Route } from "@playwright/test";

import { expect, guestNotebook, test } from "./fixtures";

// The sources panel's edge cases from the M1 UI review
// (docs/reviews/2026-12-01-m1-milestone-ui.md): events through the dialog's portal,
// overlapping saves, errors while polling, uploads that outlive the page, actions that
// end after the user moved on. Requests are held or rewritten with page.route() to make
// each race happen every time.

const INGESTED = { timeout: 30_000 };

const PDF = "%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n";

function panels(page: Page) {
  return {
    sources: page.getByRole("region", { name: "Sources" }),
    chat: page.getByRole("region", { name: "Chat" }),
  };
}

const isAction = (route: Route) =>
  route.request().method() === "POST" &&
  route.request().headers()["next-action"] !== undefined;

async function addText(page: Page, title: string, text: string): Promise<void> {
  const { sources } = panels(page);
  await sources.getByRole("button", { name: "Add sources" }).click();
  const dialog = page.getByRole("dialog", { name: "Add sources" });
  await dialog.getByRole("tab", { name: "Text" }).click();
  await dialog.getByLabel("Title (optional)").fill(title);
  await dialog.getByRole("textbox", { name: "Text", exact: true }).fill(text);
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(sources.getByRole("checkbox", { name: `Use ${title}` })).toBeEnabled(
    INGESTED,
  );
}

async function addFailingUrl(page: Page): Promise<void> {
  const { sources } = panels(page);
  await sources.getByRole("button", { name: "Add sources" }).click();
  const dialog = page.getByRole("dialog", { name: "Add sources" });
  await dialog.getByRole("tab", { name: "Websites" }).click();
  // Valid as a URL, but `.invalid` never resolves (RFC 6761): the job fails it at once.
  await dialog.getByLabel("Website URLs").fill("http://unknown.invalid/private");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(sources.getByText("This site couldn't be found.")).toBeVisible(INGESTED);
}

// A DataTransfer with one PDF, for dispatched drag events.
function droppedPdf(page: Page, name: string) {
  return page.evaluateHandle(
    ([content, fileName]) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([content], fileName, { type: "application/pdf" }));
      return transfer;
    },
    [PDF, name] as const,
  );
}

test("a file dropped into the dialog uploads once, without the panel's drop zone", async ({
  page,
}) => {
  await guestNotebook(page);
  const { sources } = panels(page);
  const uploads: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/sources/upload")) uploads.push(request.url());
  });

  await sources.getByRole("button", { name: "Add sources" }).click();
  const dialog = page.getByRole("dialog", { name: "Add sources" });
  const zone = dialog.getByText("Drop files here");
  const files = await droppedPdf(page, "Once.pdf");
  // The dialog is in a portal, outside the panel's DOM, but inside its React tree.
  await zone.dispatchEvent("dragenter", { dataTransfer: files });
  await zone.dispatchEvent("dragover", { dataTransfer: files });
  await expect(sources.getByText("Drop files to add them")).toBeHidden();
  await zone.dispatchEvent("drop", { dataTransfer: files });

  const rows = dialog.getByRole("list", { name: "Uploads" }).getByRole("listitem");
  await expect(rows.first()).toContainText("Added");
  await expect(rows).toHaveCount(1);
  expect(uploads).toHaveLength(1);

  // Dropped on another tab of the dialog: an upload too (the browser would otherwise
  // open the file in place of the app), still only one.
  await dialog.getByRole("tab", { name: "Text" }).click();
  const other = await droppedPdf(page, "Elsewhere.pdf");
  const textField = dialog.getByRole("textbox", { name: "Text", exact: true });
  await textField.dispatchEvent("dragover", { dataTransfer: other });
  await textField.dispatchEvent("drop", { dataTransfer: other });
  await expect(dialog.getByRole("tab", { name: "Upload" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(rows.filter({ hasText: "Elsewhere.pdf" })).toContainText("Added");
  await expect(rows).toHaveCount(2);
  expect(uploads).toHaveLength(2);
});

test("a checkbox clicked while Select all saves keeps its state", async ({ page }) => {
  await guestNotebook(page);
  const { sources } = panels(page);
  await addText(page, "Alpha", "The first text about plate tectonics.");
  await addText(page, "Beta", "The second text about volcanoes and magma.");
  const alpha = sources.getByRole("checkbox", { name: "Use Alpha" });
  await expect(alpha).toBeChecked();

  // Every state the checkbox shows from here on.
  await alpha.evaluate((element) => {
    const seen: string[] = [];
    (window as unknown as { alphaStates: string[] }).alphaStates = seen;
    new MutationObserver(() => seen.push(element.getAttribute("data-state")!)).observe(
      element,
      { attributes: true, attributeFilter: ["data-state"] },
    );
  });

  // Next sends actions one at a time: "select none" first, held; then Alpha's, held
  // longer, so a reload between the two sees "none" on the server.
  let actions = 0;
  await page.route(/\/notebooks\/[0-9a-f-]{36}$/, async (route) => {
    if (!isAction(route)) return route.fallback();
    actions++;
    await new Promise((resolve) => setTimeout(resolve, actions === 1 ? 800 : 1500));
    await route.fallback();
  });
  await sources.getByRole("checkbox", { name: "Select all" }).click();
  await expect(alpha).not.toBeChecked();
  await alpha.click();
  await expect(alpha).toBeChecked();

  await expect.poll(() => actions).toBe(2);
  // Both saved and reloaded.
  await page.waitForTimeout(2500);
  await expect(alpha).toBeChecked();
  await expect(sources.getByRole("checkbox", { name: "Use Beta" })).not.toBeChecked();
  const states = await page.evaluate(
    () => (window as unknown as { alphaStates: string[] }).alphaStates,
  );
  // Unchecked by Select all, checked by the click, never unchecked again.
  expect(states).toEqual(["unchecked", "checked"]);
  await page.unroute(/\/notebooks\/[0-9a-f-]{36}$/);
  await page.reload();
  await expect(alpha).toBeChecked();
});

const LIST = /\/api\/notebooks\/[0-9a-f-]{36}\/sources$/;
const isList = (response: Response) =>
  response.request().method() === "GET" && LIST.test(response.url());

// Adds a text source through the dialog; the add reloads the list when it has answered
// (an explicit reload, unlike the one SWR does on mount, which races the test, or on
// focus, which SWR ignores for 5 s after mounting).
async function addTextOnly(page: Page, text: string): Promise<void> {
  const { sources } = panels(page);
  await sources.getByRole("button", { name: "Add sources" }).click();
  const dialog = page.getByRole("dialog", { name: "Add sources" });
  await dialog.getByRole("tab", { name: "Text" }).click();
  await dialog.getByRole("textbox", { name: "Text", exact: true }).fill(text);
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
}

test("signed out while the panel is open: it says so and stops asking", async ({
  page,
}) => {
  await guestNotebook(page);
  const { sources } = panels(page);
  // The source stays "processing" for the page, so the list keeps polling.
  await page.route(LIST, async (route) => {
    const response = await route.fetch();
    if (response.status() !== 200) return route.fulfill({ response });
    const body = await response.json();
    for (const source of body.sources) source.status = "processing";
    await route.fulfill({ response, json: body });
  });
  await addTextOnly(page, "Notes on the polling panel");
  await expect(
    sources.getByRole("listitem").filter({ hasText: "Notes on the polling panel" }),
  ).toBeVisible();
  // A poll, not only the add's reload: the panel is polling.
  await page.waitForResponse((response) => isList(response) && response.ok());

  // The client has the source as processing and polls on. The rewriting goes first:
  // cookies cleared while it's installed, the next poll stalled before it reached the
  // network (every time, locally).
  await page.unrouteAll({ behavior: "wait" });
  let polls = 0;
  page.on("request", (request) => {
    if (LIST.test(request.url())) polls++;
  });
  await page.context().clearCookies();
  // The next poll: the proxy answers 401.
  await page.waitForResponse((response) => isList(response) && response.status() === 401);
  const alert = sources.getByRole("alert");
  await expect(alert).toContainText("You're signed out");
  await expect(alert.getByRole("link", { name: "Sign in" })).toHaveAttribute(
    "href",
    "/sign-in",
  );
  const after = polls;
  // Polling waits while the error stands, and a 401 isn't retried (SWR's first retry
  // would come within 7.5 s).
  await page.waitForTimeout(8000);
  expect(polls).toBe(after);
});

test("a server error while loading the list shows, and Try again loads it", async ({
  page,
}) => {
  await guestNotebook(page);
  const { sources } = panels(page);
  await page.route(LIST, (route) =>
    route.fulfill({ status: 500, json: { error: "internal", message: "Boom" } }),
  );
  const failed = page.waitForResponse(
    (response) => isList(response) && response.status() === 500,
  );
  await addTextOnly(page, "Notes on a failing server");
  await failed;
  const alert = sources.getByRole("alert");
  await expect(alert).toContainText("Couldn't load the sources");
  await page.unroute(LIST);
  await alert.getByRole("button", { name: "Try again" }).click();
  await expect(alert).toBeHidden();
  await expect(
    sources.getByRole("listitem").filter({ hasText: "Notes on a failing server" }),
  ).toBeVisible();
});

test("the header follows a summary that became ready between two polls", async ({
  page,
}) => {
  const notebookId = await guestNotebook(page);
  const { chat } = panels(page);
  // The client never sees "pending": as if the source became ready and the summary was
  // written between two polls. Until then, each poll answers as before the source was
  // ready (it sets the summary pending in the same transaction).
  await page.route(/\/api\/notebooks\/[0-9a-f-]{36}\/sources$/, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    if (body.notebook.summaryStatus === "pending") {
      body.notebook.summaryStatus = "none";
      for (const source of body.sources) {
        if (source.status === "ready") source.status = "processing";
      }
    }
    await route.fulfill({ response, json: body });
  });
  const refreshed = page.waitForRequest(
    (request) =>
      request.headers()["rsc"] === "1" &&
      request.headers()["next-router-prefetch"] === undefined &&
      new URL(request.url()).pathname === `/notebooks/${notebookId}`,
    INGESTED,
  );
  await addText(page, "Gamma", "A text about glaciers and ice ages.");
  await page.unroute(/\/api\/notebooks\/[0-9a-f-]{36}\/sources$/);
  await expect(chat.getByRole("article", { name: "Notebook summary" })).toContainText(
    "Mock summary",
    INGESTED,
  );
  await refreshed;
});

test("leaving the notebook cancels its uploads", async ({ page }) => {
  await guestNotebook(page);
  const { sources } = panels(page);
  const held: Route[] = [];
  let sent = 0;
  await page.route(/\/sources\/upload$/, (route) => {
    sent++;
    held.push(route);
  });

  await sources.getByRole("button", { name: "Add sources" }).click();
  const dialog = page.getByRole("dialog", { name: "Add sources" });
  await dialog.getByLabel("Choose files to upload").setInputFiles(
    Array.from({ length: 5 }, (_, index) => ({
      name: `File ${index}.pdf`,
      mimeType: "application/pdf",
      buffer: Buffer.from(`${PDF}%${index}\n`),
    })),
  );
  // Three at once, two waiting.
  await expect.poll(() => sent).toBe(3);
  await page.keyboard.press("Escape");
  await page.getByRole("link", { name: "Back to notebooks" }).click();
  await expect(page).toHaveURL("/");

  // The three held ones end now: none may start the waiting two.
  for (const route of held) await route.abort().catch(() => {});
  await page.waitForTimeout(1500);
  expect(sent).toBe(3);
});

test("a retried source that fails again shows its error in the source view", async ({
  page,
}) => {
  await guestNotebook(page);
  const { sources } = panels(page);
  await addFailingUrl(page);
  await sources
    .getByRole("button", { name: "unknown.invalid/private", exact: true })
    .click();
  const view = sources.getByRole("article", { name: "unknown.invalid/private" });
  await expect(view.getByText("This site couldn't be found.")).toBeVisible();

  // The list's reload after the retry answers late: by then the job has failed the
  // source again, so the list never sees it queued, while the view's own reload did.
  await page.route(/\/api\/notebooks\/[0-9a-f-]{36}\/sources$/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await route.fallback();
  });
  await view.getByRole("button", { name: "Retry" }).click();
  await expect(view.getByRole("button", { name: "Retry" })).toBeEnabled(INGESTED);
  await expect(view.getByText("This site couldn't be found.")).toBeVisible();
  await expect(view.getByText("Reading this source…")).toBeHidden();
});

test("a source removed in another tab: one error, no success", async ({ page }) => {
  await guestNotebook(page);
  const { sources } = panels(page);
  await addText(page, "Delta", "A text about deltas and rivers.");

  const other = await page.context().newPage();
  await other.goto(page.url());
  const otherRow = other
    .getByRole("region", { name: "Sources" })
    .getByRole("listitem")
    .filter({ hasText: "Delta" });

  const row = sources.getByRole("listitem").filter({ hasText: "Delta" });
  await row.getByRole("button", { name: "Actions for Delta" }).click();
  await page.getByRole("menuitem", { name: "Add note" }).click();
  const note = page.getByRole("dialog", { name: "Note on this source" });
  await note.getByRole("textbox", { name: "Note" }).fill("Too late");

  await otherRow.getByRole("button", { name: "Actions for Delta" }).click();
  await other.getByRole("menuitem", { name: "Remove" }).click();
  await other
    .getByRole("alertdialog", { name: "Remove source?" })
    .getByRole("button", { name: "Remove" })
    .click();
  await expect(otherRow).toHaveCount(0);
  await other.close();

  await note.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("This source no longer exists.")).toBeVisible();
  await expect(note).toBeHidden();
  // Not toHaveCount(0), which would wait for the toast to go.
  expect(await page.getByText("Note saved").count()).toBe(0);
});

test("an add that finishes after a switch to another tab leaves the dialog open", async ({
  page,
}) => {
  await guestNotebook(page);
  const { sources } = panels(page);
  await page.route(/\/notebooks\/[0-9a-f-]{36}$/, async (route) => {
    if (!isAction(route)) return route.fallback();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.fallback();
  });

  await sources.getByRole("button", { name: "Add sources" }).click();
  const dialog = page.getByRole("dialog", { name: "Add sources" });
  await dialog.getByRole("tab", { name: "Websites" }).click();
  await dialog.getByLabel("Website URLs").fill("http://unknown.invalid/later");
  const answered = page.waitForResponse(
    (response) => response.request().headers()["next-action"] !== undefined,
  );
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await dialog.getByRole("tab", { name: "Text" }).click();
  const text = dialog.getByRole("textbox", { name: "Text", exact: true });
  await text.fill("Half-written notes");

  await answered;
  await expect(page.getByText("Added 1 website")).toBeVisible();
  await expect(dialog).toBeVisible();
  await expect(text).toHaveValue("Half-written notes");
});
