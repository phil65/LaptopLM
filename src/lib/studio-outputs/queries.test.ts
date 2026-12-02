import { afterAll, describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";
import { ZodError } from "zod";

import {
  addReadySource,
  jobsOf,
  outputRow,
  setup,
  storageRoots,
  stored,
} from "../../../test/studio-outputs";
import { createTestUser } from "../../../test/users";

import { getDb, schema } from "@/lib/db";
import { NotFoundError } from "@/lib/notebooks/access";
import { createNotebook, deleteNotebook } from "@/lib/notebooks/queries";

import { STUDIO_OUTPUT_TYPES, type CreateStudioOutputInput } from "./options";
import {
  createStudioOutput,
  deleteStudioOutput,
  failOutput,
  finishOutput,
  getStudioOutput,
  listStudioOutputs,
  renameStudioOutput,
  retryStudioOutput,
  setProgress,
  startOutput,
  STUDIO_MAX_ATTEMPTS,
  StudioOutputError,
  StudioOutputLimitError,
  StudioOutputNotFoundError,
} from "./queries";

const roots = storageRoots();
afterAll(roots.cleanUp);

const QUIZ: CreateStudioOutputInput = { type: "quiz", options: {} };

function inputFor(type: (typeof STUDIO_OUTPUT_TYPES)[number]): CreateStudioOutputInput {
  return type === "data_table"
    ? { type, options: { columns: "Name, year, price" } }
    : ({ type, options: {} } as CreateStudioOutputInput);
}

// A ready output with files really stored.
async function readyWithFiles(
  storage: ReturnType<typeof roots.fresh>["storage"],
  count = 2,
) {
  const { user, notebook } = await setup();
  const output = await createStudioOutput(user.id, notebook.id, QUIZ);
  const files: schema.StudioOutputFile[] = [];
  for (let n = 0; n < count; n++) {
    // oxlint-disable-next-line no-await-in-loop -- one file after another
    const { key, size } = await storage.put(new Uint8Array([n]), {
      contentType: "image/png",
    });
    files.push({ role: "png", key, contentType: "image/png", size, index: n });
  }
  expect(await finishOutput(output.id, { content: { ok: true }, files })).toBe(true);
  return { user, notebook, output, files };
}

describe("createStudioOutput", () => {
  test.each([...STUDIO_OUTPUT_TYPES])(
    "%s: queued with its defaults and its job",
    async (type) => {
      const { user, notebook, source } = await setup();
      const output = await createStudioOutput(user.id, notebook.id, inputFor(type));
      expect(output).toMatchObject({
        notebookId: notebook.id,
        type,
        status: "queued",
        progress: null,
        content: null,
        files: [],
        sourceIds: [source.id],
        error: null,
      });
      expect(output.title.length).toBeGreaterThan(0);
      const jobs = await jobsOf(output.id);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({
        type: `studio-${type.replaceAll("_", "-")}`,
        payload: { outputId: output.id },
        status: "queued",
        dedupeKey: `studio-output:${output.id}`,
        maxAttempts: STUDIO_MAX_ATTEMPTS,
      });
    },
  );

  test("defaults are filled in, and given options kept", async () => {
    const { user, notebook } = await setup();
    const audio = await createStudioOutput(user.id, notebook.id, {
      type: "audio",
      options: { format: "debate", language: "de", customize: "  For students\n " },
    });
    expect(audio.options).toEqual({
      format: "debate",
      length: "default",
      language: "de",
      customize: "For students",
    });
    const plain = await createStudioOutput(user.id, notebook.id, {
      type: "audio",
      options: {},
    });
    expect(plain.options).toEqual({
      format: "deep-dive",
      length: "default",
      language: "en",
    });
    const quiz = await createStudioOutput(user.id, notebook.id, QUIZ);
    expect(quiz.options).toEqual({
      amount: "standard",
      difficulty: "medium",
      language: "en",
      customize: "",
    });
  });

  test.each(["mind_map", "audio"] as const)(
    "%s: control characters in an instruction become spaces, line breaks stay",
    async (type) => {
      const { user, notebook } = await setup();
      const output = await createStudioOutput(user.id, notebook.id, {
        type,
        options: { customize: "a\u0000b\nc\u0007d" },
      });
      expect(output.options.customize).toBe("a b\nc d");
      expect((await outputRow(output.id))!.options.customize).toBe("a b\nc d");
    },
  );

  test.each<[string, unknown]>([
    ["an unknown type", { type: "podcast", options: {} }],
    ["an option of another type", { type: "quiz", options: { format: "debate" } }],
    ["a value not offered", { type: "quiz", options: { difficulty: "insane" } }],
    ["a wrong type of value", { type: "infographic", options: { detail: 3 } }],
    [
      "an instruction too long",
      { type: "video", options: { customize: "x".repeat(501) } },
    ],
    ["a data table without columns", { type: "data_table", options: {} }],
    [
      "a data table with blank columns",
      { type: "data_table", options: { columns: "  " } },
    ],
    ["an extra field", { type: "quiz", options: {}, title: "Mine" }],
  ])("refuses %s", async (_name, input) => {
    const { user, notebook } = await setup();
    await expect(
      createStudioOutput(user.id, notebook.id, input as CreateStudioOutputInput),
    ).rejects.toBeInstanceOf(ZodError);
    expect(await listStudioOutputs(user.id, notebook.id)).toEqual([]);
  });

  test("records only the ticked ready sources", async () => {
    const { user, notebook, source } = await setup();
    await addReadySource(notebook.id, { selected: false });
    await addReadySource(notebook.id, { status: "processing" });
    await addReadySource(notebook.id, { status: "failed" });
    const second = await addReadySource(notebook.id, { title: "Second" });
    const output = await createStudioOutput(user.id, notebook.id, QUIZ);
    expect(output.sourceIds).toEqual([source.id, second.id]);
  });

  test("without a ticked ready source: refused, nothing queued", async () => {
    const user = await createTestUser();
    const notebook = await createNotebook(user.id);
    await addReadySource(notebook.id, { selected: false });
    await addReadySource(notebook.id, { status: "queued" });
    await expect(createStudioOutput(user.id, notebook.id, QUIZ)).rejects.toBeInstanceOf(
      StudioOutputError,
    );
    expect(await listStudioOutputs(user.id, notebook.id)).toEqual([]);
  });

  test("another user's notebook, a missing one, a malformed ID: not found", async () => {
    const { notebook } = await setup();
    const other = await createTestUser();
    for (const id of [notebook.id, crypto.randomUUID(), "nope"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after another
      await expect(createStudioOutput(other.id, id, QUIZ)).rejects.toBeInstanceOf(
        NotFoundError,
      );
    }
    expect(
      await getDb()
        .select()
        .from(schema.studioOutput)
        .where(eq(schema.studioOutput.notebookId, notebook.id)),
    ).toEqual([]);
  });
});

describe("the cap on outputs in progress", () => {
  test("counts queued and running ones across the user's notebooks, not settled ones", async () => {
    const { user, notebook } = await setup();
    const second = await createNotebook(user.id);
    await addReadySource(second.id);
    const limits = { maxActive: 2 };
    const first = await createStudioOutput(user.id, notebook.id, QUIZ, limits);
    await startOutput(first.id);
    await createStudioOutput(user.id, second.id, QUIZ, limits);
    await expect(
      createStudioOutput(user.id, notebook.id, QUIZ, limits),
    ).rejects.toBeInstanceOf(StudioOutputLimitError);
    // A settled one frees its place.
    await finishOutput(first.id, { content: {} });
    await createStudioOutput(user.id, second.id, QUIZ, limits);
    await expect(
      createStudioOutput(user.id, second.id, QUIZ, limits),
    ).rejects.toBeInstanceOf(StudioOutputLimitError);
    // Another user's are their own.
    const other = await setup();
    await createStudioOutput(other.user.id, other.notebook.id, QUIZ, limits);
  });

  test("holds for creates at the same time, in different notebooks", async () => {
    const user = await createTestUser();
    const notebooks = await Promise.all(
      Array.from({ length: 6 }, () => createNotebook(user.id)),
    );
    await Promise.all(notebooks.map((notebook) => addReadySource(notebook.id)));
    const results = await Promise.allSettled(
      notebooks.map((notebook) =>
        createStudioOutput(user.id, notebook.id, QUIZ, { maxActive: 3 }),
      ),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(3);
    for (const result of results) {
      if (result.status === "rejected") {
        expect(result.reason).toBeInstanceOf(StudioOutputLimitError);
      }
    }
  });
});

describe("reading", () => {
  test("the list is the notebook's, newest first, without content or storage keys", async () => {
    const { storage } = roots.fresh();
    const { user, notebook, output, files } = await readyWithFiles(storage);
    const later = await createStudioOutput(user.id, notebook.id, {
      type: "flashcards",
      options: {},
    });
    const list = await listStudioOutputs(user.id, notebook.id);
    expect(list.map((entry) => entry.id)).toEqual([later.id, output.id]);
    expect(list[1]).not.toHaveProperty("content");
    expect(list[1]!.files).toEqual(
      files.map((file, position) => {
        const { key: _, ...view } = file;
        return Object.assign(view, {
          url: `/api/studio-outputs/${output.id}/files/${position}`,
        });
      }),
    );
    expect(JSON.stringify(list)).not.toContain(files[0]!.key);
  });

  test("one output with its content, to its owner only", async () => {
    const { storage } = roots.fresh();
    const { user, notebook, output, files } = await readyWithFiles(storage);
    const got = await getStudioOutput(user.id, output.id);
    expect(got).toMatchObject({ id: output.id, status: "ready", content: { ok: true } });
    expect(JSON.stringify(got)).not.toContain(files[0]!.key);
    const other = await createTestUser();
    for (const id of [output.id, crypto.randomUUID(), "nope"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after another
      await expect(getStudioOutput(other.id, id)).rejects.toBeInstanceOf(
        StudioOutputNotFoundError,
      );
    }
    await expect(listStudioOutputs(other.id, notebook.id)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});

describe("deleting", () => {
  test("removes the row and, after it, the files", async () => {
    const { root, storage } = roots.fresh();
    const { user, output } = await readyWithFiles(storage);
    expect(stored(root)).toHaveLength(2);
    await deleteStudioOutput(user.id, output.id, { storage });
    expect(await outputRow(output.id)).toBeUndefined();
    expect(stored(root)).toEqual([]);
  });

  test("another user's output: not found, and it stays", async () => {
    const { root, storage } = roots.fresh();
    const { output } = await readyWithFiles(storage);
    const other = await createTestUser();
    await expect(
      deleteStudioOutput(other.id, output.id, { storage }),
    ).rejects.toBeInstanceOf(StudioOutputNotFoundError);
    expect(await outputRow(output.id)).toBeDefined();
    expect(stored(root)).toHaveLength(2);
  });

  test("a running output can be deleted; its job then can't finish it", async () => {
    const { user, notebook } = await setup();
    const output = await createStudioOutput(user.id, notebook.id, QUIZ);
    await startOutput(output.id);
    await deleteStudioOutput(user.id, output.id, { storage: roots.fresh().storage });
    expect(await setProgress(output.id, { step: "Writing" })).toBe(false);
    expect(await finishOutput(output.id, { content: {} })).toBe(false);
    expect(await failOutput(output.id, "x")).toBe(false);
    expect(await startOutput(output.id)).toBeNull();
  });

  test("deleting the notebook removes its outputs' files too", async () => {
    const { root, storage } = roots.fresh();
    const { user, notebook, output } = await readyWithFiles(storage, 3);
    expect(stored(root)).toHaveLength(3);
    await deleteNotebook(user.id, notebook.id, { storage });
    expect(await outputRow(output.id)).toBeUndefined();
    expect(stored(root)).toEqual([]);
  });
});

async function created() {
  const { user, notebook } = await setup();
  return createStudioOutput(user.id, notebook.id, QUIZ);
}

describe("transitions", () => {
  test("queued → running → ready, with progress while running", async () => {
    const output = await created();
    expect(await setProgress(output.id, { step: "Early" })).toBe(false);
    const running = await startOutput(output.id);
    expect(running).toMatchObject({ status: "running", progress: null });
    expect(await setProgress(output.id, { step: "Recording", done: 2, total: 4 })).toBe(
      true,
    );
    expect((await outputRow(output.id))!.progress).toEqual({
      step: "Recording",
      done: 2,
      total: 4,
    });
    expect(
      await finishOutput(output.id, {
        content: { questions: [] },
        title: "  The‮ title\n\tof it ",
        sourceIds: [],
      }),
    ).toBe(true);
    expect(await outputRow(output.id)).toMatchObject({
      status: "ready",
      progress: null,
      content: { questions: [] },
      title: "The title of it",
      sourceIds: [],
    });
  });

  test("a retry starts over: running again, progress and error cleared", async () => {
    const output = await created();
    await startOutput(output.id);
    await setProgress(output.id, { step: "Halfway" });
    expect(await startOutput(output.id)).toMatchObject({
      status: "running",
      progress: null,
    });
  });

  test("a settled output stays as it is", async () => {
    const ready = await created();
    await finishOutput(ready.id, { content: { a: 1 } });
    expect(await startOutput(ready.id)).toBeNull();
    expect(await setProgress(ready.id, { step: "x" })).toBe(false);
    expect(await failOutput(ready.id, "late")).toBe(false);
    expect(await finishOutput(ready.id, { content: { a: 2 } })).toBe(false);
    expect(await outputRow(ready.id)).toMatchObject({
      status: "ready",
      content: { a: 1 },
    });

    const failed = await created();
    expect(await failOutput(failed.id, "It broke.")).toBe(true);
    expect(await finishOutput(failed.id, { content: {} })).toBe(false);
    expect(await startOutput(failed.id)).toBeNull();
    expect(await outputRow(failed.id)).toMatchObject({
      status: "failed",
      error: "It broke.",
      content: null,
    });
  });

  test("a queued output can fail or finish without having run", async () => {
    const a = await created();
    expect(await failOutput(a.id, "Never ran.")).toBe(true);
    const b = await created();
    expect(await finishOutput(b.id, { content: {} })).toBe(true);
  });

  test("a missing output: nothing happens", async () => {
    const id = crypto.randomUUID();
    expect(await startOutput(id)).toBeNull();
    expect(await setProgress(id, { step: "x" })).toBe(false);
    expect(await finishOutput(id, { content: {} })).toBe(false);
    expect(await failOutput(id, "x")).toBe(false);
  });

  test("a blank title from the model keeps the default", async () => {
    const output = await created();
    await finishOutput(output.id, { content: {}, title: " \n " });
    expect((await outputRow(output.id))!.title).toBe(output.title);
  });
});

describe("renaming", () => {
  test("a settled output gets the user's title, on one line", async () => {
    const { user, notebook } = await setup();
    const output = await createStudioOutput(user.id, notebook.id, QUIZ);
    await finishOutput(output.id, { content: {} });
    const renamed = await renameStudioOutput(user.id, output.id, "  Plate\nquiz  ");
    expect(renamed).toMatchObject({ id: output.id, title: "Plate quiz" });
    expect("content" in renamed).toBe(false);
    expect((await outputRow(output.id))?.title).toBe("Plate quiz");
    // Failed ones too.
    const failed = await createStudioOutput(user.id, notebook.id, QUIZ);
    await failOutput(failed.id, "No");
    expect((await renameStudioOutput(user.id, failed.id, "Second")).title).toBe("Second");
  });

  test("not while queued or running (its job names it), nor blank", async () => {
    const { user, notebook } = await setup();
    const output = await createStudioOutput(user.id, notebook.id, QUIZ);
    await expect(renameStudioOutput(user.id, output.id, "Mine")).rejects.toBeInstanceOf(
      StudioOutputError,
    );
    await startOutput(output.id);
    await expect(renameStudioOutput(user.id, output.id, "Mine")).rejects.toBeInstanceOf(
      StudioOutputError,
    );
    await finishOutput(output.id, { content: {} });
    await expect(renameStudioOutput(user.id, output.id, " \t ")).rejects.toBeInstanceOf(
      StudioOutputError,
    );
    expect((await outputRow(output.id))?.title).toBe("Quiz");
  });

  test("another user's output: not found, and it keeps its title", async () => {
    const { user, notebook } = await setup();
    const output = await createStudioOutput(user.id, notebook.id, QUIZ);
    await finishOutput(output.id, { content: {} });
    const other = await createTestUser();
    await expect(
      renameStudioOutput(other.id, output.id, "Theirs"),
    ).rejects.toBeInstanceOf(StudioOutputNotFoundError);
    expect((await outputRow(output.id))?.title).toBe("Quiz");
  });
});

// As the worker leaves it: the job failed for good, then its onFailed failed the output.
async function failedOutput() {
  const { user, notebook } = await setup();
  const output = await createStudioOutput(user.id, notebook.id, QUIZ);
  await getDb()
    .update(schema.job)
    .set({ status: "failed" })
    .where(eq(schema.job.dedupeKey, `studio-output:${output.id}`));
  await failOutput(output.id, "The model was busy");
  return { user, notebook, output };
}

describe("retrying", () => {
  test("a failed output is queued again with a new job", async () => {
    const { user, output } = await failedOutput();
    const retried = await retryStudioOutput(user.id, output.id);
    expect(retried).toMatchObject({ status: "queued", error: null, progress: null });
    const jobs = await jobsOf(output.id);
    expect(jobs.map((row) => row.status).toSorted()).toEqual(["failed", "queued"]);
    expect(jobs.find((row) => row.status === "queued")).toMatchObject({
      type: "studio-quiz",
      dedupeKey: `studio-output:${output.id}`,
      maxAttempts: STUDIO_MAX_ATTEMPTS,
    });
  });

  test("only a failed one: queued, running and ready ones stay", async () => {
    const { user, notebook } = await setup();
    const output = await createStudioOutput(user.id, notebook.id, QUIZ);
    await expect(retryStudioOutput(user.id, output.id)).rejects.toBeInstanceOf(
      StudioOutputError,
    );
    await finishOutput(output.id, { content: { ok: true } });
    await expect(retryStudioOutput(user.id, output.id)).rejects.toBeInstanceOf(
      StudioOutputError,
    );
    expect(await outputRow(output.id)).toMatchObject({ status: "ready" });
    expect(await jobsOf(output.id)).toHaveLength(1);
  });

  test("within the cap on outputs in progress", async () => {
    const { user, notebook, output } = await failedOutput();
    await createStudioOutput(user.id, notebook.id, QUIZ);
    await expect(
      retryStudioOutput(user.id, output.id, { maxActive: 1 }),
    ).rejects.toBeInstanceOf(StudioOutputLimitError);
    expect(await outputRow(output.id)).toMatchObject({ status: "failed" });
  });

  test("one that isn't failed: refused as such, also at the cap (review 3.5)", async () => {
    const { user, notebook } = await setup();
    const output = await createStudioOutput(user.id, notebook.id, QUIZ);
    await expect(retryStudioOutput(user.id, output.id, { maxActive: 1 })).rejects.toThrow(
      "Only a failed output can be tried again.",
    );
  });

  test("another user's output: not found, and it stays failed", async () => {
    const { output } = await failedOutput();
    const other = await createTestUser();
    await expect(retryStudioOutput(other.id, output.id)).rejects.toBeInstanceOf(
      StudioOutputNotFoundError,
    );
    expect(await outputRow(output.id)).toMatchObject({ status: "failed" });
    expect(await jobsOf(output.id)).toHaveLength(1);
  });
});
