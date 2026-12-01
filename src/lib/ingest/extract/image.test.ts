import { describe, expect, test } from "bun:test";

import { MockLanguageModelV4 } from "ai/test";

import { createAi } from "@/lib/ai";
import { mockModels } from "@/lib/ai/mock";

import { INSTRUCTIONS, NO_CONTENT, transcribeImage, unfence } from "./image";
import { ExtractionError } from "./meta";

type CallOptions = Parameters<MockLanguageModelV4["doGenerate"]>[0];

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

// The fast model answers `text` and records what it was sent.
function fastModel(text: string) {
  const calls: CallOptions[] = [];
  const models = mockModels();
  models.language.fast = new MockLanguageModelV4({
    provider: "mock",
    modelId: "mock-fast",
    doGenerate: async (options) => {
      calls.push(options);
      return {
        content: [{ type: "text", text }],
        finishReason: { unified: "stop", raw: undefined },
        usage: {
          inputTokens: {
            total: 0,
            noCache: 0,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: 0, text: 0, reasoning: undefined },
        },
        warnings: [],
      };
    },
  });
  const ai = createAi(models);
  return { calls, generate: ai.generateText.bind(ai) };
}

describe("transcribeImage", () => {
  test("sends the image's bytes to the fast model, as content", async () => {
    const { calls, generate } = fastModel("# Slide\n\n- one\n- two");
    const markdown = await transcribeImage(PNG, "png", { generate });
    expect(markdown).toBe("# Slide\n\n- one\n- two");
    expect(calls).toHaveLength(1);
    const prompt = calls[0]!.prompt;
    expect(prompt[0]).toEqual({ role: "system", content: INSTRUCTIONS });
    const user = prompt[1]!;
    expect(user.role).toBe("user");
    const file = (user.content as { type: string; data?: unknown }[]).find(
      (part) => part.type === "file",
    );
    expect(file).toMatchObject({ type: "file", mediaType: "image/png" });
    // Bytes, never a URL the SDK would download.
    expect(file?.data).toEqual({ type: "data", data: PNG });
    expect(INSTRUCTIONS).toContain("never");
  });

  test("unwraps a Markdown fence around the answer", async () => {
    const { generate } = fastModel("```markdown\n| a | b |\n| --- | --- |\n```");
    expect(await transcribeImage(PNG, "jpeg", { generate })).toBe(
      "| a | b |\n| --- | --- |",
    );
  });

  test("nothing to read: the user's message", async () => {
    const { generate } = fastModel("   ");
    const error = await transcribeImage(PNG, "png", { generate }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ExtractionError);
    expect((error as ExtractionError).message).toBe(NO_CONTENT);
  });

  test("GIF is refused before any model call", async () => {
    const { calls, generate } = fastModel("x");
    await expect(transcribeImage(PNG, "gif", { generate })).rejects.toBeInstanceOf(
      ExtractionError,
    );
    expect(calls).toHaveLength(0);
  });

  test("works with the mock models (AI_MOCK=1)", async () => {
    const ai = createAi(mockModels());
    expect(
      await transcribeImage(PNG, "png", { generate: ai.generateText.bind(ai) }),
    ).toBe("Mock response from mock-fast.");
  });
});

describe("unfence", () => {
  test("only a fence around the whole answer", () => {
    expect(unfence("```md\nx\n```")).toBe("x");
    expect(unfence("text\n```\ncode\n```")).toBe("text\n```\ncode\n```");
  });
});
