import { accessSync, constants } from "node:fs";

import type { Page } from "@playwright/test";

import { expect, guestNotebook, test } from "./fixtures";

// The video overview (task 5.5) through the panel and the real worker: the mock models'
// small deck (a title slide and three content slides), rendered in Chromium, a mock voice
// per slide (a tone), joined by ffmpeg into an MP4. The worker needs a Chromium (the paths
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

// Two model calls, a marp-cli run, four recordings (the mock takes 4.5 s each, two at a
// time) and ffmpeg in the worker.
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

test("a video overview is made, plays from the file route, and has its transcript", async ({
  page,
}) => {
  test.skip(!hasChromium, "No Chromium for marp-cli (set CHROME_PATH or install one)");
  test.setTimeout(120_000);
  await guestNotebook(page);
  await addTextSource(page, "Plate tectonics");
  const studio = page.getByRole("region", { name: "Studio" });
  await studio
    .getByRole("group", { name: "Create" })
    .getByRole("button", { name: "Video overview" })
    .click();

  const row = studio.getByRole("list", { name: "Studio outputs" }).getByRole("listitem");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(/Recording slide \d of 4/, WORKER);
  await expect(row).toContainText("Mock title", WORKER);
  await row.getByRole("button", { name: "Mock title", exact: true }).click();

  const viewer = studio.getByRole("region", { name: "Video overview" });
  await expect(viewer.getByText("AI-generated")).toBeVisible();
  const transcript = viewer.getByRole("region", { name: "Transcript" });
  await expect(transcript.getByRole("listitem")).toHaveCount(4);
  await expect(transcript.getByRole("listitem").first()).toHaveAttribute(
    "aria-current",
    "true",
  );

  // The MP4 from the owner-checked route, with byte ranges for seeking.
  const video = viewer.locator("video");
  const src = (await video.getAttribute("src"))!;
  const whole = await page.request.get(src);
  expect(whole.status()).toBe(200);
  expect(whole.headers()["content-type"]).toBe("video/mp4");
  expect((await whole.body()).subarray(4, 8).toString("latin1")).toBe("ftyp");
  const part = await page.request.get(src, { headers: { Range: "bytes=0-99" } });
  expect(part.status()).toBe(206);
  expect((await part.body()).byteLength).toBe(100);
  const poster = await page.request.get((await video.getAttribute("poster"))!);
  expect(poster.headers()["content-type"]).toBe("image/png");
  await expect(viewer.getByRole("link", { name: "Download" })).toHaveAttribute(
    "href",
    src,
  );

  // Playwright's Chromium has no H.264: where the browser plays it, the metadata loads
  // and a slide's time seeks there.
  const playable = await video.evaluate(
    (element: HTMLVideoElement) =>
      element.canPlayType('video/mp4; codecs="avc1.640028, mp4a.40.2"') !== "",
  );
  if (playable) {
    await expect
      .poll(() => video.evaluate((element: HTMLVideoElement) => element.duration))
      .toBeGreaterThan(5);
    await transcript.getByRole("listitem").nth(2).getByRole("button").click();
    await expect(transcript.getByRole("listitem").nth(2)).toHaveAttribute(
      "aria-current",
      "true",
    );
  }
});
