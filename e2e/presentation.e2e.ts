import { accessSync, constants } from "node:fs";

import type { Page } from "@playwright/test";

import { expect, guestNotebook, test } from "./fixtures";

// The presentation (task 5.4) through the panel, the real worker and marp-cli: the mock
// models' small deck (a title slide and three content slides), rendered in Chromium, shown
// slide by slide, with its PDF and PPTX. The worker needs a Chromium (the paths
// src/lib/presentation/render.ts tries): without one this test is skipped, and says so.

const BROWSERS = [
  process.env.CHROME_PATH,
  "/usr/bin/chromium-headless-shell",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
];
const hasChromium = BROWSERS.some((path) => {
  if (!path) return false;
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
});

// The model call and three marp-cli runs (a few seconds each) in the worker.
const WORKER = { timeout: 60_000 };

async function addTextSource(page: Page, title: string) {
  const sources = page.getByRole("region", { name: "Sources" });
  await sources.getByRole("button", { name: "Add sources" }).click();
  const dialog = page.getByRole("dialog", { name: "Add sources" });
  await dialog.getByRole("tab", { name: "Text" }).click();
  await dialog.getByLabel("Title (optional)").fill(title);
  await dialog
    .getByRole("textbox", { name: "Text", exact: true })
    .fill("The lithosphere is broken into plates that move over the mantle.");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog).toBeHidden();
  const row = sources.getByRole("listitem").filter({ hasText: title });
  await expect(row.getByRole("checkbox", { name: `Use ${title}` })).toBeEnabled({
    timeout: 30_000,
  });
}

test("a presentation is rendered, shown slide by slide, and downloads as PDF and PPTX", async ({
  page,
}) => {
  test.skip(!hasChromium, "No Chromium for marp-cli (set CHROME_PATH or install one)");
  test.setTimeout(120_000);
  await guestNotebook(page);
  await addTextSource(page, "Plate tectonics");
  const studio = page.getByRole("region", { name: "Studio" });
  await studio
    .getByRole("group", { name: "Create" })
    .getByRole("button", { name: "Presentation" })
    .click();

  const row = studio.getByRole("list", { name: "Studio outputs" }).getByRole("listitem");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Mock title", WORKER);
  await row.getByRole("button", { name: "Mock title", exact: true }).click();

  const viewer = studio.getByRole("region", { name: "Presentation" });
  await expect(viewer.getByText("Slide 1 of 4")).toBeVisible();
  const slide = viewer.getByRole("button", { name: /^Slide 1 of 4: Mock title/ });
  const image = slide.getByRole("img");
  await expect(image).toHaveJSProperty("complete", true);
  expect(await image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1920);
  await expect(viewer.getByText("Mock intro")).toBeVisible();
  // The arrows are below the slide, not on its text (issue #3).
  const slideBox = (await image.boundingBox())!;
  for (const name of ["Previous slide", "Next slide", "Fullscreen"]) {
    const box = (await viewer.getByRole("button", { name, exact: true }).boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(slideBox.y + slideBox.height);
  }

  // The arrow keys, a thumbnail, a click on the slide.
  await slide.press("ArrowRight");
  await expect(viewer.getByText("Slide 2 of 4")).toBeVisible();
  await viewer.getByRole("button", { name: /^Slide 2 of 4/ }).press("End");
  await expect(viewer.getByText("Slide 4 of 4")).toBeVisible();
  const thumbnails = viewer.getByRole("list", { name: "Slides" }).getByRole("button");
  await expect(thumbnails).toHaveCount(4);
  await thumbnails.nth(1).click();
  await expect(thumbnails.nth(1)).toHaveAttribute("aria-current", "true");
  await viewer.getByRole("button", { name: /^Slide 2 of 4/ }).click();
  await expect(viewer.getByText("Slide 3 of 4")).toBeVisible();
  await expect(viewer.getByText("Plate tectonics")).toBeVisible();

  // Fullscreen: the keys work with the focus anywhere (review 5.4 #5).
  await viewer.getByRole("button", { name: "Fullscreen" }).click();
  const exit = viewer.getByRole("button", { name: "Exit fullscreen" });
  await expect(exit).toBeVisible();
  // The focus follows the toggle into the fullscreen bar, which shows while it's there.
  await expect(exit).toBeFocused();
  const bar = exit.locator("..");
  const opacity = () => bar.evaluate((element) => getComputedStyle(element).opacity);
  await expect.poll(opacity).toBe("1");
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  // Without the pointer or the focus there, it's out of the slide's way.
  await page.mouse.move(5, 5);
  await expect.poll(opacity).toBe("0");
  await page.keyboard.press("ArrowRight");
  await expect(viewer.getByText("Slide 4 of 4")).toBeVisible();
  // Next takes the viewer to the last slide and keeps the focus there (aria-disabled,
  // not disabled), so the keys still work.
  await page.keyboard.press("ArrowLeft");
  await expect(viewer.getByText("Slide 3 of 4")).toBeVisible();
  const next = viewer.getByRole("button", { name: "Next slide", exact: true });
  await next.focus();
  await page.keyboard.press("Enter");
  await expect(viewer.getByText("Slide 4 of 4")).toBeVisible();
  await expect(next).toBeFocused();
  await page.keyboard.press("Home");
  await expect(viewer.getByText("Slide 1 of 4")).toBeVisible();
  await exit.click();
  await expect(viewer.getByRole("button", { name: "Fullscreen" })).toBeFocused();

  // The files through the owner-checked route.
  for (const [name, type, magic] of [
    ["PDF", "application/pdf", "%PDF-"],
    [
      "PowerPoint",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "PK",
    ],
  ] as const) {
    const href = await viewer.getByRole("link", { name }).getAttribute("href");
    const response = await page.request.get(href!);
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toBe(type);
    expect(response.headers()["content-disposition"]).toMatch(/^attachment/);
    expect((await response.body()).subarray(0, magic.length).toString("latin1")).toBe(
      magic,
    );
  }
});
