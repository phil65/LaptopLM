import { describe, expect, test } from "bun:test";

import { readFile } from "node:fs/promises";

import { RetryError } from "ai";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { createAi } from "@/lib/ai";
import { mockEmbedding, mockModels } from "@/lib/ai/mock";
import { chatResponse } from "@/lib/chat/answer";
import { getDb, schema } from "@/lib/db";
import { extract } from "@/lib/ingest/extract";
import {
  DOCLER_MAX_PAGES,
  MESSAGES as DOCLER_MESSAGES,
} from "@/lib/ingest/extract/docler";
import { ExtractionError } from "@/lib/ingest/extract/meta";
import { modelFailure } from "@/lib/ingest/model-failure";
import { claim, enqueue } from "@/lib/jobs/queue";
import { createRegistry, defineJob, JobError } from "@/lib/jobs/registry";
import { runJob } from "@/lib/jobs/worker";
import { moveGuestData } from "@/lib/notebooks/link";
import { createNotebook } from "@/lib/notebooks/queries";
import { searchChunks } from "@/lib/search";
import { addTextSource, addUrlSources, SourceLimitError } from "@/lib/sources/queries";
import { reportResponse } from "@/lib/studio/reports";
import { createOutputResponse } from "@/lib/studio-outputs/http";
import {
  createStudioOutput,
  deleteStudioOutput,
  failOutput,
  retryStudioOutput,
} from "@/lib/studio-outputs/queries";

import { addReadySource } from "../../../test/studio-outputs";
import { createTestUser } from "../../../test/users";

import type { BudgetLimits } from "./budget";
import { LimitError, MESSAGES } from "./errors";
import type { Meter } from "./meter";

// Where the budget, the quotas and the rate limits are checked (tasks 6.1 and 6.2): each
// AI route and each quota, end to end against real Postgres.

const ROOMY: BudgetLimits = {
  daily: 1e6,
  guestDaily: 1e6,
  userDaily: 1e6,
  guestsDaily: 1e6,
};
const SPENT: BudgetLimits = { ...ROOMY, daily: 0 };
const ORIGIN = "http://localhost:3000";
// The daily counts' tests make more at once than a guest may have in progress (3).
const MANY = { maxActive: 100 };

function post(path: string, body: unknown): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function notebookWithSource(ownerId: string): Promise<string> {
  const notebook = await createNotebook(ownerId);
  const text = "The quarterly report says revenue rose in Lisbon.";
  const source = await addReadySource(notebook.id, { title: "Report" });
  await getDb()
    .insert(schema.chunk)
    .values({
      notebookId: notebook.id,
      sourceId: source.id,
      position: 0,
      text,
      embedding: mockEmbedding(text),
      startOffset: 0,
      endOffset: text.length,
    });
  return notebook.id;
}

// The mock models, and a search with the mock's embeddings.
const mocked = {
  streamChat: createAi(mockModels()).streamChat,
  search: ((options) =>
    searchChunks(options, {
      embedQuery: async (text) => mockEmbedding(text),
    })) satisfies NonNullable<Parameters<typeof chatResponse>[3]>["search"],
};

const ask = { trigger: "submit-message", message: { id: "q1", text: "Revenue?" } };

describe("chat", () => {
  test("over the rate: 429 with the reason, before any model call", async () => {
    const user = await createTestUser();
    const notebookId = await notebookWithSource(user.id);
    const admit = { requestsPerMinute: 1, budget: ROOMY };
    const first = await chatResponse(user.id, notebookId, post("/chat", ask), {
      ...mocked,
      admit,
    });
    await first.text();
    const second = await chatResponse(
      user.id,
      notebookId,
      post("/chat", { ...ask, message: { id: "q2", text: "Again?" } }),
      { ...mocked, admit },
    );
    expect(second.status).toBe(429);
    expect(await second.json()).toEqual({
      error: "rate-limited",
      message: MESSAGES.rate,
    });
    expect(second.headers.get("retry-after")).not.toBeNull();
  });

  test("the budget used up: 429 with its message", async () => {
    const user = await createTestUser();
    const notebookId = await notebookWithSource(user.id);
    const response = await chatResponse(user.id, notebookId, post("/chat", ask), {
      admit: { budget: SPENT },
    });
    expect(response.status).toBe(429);
    expect((await response.json()).message).toBe(MESSAGES.budget);
  });

  test("used up while answering: the stream's error says so", async () => {
    const user = await createTestUser();
    const notebookId = await notebookWithSource(user.id);
    const refusing: Meter = {
      async start() {
        throw new LimitError("budget", MESSAGES.budget);
      },
    };
    const ai = createAi(mockModels(), { meter: refusing });
    const response = await chatResponse(user.id, notebookId, post("/chat", ask), {
      streamChat: ai.streamChat,
      search: (options) =>
        searchChunks(options, { embedQuery: async (text) => mockEmbedding(text) }),
    });
    const body = await response.text();
    expect(body).toContain(JSON.stringify(MESSAGES.budget).slice(1, -1));
  });

  test("a search's embedding refused: the answer ends with the budget's message", async () => {
    const user = await createTestUser();
    const notebookId = await notebookWithSource(user.id);
    const response = await chatResponse(user.id, notebookId, post("/chat", ask), {
      streamChat: mocked.streamChat,
      search: async () => {
        throw new LimitError("spend", MESSAGES.userSpend);
      },
    });
    const body = await response.text();
    expect(body).toContain(JSON.stringify(MESSAGES.userSpend).slice(1, -1));
    // Not answered around a "failed" search, and nothing stored.
    expect(body).not.toContain('"type":"text-delta"');
    const stored = await getDb()
      .select()
      .from(schema.chatMessage)
      .where(eq(schema.chatMessage.notebookId, notebookId));
    expect(stored.filter((row) => row.role === "assistant")).toEqual([]);
  });

  test("the answer's model calls are the user's, as feature chat", async () => {
    const user = await createTestUser();
    const notebookId = await notebookWithSource(user.id);
    const response = await chatResponse(user.id, notebookId, post("/chat", ask), {
      streamChat: createAi(mockModels()).streamChat,
      search: (options) =>
        searchChunks(options, { embedQuery: async (text) => mockEmbedding(text) }),
    });
    await response.text();
    const rows = await getDb()
      .select()
      .from(schema.usage)
      .where(eq(schema.usage.userId, user.id));
    // The mock searches, then answers: two steps, each settled.
    expect(rows.map((row) => [row.feature, row.model, row.status])).toEqual([
      ["chat", "mock-chat", "settled"],
      ["chat", "mock-chat", "settled"],
    ]);
  });
});

describe("studio", () => {
  test("a report over the rate or the budget: 429", async () => {
    const user = await createTestUser();
    const notebookId = await notebookWithSource(user.id);
    const response = await reportResponse(
      user.id,
      notebookId,
      post("/report", { type: "faq" }),
      {
        admit: { budget: SPENT },
      },
    );
    expect(response.status).toBe(429);
    expect((await response.json()).message).toBe(MESSAGES.budget);
  });

  test("a new output over the rate: 429 from the route", async () => {
    const user = await createTestUser();
    const notebookId = await notebookWithSource(user.id);
    const limits = { admit: { requestsPerMinute: 1, budget: ROOMY } };
    const body = { type: "mind_map", options: {} };
    expect(
      (await createOutputResponse(user.id, notebookId, post("/o", body), limits)).status,
    ).toBe(201);
    const refused = await createOutputResponse(
      user.id,
      notebookId,
      post("/o", body),
      limits,
    );
    expect(refused.status).toBe(429);
    expect((await refused.json()).message).toBe(MESSAGES.rate);
  });

  test("audio overviews a day: deleting one doesn't give it back, a retry isn't counted", async () => {
    const guest = await createTestUser({ isAnonymous: true });
    const notebookId = await notebookWithSource(guest.id);
    const audio = { type: "audio" as const, options: {} };
    const made = [];
    for (let i = 0; i < 3; i++)
      made.push(await createStudioOutput(guest.id, notebookId, audio, MANY));
    const refused = await createStudioOutput(guest.id, notebookId, audio, MANY).catch(
      (e) => e,
    );
    expect(refused).toBeInstanceOf(LimitError);
    expect(refused.message).toBe(
      "You can make 3 audio overviews a day. Sign in with GitHub for more.",
    );
    await deleteStudioOutput(guest.id, made[0]!.id);
    await expect(
      createStudioOutput(guest.id, notebookId, audio, MANY),
    ).rejects.toBeInstanceOf(LimitError);
    // Other types aren't counted; a failed one tried again isn't a new one.
    await createStudioOutput(
      guest.id,
      notebookId,
      { type: "mind_map", options: {} },
      MANY,
    );
    await failOutput(made[1]!.id, "Failed");
    await retryStudioOutput(guest.id, made[1]!.id, MANY);
  });

  test("video overviews (2) and infographics (3) a day for a guest, each counted alone", async () => {
    const guest = await createTestUser({ isAnonymous: true });
    const notebookId = await notebookWithSource(guest.id);
    const video = { type: "video" as const, options: {} };
    const infographic = { type: "infographic" as const, options: {} };
    const videos = [];
    for (let i = 0; i < 2; i++)
      videos.push(await createStudioOutput(guest.id, notebookId, video, MANY));
    const refused = await createStudioOutput(guest.id, notebookId, video, MANY).catch(
      (e) => e,
    );
    expect(refused).toBeInstanceOf(LimitError);
    expect(refused.message).toBe(
      "You can make 2 video overviews a day. Sign in with GitHub for more.",
    );
    for (let i = 0; i < 3; i++)
      await createStudioOutput(guest.id, notebookId, infographic, MANY);
    await expect(
      createStudioOutput(guest.id, notebookId, infographic, MANY),
    ).rejects.toThrow("You can make 3 infographics a day. Sign in with GitHub for more.");
    // Deleting gives nothing back; a retry isn't counted.
    await deleteStudioOutput(guest.id, videos[0]!.id);
    await expect(
      createStudioOutput(guest.id, notebookId, video, MANY),
    ).rejects.toBeInstanceOf(LimitError);
    await failOutput(videos[1]!.id, "Failed");
    await retryStudioOutput(guest.id, videos[1]!.id, MANY);
  });

  // Security review LIMITS-3: one guest's twenty outputs held the worker for everyone.
  test("a guest may have 3 outputs in progress, a signed-in user more", async () => {
    const guest = await createTestUser({ isAnonymous: true });
    const notebookId = await notebookWithSource(guest.id);
    const mindMap = { type: "mind_map" as const, options: {} };
    for (let i = 0; i < 3; i++) await createStudioOutput(guest.id, notebookId, mindMap);
    await expect(createStudioOutput(guest.id, notebookId, mindMap)).rejects.toThrow(
      "At most 3 studio outputs can be in progress at once.",
    );
    const user = await createTestUser();
    const theirs = await notebookWithSource(user.id);
    for (let i = 0; i < 4; i++) await createStudioOutput(user.id, theirs, mindMap);
  });

  test("presentations a day: 5 for a guest", async () => {
    const guest = await createTestUser({ isAnonymous: true });
    const notebookId = await notebookWithSource(guest.id);
    const presentation = { type: "presentation" as const, options: {} };
    for (let i = 0; i < 5; i++)
      await createStudioOutput(guest.id, notebookId, presentation, MANY);
    await expect(
      createStudioOutput(guest.id, notebookId, presentation, MANY),
    ).rejects.toThrow(
      "You can make 5 presentations a day. Sign in with GitHub for more.",
    );
  });

  test("a signed-in user's daily video and infographic quotas are higher", async () => {
    const user = await createTestUser();
    const notebookId = await notebookWithSource(user.id);
    for (let i = 0; i < 3; i++) {
      await createStudioOutput(user.id, notebookId, { type: "video", options: {} });
      await createStudioOutput(user.id, notebookId, { type: "infographic", options: {} });
    }
    await expect(
      createStudioOutput(
        user.id,
        notebookId,
        { type: "video", options: {} },
        { perDay: { video: 3 } },
      ),
    ).rejects.toThrow("You can make 3 video overviews a day.");
  });

  test("a signed-in user's daily audio quota is higher", async () => {
    const user = await createTestUser();
    const notebookId = await notebookWithSource(user.id);
    for (let i = 0; i < 4; i++) {
      await createStudioOutput(user.id, notebookId, { type: "audio", options: {} });
    }
  });
});

describe("sources", () => {
  test("a guest's notebook holds 10 sources; the refusal says how to get more", async () => {
    const guest = await createTestUser({ isAnonymous: true });
    const notebook = await createNotebook(guest.id);
    const urls = Array.from({ length: 10 }, (_, i) => `https://example.com/${i}`);
    await addUrlSources(guest.id, notebook.id, urls);
    const error = await addTextSource(guest.id, notebook.id, { text: "One more" }).catch(
      (e) => e,
    );
    expect(error).toBeInstanceOf(SourceLimitError);
    expect(error.message).toBe(
      "A notebook can have at most 10 sources. Sign in with GitHub for more.",
    );
  });

  test("adding sources over the rate or past the budget is refused", async () => {
    const user = await createTestUser();
    const notebook = await createNotebook(user.id);
    const admit = { requestsPerMinute: 1, budget: ROOMY };
    await addTextSource(user.id, notebook.id, { text: "First" }, { admit });
    await expect(
      addTextSource(user.id, notebook.id, { text: "Second" }, { admit }),
    ).rejects.toThrow(MESSAGES.rate);
    await expect(
      addUrlSources(user.id, notebook.id, ["https://example.com/"], {
        admit: { budget: SPENT },
      }),
    ).rejects.toThrow(MESSAGES.budget);
  });
});

describe("notebooks", () => {
  test("guests have 3, also when they create them at once", async () => {
    const guest = await createTestUser({ isAnonymous: true });
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => createNotebook(guest.id)),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(3);
    const refusal = results.find((result) => result.status === "rejected");
    expect((refusal as PromiseRejectedResult).reason.message).toBe(
      "You can have at most 3 notebooks. Delete one first. Sign in with GitHub for more.",
    );
  });

  test("signed-in users have more", async () => {
    const user = await createTestUser();
    for (let i = 0; i < 4; i++) await createNotebook(user.id);
    await expect(createNotebook(user.id, {}, { maxNotebooks: 4 })).rejects.toBeInstanceOf(
      LimitError,
    );
  });
});

describe("a guest who signs in", () => {
  test("takes their spending and quota counts along", async () => {
    const guest = await createTestUser({ isAnonymous: true });
    const account = await createTestUser();
    const notebookId = await notebookWithSource(guest.id);
    for (let i = 0; i < 3; i++) {
      await createStudioOutput(guest.id, notebookId, { type: "audio", options: {} });
    }
    await getDb()
      .insert(schema.usage)
      .values({
        userId: guest.id,
        feature: "test",
        model: "gemini-3.8-flash",
        estimate: 0.1,
        expiresAt: new Date(Date.now() + 60_000),
      });

    await moveGuestData(guest.id, account.id);
    await getDb().delete(schema.user).where(eq(schema.user.id, guest.id));

    const usage = await getDb()
      .select()
      .from(schema.usage)
      .where(eq(schema.usage.userId, account.id));
    expect(usage).toHaveLength(1);
    const audio = await getDb()
      .select()
      .from(schema.quotaEvent)
      .where(
        and(
          eq(schema.quotaEvent.userId, account.id),
          eq(schema.quotaEvent.kind, "audio"),
        ),
      );
    expect(audio).toHaveLength(3);
    // Counted against the account's quota now.
    await expect(
      createStudioOutput(
        account.id,
        notebookId,
        { type: "audio", options: {} },
        { perDay: { audio: 3 } },
      ),
    ).rejects.toBeInstanceOf(LimitError);
  });

  test("their queued jobs move with their notebooks", async () => {
    const guest = await createTestUser({ isAnonymous: true });
    const account = await createTestUser();
    const notebook = await createNotebook(guest.id);
    const id = await enqueue("noop", { notebookId: notebook.id });
    await moveGuestData(guest.id, account.id);
    const [job] = await getDb().select().from(schema.job).where(eq(schema.job.id, id!));
    expect(job?.ownerId).toBe(account.id);
  });

  // Gemini auth #3: an answer streaming while its guest signs in made its later calls
  // nobody's (the guest is deleted): they count to the notebook's new owner.
  test("an answer's calls after the move count to the account", async () => {
    const guest = await createTestUser({ isAnonymous: true });
    const account = await createTestUser();
    const notebookId = await notebookWithSource(guest.id);
    const response = await chatResponse(guest.id, notebookId, post("/chat", ask), {
      ...mocked,
      admit: { budget: ROOMY },
      search: async (options) => {
        // Signs in while the answer is under way: the search's embedding comes after.
        await moveGuestData(guest.id, account.id);
        await getDb().delete(schema.user).where(eq(schema.user.id, guest.id));
        return mocked.search(options);
      },
    });
    await response.text();
    const rows = await getDb()
      .select({ userId: schema.usage.userId })
      .from(schema.usage)
      .where(eq(schema.usage.feature, "chat"))
      .orderBy(schema.usage.createdAt);
    const mine = rows.filter((row) => row.userId === account.id);
    expect(mine.length).toBeGreaterThan(0);
    expect(rows.filter((row) => row.userId === null)).toHaveLength(0);
  });

  test("a deleted guest's spending stays in the day's total", async () => {
    const guest = await createTestUser({ isAnonymous: true });
    const [row] = await getDb()
      .insert(schema.usage)
      .values({
        userId: guest.id,
        feature: "test",
        model: "gemini-3.8-flash",
        estimate: 0.1,
        expiresAt: new Date(Date.now() + 60_000),
      })
      .returning();
    await getDb().delete(schema.user).where(eq(schema.user.id, guest.id));
    const [kept] = await getDb()
      .select()
      .from(schema.usage)
      .where(eq(schema.usage.id, row!.id));
    expect(kept?.userId).toBeNull();
  });
});

describe("jobs", () => {
  test("a job's model calls are its notebook owner's, as its type", async () => {
    await getDb().delete(schema.job);
    const user = await createTestUser();
    const notebook = await createNotebook(user.id);
    const ai = createAi(mockModels());
    const definition = defineJob({
      type: "test-usage",
      payload: z.object({ notebookId: z.string() }),
      async run() {
        await ai.generateText({ model: "fast", prompt: "Hi" });
      },
    });
    await enqueue("test-usage", { notebookId: notebook.id });
    const job = await claim();
    const outcome = await runJob(job!, {
      registry: createRegistry([definition]),
      signal: new AbortController().signal,
    });
    expect(outcome).toBe("done");
    const rows = await getDb()
      .select()
      .from(schema.usage)
      .where(eq(schema.usage.userId, user.id));
    expect(rows.map((row) => row.feature)).toEqual(["test-usage"]);
  });

  // Security review LIMITS-1: deleting what a job works on while it runs made its later
  // calls nobody's, which skipped the owner's share.
  test("what the job works on deleted meanwhile: its calls stay the owner's", async () => {
    await getDb().delete(schema.job);
    const guest = await createTestUser({ isAnonymous: true });
    const notebook = await createNotebook(guest.id);
    const ai = createAi(mockModels());
    const definition = defineJob({
      type: "test-orphan",
      payload: z.object({ notebookId: z.string() }),
      async run() {
        await getDb().delete(schema.notebook).where(eq(schema.notebook.id, notebook.id));
        await ai.generateText({ model: "fast", prompt: "Hi" });
      },
    });
    await enqueue("test-orphan", { notebookId: notebook.id });
    const job = await claim();
    expect(job?.ownerId).toBe(guest.id);
    const errors: unknown[] = [];
    const outcome = await runJob(job!, {
      registry: createRegistry([definition]),
      signal: new AbortController().signal,
      onError: (error) => errors.push(error),
    });
    expect(outcome).toBe("done");
    const rows = await getDb()
      .select()
      .from(schema.usage)
      .where(eq(schema.usage.feature, "test-orphan"));
    expect(rows.map((row) => row.userId)).toEqual([guest.id]);
  });

  test("a refusal the handler didn't map fails the job for good, with its message", async () => {
    await getDb().delete(schema.job);
    const definition = defineJob({
      type: "test-refused",
      payload: z.object({}),
      async run() {
        throw new RetryError({
          message: "Failed after retries",
          reason: "maxRetriesExceeded",
          errors: [new LimitError("budget", MESSAGES.budget)],
        });
      },
    });
    const id = await enqueue("test-refused", {});
    const job = await claim();
    const outcome = await runJob(job!, {
      registry: createRegistry([definition]),
      signal: new AbortController().signal,
      onError: () => {},
    });
    expect(outcome).toBe("failed");
    const [row] = await getDb().select().from(schema.job).where(eq(schema.job.id, id!));
    expect(row?.error).toBe(MESSAGES.budget);
  });

  test("modelFailure: the budget's refusal is the user's message, not retried", () => {
    const mapped = modelFailure(
      new LimitError("spend", MESSAGES.guestSpend),
      { busy: "Busy.", rejected: "Rejected." },
      new AbortController().signal,
    );
    expect(mapped).toBeInstanceOf(JobError);
    expect(mapped).toMatchObject({ message: MESSAGES.guestSpend, retryable: false });
  });
});

describe("document conversions", () => {
  test("count per page: guessed before, docling's pages after", async () => {
    const pdf = new Uint8Array(
      await readFile(
        new URL("../../../test/fixtures/pages/front-matter.pdf", import.meta.url),
      ),
    );
    const reserved: { model: string; estimate: number; settled?: unknown }[] = [];
    const meter: Meter = {
      async start(call) {
        const entry: (typeof reserved)[number] = {
          model: call.model,
          estimate: call.estimate,
        };
        reserved.push(entry);
        return {
          async settle(settlement) {
            entry.settled = settlement;
          },
        };
      },
    };
    const markdown = [1, 2, 3]
      .map((page) => `<!-- docler:page_break {"next_page":${page}} -->\n\nPage ${page}`)
      .join("\n\n");
    await extract(
      { kind: "file", bytes: pdf, contentType: "application/pdf" },
      {
        meter,
        docler: {
          async convert() {
            return {
              converter: "docling",
              markdown,
              title: null,
              author: null,
              created: null,
            };
          },
        },
      },
    );
    expect(reserved).toHaveLength(1);
    expect(reserved[0]!.model).toBe("docler");
    expect(reserved[0]!.estimate).toBeGreaterThan(0);
    expect(reserved[0]!.settled).toEqual({ cost: 3 * 0.0005, units: 3 });
  });

  // Security review LIMITS-3: a conversion that times out held docler for minutes (and
  // docler may go on), so it counts as guessed; one docler refuses costs nothing.
  test("timed out: counts at least the page cap; failed otherwise: nothing", async () => {
    const pdf = new Uint8Array(
      await readFile(
        new URL("../../../test/fixtures/pages/front-matter.pdf", import.meta.url),
      ),
    );
    const settled: { estimate: number; settlement?: { cost: number } }[] = [];
    const meter: Meter = {
      async start(call) {
        const entry: (typeof settled)[number] = { estimate: call.estimate };
        settled.push(entry);
        return {
          async settle(settlement) {
            entry.settlement = settlement;
          },
        };
      },
    };
    for (const message of [DOCLER_MESSAGES.timeout, DOCLER_MESSAGES.damaged]) {
      // oxlint-disable-next-line no-await-in-loop -- one conversion after the other
      const error = await extract(
        { kind: "file", bytes: pdf, contentType: "application/pdf" },
        {
          meter,
          docler: {
            async convert() {
              throw new ExtractionError(message);
            },
          },
        },
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ExtractionError);
    }
    expect(settled).toHaveLength(2);
    expect(settled[0]!.estimate).toBeGreaterThan(0);
    // At least the pages docling may read (a small file can hold slow pages).
    expect(settled[0]!.settlement).toEqual({
      cost: Math.max(settled[0]!.estimate, DOCLER_MAX_PAGES * 0.0005),
    });
    expect(settled[0]!.settlement!.cost).toBeGreaterThan(settled[0]!.estimate);
    expect(settled[1]!.settlement).toEqual({ cost: 0 });
  });
});
