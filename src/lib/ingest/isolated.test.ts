import { describe, expect, spyOn, test } from "bun:test";

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { ExtractionError } from "./extract/meta";
import {
  IsolationError,
  isolatedHtml,
  isolatedMarkdown,
  isolatedPageLabels,
  runIsolated,
} from "./isolated";

const FIXTURES = fileURLToPath(new URL("../../../test/fixtures/pages/", import.meta.url));
const bytes = (text: string) => new TextEncoder().encode(text);

describe("runIsolated (security review INPUT-2 to 4)", () => {
  test("answers with the child's value", async () => {
    expect(await runIsolated("echo", {}, bytes("héllo"), { timeoutMs: 10_000 })).toBe(
      "héllo",
    );
  });

  test("a parse that never ends is killed at its timeout; the caller's thread stays free", async () => {
    let ticks = 0;
    const ticker = setInterval(() => ticks++, 20);
    const begun = Date.now();
    const error = await runIsolated("spin", {}, bytes(""), { timeoutMs: 1000 }).catch(
      (e: unknown) => e,
    );
    clearInterval(ticker);
    expect(error).toBeInstanceOf(IsolationError);
    expect((error as IsolationError).reason).toBe("timeout");
    expect(Date.now() - begun).toBeLessThan(5000);
    // Timers ran meanwhile: the spinning happened elsewhere.
    expect(ticks).toBeGreaterThan(10);
  });

  test("a parse that grows past the memory limit is killed", async () => {
    const error = await runIsolated("grow", {}, bytes(""), {
      timeoutMs: 20_000,
      maxRssBytes: 200 * 1024 * 1024,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IsolationError);
    expect((error as IsolationError).reason).toBe("memory");
  });

  test("a cancellation kills the child and rejects with its reason", async () => {
    const cancel = new AbortController();
    const reason = new Error("lease lost");
    setTimeout(() => cancel.abort(reason), 200);
    const error = await runIsolated("spin", {}, bytes(""), {
      timeoutMs: 20_000,
      signal: cancel.signal,
    }).catch((e: unknown) => e);
    expect(error).toBe(reason);
  });

  test("an already cancelled call rejects, it doesn't throw (review of the M7 fixes)", async () => {
    const reason = new Error("cancelled");
    let thrown: unknown = null;
    let call: Promise<unknown> | undefined;
    try {
      call = runIsolated("echo", {}, bytes(""), {
        timeoutMs: 10_000,
        signal: AbortSignal.abort(reason),
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeNull();
    expect(await call?.catch((e: unknown) => e)).toBe(reason);
  });

  test("an ExtractionError in the child comes back as one", async () => {
    using _ = spyOn(console, "warn").mockImplementation(() => {});
    const deep = "<div>".repeat(600) + "x";
    const error = await isolatedHtml(deep, "https://example.org/").catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ExtractionError);
    expect((error as ExtractionError).message).toContain("too large");
  });

  test("other errors in the child are failures", async () => {
    const error = await runIsolated("nope" as "echo", {}, bytes(""), {
      timeoutMs: 10_000,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IsolationError);
    expect((error as IsolationError).reason).toBe("failed");
    expect((error as Error).message).toContain("Unknown task");
  });
});

describe("the isolated parses", () => {
  test("Markdown is sanitized as in the worker's thread", async () => {
    expect(
      await isolatedMarkdown("![x](https://evil.example/p.png) [a](javascript:x) é"),
    ).toBe("x a é");
  });

  test("a page becomes its article", async () => {
    const paragraph = "<p>" + "Words that make an article. ".repeat(30) + "</p>";
    const page = await isolatedHtml(
      `<html lang="en"><head><title>Rocks</title></head><body><article><h1>Rocks</h1>${paragraph.repeat(3)}</article></body></html>`,
      "https://example.org/rocks",
    );
    expect(page.markdown).toContain("Words that make an article.");
    expect(page.meta.title).toBe("Rocks");
    expect(page.textLength).toBeGreaterThan(500);
  });

  test("page labels, and null for what pdf.js can't read", async () => {
    const pdf = new Uint8Array(await readFile(FIXTURES + "front-matter.pdf"));
    expect(await isolatedPageLabels(pdf, { timeoutMs: 20_000 })).toEqual([
      "Cover",
      "ii",
      "iii",
      "1",
      "2",
      "3",
    ]);
    using _ = spyOn(console, "warn").mockImplementation(() => {});
    expect(
      await isolatedPageLabels(bytes("%PDF-1.7\nbroken"), { timeoutMs: 20_000 }),
    ).toBeNull();
  });
});
