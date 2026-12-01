import { describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { betterAuth } from "better-auth";

import { authOptions } from "@/lib/auth/server";
import { getDb, schema } from "@/lib/db";

import { createTestUser } from "../../../test/users";

import { moveGuestData } from "./link";
import { createNotebook, listNotebooks } from "./queries";

async function ownerOf(notebookId: string): Promise<string | undefined> {
  const [row] = await getDb()
    .select({ ownerId: schema.notebook.ownerId })
    .from(schema.notebook)
    .where(eq(schema.notebook.id, notebookId));
  return row?.ownerId;
}

// Every request from its own address: Better Auth limits sign-ins and sign-ups per IP.
function randomIp(): string {
  const [a = 0, b = 0, c = 0] = crypto.getRandomValues(new Uint8Array(3));
  return `10.${a}.${b}.${c}`;
}

async function userExists(id: string): Promise<boolean> {
  const rows = await getDb()
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.id, id));
  return rows.length > 0;
}

function credentials() {
  return {
    email: `${crypto.randomUUID()}@test.invalid`,
    password: crypto.randomUUID(),
    name: "Ada",
  };
}

describe("moveGuestData", () => {
  test("moves the guest's notebooks and leaves others alone", async () => {
    const guest = await createTestUser({ isAnonymous: true });
    const account = await createTestUser();
    const bystander = await createTestUser();
    const first = await createNotebook(guest.id, { title: "First" });
    const second = await createNotebook(guest.id, { title: "Second" });
    const theirs = await createNotebook(bystander.id, { title: "Theirs" });
    const own = await createNotebook(account.id, { title: "Own" });

    await moveGuestData(guest.id, account.id);

    expect(await listNotebooks(guest.id)).toEqual([]);
    expect(await ownerOf(first.id)).toBe(account.id);
    expect(await ownerOf(second.id)).toBe(account.id);
    expect(await ownerOf(own.id)).toBe(account.id);
    expect(await ownerOf(theirs.id)).toBe(bystander.id);
  });

  test("sources, chunks, chat messages and notes follow their notebook, also once the guest is deleted", async () => {
    const guest = await createTestUser({ isAnonymous: true });
    const account = await createTestUser();
    const notebook = await createNotebook(guest.id);
    const [source] = await getDb()
      .insert(schema.source)
      .values({ notebookId: notebook.id, kind: "text" })
      .returning();
    await getDb()
      .insert(schema.chunk)
      .values({
        notebookId: notebook.id,
        sourceId: source!.id,
        position: 0,
        text: "Kept",
        embedding: Array.from({ length: schema.EMBEDDING_DIMENSIONS }, () => 0.01),
        startOffset: 0,
        endOffset: 4,
      });
    await getDb()
      .insert(schema.chatMessage)
      .values({ notebookId: notebook.id, clientId: "q", role: "user", text: "Kept?" });
    await getDb()
      .insert(schema.note)
      .values({ notebookId: notebook.id, kind: "manual", title: "Kept note" });

    await moveGuestData(guest.id, account.id);
    // What the anonymous plugin does next.
    await getDb().delete(schema.user).where(eq(schema.user.id, guest.id));

    const chunks = await getDb()
      .select({ text: schema.chunk.text })
      .from(schema.chunk)
      .innerJoin(schema.source, eq(schema.source.id, schema.chunk.sourceId))
      .where(eq(schema.source.notebookId, notebook.id));
    expect(chunks).toEqual([{ text: "Kept" }]);
    const messages = await getDb()
      .select({ text: schema.chatMessage.text })
      .from(schema.chatMessage)
      .where(eq(schema.chatMessage.notebookId, notebook.id));
    expect(messages).toEqual([{ text: "Kept?" }]);
    const notes = await getDb()
      .select({ title: schema.note.title })
      .from(schema.note)
      .where(eq(schema.note.notebookId, notebook.id));
    expect(notes).toEqual([{ title: "Kept note" }]);
    expect(await ownerOf(notebook.id)).toBe(account.id);
  });

  test("keeps updatedAt, so the home grid keeps its order", async () => {
    const guest = await createTestUser({ isAnonymous: true });
    const account = await createTestUser();
    const created = await createNotebook(guest.id);

    await moveGuestData(guest.id, account.id);

    const [moved] = await listNotebooks(account.id);
    expect(moved?.updatedAt).toEqual(created.updatedAt);
  });

  test("a failure later in the transaction leaves everything as it was", async () => {
    const guest = await createTestUser({ isAnonymous: true });
    const account = await createTestUser();
    const created = await createNotebook(guest.id);

    // A later step (moving sources, usage, jobs in later milestones) failing after the
    // notebooks moved.
    await expect(
      getDb().transaction(async (tx) => {
        await moveGuestData(guest.id, account.id, tx);
        throw new Error("a later step failed");
      }),
    ).rejects.toThrow("a later step failed");

    expect(await ownerOf(created.id)).toBe(guest.id);
    expect(await listNotebooks(account.id)).toEqual([]);
  });

  test("moving to a user that doesn't exist fails and moves nothing", async () => {
    const guest = await createTestUser({ isAnonymous: true });
    const first = await createNotebook(guest.id);
    const second = await createNotebook(guest.id);

    await expect(moveGuestData(guest.id, crypto.randomUUID())).rejects.toThrow();

    expect(await ownerOf(first.id)).toBe(guest.id);
    expect(await ownerOf(second.id)).toBe(guest.id);
  });
});

// The real link path: the anonymous plugin's after-hook runs on every sign-in and sign-up
// that sets a new session while the request carries a guest's session cookie, calls
// onLinkAccount, then deletes the guest. A GitHub round trip can't run in a test (it
// needs github.com), so this instance also enables email and password: the same hook, a
// provider we can drive through auth.handler. Its own instance, as in server.test.ts.
describe("linking a guest to an account", () => {
  const BASE_URL = "http://localhost:3000";
  const auth = betterAuth({
    ...authOptions(
      {
        BETTER_AUTH_SECRET: crypto.randomUUID() + crypto.randomUUID(),
        BETTER_AUTH_URL: BASE_URL,
        GITHUB_CLIENT_ID: "test-client-id",
        GITHUB_CLIENT_SECRET: "test-client-secret",
        GUEST_SIGNINS_PER_HOUR: 1000,
      },
      getDb(),
    ),
    emailAndPassword: { enabled: true },
  });

  async function post(path: string, body: object, cookie?: string) {
    const response = await auth.handler(
      new Request(`${BASE_URL}/api/auth${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: BASE_URL,
          "x-forwarded-for": randomIp(),
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      }),
    );
    expect(response.status).toBe(200);
    const { user } = (await response.json()) as { user: { id: string } };
    const setCookie = response.headers
      .getSetCookie()
      .map((header) => header.split(";")[0])
      .join("; ");
    return { userId: user.id, cookie: setCookie };
  }

  test("a guest who signs up keeps their notebooks", async () => {
    const guest = await post("/sign-in/anonymous", {});
    const created = await createNotebook(guest.userId, { title: "Guest research" });

    const account = await post("/sign-up/email", credentials(), guest.cookie);

    expect(account.userId).not.toBe(guest.userId);
    // The plugin deleted the guest (the cascade would have taken the notebook along).
    expect(await userExists(guest.userId)).toBe(false);
    expect(await ownerOf(created.id)).toBe(account.userId);
  });

  test("a guest who signs in to an existing account brings their notebooks along", async () => {
    const login = credentials();
    const existing = await post("/sign-up/email", login);
    const own = await createNotebook(existing.userId, { title: "Own" });

    const guest = await post("/sign-in/anonymous", {});
    const created = await createNotebook(guest.userId, { title: "Guest research" });

    const signedIn = await post(
      "/sign-in/email",
      { email: login.email, password: login.password },
      guest.cookie,
    );

    expect(signedIn.userId).toBe(existing.userId);
    expect(await userExists(guest.userId)).toBe(false);
    const titles = (await listNotebooks(existing.userId)).map(
      (notebook) => notebook.title,
    );
    expect(titles.toSorted()).toEqual(["Guest research", "Own"]);
    expect(await ownerOf(own.id)).toBe(existing.userId);
    expect(await ownerOf(created.id)).toBe(existing.userId);
  });
});
