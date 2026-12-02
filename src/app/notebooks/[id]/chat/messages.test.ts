import { describe, expect, test } from "bun:test";

import { APICallError } from "ai";

import {
  answerText,
  beforeNewQuestion,
  BUSY_TEXT,
  canSave,
  SIGNED_OUT_TEXT,
  withStoredAnswer,
  chatErrorText,
  chatRequestBody,
  chipCitations,
  isFinished,
  linksChecked,
  searchQueries,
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

describe("the answer's text and its links (security review OUTPUT-1)", () => {
  test("while streaming: the model's text, links unchecked", () => {
    expect(answerText(streaming())).toBe("Plates move [1].");
    expect(linksChecked(streaming())).toBe(false);
  });

  test("finished: the server's stored text in place of the streamed one, links checked", () => {
    const message = streaming();
    message.parts.push(
      { type: "data-stored", data: "Plates move [1], see the map." },
      { type: "data-citations", data: [] },
    );
    expect(answerText(message)).toBe("Plates move [1], see the map.");
    expect(linksChecked(message)).toBe(true);
  });

  test("loaded: its text parts are the stored text", () => {
    const loaded: ChatUIMessage = {
      id: "a1",
      role: "assistant",
      parts: [
        { type: "text", text: "Stored [1]." },
        { type: "data-citations", data: [] },
      ],
    };
    expect(answerText(loaded)).toBe("Stored [1].");
    expect(linksChecked(loaded)).toBe(true);
  });
});

describe("search steps", () => {
  test("a search the answer stopped or failed in isn't running any more (review 2.5 #4)", () => {
    expect(searchSteps(streaming(), { writing: false }).at(-1)).toEqual({
      id: "t3",
      query: "mantle",
      state: "stopped",
      count: null,
      passages: [],
    });
  });

  test("running, done with its count, and not searched", () => {
    expect(searchSteps(streaming(), { writing: true })).toEqual([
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
  test("401: signed out, said so (M2 milestone review)", () => {
    expect(chatErrorText(apiError(401, '{"error":"unauthorized"}'))).toBe(
      SIGNED_OUT_TEXT,
    );
  });

  test("429: the rate limit's or the budget's own message", () => {
    const message =
      "The demo's daily budget is used up. AI features are back tomorrow; everything you made can still be read.";
    const body = JSON.stringify({ error: "limit", message });
    expect(chatErrorText(apiError(429, body))).toBe(message);
  });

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

function finished(): ChatUIMessage {
  const message = streaming();
  message.parts.push({ type: "data-citations", data: [] });
  return message;
}

describe("save to note", () => {
  test("only once the answer is stored: finished and no longer streaming (review 2.5 #8)", () => {
    // The citations arrive before the answer is stored; the stream ends after.
    expect(canSave(finished(), { writing: true })).toBe(false);
    expect(canSave(finished(), { writing: false })).toBe(true);
    expect(canSave(streaming(), { writing: false })).toBe(false);
    const empty = finished();
    empty.parts = empty.parts.filter((part) => part.type !== "text");
    expect(canSave(empty, { writing: false })).toBe(false);
  });
});

describe("a new question after a failed one (review 2.5 #7)", () => {
  const q1 = question("q1", "First?");

  test("a half-written answer goes (it wasn't stored)", () => {
    expect(
      beforeNewQuestion([q1, streaming()], new Error("The answer took too long.")),
    ).toEqual([q1]);
  });

  test("a question the route refused goes too (it wasn't stored)", () => {
    const body = JSON.stringify({ error: "busy", message: "x" });
    expect(beforeNewQuestion([q1], apiError(409, body))).toEqual([]);
    expect(beforeNewQuestion([q1], apiError(400, body))).toEqual([]);
    // The rate limit and the daily budget (src/lib/usage) refuse before it's stored too.
    expect(beforeNewQuestion([q1], apiError(429, body))).toEqual([]);
  });

  test("signed out (401) or refused by the origin check (403): not stored either", () => {
    expect(beforeNewQuestion([q1], apiError(401, '{"error":"unauthorized"}'))).toEqual(
      [],
    );
    expect(beforeNewQuestion([q1], apiError(403, "{}"))).toEqual([]);
  });

  test("a question that may have been stored stays", () => {
    expect(beforeNewQuestion([q1], apiError(500, ""))).toEqual([q1]);
    expect(beforeNewQuestion([q1], new TypeError("Failed to fetch"))).toEqual([q1]);
    expect(beforeNewQuestion([q1], undefined)).toEqual([q1]);
  });
});

describe("a stopped answer's stored copy (M2 milestone review #5)", () => {
  test("replaces the live one once it has its citations", () => {
    const live = streaming();
    const copy = finished();
    const list = [question("q1", "First?"), live];
    expect(withStoredAnswer(list, [question("q1", "First?"), copy], "a1")).toEqual([
      question("q1", "First?"),
      copy,
    ]);
  });

  test("null while the server hasn't stored it", () => {
    const list = [question("q1", "First?"), streaming()];
    expect(withStoredAnswer(list, [question("q1", "First?")], "a1")).toBeNull();
    expect(withStoredAnswer(list, [streaming()], "a1")).toBeNull();
  });
});

test("search queries in quotes, unless they have their own (exploration F13)", () => {
  expect(searchQueries(["plates", "crust"])).toBe("“plates”, “crust”");
  expect(searchQueries(['"Bell Rock" 1955 keeper'])).toBe('"Bell Rock" 1955 keeper');
  expect(searchQueries(["„Leuchtturm“"])).toBe("„Leuchtturm“");
});
