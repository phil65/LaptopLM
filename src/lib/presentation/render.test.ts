import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, relative as relativePath } from "node:path";

import type { Deck } from "./deck";
import { deckToMarp } from "./marp";
import {
  BrowserMissingError,
  findBrowser,
  killProcessesUnder,
  RenderError,
  renderDeck,
  type RenderStep,
} from "./render";

// The real renderer needs a Chromium (the image has Debian's chromium-headless-shell, the
// CI runner host too). Without one, those tests are skipped, and say so.
const browser = await findBrowser().catch(() => null);
if (browser === null) {
  console.warn(
    "render.test.ts: no Chromium found (set CHROME_PATH or install " +
      "chromium-headless-shell): skipping the tests that render",
  );
}
const withBrowser = browser === null ? test.skip : test;

// marp-cli's temporary directories, and Chromium's, all go below one folder of this file
// (a short name: Chromium's socket path below it must stay under 108 bytes).
let base: string;
const savedTmpdir = process.env.TMPDIR;
beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "lm-render-"));
  process.env.TMPDIR = base;
});
afterAll(async () => {
  if (savedTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmpdir;
  await rm(base, { recursive: true, force: true });
});

function deck(contentSlides: number): Deck {
  return {
    title: "Rendering test",
    language: "en",
    slides: [
      {
        kind: "title",
        heading: "Rendering test",
        subtitle: "A deck for the renderer",
        bullets: [],
        notes: "Welcome.",
        citations: [],
      },
      ...Array.from({ length: contentSlides }, (_, index) => ({
        kind: "content" as const,
        heading: `Slide ${index + 1}`,
        subtitle: "",
        bullets: ["One point", "Another point: with a colon"],
        notes: `Notes for slide ${index + 1}.`,
        citations: [],
      })),
    ],
    citations: [],
  };
}

function pngSize(png: Uint8Array): { width: number; height: number } {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

// Processes whose command line names the test's folder (marp-cli, Chromium and its
// helpers all get paths below it).
function processesUnder(folder: string): string[] {
  const out = execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" });
  return out
    .split("\n")
    .filter((line) => line.includes(folder) && !line.includes(" ps "));
}

async function waitUntil(check: () => boolean | Promise<boolean>, ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // oxlint-disable-next-line no-await-in-loop -- polling
    if (await check()) return true;
    // oxlint-disable-next-line no-await-in-loop -- polling
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return check();
}

describe("findBrowser", () => {
  test("CHROME_PATH first; one that isn't executable is an error", async () => {
    const dir = await mkdtemp(join(base, "browsers-"));
    const exe = join(dir, "chrome");
    const plain = join(dir, "plain");
    await writeFile(exe, "#!/bin/sh\n");
    await chmod(exe, 0o755);
    await writeFile(plain, "");
    expect(await findBrowser({ CHROME_PATH: exe }, [])).toBe(exe);
    await expect(findBrowser({ CHROME_PATH: plain }, [exe])).rejects.toThrow(
      BrowserMissingError,
    );
    await expect(
      findBrowser({ CHROME_PATH: join(dir, "missing") }, [exe]),
    ).rejects.toThrow("CHROME_PATH");
    await expect(findBrowser({ CHROME_PATH: dir }, [exe])).rejects.toThrow("CHROME_PATH");
  });

  test("a relative CHROME_PATH comes back absolute (review 5.4 #7)", async () => {
    const dir = await mkdtemp(join(base, "browsers-"));
    const exe = join(dir, "chrome");
    await writeFile(exe, "#!/bin/sh\n");
    await chmod(exe, 0o755);
    const relative = relativePath(process.cwd(), exe);
    expect(relative.startsWith("/")).toBe(false);
    expect(await findBrowser({ CHROME_PATH: relative }, [])).toBe(exe);
  });

  test("else the first executable of the usual paths, else a clear error", async () => {
    const dir = await mkdtemp(join(base, "browsers-"));
    const exe = join(dir, "chromium");
    await writeFile(exe, "#!/bin/sh\n");
    await chmod(exe, 0o755);
    expect(await findBrowser({}, [join(dir, "nope"), dir, exe])).toBe(exe);
    await expect(findBrowser({}, [join(dir, "nope")])).rejects.toThrow(
      /No Chromium found.*CHROME_PATH/,
    );
  });
});

describe("killProcessesUnder", () => {
  test("kills every process naming the folder, in any group or session (review 5.4 #3)", async () => {
    const dir = await mkdtemp(join(base, "procs-"));
    // Detached: a group and session of their own, as Puppeteer's browser and Chromium's
    // crash handlers have; the folder only in their command line.
    const children = [1, 2].map(() =>
      spawn("sh", ["-c", "sleep 30", `${dir}/profile`], {
        detached: true,
        stdio: "ignore",
      }),
    );
    expect(await waitUntil(() => processesUnder(dir).length === 2)).toBe(true);
    const other = spawn("sh", ["-c", "sleep 30", `${base}/unrelated`], {
      detached: true,
      stdio: "ignore",
    });
    try {
      expect(killProcessesUnder(dir)).toBe(2);
      expect(await waitUntil(() => processesUnder(dir).length === 0)).toBe(true);
      expect(children.every((child) => child.pid !== undefined)).toBe(true);
      // Another folder's process is left alone.
      expect(processesUnder(`${base}/unrelated`)).toHaveLength(1);
    } finally {
      other.kill("SIGKILL");
    }
  });
});

describe("renderDeck", () => {
  test("refuses bad bounds before starting anything", async () => {
    const markdown = deckToMarp(deck(1));
    await expect(
      renderDeck(markdown, { slideCount: 0, browser: "/bin/false" }),
    ).rejects.toThrow(RangeError);
    await expect(
      renderDeck(markdown, { slideCount: 2, browser: "/bin/false", timeoutMs: 0 }),
    ).rejects.toThrow(RangeError);
  });

  test("a browser that doesn't start: marp-cli's error, nothing left behind", async () => {
    const markdown = deckToMarp(deck(1));
    const error = await renderDeck(markdown, {
      slideCount: 2,
      browser: "/bin/false",
      timeoutMs: 60_000,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RenderError);
    expect((error as Error).message).toMatch(/marp-cli exited with \d+/);
    expect(
      (await readdir(base)).filter((name) => name.startsWith("laptoplm-slides-")),
    ).toEqual([]);
  });

  withBrowser(
    "one 1920 × 1080 PNG per slide, a PDF and a PPTX; the folder removed",
    async () => {
      const steps: RenderStep[] = [];
      const markdown = deckToMarp(deck(2));
      const result = await renderDeck(markdown, {
        slideCount: 3,
        browser: browser!,
        onStep: async (step) => {
          steps.push(step);
        },
      });
      expect(steps).toEqual(["slides", "pdf", "pptx"]);
      expect(result.slides).toHaveLength(3);
      for (const png of result.slides) {
        expect(pngSize(png)).toEqual({ width: 1920, height: 1080 });
      }
      // Each slide is its own image.
      expect(new Set(result.slides.map((png) => png.byteLength)).size).toBeGreaterThan(1);
      expect(new TextDecoder().decode(result.pdf.subarray(0, 5))).toBe("%PDF-");
      expect([...result.pptx.subarray(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
      // The PPTX keeps the speaker notes.
      expect(new TextDecoder("latin1").decode(result.pptx)).toContain("notesSlide");
      const left = (await readdir(base)).filter((name) =>
        name.startsWith("laptoplm-slides-"),
      );
      expect(left).toEqual([]);
    },
    60_000,
  );

  withBrowser(
    "Chromium has no network: an image URL in the Markdown is never requested",
    async () => {
      const requests: string[] = [];
      const server: Server = createServer((request, response) => {
        requests.push(request.url ?? "");
        response.writeHead(404).end();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const { port } = server.address() as AddressInfo;
        // Hand-written, past the escaping: what an escaping bug would let through.
        const markdown = [
          "---",
          "marp: true",
          "---",
          "",
          `![](http://127.0.0.1:${port}/image.png)`,
          "",
          `![bg](http://localhost:${port}/background.png)`,
          "",
          "![](https://example.com/remote.png)",
        ].join("\n");
        const result = await renderDeck(markdown, { slideCount: 1, browser: browser! });
        expect(result.slides).toHaveLength(1);
        expect(requests).toEqual([]);
      } finally {
        server.close();
      }
    },
    60_000,
  );

  withBrowser(
    "an abort kills marp-cli and its Chromium, and removes the folder",
    async () => {
      const controller = new AbortController();
      const markdown = deckToMarp(deck(2));
      const rendering = renderDeck(markdown, {
        slideCount: 3,
        browser: browser!,
        signal: controller.signal,
      });
      // Until Chromium runs (a process with a path below `base` and "--proxy-server").
      expect(
        await waitUntil(() =>
          processesUnder(base).some((line) => line.includes("--proxy-server")),
        ),
      ).toBe(true);
      const reason = new Error("stop");
      controller.abort(reason);
      expect(await rendering.catch((caught: unknown) => caught)).toBe(reason);
      expect(await waitUntil(() => processesUnder(base).length === 0)).toBe(true);
      const left = (await readdir(base)).filter((name) =>
        name.startsWith("laptoplm-slides-"),
      );
      expect(left).toEqual([]);
    },
    60_000,
  );

  withBrowser(
    "a run past its timeout fails as such",
    async () => {
      const markdown = deckToMarp(deck(1));
      await expect(
        renderDeck(markdown, { slideCount: 2, browser: browser!, timeoutMs: 300 }),
      ).rejects.toThrow("marp-cli timed out after 300 ms");
      expect(await waitUntil(() => processesUnder(base).length === 0)).toBe(true);
    },
    60_000,
  );

  withBrowser(
    "a slide count that doesn't match the Markdown is an error",
    async () => {
      const markdown = deckToMarp(deck(1));
      await expect(
        renderDeck(markdown, { slideCount: 3, browser: browser! }),
      ).rejects.toThrow("made 2 slide images for a deck of 3 slides");
    },
    60_000,
  );
});
