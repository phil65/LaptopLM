import type { Page } from "@playwright/test";

import { expect, guestNotebook, test } from "./fixtures";

// Recordings as sources (tasks 8.2, 8.3), with the mock models and the mock YouTube
// (src/lib/ingest/extract/youtube-mock.ts: a lecture on tides; "noCaptions0" has an empty
// caption track, "botCheck000" and two more get YouTube's bot check, and the mock video
// model reads them: a talk on volcanoes): a cited passage shows its time instead of a
// page, and a video's opens the video at it. Audio goes through the real ffmpeg; the mock transcriber answers with
// a seminar on coral reefs, eight segments half a minute apart.

const INGESTED = { timeout: 60_000 };
const ANSWERED = { timeout: 20_000 };
const TIME = /^\d+:\d{2}$/;

function panels(page: Page) {
  const chat = page.getByRole("region", { name: "Chat" });
  return {
    sources: page.getByRole("region", { name: "Sources" }),
    chat,
    input: chat.getByRole("textbox", { name: "Ask about your sources" }),
    answers: chat.getByRole("article", { name: "Answer" }),
  };
}

// Four minutes of silence as 8-bit mono WAV at 4 kHz (under 1 MB): the mock transcript's
// times reach 3:30, and they're kept within the recording.
function silentWav(seconds: number): Buffer {
  const rate = 4000;
  const samples = seconds * rate;
  const wav = Buffer.alloc(44 + samples, 0x80);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + samples, 4);
  wav.write("WAVEfmt ", 8, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(samples, 40);
  return wav;
}

async function ask(page: Page, question: string) {
  const { input, answers } = panels(page);
  await expect(input).toBeEnabled();
  await input.fill(question);
  await input.press("Enter");
  const answer = answers.last();
  await expect(answer.getByRole("button", { name: "Save to note" })).toBeVisible(
    ANSWERED,
  );
  return answer;
}

test("a YouTube link becomes its captions; a citation shows its time and opens the video there", async ({
  page,
}) => {
  await guestNotebook(page);
  const { sources } = panels(page);

  await sources.getByRole("button", { name: "Add sources" }).click();
  const dialog = page.getByRole("dialog", { name: "Add sources" });
  await dialog.getByRole("tab", { name: "Websites" }).click();
  await expect(
    dialog.getByText("YouTube videos come in as their captions"),
  ).toBeVisible();
  await dialog
    .getByLabel("Website URLs")
    .fill("https://www.youtube.com/watch?v=e2eLecture1&t=42s");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog).toBeHidden();

  const title = "Mock lecture e2eLecture1";
  const row = sources.getByRole("listitem").filter({ hasText: title });
  await expect(row.getByRole("checkbox", { name: `Use ${title}` })).toBeEnabled(INGESTED);
  await expect(row).toContainText("YouTube video");

  const answer = await ask(page, "Why do most coasts see two high tides a day?");
  const chip = answer.getByRole("button", { name: `Citation 1: ${title}` });
  await chip.hover();
  const card = page.locator('[data-slot="hover-card-content"]');
  await expect(card).toContainText(title);
  const where = card.locator("p.text-xs").first();
  await expect(where).toHaveText(TIME);
  const time = (await where.textContent())!;
  await chip.click();

  const view = sources.getByRole("article", { name: title });
  await expect(view.getByRole("heading", { name: title })).toBeVisible();
  // The transcript with its times, the channel, and the cited moment as a link.
  await expect(view).toContainText(
    "[0:00] Welcome to this short lecture about the tides.",
  );
  await expect(view).toContainText("Mock Channel");
  const watch = sources.getByRole("link", { name: `${time} (watch on YouTube)` });
  await expect(watch).toHaveAttribute(
    "href",
    /^https:\/\/www\.youtube\.com\/watch\?v=e2eLecture1&t=\d+s$/,
  );
  await expect(watch).toHaveAttribute("target", "_blank");
});

test("a video without readable captions is read by Gemini; private and long ones fail clearly", async ({
  page,
}) => {
  await guestNotebook(page);
  const { sources } = panels(page);

  await sources.getByRole("button", { name: "Add sources" }).click();
  const dialog = page.getByRole("dialog", { name: "Add sources" });
  await dialog.getByRole("tab", { name: "Websites" }).click();
  await expect(dialog.getByText("Gemini transcribes the video")).toBeVisible();
  await dialog
    .getByLabel("Website URLs")
    .fill(
      [
        "https://youtu.be/botCheck000",
        "https://www.youtube.com/watch?v=noCaptions0",
        "https://youtu.be/privateVid0",
        "https://youtu.be/longVideo00",
        "https://youtu.be/recitation0",
      ].join("\n"),
    );
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog).toBeHidden();

  // Behind YouTube's bot check: oEmbed's title, Gemini's transcript.
  const title = "Mock video botCheck000";
  const row = sources.getByRole("listitem").filter({ hasText: title });
  await expect(row.getByRole("checkbox", { name: `Use ${title}` })).toBeEnabled(INGESTED);
  await expect(row).toContainText("YouTube video");
  // An empty caption track: the player's title, Gemini's transcript.
  const empty = "Mock lecture noCaptions0";
  await expect(
    sources
      .getByRole("listitem")
      .filter({ hasText: empty })
      .getByRole("checkbox", { name: `Use ${empty}` }),
  ).toBeEnabled(INGESTED);
  // Private (oEmbed and Gemini refuse it); two hours long, more than a guest's minutes
  // (Gemini's probe at the minutes left, before the video is read).
  const hidden = sources.getByRole("listitem").filter({ hasText: "privateVid0" });
  await expect(
    hidden.getByText("This video can't be read (it may be private, removed,"),
  ).toBeVisible(INGESTED);
  const long = sources.getByRole("listitem").filter({ hasText: "longVideo00" });
  await expect(
    long.getByText(
      /^This video is longer than what's left of the 30 minutes of audio you can add a day/,
    ),
  ).toBeVisible(INGESTED);

  // A transcript Gemini refuses as recitation: its notes instead, marked as such.
  const recited = "Mock video recitation0";
  const notes = sources.getByRole("listitem").filter({ hasText: recited });
  await expect(notes.getByRole("checkbox", { name: `Use ${recited}` })).toBeEnabled(
    INGESTED,
  );
  await notes.getByRole("button", { name: new RegExp(`^${recited}`) }).click();
  await expect(sources.getByRole("article", { name: recited })).toContainText(
    "(Gemini's notes, not the speaker's words, until 4:01:)",
  );
  await sources.getByRole("button", { name: "Back to sources" }).click();

  // The transcript with its times; a citation of it shows a time.
  await row.getByRole("button", { name: new RegExp(`^${title}`) }).click();
  const view = sources.getByRole("article", { name: title });
  await expect(view).toContainText(
    "[0:00] Hello, and welcome to this short talk about volcanoes.",
  );
  await expect(view).toContainText("[1:00] Below ground that rock is called magma");
  await expect(view).toContainText("Mock Channel");
  await sources.getByRole("button", { name: "Back to sources" }).click();

  const answer = await ask(page, "Where do most volcanoes sit?");
  await answer.getByRole("button", { name: /^Citation 1: / }).hover();
  await expect(
    page.locator('[data-slot="hover-card-content"] p.text-xs').first(),
  ).toHaveText(TIME);
});

test("an audio upload is transcribed; a citation shows its time", async ({ page }) => {
  await guestNotebook(page);
  const { sources } = panels(page);

  await sources.getByRole("button", { name: "Add sources" }).click();
  const dialog = page.getByRole("dialog", { name: "Add sources" });
  await expect(dialog.getByText(/audio \(MP3, M4A, WAV, OGG,\s+WebM/)).toBeVisible();
  await dialog.getByLabel("Choose files to upload").setInputFiles({
    name: "Reef seminar.wav",
    mimeType: "audio/wav",
    buffer: silentWav(240),
  });
  await expect(
    dialog.getByRole("list", { name: "Uploads" }).getByRole("listitem"),
  ).toContainText("Added");
  await page.keyboard.press("Escape");

  const title = "Reef seminar.wav";
  const row = sources.getByRole("listitem").filter({ hasText: title });
  await expect(row.getByRole("checkbox", { name: `Use ${title}` })).toBeEnabled(INGESTED);
  await expect(row).toContainText("Audio");

  const answer = await ask(page, "What is coral bleaching and when do reefs recover?");
  const chip = answer.getByRole("button", { name: `Citation 1: ${title}` });
  await chip.hover();
  const card = page.locator('[data-slot="hover-card-content"]');
  const where = card.locator("p.text-xs").first();
  await expect(where).toHaveText(TIME);
  const time = (await where.textContent())!;
  await chip.click();

  const view = sources.getByRole("article", { name: title });
  await expect(view).toContainText("[0:00] Good morning, and welcome");
  await expect(view).toContainText("[3:00] Longer heat waves kill the corals");
  // The time where a page would be; no link (there's no player).
  const cited = sources.getByText(time, { exact: true });
  await expect(cited).toBeVisible();
  await expect(sources.getByRole("link", { name: /watch on YouTube/ })).toHaveCount(0);
});
