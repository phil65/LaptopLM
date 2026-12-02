import { expect, test } from "bun:test";

import { ASK_EVENT, askChat, onAsk } from "./ask";

test("the chat gets each question while it listens", () => {
  const events = new EventTarget();
  const got: string[] = [];
  const stop = onAsk((question) => got.push(question), events);
  askChat("What is a hotspot?", events);
  askChat("  And a ridge?  ", events);
  expect(got).toEqual(["What is a hotspot?", "And a ridge?"]);
  stop();
  askChat("Ignored", events);
  expect(got).toHaveLength(2);
});

test("only a question that can be sent: a non-empty string, at most the route's length", () => {
  const events = new EventTarget();
  const got: string[] = [];
  onAsk((question) => got.push(question), events);
  for (const detail of [null, "x", { question: 3 }, { question: "   " }, {}]) {
    events.dispatchEvent(new CustomEvent(ASK_EVENT, { detail }));
  }
  events.dispatchEvent(
    new CustomEvent(ASK_EVENT, { detail: { question: "y".repeat(5000) } }),
  );
  expect(got).toEqual(["y".repeat(4000)]);
});
