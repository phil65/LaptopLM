import type { Page, Route } from "@playwright/test";

import { expect, guestNotebook, test } from "./fixtures";

// The sources panel's edge cases from the M1 UI review
// (docs/reviews/2026-12-01-m1-milestone-ui.md): events through the dialog's portal,
// overlapping saves, errors while polling, uploads that outlive the page, actions that
// end after the user moved on. Requests are held or rewritten with page.route() to make
// each race happen every time.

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
  await dialog.getByLabel("Website URLs").fill("http://127.0.0.1:9/later");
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
