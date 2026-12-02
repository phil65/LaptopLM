import { describe, expect, test } from "bun:test";

import { APICallError } from "ai";

import {
  BUSY_TEXT,
  chatErrorText,
  chatRequestBody,
  chipCitations,
  isFinished,
  searchSteps,
  type ChatUIMessage,
} from "./messages";

const SOURCE = "00000000-0000-4000-8000-000000000001";

const question = (id: string, text: string): ChatUIMessage => ({
  id,
  role: "user",
  parts: [{ type: "text", text }],
});

const passage = (n: number) => ({
  n,
  sourceId: SOURCE,
  sourceTitle: "Plates",
  page: 3,
  pageLabel: null,
});

function streaming(): ChatUIMessage {
  return {
    id: "a1",
    role: "assistant",
    parts: [
      {
        type: "tool-search_sources",
        toolCallId: "t1",
        state: "output-available",
        input: { query: "plates" },
        output: { status: "ok", count: 2, passages: [passage(1), passage(2)] },
      },
      {
        type: "tool-search_sources",
        toolCallId: "t2",
        state: "output-available",
        input: { query: "ridges" },
        output: { status: "limit", count: 0, passages: [] },
      },
      {
        type: "tool-search_sources",
        toolCallId: "t3",
        state: "input-available",
        input: { query: "mantle" },
      },
      { type: "text", text: "Plates move [1].", state: "streaming" },
    ],
  };
}

describe("the request body", () => {
  test("only the question being answered, never the history", () => {
    const messages = [question("q1", "First?"), streaming(), question("q2", "Second?")];
    expect(chatRequestBody("submit-message", messages)).toEqual({
      trigger: "submit-message",
      message: { id: "q2", text: "Second?" },
    });
  });

  test("a regenerate sends the last question too (a request that never arrived)", () => {
    expect(chatRequestBody("regenerate-message", [question("q1", "First?")])).toEqual({
      trigger: "regenerate-message",
      message: { id: "q1", text: "First?" },
    });
    expect(chatRequestBody("regenerate-message", [])).toEqual({
      trigger: "regenerate-message",
    });
  });
});

describe("chips", () => {
  test("while streaming: the passages returned so far, without their text", () => {
    const map = chipCitations(streaming());
    expect([...map.keys()]).toEqual([1, 2]);
    expect(map.get(1)).toEqual({ ...passage(1), passage: null });
    expect(isFinished(streaming())).toBe(false);
  });

  test("once finished: only the server's citations, with their passages", () => {
    const message = streaming();
    message.parts.push({
      type: "data-citations",
      data: [{ ...passage(2), passage: "Ridges create crust." }],
    });
    const map = chipCitations(message);
    expect([...map.keys()]).toEqual([2]);
    expect(map.get(2)?.passage).toBe("Ridges create crust.");
    expect(isFinished(message)).toBe(true);
  });

  test("a question is never finished", () => {
    expect(isFinished(question("q1", "Why?"))).toBe(false);
  });
});

describe("search steps", () => {
  test("running, done with its count, and not searched", () => {
    expect(searchSteps(streaming())).toEqual([
      {
        id: "t1",
        query: "plates",
        state: "done",
        count: 2,
        passages: [passage(1), passage(2)],
      },
      { id: "t2", query: "ridges", state: "failed", count: null, passages: [] },
      { id: "t3", query: "mantle", state: "running", count: null, passages: [] },
    ]);
  });
});

function apiError(statusCode: number, responseBody: string) {
  return new APICallError({
    message: responseBody,
    url: "/api/notebooks/x/chat",
    requestBodyValues: undefined,
    statusCode,
    responseBody,
  });
}

describe("error text", () => {
  test("409: an answer is already being written", () => {
    const body = JSON.stringify({ error: "busy", message: "whatever" });
    expect(chatErrorText(apiError(409, body))).toBe(BUSY_TEXT);
  });

  test("the route's JSON message; never a proxy's page", () => {
    const body = JSON.stringify({
      error: "too-large",
      message: "The question is too long.",
    });
    expect(chatErrorText(apiError(413, body))).toBe("The question is too long.");
    expect(chatErrorText(apiError(502, "<html><script>x</script></html>"))).toBe(
      "Something went wrong. Try again.",
    );
    expect(chatErrorText(apiError(500, ""))).toBe("Something went wrong. Try again.");
  });

  test("the stream's error text; a network failure; other errors generic", () => {
    expect(chatErrorText(new Error("The answer took too long. Try again."))).toBe(
      "The answer took too long. Try again.",
    );
    expect(chatErrorText(new TypeError("Failed to fetch"))).toBe(
      "The connection was lost. Try again.",
    );
    const parse = new Error("Type validation failed: …");
    parse.name = "AI_TypeValidationError";
    expect(chatErrorText(parse)).toBe("Something went wrong. Try again.");
    expect(chatErrorText(new Error("x".repeat(500)))).toBe(
      "Something went wrong. Try again.",
    );
    expect(chatErrorText(undefined)).toBe("Something went wrong. Try again.");
  });
});
