import type { Page } from "@playwright/test";

import { clickWhenHydrated, expect, test } from "./fixtures";

// Resolves once the next Server Action call has answered: the title saves in the
// background, without anything on the page that says when it's done.
function nextActionResponse(page: Page) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.request().headers()["next-action"] !== undefined,
  );
}

test("a guest creates, renames and deletes a notebook", async ({ page }) => {
  // Better Auth's route lets only the endpoints the UI uses through (src/lib/auth/guard.ts):
  // the UI's own calls all get through.
  const authCalls: string[] = [];
  page.on("response", (response) => {
    const { pathname } = new URL(response.url());
    if (!pathname.startsWith("/api/auth/")) return;
    authCalls.push(`${response.request().method()} ${pathname} ${response.status()}`);
  });
  await page.goto("/");
  await expect(page).toHaveURL("/sign-in");
  await clickWhenHydrated(page.getByRole("button", { name: "Try as guest" }));

  await expect(page).toHaveURL("/");
  await expect(page.getByRole("heading", { name: "No notebooks yet" })).toBeVisible();

  // The header's button; the empty state has one too.
  await clickWhenHydrated(page.getByRole("button", { name: "New notebook" }).first());
  await expect(page).toHaveURL(/\/notebooks\/[0-9a-f-]{36}$/);
  for (const column of ["Sources", "Chat", "Studio"]) {
    await expect(page.getByRole("region", { name: column })).toBeVisible();
  }

  const title = page.getByRole("textbox", { name: "Notebook title" });
  await expect(title).toHaveValue("Untitled notebook");
  await title.fill("Plate tectonics");
  const saved = nextActionResponse(page);
  await title.press("Enter");
  expect((await saved).ok()).toBe(true);
  await expect(title).toHaveValue("Plate tectonics");

  await page.getByRole("link", { name: "Back to notebooks" }).click();
  await expect(page).toHaveURL("/");
  const card = page.getByRole("link", { name: /Plate tectonics/ });
  await expect(card).toBeVisible();
  await expect(card).toContainText("0 sources");

  // Rename through the card's menu.
  await page.getByRole("button", { name: "Actions for Plate tectonics" }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const renameDialog = page.getByRole("dialog", { name: "Rename notebook" });
  const newTitle = renameDialog.getByRole("textbox", { name: "Title" });
  // The dialog focuses its first field on open: the title can be typed right away.
  await expect(newTitle).toBeFocused();
  await newTitle.fill("Volcanoes");
  await renameDialog.getByRole("button", { name: "Save" }).click();
  await expect(renameDialog).toBeHidden();
  await expect(page.getByRole("link", { name: /Volcanoes/ })).toBeVisible();
  await expect(card).toBeHidden();

  // Delete through the card's menu, confirmed in the dialog.
  await page.getByRole("button", { name: "Actions for Volcanoes" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  const deleteDialog = page.getByRole("alertdialog", { name: "Delete notebook?" });
  await deleteDialog.getByRole("button", { name: "Delete" }).click();
  await expect(deleteDialog).toBeHidden();
  await expect(page.getByRole("heading", { name: "No notebooks yet" })).toBeVisible();
  await expect(page.getByRole("link", { name: /Volcanoes/ })).toBeHidden();

  // The theme from the user menu: dark, kept over a reload, then the system's again
  // (exploration F13). The test's browser asks for light.
  const html = page.locator("html");
  await page.getByRole("button", { name: "Guest" }).click();
  await expect(page.getByRole("menuitemradio", { name: "System" })).toBeChecked();
  await page.getByRole("menuitemradio", { name: "Dark" }).click();
  await expect(html).toHaveClass(/\bdark\b/);
  await page.reload();
  await expect(html).toHaveClass(/\bdark\b/);
  // The theme's class comes from next-themes' script, before React hydrates the menu.
  await clickWhenHydrated(page.getByRole("button", { name: "Guest" }));
  await page.getByRole("menuitemradio", { name: "System" }).click();
  await expect(html).not.toHaveClass(/\bdark\b/);

  // Signing out is a full page load: Back can't bring the guest's home page back from
  // the client router's cache, it asks the server, which sends it to /sign-in.
  await page.getByRole("button", { name: "Guest" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL("/sign-in");
  await page.goBack();
  await expect(page).toHaveURL("/sign-in");
  await expect(page.getByRole("button", { name: "Try as guest" })).toBeVisible();
  expect(authCalls).toEqual([
    "POST /api/auth/sign-in/anonymous 200",
    "POST /api/auth/sign-out 200",
  ]);
});

test("Sign in with GitHub leaves for GitHub with a state", async ({ page }) => {
  // GitHub itself isn't reached: where the browser is sent is what's checked.
  await page.route("https://github.com/**", (route) =>
    route.fulfill({ contentType: "text/plain", body: "GitHub" }),
  );
  await page.goto("/sign-in");
  await clickWhenHydrated(page.getByRole("button", { name: "Sign in with GitHub" }));
  await expect(page).toHaveURL(
    /^https:\/\/github\.com\/login\/oauth\/authorize\?.*state=/,
  );
});

test("a failed GitHub sign-in comes back with a message", async ({ page }) => {
  // Where Better Auth sends it (errorCallbackURL), with its error code.
  await page.goto("/sign-in?error=access_denied&error_description=denied");
  await expect(page.getByText("GitHub sign-in was cancelled")).toBeVisible();
  // Dropped from the URL, so a reload doesn't show it again.
  await expect(page).toHaveURL("/sign-in");
});

test("a guest's fourth notebook is refused with the quota's message", async ({
  page,
}) => {
  await page.goto("/sign-in");
  await clickWhenHydrated(page.getByRole("button", { name: "Try as guest" }));
  await expect(page).toHaveURL("/");
  for (let i = 0; i < 3; i++) {
    await clickWhenHydrated(page.getByRole("button", { name: "New notebook" }).first());
    await expect(page).toHaveURL(/\/notebooks\/[0-9a-f-]{36}$/);
    await page.getByRole("link", { name: "Back to notebooks" }).click();
    await expect(page).toHaveURL("/");
  }
  await clickWhenHydrated(page.getByRole("button", { name: "New notebook" }).first());
  await expect(
    page.getByText(
      "You can have at most 3 notebooks. Delete one first. Sign in with GitHub for more.",
    ),
  ).toBeVisible();
  await expect(page).toHaveURL("/");
});
