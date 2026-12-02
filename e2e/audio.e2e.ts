import type { Page } from "@playwright/test";

import { expect, guestNotebook, test } from "./fixtures";

// The audio overview (tasks 4.3, 4.4) through the real server and worker, with the mock
// models: the script (lines alternating between the hosts), a tone per line as speech
// (each recording takes 4.5 s, src/lib/ai/mock.ts), ffmpeg's MP3. Made from the studio's
// tile, played in the notebook's player, which keeps playing when the viewer closes and
// stops when the output is deleted.

// Ingestion and the job run in the worker; the list polls every 2 s.
const WORKER = { timeout: 30_000 };

function panels(page: Page) {
  return {
    sources: page.getByRole("region", { name: "Sources" }),
    studio: page.getByRole("region", { name: "Studio" }),
    player: page.getByRole("region", { name: "Audio player" }),
  };
}

async function addTextSource(page: Page, title: string) {
  const { sources } = panels(page);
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
  await expect(row.getByRole("checkbox", { name: `Use ${title}` })).toBeEnabled(WORKER);
}

test("an audio overview is made, plays on while the studio is browsed, and stops when deleted", async ({
  page,
}) => {
  // Ingestion, a job with a 4.5 s recording, playback.
  test.setTimeout(60_000);
  await guestNotebook(page);
  const { studio, player } = panels(page);
  await addTextSource(page, "Plate tectonics");

  const customize = studio
    .getByRole("group", { name: "Audio overview" })
    .getByRole("button", { name: "Customize" });
  await customize.click();
  const dialog = page.getByRole("dialog", { name: "Customize the audio overview" });
  // Cancel closes it without creating anything (issue #5), as in the other dialogs.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await expect(studio.getByRole("list", { name: "Studio outputs" })).toHaveCount(0);
  await customize.click();
  await dialog.getByText("The Debate", { exact: true }).click();
  await dialog.getByLabel("What should the hosts focus on?").fill("For students");
  await dialog.getByRole("button", { name: "Generate" }).click();
  await expect(dialog).toBeHidden();

  // The job's steps as the list polls them, then ready with the script's title.
  const row = studio.getByRole("list", { name: "Studio outputs" }).getByRole("listitem");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(
    /Writing the script…|Recording part 1 of 1 0\/1…/,
    WORKER,
  );
  await expect(row).toContainText("Audio overview · 1 source", WORKER);

  await row.getByRole("button", { name: "Mock title", exact: true }).click();
  const view = studio.getByRole("article", { name: "Mock title" });
  await expect(view.getByText("AI-generated")).toBeVisible();
  await expect(view).toContainText("The Debate");
  const transcript = view.getByRole("region", { name: "Transcript" });
  // Each line with where it starts (estimated from the text's length: equal lines here).
  await expect(transcript.getByRole("listitem")).toHaveText([
    /^0:00Host: Mock text 1$/,
    /^0:0\dGuest: Mock text 2$/,
    /^0:0\dHost: Mock text 3$/,
  ]);
  // The download is the MP3, from the owner-checked route.
  const href = await view.getByRole("link", { name: "Download" }).getAttribute("href");
  const file = await page.request.get(href!);
  expect(file.status()).toBe(200);
  expect(file.headers()["content-type"]).toBe("audio/mpeg");

  await view.getByRole("button", { name: "Play" }).click();
  await expect(player).toBeVisible();
  await expect(player).toContainText("Mock title");
  // The bar covers no column: the frame ends above it (issue #4).
  const bar = (await player.boundingBox())!;
  for (const name of ["Sources", "Chat", "Studio"]) {
    const column = (await page.getByRole("region", { name }).boundingBox())!;
    expect(column.y + column.height).toBeLessThanOrEqual(bar.y);
  }
  // By CSS: the region's role is gone once the bar is hidden, the element stays.
  const audio = page.locator('section[aria-label="Audio player"] audio');
  await expect
    .poll(() => audio.evaluate((element: HTMLAudioElement) => element.duration))
    .toBeGreaterThan(1);
  await expect
    .poll(() => audio.evaluate((element: HTMLAudioElement) => element.currentTime))
    .toBeGreaterThan(0);
  await expect(view.getByRole("button", { name: "Pause" })).toBeVisible();
  // The mock's audio is two seconds: looped, so it is still playing below.
  await audio.evaluate((element: HTMLAudioElement) => {
    element.loop = true;
  });

  // The speed: chosen in the bar, applied, remembered by the browser.
  await player.getByRole("button", { name: "Playback speed: 1×" }).click();
  await page.getByRole("menuitemradio", { name: "1.5×" }).click();
  await expect(
    player.getByRole("button", { name: "Playback speed: 1.5×" }),
  ).toBeVisible();
  expect(await audio.evaluate((element: HTMLAudioElement) => element.playbackRate)).toBe(
    1.5,
  );
  expect(
    await page.evaluate(() => window.localStorage.getItem("laptoplm:audio-speed")),
  ).toBe("1.5");

  // A transcript line plays from where its turn starts: the third of three equal lines,
  // two thirds in.
  // The loop's own seeks go back to 0: not the one looked for.
  await audio.evaluate((element: HTMLAudioElement) => {
    element.addEventListener("seeked", () => {
      if (element.currentTime > 0.2)
        element.dataset.seekedTo = String(element.currentTime);
    });
  });
  await transcript.getByRole("button", { name: /Host: Mock text 3/ }).click();
  const seekedTo = await expect
    .poll(() => audio.evaluate((element: HTMLAudioElement) => element.dataset.seekedTo))
    .toBeDefined()
    .then(() =>
      audio.evaluate((element: HTMLAudioElement) => ({
        at: Number(element.dataset.seekedTo),
        duration: element.duration,
      })),
    );
  expect(seekedTo.at).toBeCloseTo((seekedTo.duration * 2) / 3, 0);
  expect(await audio.evaluate((element: HTMLAudioElement) => element.paused)).toBe(false);

  // Back to the tiles: the viewer is gone, the audio plays on.
  await studio.getByRole("button", { name: "Back to studio" }).click();
  await expect(view).toBeHidden();
  const at = await audio.evaluate((element: HTMLAudioElement) => element.currentTime);
  await expect
    .poll(() => audio.evaluate((element: HTMLAudioElement) => element.currentTime))
    .not.toBe(at);
  expect(await audio.evaluate((element: HTMLAudioElement) => element.paused)).toBe(false);

  // Deleted: the player stops and goes.
  await row.getByRole("button", { name: "Actions for Mock title" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await page
    .getByRole("alertdialog", { name: /^Delete/ })
    .getByRole("button", { name: "Delete" })
    .click();
  // By CSS too: while the confirmation is open, the page around it is hidden from the
  // accessibility tree, so the region would count as hidden before the delete.
  await expect(page.locator('section[aria-label="Audio player"]')).toBeHidden();
  await expect
    .poll(() => audio.evaluate((element: HTMLAudioElement) => element.paused))
    .toBe(true);
  expect(
    await audio.evaluate((element: HTMLAudioElement) => element.hasAttribute("src")),
  ).toBe(false);
  await expect(studio.getByRole("list", { name: "Studio outputs" })).toBeHidden();
});
