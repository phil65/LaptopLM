import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { tracingChannel } from "node:diagnostics_channel";

import { isStepCount, tool } from "ai";
import { z } from "zod";

import { parseEnv, schemas } from "@/lib/env";
import type { Meter } from "@/lib/usage/meter";
import { withUsage } from "@/lib/usage/scope";

import { createAi, createModels } from "./index";
import { callTelemetry } from "./telemetry";

// What Sentry's Vercel AI integration sees (src/lib/observability.ts): the AI SDK's
// `ai:telemetry` tracing channel, subscribed to here the same way.

type Message = { type: string; event: Record<string, unknown>; result?: unknown };

const channel = tracingChannel<Message, Message>("ai:telemetry");
let messages: Message[] = [];
const handlers = {
  start: (message: Message) => void messages.push(message),
  end: () => {},
  asyncStart: () => {},
  asyncEnd: () => {},
  error: () => {},
};

beforeEach(() => {
  messages = [];
  channel.subscribe(handlers);
});
afterEach(() => {
  channel.unsubscribe(handlers);
});

const free: Meter = { start: async () => ({ settle: async () => {} }) };
const models = () => createModels(parseEnv("ai", schemas.ai, { AI_MOCK: "1" }));
const SECRET = "the diary of Ada";

// Every string anywhere in a message (its event and its result), to look for the text.
function strings(value: unknown, seen = new WeakSet<object>()): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null || seen.has(value)) return [];
  seen.add(value);
  if (value instanceof ReadableStream) return [];
  return Object.values(value).flatMap((entry) => strings(entry, seen));
}

const leaked = () => strings(messages).some((text) => text.includes("diary"));

const JOB_SCOPE = {
  feature: "studio-quiz",
  owner: async () => "owner-1",
  trace: { jobId: "job-1", notebookId: "nb-1", userId: "owner-1" },
};

describe("every call's telemetry", () => {
  test("named by its feature, with the IDs, without the prompt or output", async () => {
    const ai = createAi(models(), {
      meter: free,
      telemetry: { enabled: true, content: false },
    });
    await withUsage(JOB_SCOPE, () =>
      ai.generateText({ model: "generate", instructions: SECRET, prompt: SECRET }),
    );

    const agent = messages.find((message) => message.type === "generateText");
    expect(agent?.event).toMatchObject({
      functionId: "studio-quiz",
      recordInputs: false,
      recordOutputs: false,
      runtimeContext: { jobId: "job-1", notebookId: "nb-1", userId: "owner-1" },
    });
    expect(messages.some((message) => message.type === "languageModelCall")).toBe(true);
    expect(leaked()).toBe(false);
  });

  test("a chat answer: one run, its steps' model calls and the search as children", async () => {
    const ai = createAi(models(), {
      meter: free,
      telemetry: { enabled: true, content: false },
    });
    const search = tool({
      description: "Search the notebook's sources.",
      inputSchema: z.object({ query: z.string() }),
      execute: async () => ({ passages: [SECRET] }),
    });
    const result = withUsage(
      { feature: "chat", userId: "user-1", trace: { notebookId: "nb-1" } },
      () =>
        ai.streamChat({
          instructions: SECRET,
          messages: [{ role: "user", content: SECRET }],
          tools: { search_sources: search },
          stopWhen: isStepCount(4),
        }),
    );
    await result.text;

    const types = messages.map((message) => message.type);
    expect(types.filter((type) => type === "streamText")).toHaveLength(1);
    expect(types).toContain("executeTool");
    expect(types.filter((type) => type === "languageModelCall").length).toBeGreaterThan(
      1,
    );
    expect(
      messages.find((message) => message.type === "streamText")?.event,
    ).toMatchObject({
      functionId: "chat",
      runtimeContext: { userId: "user-1", notebookId: "nb-1" },
    });
    expect(leaked()).toBe(false);
  });

  test("embeddings and speech too, without their text", async () => {
    const ai = createAi(models(), {
      meter: free,
      telemetry: { enabled: true, content: false },
    });
    await withUsage(JOB_SCOPE, async () => {
      await ai.embedDocuments([SECRET]);
      await ai.embedQuery(SECRET);
    });
    const embeddings = messages.filter((message) => message.type.startsWith("embed"));
    expect(embeddings.map((message) => message.event.functionId)).toEqual([
      "studio-quiz",
      "studio-quiz",
    ]);
    expect(leaked()).toBe(false);
  });

  test("with AI_TRACE_CONTENT, the prompt is recorded", async () => {
    const ai = createAi(models(), {
      meter: free,
      telemetry: { enabled: true, content: true },
    });
    await withUsage(JOB_SCOPE, () =>
      ai.generateText({ model: "generate", instructions: SECRET, prompt: SECRET }),
    );
    expect(
      messages.find((message) => message.type === "generateText")?.event,
    ).toMatchObject({ recordInputs: true, recordOutputs: true });
    expect(leaked()).toBe(true);
  });

  test("outside any scope: unscoped, no IDs", async () => {
    const ai = createAi(models(), {
      meter: free,
      telemetry: { enabled: true, content: false },
    });
    await ai.generateText({ model: "fast", prompt: SECRET });
    expect(
      messages.find((message) => message.type === "generateText")?.event,
    ).toMatchObject({ functionId: "unscoped", runtimeContext: {} });
  });

  test("off (no DSN): nothing is published", async () => {
    const ai = createAi(models(), {
      meter: free,
      telemetry: { enabled: false, content: true },
    });
    await withUsage(JOB_SCOPE, () => ai.generateText({ model: "fast", prompt: SECRET }));
    expect(messages).toEqual([]);
  });
});

test("callTelemetry includes only the IDs it has", () => {
  expect(
    callTelemetry(
      { enabled: true, content: false },
      { feature: "chat", userId: "u1", notebookId: "" },
    ),
  ).toEqual({
    telemetry: {
      isEnabled: true,
      functionId: "chat",
      recordInputs: false,
      recordOutputs: false,
      includeRuntimeContext: { userId: true },
    },
    runtimeContext: { userId: "u1" },
  });
  expect(callTelemetry({ enabled: false, content: true }, { feature: "chat" })).toEqual({
    telemetry: { isEnabled: false },
  });
});
