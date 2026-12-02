import "server-only";

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { HtmlExtraction } from "./extract/url";
import { ExtractionError } from "./extract/meta";

// Parsing untrusted documents (a page's HTML, a document's Markdown, a PDF's page labels)
// is synchronous work in libraries we don't control: micromark, linkedom, Readability and
// pdf.js each have inputs that take minutes or gigabytes (docs/reviews/security/input.md).
// In the worker's own thread no timer can stop that, and the job timeout, the lease
// renewal and the heartbeat all stall with it. So each parse runs in a Bun child process
// (./isolated-child.ts) that is killed when it runs over its time or memory: the source
// fails, the worker goes on.

export type IsolatedTask = "html" | "markdown" | "labels";
// The child's own tasks for the runner's tests: one that answers, one that never ends,
// one that only grows.
type TestTask = "echo" | "spin" | "grow";

// The child's resident memory, read from /proc every RSS_POLL_MS. Kept well below the
// worker's 2 GB container limit (compose.yml) with the worker's own memory beside it;
// a child that grows faster than the polling sees is the kernel's first choice anyway
// (it raises its own oom_score_adj).
export const MAX_ISOLATED_RSS = 1024 * 1024 * 1024;
const RSS_POLL_MS = 50;
// What a child may write back: the Markdown of a source at the size cap, as JSON.
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

const CHILD = fileURLToPath(new URL("./isolated-child.ts", import.meta.url));
// The child imports server modules, which import "server-only" (AGENTS.md).
const PRELOAD = fileURLToPath(new URL("../../bun-preload.ts", import.meta.url));

// The child needs no secrets: what it parses could only leak what it is given.
const ENV_KEYS = ["PATH", "HOME", "LANG", "TMPDIR", "TZ", "NODE_ENV"];

export type IsolationReason = "timeout" | "memory" | "failed";

/** A parse that ran over its time or memory, or died; the input is what made it. */
export class IsolationError extends Error {
  constructor(
    readonly reason: IsolationReason,
    message: string,
  ) {
    super(message);
    this.name = "IsolationError";
  }
}

export type IsolateOptions = {
  timeoutMs: number;
  maxRssBytes?: number;
  signal?: AbortSignal;
};

type ChildResult =
  | { ok: true; value: unknown }
  | { ok: false; error: { message: string; extraction: boolean; retryable: boolean } };

function residentBytes(pid: number): number | null {
  try {
    const match = /^VmRSS:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    return match ? Number(match[1]) * 1024 : null;
  } catch {
    // Gone already, or no /proc (not Linux): the timeout still bounds it.
    return null;
  }
}

/**
 * Runs one task of ./isolated-child.ts on `payload` (and small JSON `args`), resolving
 * with its value. An ExtractionError the task throws comes back as one; a run over time
 * or memory, or a crash, rejects with an IsolationError; a cancellation kills the child
 * and rejects with the signal's reason. Settles only once the child has exited.
 */
export function runIsolated(
  task: IsolatedTask | TestTask,
  args: Record<string, string>,
  payload: Uint8Array,
  { timeoutMs, maxRssBytes = MAX_ISOLATED_RSS, signal }: IsolateOptions,
): Promise<unknown> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const env = Object.fromEntries(
      ENV_KEYS.flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : [])),
    ) as NodeJS.ProcessEnv;
    const child = spawn(
      process.execPath,
      ["--preload", PRELOAD, CHILD, task, JSON.stringify(args)],
      { stdio: ["pipe", "pipe", "inherit"], env },
    );
    const chunks: Buffer[] = [];
    let size = 0;
    let stopped: unknown;

    const stop = (reason: unknown) => {
      stopped ??= reason;
      child.kill("SIGKILL");
    };
    const onAbort = () => stop(signal!.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(
      () => stop(new IsolationError("timeout", `${task} took over ${timeoutMs} ms`)),
      timeoutMs,
    );
    const poll = setInterval(() => {
      const rss = child.pid === undefined ? null : residentBytes(child.pid);
      if (rss !== null && rss > maxRssBytes) {
        stop(new IsolationError("memory", `${task} used over ${maxRssBytes} bytes`));
      }
    }, RSS_POLL_MS);
    const done = () => {
      clearTimeout(timer);
      clearInterval(poll);
      signal?.removeEventListener("abort", onAbort);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > MAX_OUTPUT_BYTES) {
        stop(
          new IsolationError("memory", `${task} wrote over ${MAX_OUTPUT_BYTES} bytes`),
        );
      } else chunks.push(chunk);
    });
    // A child that died before reading all of its input: its exit says why.
    child.stdin.on("error", () => {});
    child.stdin.end(payload);

    child.on("error", (error) => {
      done();
      reject(new IsolationError("failed", `${task} could not start: ${error.message}`));
    });
    child.on("close", (code, killedBy) => {
      done();
      if (stopped !== undefined) return reject(stopped);
      let result: ChildResult | undefined;
      try {
        result = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ChildResult;
      } catch {
        // Killed from outside (the kernel's OOM killer), or an exit before it answered.
      }
      if (result?.ok) return resolve(result.value);
      if (result && result.error.extraction) {
        const { message, retryable } = result.error;
        return reject(new ExtractionError(message, { retryable }));
      }
      const status = code === null ? `was killed (${killedBy})` : `exited with ${code}`;
      const detail = result ? `: ${result.error.message.slice(0, 300)}` : "";
      reject(new IsolationError("failed", `${task} ${status}${detail}`));
    });
  });
}

const encoder = new TextEncoder();

// Readability on pages inside the DOM limits (./extract/url.ts) can still take minutes:
// a real article takes well under a second.
export const HTML_TIMEOUT_MS = 30_000;
// Sanitizing a few MB of ordinary Markdown takes a few seconds (measured: 10 MB of prose
// with links, 10 to 18 s); hostile nesting takes hours.
export const MARKDOWN_TIMEOUT_MS = 60_000;

type IsolatedCall = { signal?: AbortSignal; timeoutMs?: number; maxRssBytes?: number };

/** htmlToMarkdown (./extract/url.ts) in a child process. */
export async function isolatedHtml(
  html: string,
  pageUrl: string,
  options: IsolatedCall = {},
): Promise<HtmlExtraction> {
  return (await runIsolated("html", { pageUrl }, encoder.encode(html), {
    timeoutMs: HTML_TIMEOUT_MS,
    ...options,
  })) as HtmlExtraction;
}

/** sanitizeMarkdown (./extract/markdown.ts) in a child process. */
export async function isolatedMarkdown(
  markdown: string,
  options: IsolatedCall = {},
): Promise<string> {
  return (await runIsolated("markdown", {}, encoder.encode(markdown), {
    timeoutMs: MARKDOWN_TIMEOUT_MS,
    ...options,
  })) as string;
}

/** readPageLabels (./page-labels.ts) in a child process; null when it fails. */
export async function isolatedPageLabels(
  pdf: Uint8Array,
  options: IsolatedCall & { timeoutMs: number },
): Promise<(string | null)[] | null> {
  try {
    return (await runIsolated("labels", {}, pdf, options)) as (string | null)[] | null;
  } catch (error) {
    if (options.signal?.aborted) throw error;
    console.warn("Could not read the PDF's page labels", error);
    return null;
  }
}
