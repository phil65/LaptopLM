import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createExample, snapshot, type ExampleFixture } from "../../../test/examples";
import { storageRoots, stored } from "../../../test/studio-outputs";
import { createTestUser } from "../../../test/users";

import { chatResponse } from "@/lib/chat/answer";
import { clearChat, loadChat } from "@/lib/chat/queries";
import {
  EXAMPLE_OWNER_ID,
  NotFoundError,
  requireNotebook,
  requireReadableNotebook,
} from "@/lib/notebooks/access";
import {
  deleteNotebook,
  listExampleNotebooks,
  listNotebooks,
  renameNotebook,
  setNotebookEmoji,
} from "@/lib/notebooks/queries";
import {
  createNote,
  deleteNote,
  getNote,
  saveAnswerAsNote,
  updateNote,
} from "@/lib/notes/queries";
import { fileResponse, uploadResponse } from "@/lib/sources/files";
import {
  addTextSource,
  addUrlSources,
  getSource,
  removeSource,
  renameSource,
  retrySource,
  setAllSourcesSelected,
  setSourceNote,
  setSourceSelected,
  sourcesPanel,
} from "@/lib/sources/queries";
import { reportResponse } from "@/lib/studio/reports";
import { outputFileResponse } from "@/lib/studio-outputs/files";
import {
  createOutputResponse,
  deleteOutputResponse,
  renameOutputResponse,
  retryOutputResponse,
} from "@/lib/studio-outputs/http";
import {
  createStudioOutput,
  deleteStudioOutput,
  getStudioOutput,
  listStudioOutputs,
  renameStudioOutput,
  retryStudioOutput,
} from "@/lib/studio-outputs/queries";

// An example notebook is everyone's to read and no one's to change but the seed's (the
// spec's Example notebook). Writes keep the owner check they always had; these tests go
// through every one of them as another user, and each must find no notebook, leaving the
// example exactly as it was.

const roots = storageRoots();
afterAll(roots.cleanUp);

let example: ExampleFixture;
let root: string;
let storage: ReturnType<typeof roots.fresh>["storage"];
let strangerId: string;

beforeAll(async () => {
  ({ root, storage } = roots.fresh());
  example = await createExample(storage);
  strangerId = (await createTestUser({ isAnonymous: true })).id;
});

function json(path: string, body: unknown, method = "POST"): Request {
  return new Request(`http://localhost:3000${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("reading an example as anyone", () => {
  test("the notebook, marked read-only, and only for those who aren't its owner", async () => {
    const found = await requireReadableNotebook(strangerId, example.notebook.id);
    expect(found.id).toBe(example.notebook.id);
    expect(found.readOnly).toBe(true);
    const own = await requireReadableNotebook(EXAMPLE_OWNER_ID, example.notebook.id);
    expect(own.readOnly).toBe(false);
  });

  test("the panel, a source, a note, the studio's list and an output", async () => {
    const panel = await sourcesPanel(strangerId, example.notebook.id);
    expect(panel.notebook.summary).toBe(example.notebook.summary);
    // Without the failed source: a visitor can do nothing about it.
    expect(panel.sources.map((source) => source.id)).toEqual([
      example.text.id,
      example.file.id,
    ]);
    const own = await sourcesPanel(EXAMPLE_OWNER_ID, example.notebook.id);
    expect(own.sources.map((source) => source.id)).toContain(example.failed.id);
    expect(panel.notes.map((note) => note.id)).toEqual([example.note.id]);
    expect((await getSource(strangerId, example.text.id)).markdown).toBe(
      example.text.markdown,
    );
    expect((await getNote(strangerId, example.note.id)).markdown).toBe(
      "Ask about Phoenix.",
    );
    const outputs = await listStudioOutputs(strangerId, example.notebook.id);
    expect(outputs.map((output) => output.id)).toEqual([example.output.id]);
    expect((await getStudioOutput(strangerId, example.output.id)).status).toBe("ready");
    expect(await loadChat(strangerId, example.notebook.id)).toEqual([]);
  });

  test("an uploaded source's file and a studio output's file", async () => {
    const file = await fileResponse(strangerId, example.file.id, { storage });
    expect(file.status).toBe(200);
    expect(await file.text()).toBe("%PDF-1.7 example");
    const audio = await outputFileResponse(
      strangerId,
      example.output.id,
      "0",
      new Request("http://localhost:3000/x"),
      { storage },
    );
    expect(audio.status).toBe(200);
  });

  test("the examples are listed for the home page, and in nobody's own notebooks", async () => {
    const listed = await listExampleNotebooks();
    expect(listed.map((notebook) => notebook.id)).toContain(example.notebook.id);
    expect(
      listed.find((notebook) => notebook.id === example.notebook.id)?.sourceCount,
    ).toBe(2);
    expect(await listNotebooks(strangerId)).toEqual([]);
  });

  test("the owner check for writes stays: requireNotebook refuses", async () => {
    await expect(requireNotebook(strangerId, example.notebook.id)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});

describe("every change to an example by anyone else finds no notebook", () => {
  // Each one as the function the action or route calls; all must refuse.
  const writes: [string, () => Promise<unknown>][] = [
    [
      "rename the notebook",
      () => renameNotebook(strangerId, example.notebook.id, "Mine"),
    ],
    ["change its emoji", () => setNotebookEmoji(strangerId, example.notebook.id, "🔥")],
    ["delete it", () => deleteNotebook(strangerId, example.notebook.id, { storage })],
    [
      "add URLs",
      () => addUrlSources(strangerId, example.notebook.id, ["https://example.com/new"]),
    ],
    [
      "add text",
      () => addTextSource(strangerId, example.notebook.id, { title: "T", text: "Hi" }),
    ],
    ["retry a failed source", () => retrySource(strangerId, example.failed.id)],
    ["remove a source", () => removeSource(strangerId, example.text.id, { storage })],
    [
      "remove the file source",
      () => removeSource(strangerId, example.file.id, { storage }),
    ],
    ["rename a source", () => renameSource(strangerId, example.text.id, "Renamed")],
    ["note on a source", () => setSourceNote(strangerId, example.text.id, "mine")],
    ["untick a source", () => setSourceSelected(strangerId, example.text.id, false)],
    ["tick all", () => setAllSourcesSelected(strangerId, example.notebook.id, true)],
    [
      "write a note",
      () => createNote(strangerId, example.notebook.id, { markdown: "Mine" }),
    ],
    ["edit a note", () => updateNote(strangerId, example.note.id, { markdown: "Mine" })],
    ["delete a note", () => deleteNote(strangerId, example.note.id)],
    [
      "save an answer",
      () => saveAnswerAsNote(strangerId, example.notebook.id, crypto.randomUUID()),
    ],
    ["clear the chat", () => clearChat(strangerId, example.notebook.id)],
    [
      "make a studio output",
      () => createStudioOutput(strangerId, example.notebook.id, { type: "mind_map" }),
    ],
    ["rename an output", () => renameStudioOutput(strangerId, example.output.id, "Mine")],
    ["retry an output", () => retryStudioOutput(strangerId, example.output.id)],
    [
      "delete an output",
      () => deleteStudioOutput(strangerId, example.output.id, { storage }),
    ],
  ];

  test.each(writes)("%s", async (_name, write) => {
    const before = await snapshot(example.notebook.id);
    await expect(write()).rejects.toBeInstanceOf(NotFoundError);
    expect(await snapshot(example.notebook.id)).toEqual(before);
  });

  // The routes' answers for the same: 404, as for another user's notebook.
  const routes: [string, () => Promise<Response>][] = [
    [
      "the chat",
      () =>
        chatResponse(
          strangerId,
          example.notebook.id,
          json("/api/notebooks/x/chat", {
            trigger: "submit-message",
            message: { id: crypto.randomUUID(), text: "What is a clean room?" },
          }),
        ),
    ],
    [
      "a report",
      () =>
        reportResponse(
          strangerId,
          example.notebook.id,
          json("/api/notebooks/x/studio/report", { type: "faq" }),
        ),
    ],
    [
      "an upload",
      () => {
        const form = new FormData();
        form.append("file", new File(["%PDF-1.7 mine"], "mine.pdf"));
        return uploadResponse(
          strangerId,
          example.notebook.id,
          new Request("http://localhost:3000/upload", { method: "POST", body: form }),
          { storage, maxBytes: 1024 * 1024, maxSources: 50 },
        );
      },
    ],
    [
      "a studio output",
      () =>
        createOutputResponse(
          strangerId,
          example.notebook.id,
          json("/api/notebooks/x/studio/outputs", { type: "quiz" }),
        ),
    ],
    [
      "renaming an output",
      () =>
        renameOutputResponse(
          strangerId,
          example.output.id,
          json("/api/studio-outputs/x", { title: "Mine" }, "PATCH"),
        ),
    ],
    ["retrying an output", () => retryOutputResponse(strangerId, example.output.id)],
    ["deleting an output", () => deleteOutputResponse(strangerId, example.output.id)],
  ];

  test.each(routes)("%s: 404", async (_name, call) => {
    const before = await snapshot(example.notebook.id);
    const response = await call();
    expect(response.status).toBe(404);
    expect(await snapshot(example.notebook.id)).toEqual(before);
  });

  test("the example's files are all still there", () => {
    expect(stored(root).toSorted()).toEqual(
      [example.fileKey, example.outputKey].toSorted(),
    );
  });
});
