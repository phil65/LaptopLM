import { describe, expect, spyOn, test } from "bun:test";

import { APICallError, NoObjectGeneratedError } from "ai";
import { MockLanguageModelV4 } from "ai/test";

import { createAi } from "@/lib/ai";

import type { ChatCitation } from "@/lib/db/schema";
import { JobError } from "@/lib/jobs/registry";

import {
  FALLBACK_TOPICS,
  finishMindMap,
  generateMindMap,
  MESSAGES,
  mindMapInstructions,
  mindMapPrompt,
  nodeLabel,
  type GenerateMindMap,
  type RawMindMap,
  type RawNode,
} from "./mind-map";
import {
  countNodes,
  MAX_BRANCHES,
  MAX_CHILDREN,
  MAX_LABEL,
  MAX_NODE_CITATIONS,
  MAX_NODES,
  parseMindMap,
  type MindMapNode,
} from "./mind-map-tree";

const BOUNDARY = "0123456789abcdef";

function passage(n: number): ChatCitation {
  return {
    n,
    sourceId: `00000000-0000-4000-8000-00000000000${n}`,
    sourceTitle: `Source ${n}`,
    page: null,
    pageLabel: null,
    passage: `Passage ${n}`,
  };
}
const PASSAGES = [passage(1), passage(2), passage(3)];

const leaf = (label: string, passages: number[] = [1]): RawNode => ({ label, passages });

function finish(raw: RawMindMap, passages = PASSAGES) {
  return finishMindMap(raw, { passages, language: "en" });
}

function depth(node: MindMapNode): number {
  return node.children.length === 0 ? 0 : 1 + Math.max(...node.children.map(depth));
}

describe("nodeLabel", () => {
  test("keeps plain text, hostile markup included, as text", () => {
    expect(nodeLabel("Photosynthesis")).toBe("Photosynthesis");
    expect(nodeLabel('<img src=x onerror="alert(1)">')).toBe(
      '<img src=x onerror="alert(1)">',
    );
  });

  test("removes citation markers, Markdown, list markers and quotes", () => {
    expect(nodeLabel("**Light reactions** [1, 2]")).toBe("Light reactions");
    expect(nodeLabel("- `ATP` synthesis [3]")).toBe("ATP synthesis");
    expect(nodeLabel("## Calvin cycle")).toBe("Calvin cycle");
    expect(nodeLabel("2. Carbon fixation")).toBe("Carbon fixation");
    expect(nodeLabel('"Quoted topic"')).toBe("Quoted topic");
    // Two quoted spans aren't one quoted label (review 5.2 #3).
    expect(nodeLabel('"System 1" vs. "System 2"')).toBe('"System 1" vs. "System 2"');
    expect(nodeLabel("'Fast' vs. 'Slow'")).toBe("'Fast' vs. 'Slow'");
    expect(nodeLabel("„Anführung“")).toBe("Anführung");
  });

  test("makes one line and caps the length", () => {
    expect(nodeLabel("one\ntwo\tthree")).toBe("one two three");
    const long = nodeLabel("word ".repeat(100))!;
    expect(Array.from(long).length).toBeLessThanOrEqual(MAX_LABEL);
    expect(long.endsWith("…")).toBe(true);
  });

  test("null for nothing readable", () => {
    expect(nodeLabel("")).toBeNull();
    expect(nodeLabel("  [1] ** ")).toBeNull();
    expect(nodeLabel(42)).toBeNull();
    expect(nodeLabel(undefined)).toBeNull();
  });
});

describe("finishMindMap", () => {
  test("a valid tree with the cited passages", () => {
    const content = finish({
      topic: "Plants",
      children: [
        { label: "Light", passages: [1], children: [leaf("Chlorophyll", [2])] },
        { label: "Water", passages: [3, 3], children: [] },
      ],
    })!;
    expect(content.root).toEqual({
      label: "Plants",
      citations: [],
      children: [
        {
          label: "Light",
          citations: [1],
          children: [{ label: "Chlorophyll", citations: [2], children: [] }],
        },
        { label: "Water", citations: [3], children: [] },
      ],
    });
    expect(content.citations.map((citation) => citation.n)).toEqual([1, 2, 3]);
    expect(parseMindMap(content)).toEqual(content);
  });

  test("drops passage numbers the context doesn't have", () => {
    const content = finish({
      topic: "T",
      children: [{ label: "A", passages: [0, -1, 1.5, 2, 99], children: [] }],
    })!;
    expect(content.root.children[0]!.citations).toEqual([2]);
    expect(content.citations.map((citation) => citation.n)).toEqual([2]);
  });

  test("caps a node's citations", () => {
    const passages = Array.from({ length: 10 }, (_, index) => passage(index + 1));
    const content = finish(
      {
        topic: "T",
        children: [{ label: "A", passages: passages.map((p) => p.n), children: [] }],
      },
      passages,
    )!;
    expect(content.root.children[0]!.citations).toHaveLength(MAX_NODE_CITATIONS);
  });

  test("drops nodes without a label, with their children", () => {
    const content = finish({
      topic: "T",
      children: [
        { label: "  ", passages: [1], children: [leaf("Orphan")] },
        { label: "Kept", passages: [1], children: [leaf("[2]"), leaf("Child")] },
      ],
    })!;
    expect(content.root.children.map((node) => node.label)).toEqual(["Kept"]);
    expect(content.root.children[0]!.children.map((node) => node.label)).toEqual([
      "Child",
    ]);
  });

  test("a missing topic falls back to the language's name", () => {
    const children = [leaf("A")];
    expect(finish({ topic: "**", children })!.root.label).toBe(FALLBACK_TOPICS.en);
    expect(
      finishMindMap({ topic: "", children }, { passages: PASSAGES, language: "de" })!.root
        .label,
    ).toBe(FALLBACK_TOPICS.de);
  });

  test("null without a branch", () => {
    expect(finish({ topic: "T", children: [] })).toBeNull();
    expect(finish({ topic: "T", children: [leaf("")] })).toBeNull();
    expect(finish({ topic: "T" } as unknown as RawMindMap)).toBeNull();
    expect(finish(null as unknown as RawMindMap)).toBeNull();
  });

  test("bounds breadth, depth and the total, keeping the upper levels whole", () => {
    // Deeper than allowed, wider than allowed: built as a model might answer, with extra
    // `children` below the last level.
    const wide = (prefix: string, level: number): RawNode[] =>
      Array.from({ length: 10 }, (_, index) => ({
        label: `${prefix}${index}`,
        passages: [1],
        children: level < 5 ? wide(`${prefix}${index}.`, level + 1) : [],
      }));
    const content = finish({ topic: "T", children: wide("n", 1) })!;
    expect(content.root.children).toHaveLength(MAX_BRANCHES);
    expect(depth(content.root)).toBeLessThanOrEqual(3);
    expect(countNodes(content.root)).toBe(MAX_NODES);
    for (const branch of content.root.children) {
      // Level 2 is whole: 8 + 8 × 6 = 56 nodes fit in 80, so every branch keeps its six.
      expect(branch.children).toHaveLength(MAX_CHILDREN);
    }
    expect(parseMindMap(content)).not.toBeNull();
  });
});

describe("parseMindMap", () => {
  const valid = {
    root: {
      label: "T",
      citations: [],
      children: [{ label: "A", citations: [1], children: [] }],
    },
    citations: [passage(1)],
  };

  test("accepts a stored map", () => {
    expect(parseMindMap(valid)).toEqual(valid);
  });

  test("refuses what isn't one", () => {
    expect(parseMindMap(null)).toBeNull();
    expect(parseMindMap({})).toBeNull();
    expect(parseMindMap({ ...valid, citations: [] })).toBeNull();
    expect(
      parseMindMap({
        ...valid,
        root: { ...valid.root, label: "x".repeat(MAX_LABEL + 1) },
      }),
    ).toBeNull();
    const deep = (level: number): MindMapNode => ({
      label: "x",
      citations: [],
      children: level < 5 ? [deep(level + 1)] : [],
    });
    expect(parseMindMap({ root: deep(0), citations: [] })).toBeNull();
  });
});

describe("prompt", () => {
  test("the instructions name the boundary, the language and the focus", () => {
    const text = mindMapInstructions({
      language: "de",
      boundary: BOUNDARY,
      mode: "summaries",
      focus: true,
    });
    expect(text).toContain(`<passage-${BOUNDARY}>`);
    expect(text).toContain(`<focus-${BOUNDARY}>`);
    expect(text).toContain("in German");
    expect(text).toContain("one source's summary");
  });

  test("the focus sits inside the boundary", () => {
    const prompt = mindMapPrompt(
      { text: "PASSAGES", boundary: BOUNDARY, sourceCount: 1 },
      "for students",
    );
    expect(prompt).toContain(
      `<focus-${BOUNDARY}>\n\nfor students\n\n</focus-${BOUNDARY}>`,
    );
    expect(prompt).toContain("from 1 source:");
  });
});

describe("generateMindMap", () => {
  const context = {
    text: `<passage-${BOUNDARY}>[1] Source 1\nPassage 1\n</passage-${BOUNDARY}>`,
    boundary: BOUNDARY,
    passages: PASSAGES,
    sourceCount: 1,
    mode: "chunks" as const,
  };
  const answer: RawMindMap = { topic: "Topic", children: [leaf("Branch")] };

  function options(customize?: string) {
    return {
      context,
      language: "en" as const,
      customize,
      signal: new AbortController().signal,
    };
  }

  test("asks with the schema's name and returns the finished map", async () => {
    const calls: Parameters<GenerateMindMap>[0][] = [];
    const content = await generateMindMap(options(`focus ${BOUNDARY} on x`), {
      generate: async (call) => {
        calls.push(call);
        return answer;
      },
    });
    expect(content.root.label).toBe("Topic");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.name).toBe("mind_map");
    expect(calls[0]!.model).toBe("generate");
    // The boundary is taken out of the user's text: it can't close the tag.
    expect(calls[0]!.prompt).toContain(`<focus-${BOUNDARY}>\n\nfocus on x`);
  });

  test("an empty answer is asked for once more, then fails retryably", async () => {
    let count = 0;
    const generate: GenerateMindMap = async () => {
      count += 1;
      return count === 1 ? { topic: "T", children: [] } : answer;
    };
    expect((await generateMindMap(options(), { generate })).root.label).toBe("Topic");

    count = 0;
    const empty: GenerateMindMap = async () => {
      count += 1;
      return { topic: "T", children: [] };
    };
    const error = await generateMindMap(options(), { generate: empty }).catch((e) => e);
    expect(error).toBeInstanceOf(JobError);
    expect(error.message).toBe(MESSAGES.busy);
    expect(error.retryable).toBe(true);
    expect(count).toBe(2);
  });

  test("a content-filter refusal isn't retried", async () => {
    using _ = spyOn(console, "warn").mockImplementation(() => {});
    let count = 0;
    const error = await generateMindMap(options(), {
      generate: async () => {
        count += 1;
        throw new NoObjectGeneratedError({
          message: "refused",
          text: "",
          response: { id: "1", timestamp: new Date(), modelId: "m" },
          usage: {
            inputTokens: undefined,
            inputTokenDetails: {
              noCacheTokens: undefined,
              cacheReadTokens: undefined,
              cacheWriteTokens: undefined,
            },
            outputTokens: undefined,
            outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
            totalTokens: undefined,
          },
          finishReason: "content-filter",
        });
      },
    }).catch((e) => e);
    expect(error).toBeInstanceOf(JobError);
    expect(error.message).toBe(MESSAGES.rejected);
    expect(error.retryable).toBe(false);
    expect(count).toBe(1);
  });

  test("a safety block without text, through the AI module, isn't retried", async () => {
    using _ = spyOn(console, "warn").mockImplementation(() => {});
    const model = new MockLanguageModelV4({
      doGenerate: {
        content: [],
        finishReason: { unified: "content-filter", raw: "SAFETY" },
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
      },
    });
    const ai = createAi({
      language: { chat: model, generate: model, fast: model },
      video: undefined as never,
      embedding: undefined as never,
      speech: undefined as never,
      image: undefined as never,
    });
    const error = await generateMindMap(options(), {
      generate: (call) => ai.generateObject(call),
    }).catch((e) => e);
    expect(error).toBeInstanceOf(JobError);
    expect(error.message).toBe(MESSAGES.rejected);
    expect(model.doGenerateCalls).toHaveLength(1);
  });

  test("a provider's refusal of the input fails for good", async () => {
    using _ = spyOn(console, "warn").mockImplementation(() => {});
    const error = await generateMindMap(options(), {
      generate: async () => {
        throw new APICallError({
          message: "Bad request",
          url: "https://example.invalid",
          requestBodyValues: {},
          statusCode: 400,
        });
      },
    }).catch((e) => e);
    expect(error).toBeInstanceOf(JobError);
    expect(error.message).toBe(MESSAGES.rejected);
  });

  test("no passages: fails for good without a call", async () => {
    let called = false;
    const error = await generateMindMap(
      { ...options(), context: { ...context, passages: [], sourceCount: 0 } },
      {
        generate: async () => {
          called = true;
          return answer;
        },
      },
    ).catch((e) => e);
    expect(error.message).toBe(MESSAGES.noSources);
    expect(called).toBe(false);
  });

  test("an abort goes up as it is", async () => {
    const controller = new AbortController();
    const reason = new Error("stopped");
    const error = await generateMindMap(
      { ...options(), signal: controller.signal },
      {
        generate: async () => {
          controller.abort(reason);
          throw reason;
        },
      },
    ).catch((e) => e);
    expect(error).toBe(reason);
  });
});
