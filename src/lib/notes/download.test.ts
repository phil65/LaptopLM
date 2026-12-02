import { describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { getDb, schema } from "@/lib/db";
import { ensureExampleOwner } from "@/lib/examples/seed";
import { EXAMPLE_OWNER_ID } from "@/lib/notebooks/access";
import { createNotebook } from "@/lib/notebooks/queries";

import { createTestUser } from "../../../test/users";

import { noteDownload, notesDownload } from "./download";
import { createNote } from "./queries";

// The Markdown downloads against real Postgres: who may read them, what they hold.

const LIMITS = { requestsPerMinute: 1000 };

describe("note downloads", () => {
  test("one note, and all of them, as Markdown attachments", async () => {
    const user = await createTestUser();
    const notebook = await createNotebook(user.id, { title: "Rocks" });
    const first = await createNote(
      user.id,
      notebook.id,
      { title: "Field notes", markdown: "- Basalt" },
      LIMITS,
    );
    await createNote(
      user.id,
      notebook.id,
      { title: "Later", markdown: "Pillows." },
      LIMITS,
    );
    // A studio note still being written isn't in "all".
    await getDb().insert(schema.note).values({
      notebookId: notebook.id,
      kind: "studio",
      studioType: "faq",
      title: "Writing",
      status: "streaming",
    });

    const [writing] = await getDb()
      .select({ id: schema.note.id })
      .from(schema.note)
      .where(eq(schema.note.title, "Writing"));
    // Not written yet: nothing to download (as "all" leaves it out).
    expect((await noteDownload(user.id, writing!.id)).status).toBe(409);

    const one = await noteDownload(user.id, first.id);
    expect(one.status).toBe(200);
    expect(one.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(one.headers.get("content-disposition")).toStartWith(
      'attachment; filename="Field notes.md"',
    );
    expect(one.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await one.text()).toBe("# Field notes\n\n- Basalt\n");

    const all = await notesDownload(user.id, notebook.id);
    expect(all.headers.get("content-disposition")).toStartWith(
      // The ASCII fallback; the UTF-8 name keeps the dot.
      'attachment; filename="Rocks _ Notes.md"',
    );
    expect(await all.text()).toBe(
      "# Rocks\n\n---\n\n## Field notes\n\n- Basalt\n\n---\n\n## Later\n\nPillows.\n",
    );
  });

  test("someone else's: 404; an example's: readable", async () => {
    const owner = await createTestUser();
    const other = await createTestUser();
    const notebook = await createNotebook(owner.id);
    const note = await createNote(owner.id, notebook.id, { markdown: "Mine" }, LIMITS);
    expect((await noteDownload(other.id, note.id)).status).toBe(404);
    expect((await notesDownload(other.id, notebook.id)).status).toBe(404);
    expect((await noteDownload(other.id, "not-a-uuid")).status).toBe(404);
    expect((await notesDownload(other.id, "not-a-uuid")).status).toBe(404);

    await ensureExampleOwner();
    const [example] = await getDb()
      .insert(schema.notebook)
      .values({ ownerId: EXAMPLE_OWNER_ID, title: "Example" })
      .returning();
    const [shown] = await getDb()
      .insert(schema.note)
      .values({ notebookId: example!.id, kind: "manual", title: "Shown", markdown: "Hi" })
      .returning();
    expect(await (await noteDownload(other.id, shown!.id)).text()).toBe(
      "# Shown\n\nHi\n",
    );
    expect((await notesDownload(other.id, example!.id)).status).toBe(200);
  });
});
