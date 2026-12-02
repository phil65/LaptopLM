import { afterAll, describe, expect, test } from "bun:test";

import { existsSync, readFileSync } from "node:fs";

import { and, eq, inArray } from "drizzle-orm";

import { snapshot } from "../../../test/examples";
import { storageRoots, stored } from "../../../test/studio-outputs";
import { createTestUser } from "../../../test/users";

import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";

import { createAi } from "@/lib/ai";
import { mockEmbedding, mockModels } from "@/lib/ai/mock";
import { getDb, schema } from "@/lib/db";
import { payloadField } from "@/lib/jobs/queue";
import { EXAMPLE_OWNER_ID } from "@/lib/notebooks/access";
import { copyNotebook } from "@/lib/notebooks/copy";
import { listStudioOutputs } from "@/lib/studio-outputs/queries";

import { EXAMPLES, type ExampleNotebook } from "./definitions";
import {
  applyTitles,
  progress,
  seedExample,
  seedReport,
  seedStudio,
  waitUntilSettled,
  type SeedDeps,
} from "./seed";

// The seed's logic against the test database, with the network and the files faked: what
// it adds, and that running it again changes only what the definition changed.

const roots = storageRoots();
afterAll(roots.cleanUp);

const PDF = new TextEncoder().encode("%PDF-1.7 the act");

function definition(overrides: Partial<ExampleNotebook> = {}): ExampleNotebook {
  return {
    slug: "test",
    id: crypto.randomUUID(),
    title: "Test example",
    emoji: "⚖️",
    sources: [
      { type: "url", url: "https://example.com/a", title: "Page A" },
      {
        type: "url",
        url: "https://example.com/b",
        note: "Advertorial",
      },
      {
        type: "pdf",
        url: "https://eur-lex.example/act.pdf",
        fileName: "act.pdf",
        title: "Regulation (EU) 2024/1689",
      },
      { type: "repo", path: "docs/spec.md", title: "LaptopLM: design" },
    ],
    notes: [{ title: "About this example", markdown: "Try asking about dates." }],
    ...overrides,
  };
}

type Calls = { downloads: string[]; local: string[] };

function fakes(
  storage: SeedDeps["storage"],
  options: { download?: "fail"; local?: Uint8Array | null } = {},
): SeedDeps & { calls: Calls; lines: string[] } {
  const calls: Calls = { downloads: [], local: [] };
  const lines: string[] = [];
  return {
    calls,
    lines,
    storage,
    async download(url) {
      calls.downloads.push(url);
      if (options.download === "fail") throw new Error("HTTP 202 (a bot check)");
      return PDF;
    },
    async localFile(name) {
      calls.local.push(name);
      return options.local === undefined ? null : options.local;
    },
    async repoFile(path) {
      return `# ${path}\n\n![Screenshot](img/x.png)\n\nThe design.`;
    },
    log: (line) => lines.push(line),
  };
}

async function sources(notebookId: string) {
  return (await snapshot(notebookId)).sources.filter((source) => source.kind !== "note");
}

function jobs(sourceIds: string[]) {
  return getDb()
    .select()
    .from(schema.job)
    .where(inArray(payloadField("sourceId"), sourceIds));
}

describe("seedExample", () => {
  test("first run: the owner, the notebook, each source in order, the notes", async () => {
    const { root, storage } = roots.fresh();
    const example = definition();
    const deps = fakes(storage);

    const result = await seedExample(example, deps);

    expect(result.added).toHaveLength(4);
    expect(result.missing).toEqual([]);
    const [owner] = await getDb()
      .select()
      .from(schema.user)
      .where(eq(schema.user.id, EXAMPLE_OWNER_ID));
    expect(owner?.isAnonymous).toBe(false);
    // No account: nobody can sign in as it.
    const accounts = await getDb()
      .select()
      .from(schema.account)
      .where(eq(schema.account.userId, EXAMPLE_OWNER_ID));
    expect(accounts).toEqual([]);

    const { notebook, notes } = await snapshot(example.id);
    expect(notebook).toMatchObject({
      ownerId: EXAMPLE_OWNER_ID,
      title: "Test example",
      emoji: "⚖️",
    });
    const rows = await sources(example.id);
    expect(rows.map((row) => [row.kind, row.originalUrl, row.title, row.note])).toEqual([
      ["url", "https://example.com/a", "example.com/a", null],
      ["url", "https://example.com/b", "example.com/b", "Advertorial"],
      ["file", null, "Regulation (EU) 2024/1689", null],
      ["text", null, "LaptopLM: design", null],
    ]);
    // The PDF went in as an upload (stored, sniffed), the repo file as text without its
    // images.
    expect(rows[2]!.contentType).toBe("application/pdf");
    expect(stored(root)).toEqual([rows[2]!.fileKey!]);
    expect(rows[3]!.markdown).toBe("# docs/spec.md\n\n\n\nThe design.");
    // Each is queued for the worker, the note too.
    expect(await jobs(rows.map((row) => row.id))).toHaveLength(4);
    expect(notes.map((note) => [note.title, note.markdown])).toEqual([
      ["About this example", "Try asking about dates."],
    ]);
  });

  test("a second run changes nothing", async () => {
    const { storage } = roots.fresh();
    const example = definition();
    await seedExample(example, fakes(storage));
    const before = await snapshot(example.id);
    const ids = before.sources.map((row) => row.id);
    const queued = await jobs(ids);
    const deps = fakes(storage);

    const result = await seedExample(example, deps);

    expect(result).toMatchObject({ added: [], retried: [], removed: [], kept: 4 });
    expect(deps.calls.downloads).toEqual([]);
    const after = await snapshot(example.id);
    expect(after.sources).toEqual(before.sources);
    expect(after.notes).toEqual(before.notes);
    // No new jobs (four sources and the note's indexing).
    expect(await jobs(ids)).toEqual(queued);
    expect(queued).toHaveLength(5);
  });

  test("a failed source is retried, a ready one kept", async () => {
    const { storage } = roots.fresh();
    const example = definition();
    await seedExample(example, fakes(storage));
    const [a, b] = await sources(example.id);
    await getDb()
      .update(schema.source)
      .set({ status: "failed", error: "Couldn't be read" })
      .where(eq(schema.source.id, a!.id));
    await getDb()
      .update(schema.source)
      .set({ status: "ready" })
      .where(eq(schema.source.id, b!.id));

    const result = await seedExample(example, fakes(storage));

    expect(result.retried).toEqual(["https://example.com/a"]);
    expect(result.kept).toBe(3);
    const rows = await sources(example.id);
    expect(rows.find((row) => row.id === a!.id)?.status).toBe("queued");
    expect(rows.find((row) => row.id === b!.id)?.status).toBe("ready");
  });

  test("a changed definition: sources and notes added, removed, updated", async () => {
    const { root, storage } = roots.fresh();
    const example = definition();
    await seedExample(example, fakes(storage));
    const [first] = await sources(example.id);
    const [note] = (await snapshot(example.id)).notes;

    const changed = definition({
      id: example.id,
      title: "Renamed example",
      emoji: "🧪",
      sources: [
        // Same URL: kept, its note now set.
        { ...example.sources[0]!, note: "Now with a note" },
        { type: "url", url: "https://example.com/c" },
        // The PDF and the rest dropped.
      ],
      notes: [
        { title: "About this example", markdown: "Updated text." },
        { title: "Another note", markdown: "More." },
      ],
    });
    const result = await seedExample(changed, fakes(storage));

    expect(result.added).toEqual(["https://example.com/c"]);
    expect(result.removed.toSorted()).toEqual(
      [
        "LaptopLM: design",
        "Regulation (EU) 2024/1689",
        "https://example.com/b",
      ].toSorted(),
    );
    const after = await snapshot(example.id);
    expect(after.notebook).toMatchObject({ title: "Renamed example", emoji: "🧪" });
    const rows = after.sources.filter((row) => row.kind !== "note");
    expect(rows.map((row) => [row.originalUrl, row.note])).toEqual([
      ["https://example.com/a", "Now with a note"],
      ["https://example.com/c", null],
    ]);
    expect(rows[0]!.id).toBe(first!.id);
    // The removed upload's file went with it.
    expect(stored(root)).toEqual([]);
    const notes = after.notes.toSorted((x, y) => x.title.localeCompare(y.title));
    expect(notes.map((item) => [item.title, item.markdown])).toEqual([
      ["About this example", "Updated text."],
      ["Another note", "More."],
    ]);
    expect(notes[0]!.id).toBe(note!.id);

    // A note the definition no longer has is deleted.
    await seedExample({ ...changed, notes: [] }, fakes(storage));
    expect((await snapshot(example.id)).notes).toEqual([]);
  });

  test("a refused download: the PDF from the files folder, else reported missing", async () => {
    const { storage } = roots.fresh();
    const local = definition();
    const fromFolder = fakes(storage, { download: "fail", local: PDF });
    const ok = await seedExample(local, fromFolder);
    expect(ok.missing).toEqual([]);
    expect(fromFolder.calls.local).toEqual(["act.pdf"]);
    expect((await sources(local.id)).map((row) => row.kind)).toContain("file");

    const nowhere = definition();
    const result = await seedExample(nowhere, fakes(storage, { download: "fail" }));
    expect(result.missing).toEqual(["Regulation (EU) 2024/1689"]);
    // The others are there; the next run tries the PDF again.
    expect(await sources(nowhere.id)).toHaveLength(3);
    const again = fakes(storage);
    const retried = await seedExample(nowhere, again);
    expect(retried.added).toEqual(["Regulation (EU) 2024/1689"]);
  });

  test("reset: built again from scratch; a user's copy keeps its files", async () => {
    const { root, storage } = roots.fresh();
    const example = definition();
    await seedExample(example, fakes(storage));
    const before = await sources(example.id);
    const user = await createTestUser();
    const copy = await copyNotebook(user.id, example.id);
    // Copies take ready sources: make the PDF ready, so the copy names its file.
    await getDb()
      .update(schema.source)
      .set({ status: "ready" })
      .where(eq(schema.source.notebookId, example.id));
    const readyCopy = await copyNotebook(user.id, example.id);

    const result = await seedExample(example, fakes(storage), { reset: true });

    expect(result.added).toHaveLength(4);
    const after = await sources(example.id);
    expect(after.map((row) => row.id)).not.toContain(before[0]!.id);
    // The old upload's file stays for the copy, next to the new upload's.
    const copied = await sources(readyCopy.id);
    const copiedFile = copied.find((row) => row.kind === "file")!;
    expect(stored(root)).toContain(copiedFile.fileKey!);
    expect(stored(root)).toHaveLength(2);
    expect((await snapshot(copy.id)).notebook?.ownerId).toBe(user.id);
  });

  test("what the definition dropped goes before anything is added", async () => {
    const { storage } = roots.fresh();
    const example = definition();
    await seedExample(example, fakes(storage));
    const oldText = (await sources(example.id)).find((row) => row.kind === "text");
    // The same file under a new title: added again, and the old row must be gone by
    // then, or ingestion would refuse the new one as its duplicate.
    const renamed = definition({
      id: example.id,
      sources: [{ type: "repo", path: "docs/spec.md", title: "LaptopLM: the design" }],
    });
    const deps = fakes(storage);
    let oldRowAtAdd: unknown = "not looked";
    deps.repoFile = async (path) => {
      const [row] = await getDb()
        .select({ id: schema.source.id })
        .from(schema.source)
        .where(eq(schema.source.id, oldText!.id));
      oldRowAtAdd = row ?? null;
      return `# ${path}`;
    };

    const result = await seedExample(renamed, deps);

    expect(oldRowAtAdd).toBeNull();
    expect(result.added).toEqual(["LaptopLM: the design"]);
    expect((await sources(example.id)).map((row) => row.title)).toEqual([
      "LaptopLM: the design",
    ]);
  });

  test("a note whose indexing failed is indexed again; a failed summary asked for again", async () => {
    const { storage } = roots.fresh();
    const example = definition({ sources: [] });
    await seedExample(example, fakes(storage));
    const [note] = (await snapshot(example.id)).notes;
    await getDb()
      .update(schema.source)
      .set({ status: "failed", error: "The AI service is busy." })
      .where(eq(schema.source.id, note!.sourceId!));
    await getDb()
      .update(schema.notebook)
      .set({ summaryStatus: "failed" })
      .where(eq(schema.notebook.id, example.id));

    const result = await seedExample(example, fakes(storage));

    expect(result.retried).toEqual(["note: About this example"]);
    const after = await snapshot(example.id);
    expect(after.sources.find((row) => row.id === note!.sourceId)?.status).toBe("queued");
    // Notes aren't in the summary, so it's asked for at once.
    expect(after.notebook?.summaryStatus).toBe("pending");
    const summaries = await getDb()
      .select()
      .from(schema.job)
      .where(eq(payloadField("notebookId"), example.id));
    expect(summaries.map((job) => job.type)).toEqual(["notebook-summary"]);
  });

  test("an ID that is someone else's notebook is refused", async () => {
    const user = await createTestUser();
    const [theirs] = await getDb()
      .insert(schema.notebook)
      .values({ ownerId: user.id, title: "Mine" })
      .returning();
    await expect(
      seedExample(definition({ id: theirs!.id }), fakes(undefined)),
    ).rejects.toThrow(/belongs to someone else/);
    expect((await snapshot(theirs!.id)).notebook?.title).toBe("Mine");
  });
});

describe("after ingestion", () => {
  test("applyTitles: a URL's definition title over its page's, once ready", async () => {
    const { storage } = roots.fresh();
    const example = definition();
    await seedExample(example, fakes(storage));
    await getDb()
      .update(schema.source)
      .set({ status: "ready", title: "The page's own title" })
      .where(
        and(eq(schema.source.notebookId, example.id), eq(schema.source.kind, "url")),
      );

    await applyTitles(example);

    const rows = await sources(example.id);
    expect(rows.filter((row) => row.kind === "url").map((row) => row.title)).toEqual([
      "Page A",
      // No title in the definition: the page's stays.
      "The page's own title",
    ]);
  });

  test("waitUntilSettled: true once nothing is pending, false at the timeout", async () => {
    const { storage } = roots.fresh();
    const example = definition();
    await seedExample(example, fakes(storage));
    const lines: string[] = [];
    let looks = 0;

    const timedOut = await waitUntilSettled(example.id, {
      timeoutMs: 0,
      sleep: async () => {},
      log: (line) => lines.push(line),
    });
    expect(timedOut).toBe(false);
    expect(lines[0]).toContain("pending");

    const settled = await waitUntilSettled(example.id, {
      timeoutMs: 60_000,
      sleep: async () => {
        looks++;
        // The worker, finishing everything between two looks.
        await getDb()
          .update(schema.source)
          .set({ status: "ready" })
          .where(eq(schema.source.notebookId, example.id));
      },
    });
    expect(settled).toBe(true);
    expect(looks).toBe(1);
  });
});

describe("seedStudio", () => {
  test("starts what's missing, makes a failed one again, says why it can't", async () => {
    const { storage } = roots.fresh();
    const empty = definition({ sources: [], notes: [] });
    await seedExample(empty, fakes(storage));
    const refused = await seedStudio(empty, ["mind_map"], { storage });
    expect(refused.started).toEqual([]);
    expect(refused.refused[0]).toContain("mind_map");

    const example = definition();
    await seedExample(example, fakes(storage));
    await getDb()
      .update(schema.source)
      .set({ status: "ready" })
      .where(eq(schema.source.notebookId, example.id));
    const first = await seedStudio(example, ["audio", "mind_map"], { storage });
    expect(first.started).toEqual(["audio", "mind_map"]);
    // Again: both are there (queued), nothing new.
    expect(
      (await seedStudio(example, ["audio", "mind_map"], { storage })).started,
    ).toEqual([]);
    await getDb()
      .update(schema.studioOutput)
      .set({ status: "failed", error: "TTS failed" })
      .where(
        and(
          eq(schema.studioOutput.notebookId, example.id),
          eq(schema.studioOutput.type, "audio"),
        ),
      );
    // Visitors don't see the failed one; its owner does.
    const visitor = await createTestUser({ isAnonymous: true });
    expect(
      (await listStudioOutputs(visitor.id, example.id)).map((output) => output.type),
    ).toEqual(["mind_map"]);
    expect(await listStudioOutputs(EXAMPLE_OWNER_ID, example.id)).toHaveLength(2);
    expect((await progress(example.id)).failedOutputs).toEqual(["Audio overview"]);

    const again = await seedStudio(example, ["audio", "mind_map"], { storage });
    expect(again.started).toEqual(["audio"]);
    const outputs = await listStudioOutputs(EXAMPLE_OWNER_ID, example.id);
    expect(outputs.map((output) => [output.type, output.status]).toSorted()).toEqual([
      ["audio", "queued"],
      ["mind_map", "queued"],
    ]);
  });
});

describe("seedReport (exploration F1)", () => {
  test("writes the briefing doc once, from the ready sources; says why it can't", async () => {
    const { storage } = roots.fresh();
    const example = definition();
    await seedExample(example, fakes(storage));
    const deps = { streamGenerate: createAi(mockModels()).streamGenerate };
    // Nothing read yet: no passages to write from.
    expect(await seedReport(example, "briefing", deps)).toContain("briefing");

    const [source] = await getDb()
      .update(schema.source)
      .set({ status: "ready" })
      .where(eq(schema.source.notebookId, example.id))
      .returning({ id: schema.source.id });
    const text = "The AI Act sorts systems by risk.";
    await getDb()
      .insert(schema.chunk)
      .values({
        sourceId: source!.id,
        notebookId: example.id,
        position: 0,
        text,
        embedding: mockEmbedding(text),
        startOffset: 0,
        endOffset: text.length,
      });
    // Refused by the model while streaming: the failed note goes again.
    const models = mockModels();
    const refusing = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start" as const, id: "t" },
            { type: "text-delta" as const, id: "t", delta: "No." },
            { type: "text-end" as const, id: "t" },
            {
              type: "finish" as const,
              finishReason: { unified: "content-filter" as const, raw: undefined },
              usage: {
                inputTokens: {
                  total: 1,
                  noCache: 1,
                  cacheRead: undefined,
                  cacheWrite: undefined,
                },
                outputTokens: { total: 1, text: 1, reasoning: undefined },
              },
            },
          ],
        }),
      }),
    });
    const refused = createAi({
      ...models,
      language: { ...models.language, generate: refusing },
    }).streamGenerate;
    expect(await seedReport(example, "briefing", { streamGenerate: refused })).toContain(
      "couldn't be written",
    );
    expect(
      await getDb()
        .select()
        .from(schema.note)
        .where(
          and(eq(schema.note.notebookId, example.id), eq(schema.note.kind, "studio")),
        ),
    ).toEqual([]);

    expect(await seedReport(example, "briefing", deps)).toBeNull();
    const notes = await getDb()
      .select({ studioType: schema.note.studioType, status: schema.note.status })
      .from(schema.note)
      .where(and(eq(schema.note.notebookId, example.id), eq(schema.note.kind, "studio")));
    expect(notes).toEqual([{ studioType: "briefing", status: "ready" }]);
    // Again: it's there, nothing is written (a model call would fail the test).
    const failing = {
      streamGenerate: (() => {
        throw new Error("no model call expected");
      }) as unknown as typeof deps.streamGenerate,
    };
    expect(await seedReport(example, "briefing", failing)).toBeNull();
  });
});

describe("the definitions", () => {
  test("three examples with unique slugs and fixed UUIDs", () => {
    expect(EXAMPLES).toHaveLength(3);
    expect(new Set(EXAMPLES.map((example) => example.slug)).size).toBe(3);
    expect(new Set(EXAMPLES.map((example) => example.id)).size).toBe(3);
    for (const example of EXAMPLES) {
      expect(example.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-/,
      );
    }
  });

  test("no source twice in an example (it would be found twice)", () => {
    for (const example of EXAMPLES) {
      const keys = example.sources.map((source) =>
        source.type === "url" ? source.url : `${source.type} ${source.title}`,
      );
      expect(new Set(keys).size).toBe(keys.length);
    }
  });

  test("every repository file exists and is in the Docker image (.dockerignore)", () => {
    const ignore = readFileSync(".dockerignore", "utf8").split("\n");
    const repo = EXAMPLES.flatMap((example) => example.sources).filter(
      (source) => source.type === "repo",
    );
    expect(repo.length).toBeGreaterThan(0);
    for (const source of repo) {
      expect(existsSync(source.path)).toBe(true);
      expect(ignore).toContain(`!${source.path}`);
    }
  });
});
