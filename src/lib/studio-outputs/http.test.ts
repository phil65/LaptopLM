import { describe, expect, test } from "bun:test";

import { setup } from "../../../test/studio-outputs";
import { createTestUser } from "../../../test/users";

import { finishOutput, failOutput, createStudioOutput } from "./queries";
import {
  createOutputResponse,
  deleteOutputResponse,
  listOutputsResponse,
  outputResponse,
  renameOutputResponse,
  retryOutputResponse,
} from "./http";

function post(body: unknown, init: RequestInit = {}): Request {
  return new Request("http://localhost/api", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
    ...init,
  });
}

describe("POST /api/notebooks/[id]/studio/outputs", () => {
  test("201 with the queued output, its defaults filled in", async () => {
    const { user, notebook } = await setup();
    const response = await createOutputResponse(
      user.id,
      notebook.id,
      post({ type: "quiz", options: { difficulty: "hard" } }),
    );
    expect(response.status).toBe(201);
    const output = await response.json();
    expect(output).toMatchObject({
      type: "quiz",
      status: "queued",
      title: "Quiz",
      options: { amount: "standard", difficulty: "hard", language: "en", customize: "" },
    });
  });

  test("invalid options: 400 with the option's message by its name", async () => {
    const { user, notebook } = await setup();
    const response = await createOutputResponse(
      user.id,
      notebook.id,
      post({ type: "data_table", options: { columns: "   " } }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "bad-request",
      message: "Describe the table's columns",
      fields: { columns: "Describe the table's columns" },
    });
    const long = await createOutputResponse(
      user.id,
      notebook.id,
      post({ type: "quiz", options: { customize: "x".repeat(501) } }),
    );
    expect(long.status).toBe(400);
    expect((await long.json()).fields).toEqual({
      customize: "The instruction can have at most 500 characters",
    });
  });

  test.each([
    ["an unknown type", { type: "podcast", options: {} }],
    ["an unknown option", { type: "quiz", options: { colour: "red" } }],
    ["no object", ["quiz"]],
  ])("%s: 400", async (_name, body) => {
    const { user, notebook } = await setup();
    const response = await createOutputResponse(user.id, notebook.id, post(body));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("bad-request");
  });

  test("a lone surrogate in an instruction is made well-formed, not a 500 (review 3.5)", async () => {
    const { user, notebook } = await setup();
    const response = await createOutputResponse(
      user.id,
      notebook.id,
      post('{"type":"quiz","options":{"customize":"Dates \\ud800 first"}}'),
    );
    expect(response.status).toBe(201);
    expect((await response.json()).options.customize).toBe("Dates \uFFFD first");
  });

  test("malformed JSON: 400; a body over the cap: 413, unread", async () => {
    const { user, notebook } = await setup();
    const bad = await createOutputResponse(user.id, notebook.id, post("{"));
    expect(bad.status).toBe(400);
    const big = await createOutputResponse(
      user.id,
      notebook.id,
      post({ type: "quiz", options: { customize: "x".repeat(20_000) } }),
    );
    expect(big.status).toBe(413);
  });

  test("another user's notebook: 404", async () => {
    const { notebook } = await setup();
    const other = await createTestUser();
    const response = await createOutputResponse(
      other.id,
      notebook.id,
      post({ type: "quiz", options: {} }),
    );
    expect(response.status).toBe(404);
  });

  test("over the cap: 429 with the message for the user", async () => {
    const { user, notebook } = await setup();
    const limits = { maxActive: 1 };
    const quiz = { type: "quiz", options: {} };
    expect(
      (await createOutputResponse(user.id, notebook.id, post(quiz), limits)).status,
    ).toBe(201);
    const response = await createOutputResponse(user.id, notebook.id, post(quiz), limits);
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({
      error: "limit",
      message:
        "At most 1 studio outputs can be in progress at once. Wait for some to finish.",
    });
  });

  test("no ticked ready source: 409 with the message", async () => {
    const user = await createTestUser();
    const { createNotebook } = await import("@/lib/notebooks/queries");
    const notebook = await createNotebook(user.id);
    const response = await createOutputResponse(
      user.id,
      notebook.id,
      post({ type: "quiz", options: {} }),
    );
    expect(response.status).toBe(409);
    expect((await response.json()).message).toBe("Tick at least one ready source first.");
  });
});

describe("the list and one output", () => {
  test("the list is the owner's, without content; one output has it", async () => {
    const { user, notebook } = await setup();
    const output = await createStudioOutput(user.id, notebook.id, {
      type: "quiz",
      options: {},
    });
    await finishOutput(output.id, { content: { questions: [] } });
    const list = await listOutputsResponse(user.id, notebook.id);
    expect(list.headers.get("cache-control")).toBe("private, no-store");
    const entries = await list.json();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ id: output.id, status: "ready" });
    expect("content" in entries[0]).toBe(false);
    const one = await outputResponse(user.id, output.id);
    expect((await one.json()).content).toEqual({ questions: [] });

    const other = await createTestUser();
    expect((await listOutputsResponse(other.id, notebook.id)).status).toBe(404);
    expect((await outputResponse(other.id, output.id)).status).toBe(404);
    expect((await outputResponse(user.id, "not-a-uuid")).status).toBe(404);
  });
});

describe("rename, retry, delete", () => {
  test("rename: the new title; 409 while it's made; 404 for someone else", async () => {
    const { user, notebook } = await setup();
    const output = await createStudioOutput(user.id, notebook.id, {
      type: "quiz",
      options: {},
    });
    const busy = await renameOutputResponse(user.id, output.id, post({ title: "Mine" }));
    expect(busy.status).toBe(409);
    await finishOutput(output.id, { content: {} });
    const renamed = await renameOutputResponse(
      user.id,
      output.id,
      post({ title: "Mine" }),
    );
    expect(renamed.status).toBe(200);
    expect((await renamed.json()).title).toBe("Mine");
    expect(
      (await renameOutputResponse(user.id, output.id, post({ name: "Mine" }))).status,
    ).toBe(400);
    const other = await createTestUser();
    expect(
      (await renameOutputResponse(other.id, output.id, post({ title: "Theirs" }))).status,
    ).toBe(404);
  });

  test("retry: a failed one is queued again; 409 for one that isn't failed", async () => {
    const { user, notebook } = await setup();
    const output = await createStudioOutput(user.id, notebook.id, {
      type: "quiz",
      options: {},
    });
    expect((await retryOutputResponse(user.id, output.id)).status).toBe(409);
    await failOutput(output.id, "No");
    const retried = await retryOutputResponse(user.id, output.id);
    expect(retried.status).toBe(200);
    expect((await retried.json()).status).toBe("queued");
  });

  test("delete: 204, then 404", async () => {
    const { user, notebook } = await setup();
    const output = await createStudioOutput(user.id, notebook.id, {
      type: "quiz",
      options: {},
    });
    const other = await createTestUser();
    expect((await deleteOutputResponse(other.id, output.id)).status).toBe(404);
    expect((await deleteOutputResponse(user.id, output.id)).status).toBe(204);
    expect((await deleteOutputResponse(user.id, output.id)).status).toBe(404);
  });
});
