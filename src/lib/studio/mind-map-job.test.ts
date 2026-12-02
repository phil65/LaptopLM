import { describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { claimOutputJob, outputRow, setup } from "../../../test/studio-outputs";

import { createAi } from "@/lib/ai";
import { mockModels } from "@/lib/ai/mock";
import { getDb, schema } from "@/lib/db";
import { createRegistry, type JobDefinition } from "@/lib/jobs/registry";
import { runJob } from "@/lib/jobs/worker";
import { createStudioOutput } from "@/lib/studio-outputs/queries";

import { MESSAGES, type GenerateMindMap } from "./mind-map";
import { createMindMapJob, mindMapJob } from "./mind-map-job";
import { parseMindMap } from "./mind-map-tree";

const BOUNDARY = "fedcba9876543210";
const mock = createAi(mockModels());
const mockGenerate: GenerateMindMap = (options) => mock.generateObject(options);

async function runOnce(outputId: string, definition: JobDefinition) {
  const job = await claimOutputJob(outputId);
  return runJob(job, {
    registry: createRegistry([definition]),
    signal: new AbortController().signal,
    abortGraceMs: 500,
  });
}

async function addChunk(source: schema.Source, text: string, position = 0) {
  await getDb()
    .insert(schema.chunk)
    .values({
      notebookId: source.notebookId,
      sourceId: source.id,
      position,
      text,
      startOffset: 0,
      endOffset: text.length,
      embedding: Array.from({ length: 768 }, (_, index) => (index === 0 ? 1 : 0)),
    });
}

describe("the mind map's job", () => {
  test("its type is the output type's", () => {
    expect(mindMapJob.type).toBe("studio-mind-map");
  });

  test("with the mock model: a small tree from the passages, the hostile text as text", async () => {
    const { user, notebook, source } = await setup();
    const hostile = '<img src=x onerror="alert(1)"> Photosynthesis';
    await addChunk(source, hostile);
    await addChunk(source, "The Calvin cycle fixes carbon.", 1);
    const output = await createStudioOutput(user.id, notebook.id, {
      type: "mind_map",
      options: { language: "de" },
    });
    const job = createMindMapJob({
      generate: mockGenerate,
      context: { boundary: BOUNDARY },
    });
    expect(await runOnce(output.id, job)).toBe("done");

    const row = await outputRow(output.id);
    expect(row).toMatchObject({
      status: "ready",
      title: "Mock mind map",
      sourceIds: [source.id],
    });
    const content = parseMindMap(row!.content)!;
    expect(content).not.toBeNull();
    expect(content.root.label).toBe("Mock mind map");
    expect(content.root.children.map((node) => node.label)).toEqual([
      `Mock topic 1: ${hostile}`,
      "Mock topic 2: The Calvin cycle fixes carbon.",
    ]);
    expect(content.root.children[0]!.children).toEqual([
      { label: "Mock detail 1", citations: [1], children: [] },
    ]);
    expect(content.citations).toMatchObject([
      { n: 1, sourceId: source.id, passage: hostile },
      { n: 2, sourceId: source.id },
    ]);
  });

  test("the options reach the model: language and the focus request", async () => {
    const { user, notebook } = await setup();
    const output = await createStudioOutput(user.id, notebook.id, {
      type: "mind_map",
      options: { language: "de", customize: "for beginners" },
    });
    const calls: Parameters<GenerateMindMap>[0][] = [];
    const job = createMindMapJob({
      context: { boundary: BOUNDARY },
      generate: async (options) => {
        calls.push(options);
        return { topic: "Thema", children: [{ label: "Ast", passages: [1] }] };
      },
    });
    expect(await runOnce(output.id, job)).toBe("done");
    expect(calls[0]!.instructions).toContain("in German");
    expect(calls[0]!.prompt).toContain(`<focus-${BOUNDARY}>\n\nfor beginners`);
    expect((await outputRow(output.id))!.title).toBe("Thema");
  });

  test("no ticked ready source any more: failed for good, without a call", async () => {
    const { user, notebook, source } = await setup();
    const output = await createStudioOutput(user.id, notebook.id, {
      type: "mind_map",
      options: {},
    });
    // Unticked after the output was made, before its job ran.
    await getDb()
      .update(schema.source)
      .set({ selected: false })
      .where(eq(schema.source.id, source.id));
    let called = false;
    const job = createMindMapJob({
      generate: async () => {
        called = true;
        return { topic: "T", children: [] };
      },
    });
    expect(await runOnce(output.id, job)).toBe("failed");
    expect(await outputRow(output.id)).toMatchObject({
      status: "failed",
      error: MESSAGES.noSources,
      content: null,
    });
    expect(called).toBe(false);
  });
});
