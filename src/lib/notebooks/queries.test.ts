import { describe, expect, spyOn, test } from "bun:test";

import { eq } from "drizzle-orm";
import { ZodError } from "zod";

import { getDb, schema } from "@/lib/db";

import { createTestUser } from "../../../test/users";

import { NotFoundError, requireNotebook } from "./access";
import {
  createNotebook,
  deleteNotebook,
  listNotebooks,
  renameNotebook,
  setNotebookEmoji,
} from "./queries";

// Sets updatedAt directly: notebooks made in one test are milliseconds apart, too close to
// tell the order apart reliably.
async function touch(id: string, updatedAt: Date): Promise<void> {
  await getDb()
    .update(schema.notebook)
    .set({ updatedAt })
    .where(eq(schema.notebook.id, id));
}

describe("createNotebook", () => {
  test("uses the defaults", async () => {
    const owner = await createTestUser();
    const created = await createNotebook(owner.id);
    expect(created.ownerId).toBe(owner.id);
    expect(created.title).toBe("Untitled notebook");
    expect(created.emoji).toBe("📓");
    expect(created.createdAt).toBeInstanceOf(Date);
  });

  test("takes a title and an emoji, the title trimmed", async () => {
    const owner = await createTestUser();
    const created = await createNotebook(owner.id, { title: "  Biology  ", emoji: "🧬" });
    expect(created.title).toBe("Biology");
    expect(created.emoji).toBe("🧬");
  });
});

describe("listNotebooks", () => {
  test("returns only one's own notebooks, newest change first", async () => {
    const owner = await createTestUser();
    const other = await createTestUser();
    const a = await createNotebook(owner.id, { title: "A" });
    const b = await createNotebook(owner.id, { title: "B" });
    const c = await createNotebook(owner.id, { title: "C" });
    await createNotebook(other.id, { title: "Not mine" });
    await touch(a.id, new Date("2026-01-03"));
    await touch(b.id, new Date("2026-01-01"));
    await touch(c.id, new Date("2026-01-02"));

    const titles = (await listNotebooks(owner.id)).map((notebook) => notebook.title);
    expect(titles).toEqual(["A", "C", "B"]);
  });

  test("counts each notebook's sources that aren't failed, in one query", async () => {
    const owner = await createTestUser();
    const busy = await createNotebook(owner.id, { title: "Busy" });
    const empty = await createNotebook(owner.id, { title: "Empty" });
    const statuses = ["ready", "ready", "processing", "queued", "failed"] as const;
    await getDb()
      .insert(schema.source)
      .values([
        ...statuses.map((status) => ({
          notebookId: busy.id,
          kind: "text" as const,
          status,
        })),
        // A note is no source here, as in the sources panel.
        { notebookId: busy.id, kind: "note" as const, status: "ready" as const },
      ]);
    // Another user's sources never count.
    const other = await createTestUser();
    const theirs = await createNotebook(other.id);
    await getDb()
      .insert(schema.source)
      .values({ notebookId: theirs.id, kind: "text", status: "ready" });

    // Every statement drizzle sends goes through the client's unsafe().
    const client = getDb().$client;
    const sent = spyOn(client, "unsafe");
    let list;
    let statements;
    try {
      list = await listNotebooks(owner.id);
      statements = sent.mock.calls.length;
    } finally {
      sent.mockRestore();
    }
    expect(statements).toBe(1);
    expect(Object.fromEntries(list.map((row) => [row.id, row.sourceCount]))).toEqual({
      [busy.id]: 4,
      [empty.id]: 0,
    });
  });

  test("is empty for a new user", async () => {
    const owner = await createTestUser();
    expect(await listNotebooks(owner.id)).toEqual([]);
  });
});

describe("renameNotebook", () => {
  test("renames and moves updatedAt", async () => {
    const owner = await createTestUser();
    const created = await createNotebook(owner.id);
    await touch(created.id, new Date("2026-01-01"));

    const renamed = await renameNotebook(owner.id, created.id, " Physics ");
    expect(renamed.title).toBe("Physics");
    expect(renamed.updatedAt.getTime()).toBeGreaterThan(new Date("2026-01-01").getTime());
    expect((await requireNotebook(owner.id, created.id)).title).toBe("Physics");
  });

  test.each(["", "   ", "x".repeat(201)])("refuses the title %p", async (title) => {
    const owner = await createTestUser();
    const created = await createNotebook(owner.id);
    await expect(renameNotebook(owner.id, created.id, title)).rejects.toBeInstanceOf(
      ZodError,
    );
  });

  test.each(["a\u0000b", "line\nbreak", "tab\there", "a\u007fb", "a\u009bb"])(
    "refuses the control character in %p",
    async (title) => {
      const owner = await createTestUser();
      const created = await createNotebook(owner.id);
      await expect(renameNotebook(owner.id, created.id, title)).rejects.toBeInstanceOf(
        ZodError,
      );
    },
  );

  test("takes letters, punctuation and emoji", async () => {
    const owner = await createTestUser();
    const created = await createNotebook(owner.id);
    const title = "Zellbiologie – Kapitel 3 (Übung) 🧬";
    expect((await renameNotebook(owner.id, created.id, title)).title).toBe(title);
  });

  test("takes 200 characters", async () => {
    const owner = await createTestUser();
    const created = await createNotebook(owner.id);
    const renamed = await renameNotebook(owner.id, created.id, "x".repeat(200));
    expect(renamed.title).toHaveLength(200);
  });

  test("refuses a title that's too long on create too", async () => {
    const owner = await createTestUser();
    await expect(
      createNotebook(owner.id, { title: "x".repeat(201) }),
    ).rejects.toBeInstanceOf(ZodError);
  });
});

describe("setNotebookEmoji", () => {
  test.each(["🧪", "👩🏽‍🔬", "🇩🇪", "❤️", "🏳️‍🌈"])("takes %p", async (emoji) => {
    const owner = await createTestUser();
    const created = await createNotebook(owner.id);
    const updated = await setNotebookEmoji(owner.id, created.id, emoji);
    expect(updated.emoji).toBe(emoji);
  });

  test.each(["", "a", "🧪🧪", "🧪 ", "ab", "1", "😀" + "\u0301".repeat(40)])(
    "refuses %p",
    async (emoji) => {
      const owner = await createTestUser();
      const created = await createNotebook(owner.id);
      await expect(setNotebookEmoji(owner.id, created.id, emoji)).rejects.toBeInstanceOf(
        ZodError,
      );
    },
  );

  test("refuses a bad emoji on create too", async () => {
    const owner = await createTestUser();
    await expect(createNotebook(owner.id, { emoji: "📓📓" })).rejects.toBeInstanceOf(
      ZodError,
    );
  });
});

describe("deleteNotebook", () => {
  test("deletes the notebook", async () => {
    const owner = await createTestUser();
    const created = await createNotebook(owner.id);
    await deleteNotebook(owner.id, created.id);
    await expect(requireNotebook(owner.id, created.id)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});

async function othersNotebook() {
  const owner = await createTestUser();
  const intruder = await createTestUser();
  const created = await createNotebook(owner.id, { title: "Private", emoji: "🔒" });
  return { owner, intruder, created };
}

describe("another user's notebook", () => {
  test("can't be renamed", async () => {
    const { owner, intruder, created } = await othersNotebook();
    await expect(
      renameNotebook(intruder.id, created.id, "Mine now"),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect((await requireNotebook(owner.id, created.id)).title).toBe("Private");
  });

  test("can't get another emoji", async () => {
    const { owner, intruder, created } = await othersNotebook();
    await expect(setNotebookEmoji(intruder.id, created.id, "😈")).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect((await requireNotebook(owner.id, created.id)).emoji).toBe("🔒");
  });

  test("can't be deleted", async () => {
    const { owner, intruder, created } = await othersNotebook();
    await expect(deleteNotebook(intruder.id, created.id)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(await requireNotebook(owner.id, created.id)).toEqual(created);
  });

  test("isn't listed", async () => {
    const { intruder } = await othersNotebook();
    expect(await listNotebooks(intruder.id)).toEqual([]);
  });
});

describe("a malformed id", () => {
  test("is not found for rename, emoji and delete", async () => {
    const owner = await createTestUser();
    await expect(renameNotebook(owner.id, "nope", "Title")).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(setNotebookEmoji(owner.id, "nope", "🧪")).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(deleteNotebook(owner.id, "nope")).rejects.toBeInstanceOf(NotFoundError);
  });
});
