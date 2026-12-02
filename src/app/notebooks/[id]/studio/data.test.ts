import { describe, expect, test } from "bun:test";

import { MAX_CUSTOM_FORMAT_LENGTH, MAX_CUSTOMIZE_LENGTH } from "@/lib/studio/reports";

import {
  age,
  outputsInterval,
  POLL_MS,
  statusText,
  withEntry,
  withUpdate,
  type StudioOutputListEntry,
} from "./data";
import { checkReport, MAX_REPORT_CUSTOMIZE, MAX_REPORT_FORMAT } from "./report-dialog";

function entry(values: Partial<StudioOutputListEntry> = {}): StudioOutputListEntry {
  return {
    id: crypto.randomUUID(),
    notebookId: crypto.randomUUID(),
    type: "quiz",
    status: "ready",
    progress: null,
    options: {},
    title: "Quiz",
    files: [],
    sourceIds: [],
    error: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...values,
  };
}

describe("outputsInterval", () => {
  test("polls only while one is queued or running", () => {
    expect(outputsInterval(undefined)).toBe(0);
    expect(outputsInterval([entry(), entry({ status: "failed" })])).toBe(0);
    expect(outputsInterval([entry(), entry({ status: "queued" })])).toBe(POLL_MS);
    expect(outputsInterval([entry({ status: "running" })])).toBe(POLL_MS);
  });
});

describe("withEntry", () => {
  test("a new one first, a known one in its place", () => {
    const [a, b] = [entry({ title: "A" }), entry({ title: "B" })];
    const c = entry({ title: "C" });
    expect(withEntry([a, b], c).map((item) => item.title)).toEqual(["C", "A", "B"]);
    const renamed = { ...b, title: "B2" };
    expect(withEntry([a, b], renamed).map((item) => item.title)).toEqual(["A", "B2"]);
  });
});

describe("withUpdate (review 3.5)", () => {
  test("an answer for an output deleted meanwhile doesn't bring it back", () => {
    const a = entry({ title: "A" });
    const gone = entry({ title: "Gone" });
    expect(withUpdate([a], gone)).toEqual([a]);
  });

  test("an answer older than what a poll showed doesn't undo it", () => {
    const polled = entry({ status: "running", updatedAt: new Date(2000) });
    const late = { ...polled, status: "queued" as const, updatedAt: new Date(1000) };
    expect(withUpdate([polled], late)).toEqual([polled]);
    const newer = { ...polled, title: "B", updatedAt: new Date(3000) };
    expect(withUpdate([polled], newer)).toEqual([newer]);
  });
});

describe("statusText", () => {
  test.each<[Partial<StudioOutputListEntry>, string]>([
    [{ status: "queued" }, "Waiting to start…"],
    [{ status: "running" }, "Starting…"],
    [{ status: "running", progress: { step: "Writing script" } }, "Writing script…"],
    [
      { status: "running", progress: { step: "Recording", done: 2, total: 4 } },
      "Recording 2/4…",
    ],
    [{ status: "failed", error: "The AI service is busy." }, "The AI service is busy."],
    [{ status: "failed" }, "This couldn't be made."],
    [{ status: "ready" }, "Ready"],
  ])("%o: %s", (values, text) => {
    expect(statusText(entry(values))).toBe(text);
  });
});

describe("age", () => {
  const now = new Date("2026-12-02T12:00:00Z");
  test.each([
    [10, "just now"],
    [90, "1 minute ago"],
    [3 * 3600, "3 hours ago"],
    [26 * 3600, "yesterday"],
    [10 * 24 * 3600, "last week"],
  ])("%d seconds: %s", (seconds, text) => {
    expect(age(new Date(now.getTime() - seconds * 1000), now)).toBe(text);
  });
});

describe("checkReport", () => {
  test("the limits are the route's", () => {
    expect(MAX_REPORT_CUSTOMIZE).toBe(MAX_CUSTOMIZE_LENGTH);
    expect(MAX_REPORT_FORMAT).toBe(MAX_CUSTOM_FORMAT_LENGTH);
  });

  test("a custom report needs its format; the texts are trimmed, empty ones left out", () => {
    expect(checkReport("custom", "  ", "")).toEqual({
      ok: false,
      fields: { customFormat: "Describe the report's format." },
    });
    expect(checkReport("custom", " A memo ", " For the board ")).toEqual({
      ok: true,
      input: { type: "custom", customFormat: "A memo", customize: "For the board" },
    });
    expect(checkReport("faq", "ignored", "  ")).toEqual({
      ok: true,
      input: { type: "faq", customize: undefined },
    });
  });

  test("over the limits: a message at each field", () => {
    const result = checkReport("custom", "x".repeat(301), "y".repeat(501));
    expect(result).toEqual({
      ok: false,
      fields: {
        customFormat: "The format can have at most 300 characters.",
        customize: "The instructions can have at most 500 characters.",
      },
    });
  });
});
