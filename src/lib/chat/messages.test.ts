import { describe, expect, test } from "bun:test";

import { asc, eq } from "drizzle-orm";

import { getDb, schema } from "@/lib/db";
import { createNotebook } from "@/lib/notebooks/queries";

import { createTestUser } from "../../../test/users";

import {
  ChatRequestError,
  HISTORY_MESSAGES,
  historyMessages,
  prepareTurn,
  storeAnswer,
  withoutCitationMarkers,
} from "./messages";

async function notebook(): Promise<string> {
  const user = await createTestUser();
  return (await createNotebook(user.id)).id;
}

async function messages(notebookId: string) {
  return getDb()
    .select()
    .from(schema.chatMessage)
    .where(eq(schema.chatMessage.notebookId, notebookId))
    .orderBy(asc(schema.chatMessage.seq));
}

async function answer(notebookId: string, generation: number, text: string) {
  return storeAnswer(notebookId, generation, {
    clientId: crypto.randomUUID(),
    text,
    parts: [{ type: "text", text }],
    citations: [],
    status: "complete",
  });
}

const ask = (id: string, text: string) =>
  ({ trigger: "submit-message", message: { id, text } }) as const;

describe("citation markers out of old answers", () => {
  test("single, grouped and adjacent markers go, the text stays", () => {
    expect(withoutCitationMarkers("Revenue rose [1]. Costs fell [2, 3][4].")).toBe(
      "Revenue rose. Costs fell.",
    );
    expect(withoutCitationMarkers("A list [x] and [a](b) stay")).toBe(
      "A list [x] and [a](b) stay",
    );
  });
});

const stored = (role: "user" | "assistant", text: string) =>
  ({ role, text }) as schema.ChatMessage;

describe("history for the model", () => {
  test("plain text, markers removed, empty answers and a leading answer left out", () => {
    expect(
      historyMessages([
        stored("assistant", "An answer whose question fell out of the window [1]."),
        stored("user", "First?"),
        stored("assistant", "It is [1]."),
        stored("user", "Second?"),
        stored("assistant", "  "),
        stored("user", "Third?"),
      ]),
    ).toEqual([
      { role: "user", content: "First?" },
      { role: "assistant", content: "It is." },
      { role: "user", content: "Second?" },
      { role: "user", content: "Third?" },
    ]);
  });
});

describe("a turn", () => {
  test("a new question is stored and ends the history", async () => {
    const id = await notebook();
    const turn = await prepareTurn(id, ask("q1", "What rose?"));
    expect(turn.question).toMatchObject({
      clientId: "q1",
      role: "user",
      text: "What rose?",
    });
    expect(turn.generation).toBe(0);
    expect(turn.history).toEqual([{ role: "user", content: "What rose?" }]);
  });

  test("the same message ID again: the question is found, not stored twice", async () => {
    const id = await notebook();
    const first = await prepareTurn(id, ask("q1", "What rose?"));
    const again = await prepareTurn(id, ask("q1", "What rose? (edited by the client)"));
    expect(again.question.id).toBe(first.question.id);
    expect(again.question.text).toBe("What rose?");
    expect(await messages(id)).toHaveLength(1);
  });

  test("the same ID in another notebook is another message", async () => {
    const [a, b] = [await notebook(), await notebook()];
    await prepareTurn(a, ask("q1", "In A"));
    const turn = await prepareTurn(b, ask("q1", "In B"));
    expect(turn.question.text).toBe("In B");
  });

  test("regenerate: the last question stays, its answer goes", async () => {
    const id = await notebook();
    const turn = await prepareTurn(id, ask("q1", "What rose?"));
    await answer(id, turn.generation, "Revenue [1].");
    const again = await prepareTurn(id, { trigger: "regenerate-message" });
    expect(again.question.id).toBe(turn.question.id);
    expect((await messages(id)).map((row) => row.role)).toEqual(["user"]);
  });

  test("regenerate with the client's message: the same, also when it was never stored", async () => {
    const id = await notebook();
    const turn = await prepareTurn(id, {
      trigger: "regenerate-message",
      message: { id: "q1", text: "Lost on the way?" },
    });
    expect(turn.question.text).toBe("Lost on the way?");
    await answer(id, turn.generation, "An answer.");
    await prepareTurn(id, {
      trigger: "regenerate-message",
      message: { id: "q1", text: "Lost on the way?" },
    });
    expect((await messages(id)).map((row) => row.role)).toEqual(["user"]);
  });

  test("nothing to regenerate, an older question, an answer's ID: refused", async () => {
    const id = await notebook();
    await expect(prepareTurn(id, { trigger: "regenerate-message" })).rejects.toThrow(
      ChatRequestError,
    );
    const first = await prepareTurn(id, ask("q1", "First?"));
    const answerId = crypto.randomUUID();
    await storeAnswer(id, first.generation, {
      clientId: answerId,
      text: "One.",
      parts: [],
      citations: [],
      status: "complete",
    });
    await prepareTurn(id, ask("q2", "Second?"));
    await expect(prepareTurn(id, ask("q1", "First?"))).rejects.toThrow(
      "Only the last question",
    );
    await expect(prepareTurn(id, ask(answerId, "Hijack"))).rejects.toThrow(
      "belongs to an answer",
    );
  });

  test(`the history: the last ${HISTORY_MESSAGES} messages, in order`, async () => {
    const id = await notebook();
    for (let index = 1; index <= 6; index++) {
      const turn = await prepareTurn(id, ask(`q${index}`, `Question ${index}?`));
      await answer(id, turn.generation, `Answer ${index} [1].`);
    }
    const turn = await prepareTurn(id, ask("q7", "Question 7?"));
    expect(turn.history).toHaveLength(HISTORY_MESSAGES - 1);
    // Ten messages from the end start with answer 2: an answer can't open the history.
    expect(turn.history[0]).toEqual({ role: "user", content: "Question 3?" });
    expect(turn.history.at(-2)).toEqual({ role: "assistant", content: "Answer 6." });
    expect(turn.history.at(-1)).toEqual({ role: "user", content: "Question 7?" });
  });

  test("an answer for an older generation (the chat was cleared) isn't stored", async () => {
    const id = await notebook();
    const turn = await prepareTurn(id, ask("q1", "What rose?"));
    await getDb()
      .update(schema.notebook)
      .set({ chatGeneration: turn.generation + 1 })
      .where(eq(schema.notebook.id, id));
    expect(await answer(id, turn.generation, "Too late.")).toBe(false);
    expect((await messages(id)).map((row) => row.role)).toEqual(["user"]);
  });
});
