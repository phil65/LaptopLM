import "server-only";

import { spawn } from "node:child_process";
import { constants, readdirSync, readFileSync } from "node:fs";
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve as resolvePath } from "node:path";

import { browserEnv } from "@/lib/env";

import { MARP_OPTIONS } from "./marp";

// The deck's files (the spec's Studio section): marp-cli renders the Marp Markdown in a
// local headless Chromium to one PNG per slide (the viewer's and the video's), a PDF and
// a PPTX. It runs as a subprocess (Marp's own CLI, arguments as an array, no shell), one
// format per run, each with a timeout, in a temporary directory that is removed
// afterwards. Chromium gets no network: every request goes to a proxy on a closed local
// port and no host name resolves, so a URL that slipped into a slide loads nothing.
// The Markdown is ours (./marp.ts), with HTML off and no local files.

export class BrowserMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrowserMissingError";
  }
}

export class RenderError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RenderError";
  }
}

// Where Debian, Ubuntu and Google put it, the leanest first.
export const BROWSER_PATHS = [
  "/usr/bin/chromium-headless-shell",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
];

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** The Chromium to render with: CHROME_PATH, else the first of BROWSER_PATHS there is. */
export async function findBrowser(
  env: { CHROME_PATH?: string } = browserEnv(),
  paths: readonly string[] = BROWSER_PATHS,
): Promise<string> {
  if (env.CHROME_PATH !== undefined) {
    // Absolute: marp-cli runs in the render's directory, not this one.
    const path = resolvePath(env.CHROME_PATH);
    if (await isExecutable(path)) return path;
    throw new BrowserMissingError(
      `CHROME_PATH (${env.CHROME_PATH}) is not an executable file: point it at a Chrome or Chromium`,
    );
  }
  for (const path of paths) {
    // oxlint-disable-next-line no-await-in-loop -- the first one found wins
    if (await isExecutable(path)) return path;
  }
  throw new BrowserMissingError(
    "No Chromium found to render the slides: install chromium-headless-shell (Debian) " +
      "or Chrome, or set CHROME_PATH",
  );
}

export type RenderStep = "slides" | "pdf" | "pptx";

export type RenderOptions = {
  // The slides the Markdown has: the PNGs are checked against it.
  slideCount: number;
  signal?: AbortSignal;
  // A Chromium executable; findBrowser() when not given.
  browser?: string;
  // Chromium without its sandbox; browserEnv's CHROME_NO_SANDBOX when not given.
  noSandbox?: boolean;
  // For each marp-cli run.
  timeoutMs?: number;
  // Called before each run (the job's progress).
  onStep?: (step: RenderStep) => Promise<void>;
  // The PNGs' size against Marp's 1280 × 720 slide (IMAGE_SCALE when not given).
  imageScale?: number;
};

export type RenderedDeck = { slides: Uint8Array[]; pdf: Uint8Array; pptx: Uint8Array };

// A deck has a title slide and up to 14 more; rendering one format takes a few seconds.
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const MAX_SLIDES = 100;
// marp-cli's own limit for each browser operation, below the process's.
const BROWSER_TIMEOUT_S = 60;
// 1920 × 1080 (Marp's 16:9 slide is 1280 × 720): sharp in the viewer and the video.
const IMAGE_SCALE = 1.5;
// Far above a real deck's files (a slide's PNG is 50 to 300 KB).
const MAX_PNG_BYTES = 10 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 100 * 1024 * 1024;
const STDERR_TAIL = 2000;

// A request to 127.0.0.1:9 (discard, nothing listens) fails at once; `<-loopback>` sends
// loopback through the proxy too. No name resolves either, and WebRTC can't go around the
// proxy. The other flags keep Chromium from calling home, from starting crash handlers
// (each in a session of its own) and from a small /dev/shm (64 MB in a container).
// The path is absolute (findBrowser), so it can't be read as an option.
const OFFLINE_CHROMIUM = `#!/bin/sh
exec "$LAPTOPLM_CHROMIUM" \\
  --proxy-server=127.0.0.1:9 \\
  --proxy-bypass-list='<-loopback>' \\
  --host-resolver-rules='MAP * ~NOTFOUND' \\
  --webrtc-ip-handling-policy=disable_non_proxied_udp \\
  --force-webrtc-ip-handling-policy \\
  --disable-background-networking \\
  --disable-crash-reporter \\
  --disable-breakpad \\
  --disable-dev-shm-usage \\
  --no-first-run \\
  --no-default-browser-check \\
  "$@"
`;

// The processes of a render: every one whose command line names its directory (marp-cli
// its input and config, Chromium and each of its helpers the profile below it). The
// directory's name is random, so no other process matches. Puppeteer starts the browser
// in a process group (and crash handlers in sessions) of their own, which killing
// marp-cli's group doesn't reach; and a helper can outlive its browser.
function processesUnder(dir: string): number[] {
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) return [];
    try {
      return readFileSync(`/proc/${entry}/cmdline`, "utf8").includes(dir)
        ? [Number(entry)]
        : [];
    } catch {
      // Gone meanwhile, or not ours to read.
      return [];
    }
  });
}

/** Kills every process of the render (SIGKILL); the number it found. */
export function killProcessesUnder(dir: string): number {
  const pids = processesUnder(dir);
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Gone already.
    }
  }
  return pids.length;
}

const REAP_WAIT_MS = 3000;

// Kills the render's processes and waits until they're gone (a dying Chromium can still
// hold or recreate files in the directory), a few seconds at most.
async function reap(dir: string): Promise<void> {
  const until = Date.now() + REAP_WAIT_MS;
  while (killProcessesUnder(dir) > 0 && Date.now() < until) {
    // oxlint-disable-next-line no-await-in-loop -- polling until they're gone
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// marp-cli's configuration: Marp Core's options as ./marp.ts checks with, no local files.
const CONFIG = {
  allowLocalFiles: false,
  html: false,
  pdfNotes: false,
  pdfOutlines: false,
  options: MARP_OPTIONS,
};

const FORMATS: Record<RenderStep, { args: string[]; output: string }> = {
  slides: { args: ["--images", "png"], output: "deck.png" },
  pdf: { args: ["--pdf"], output: "deck.pdf" },
  pptx: { args: ["--pptx"], output: "deck.pptx" },
};

let marpCli: string | undefined;
function marpCliPath(): string {
  marpCli ??= createRequire(import.meta.url).resolve("@marp-team/marp-cli/marp-cli.js");
  return marpCli;
}

type Run = (step: RenderStep) => Promise<void>;

/** Renders the Marp Markdown to one PNG per slide, a PDF and a PPTX. */
export function renderDeck(
  markdown: string,
  options: RenderOptions,
): Promise<RenderedDeck> {
  return withMarp(markdown, options, async (run, out) => {
    await run("slides");
    const slides = await readSlides(out, options.slideCount);
    await run("pdf");
    const pdf = await readOutput(join(out, "deck.pdf"), "%PDF-", MAX_DOCUMENT_BYTES);
    await run("pptx");
    const pptx = await readOutput(
      join(out, "deck.pptx"),
      "PK\x03\x04",
      MAX_DOCUMENT_BYTES,
    );
    return { slides, pdf, pptx };
  });
}

/** Renders the Marp Markdown to one PNG per slide only (the video overview's frames). */
export function renderSlideImages(
  markdown: string,
  options: RenderOptions,
): Promise<Uint8Array[]> {
  return withMarp(markdown, options, async (run, out) => {
    await run("slides");
    return readSlides(out, options.slideCount);
  });
}

// marp-cli's runs for one Markdown, in one temporary directory that goes afterwards.
async function withMarp<T>(
  markdown: string,
  options: RenderOptions,
  produce: (run: Run, out: string) => Promise<T>,
): Promise<T> {
  const {
    slideCount,
    signal,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    imageScale = IMAGE_SCALE,
  } = options;
  if (!(imageScale >= 0.5 && imageScale <= 3)) {
    throw new RangeError("imageScale must be from 0.5 to 3");
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError(`timeoutMs must be an integer from 1 to ${MAX_TIMEOUT_MS}`);
  }
  if (!Number.isInteger(slideCount) || slideCount < 1 || slideCount > MAX_SLIDES) {
    throw new RangeError(`slideCount must be an integer from 1 to ${MAX_SLIDES}`);
  }
  signal?.throwIfAborted();
  const browser = options.browser ?? (await findBrowser());
  if (!isAbsolute(browser)) throw new RangeError("browser must be an absolute path");
  const noSandbox = options.noSandbox ?? browserEnv().CHROME_NO_SANDBOX ?? false;

  const dir = await mkdtemp(join(tmpdir(), "laptoplm-slides-"));
  try {
    // Server-made names only: nothing from the deck reaches a path or an argument.
    const home = join(dir, "home");
    const out = join(dir, "out");
    const input = join(dir, "deck.md");
    const config = join(dir, "marp.config.json");
    const wrapper = join(dir, "chromium.sh");
    // allSettled: on a failed write, the others finish before `finally` removes the
    // directory (a late one would recreate a file in it).
    const setup = await Promise.allSettled([
      mkdir(home),
      mkdir(out),
      writeFile(input, markdown),
      writeFile(config, JSON.stringify(CONFIG)),
      writeFile(wrapper, OFFLINE_CHROMIUM, { mode: 0o700 }),
    ]);
    const failed = setup.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
    // Chromium's profile, crash reports and shared memory, and marp-cli's own temporary
    // files, all land in the directory removed below. TMPDIR is the directory itself:
    // Chromium puts a Unix socket there, whose path can't be longer than 107 bytes.
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: "production",
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: home,
      TMPDIR: dir,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_CACHE_HOME: join(home, ".cache"),
      LANG: "C.UTF-8",
      NO_COLOR: "1",
      LAPTOPLM_CHROMIUM: browser,
      ...(noSandbox ? { CHROME_NO_SANDBOX: "1" } : {}),
    };

    const run: Run = async (step) => {
      await options.onStep?.(step);
      const format = FORMATS[step];
      const scale = step === "slides" ? ["--image-scale", String(imageScale)] : [];
      await runMarp(
        [
          marpCliPath(),
          "--no-stdin",
          "--config-file",
          config,
          "--browser",
          "chrome",
          "--browser-path",
          wrapper,
          "--browser-timeout",
          String(BROWSER_TIMEOUT_S),
          ...format.args,
          ...scale,
          "--output",
          join(out, format.output),
          input,
        ],
        {
          cwd: dir,
          env,
          signal,
          timeoutMs,
          onStop: () => killProcessesUnder(dir),
        },
      );
    };

    return await produce(run, out);
  } finally {
    // A browser marp-cli didn't close (it failed, or was killed) would write on. Then the
    // directory goes; if that fails, the render's own outcome still stands.
    await reap(dir);
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(
      (error: unknown) => {
        console.warn("Couldn't remove a slide render's directory", dir, error);
      },
    );
  }
}

const PNG_MAGIC = "\x89PNG\r\n\x1a\n";
const SLIDE_FILE = /^deck\.(\d+)\.png$/;

async function readSlides(out: string, slideCount: number): Promise<Uint8Array[]> {
  const names = (await readdir(out))
    .map((name) => ({ name, match: SLIDE_FILE.exec(name) }))
    .filter((entry) => entry.match !== null)
    .map((entry) => ({ name: entry.name, number: Number(entry.match![1]) }))
    .toSorted((a, b) => a.number - b.number);
  if (
    names.length !== slideCount ||
    names.some((entry, index) => entry.number !== index + 1)
  ) {
    throw new RenderError(
      `marp-cli made ${names.length} slide images for a deck of ${slideCount} slides`,
    );
  }
  return Promise.all(
    names.map((entry) => readOutput(join(out, entry.name), PNG_MAGIC, MAX_PNG_BYTES)),
  );
}

async function readOutput(
  path: string,
  magic: string,
  maxBytes: number,
): Promise<Uint8Array> {
  const name = path.split("/").at(-1);
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch (error) {
    throw new RenderError(`marp-cli made no ${name}`, { cause: error });
  }
  if (size > maxBytes)
    throw new RenderError(`marp-cli's ${name} is too large (${size} bytes)`);
  const bytes = new Uint8Array(await readFile(path));
  const head = String.fromCharCode(...bytes.subarray(0, magic.length));
  if (head !== magic)
    throw new RenderError(`marp-cli's ${name} is not what it should be`);
  return bytes;
}

// Runs marp-cli with this runtime (Bun in the worker; marp-cli runs on it) in a process
// group of its own; abort and timeout kill that group and, through `onStop`, the
// browser's processes. Settles only once the process has exited, so the caller's cleanup never
// races it.
function runMarp(
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    timeoutMs: number;
    // Kills what runs outside marp-cli's group (its browser).
    onStop: () => unknown;
  },
): Promise<void> {
  const { cwd, env, signal, timeoutMs, onStop } = options;
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    let stopped: unknown;
    let exited = false;

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL);
    });

    const stop = (reason: unknown) => {
      stopped ??= reason;
      // marp-cli's group first, so that it can't start another browser; only while it
      // runs: once it has exited, its PID (the group's ID) may belong to another process.
      if (!exited && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
      onStop();
    };
    const onAbort = () => stop(signal!.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(
      () => stop(new RenderError(`marp-cli timed out after ${timeoutMs} ms`)),
      timeoutMs,
    );
    child.on("exit", () => {
      exited = true;
    });
    const done = () => {
      exited = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    child.on("error", (error) => {
      done();
      reject(
        new RenderError(`marp-cli could not be started: ${error.message}`, {
          cause: error,
        }),
      );
    });
    child.on("close", (code, killedBy) => {
      done();
      if (stopped !== undefined) reject(stopped);
      else if (code === 0) resolve();
      else {
        const tail = stderr.trim();
        const status = code === null ? `was killed (${killedBy})` : `exited with ${code}`;
        reject(new RenderError(`marp-cli ${status}${tail ? `: ${tail}` : ""}`));
      }
    });
  });
}
