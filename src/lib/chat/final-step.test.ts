import { expect, test } from "bun:test";

import type { ModelMessage } from "ai";

import { FINAL_STEP_NOTE, finalStepMessages } from "./final-step";

const question: ModelMessage = { role: "user", content: "What does the training cover?" };

test("searches become one text message: calls go, results stay, earlier text stays", () => {
  const messages: ModelMessage[] = [
    { role: "user", content: "Earlier question" },
    { role: "assistant", content: "Earlier answer" },
    question,
    {
      role: "assistant",
      content: [
        { type: "text", text: "Let me search." },
        {
          type: "tool-call",
          toolCallId: "c1",
          toolName: "search_sources",
          input: { query: "a" },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "c1",
          toolName: "search_sources",
          output: {
            type: "text",
            value: '{"passages":[1]}\n\n<passage-x>[1] Memo\nTwo hours.</passage-x>',
          },
        },
      ],
    },
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "c2",
          toolName: "search_sources",
          input: { query: "b" },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "c2",
          toolName: "search_sources",
          output: { type: "error-text", value: "The search failed." },
        },
      ],
    },
  ];
  const result = finalStepMessages(messages);
  expect(result.slice(0, 3)).toEqual(messages.slice(0, 3));
  expect(result[3]).toEqual({ role: "assistant", content: "Let me search." });
  expect(result).toHaveLength(5);
  const last = result[4]!;
  expect(last.role).toBe("user");
  const text = last.content as string;
  expect(text).toContain("<passage-x>[1] Memo\nTwo hours.</passage-x>");
  expect(text).toContain("The search failed.");
  expect(text).toContain(FINAL_STEP_NOTE);
  expect(JSON.stringify(result)).not.toContain("tool-call");
});

test("json and content results keep their text", () => {
  const result = finalStepMessages([
    question,
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "c1",
          toolName: "search_sources",
          output: { type: "json", value: { result: "passage one" } },
        },
        {
          type: "tool-result",
          toolCallId: "c2",
          toolName: "search_sources",
          output: { type: "content", value: [{ type: "text", text: "passage two" }] },
        },
      ],
    },
  ]);
  const text = result.at(-1)!.content as string;
  expect(text).toContain("passage one");
  expect(text).toContain("passage two");
});

test("without searches the messages stay as they are", () => {
  expect(finalStepMessages([question])).toEqual([question]);
});
