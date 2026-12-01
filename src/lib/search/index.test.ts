import { beforeAll, describe, expect, test } from "bun:test";

import { MAX_SEARCH_QUERY_LENGTH } from "@/lib/chat/contract";
import { getDb, schema } from "@/lib/db";
import { createNotebook } from "@/lib/notebooks/queries";

import { createTestUser } from "../../../test/users";

import { fuseRankings, normalizeQuery, RRF_K, searchChunks } from "./index";

// A fixed corpus. Each chunk's embedding is its own unit axis, so a query vector built
// from weights per chunk sets the vector ranking exactly (cosine similarity = weight /
// norm); the full-text ranking comes from the texts.
const TEXTS = {
  revenue: "Revenue in the third quarter rose to 4.7 million euros.",
  cfo: "The board appointed Ingrid Okonkwo as chief financial officer.",
  cars: "Our automobiles are assembled in a factory near Graz.",
  lisbonTwice: "A Lisbon office opened in spring; the Lisbon team grew to forty people.",
  lisbonOnce: "The Lisbon office handles customer support.",
  rents: "Office rents went up, the memo says.",
  parking: "Parking spaces are assigned by seniority.",
  // Outside the searched set, each with the name a test searches for.
  unticked: "Okonkwo also chairs the unticked committee.",
  processing: "Okonkwo leftover chunk of a source being processed.",
  failed: "Okonkwo leftover chunk of a failed source.",
  otherNotebook: "Okonkwo in another notebook entirely.",
} as const;

type Key = keyof typeof TEXTS;
const KEYS = Object.keys(TEXTS) as Key[];
const axis = (key: Key) => KEYS.indexOf(key);

function unit(weights: Partial<Record<Key, number>>): number[] {
  const vector = Array.from({ length: schema.EMBEDDING_DIMENSIONS }, () => 0);
  for (const [key, weight] of Object.entries(weights)) vector[axis(key as Key)] = weight;
  const norm = Math.hypot(...vector);
  return vector.map((value) => value / norm);
}

// The vector ranking in this order: the first key nearest.
function ranked(...keys: Key[]): number[] {
  return unit(Object.fromEntries(keys.map((key, index) => [key, keys.length - index])));
}

const ids = {} as Record<Key, string>;
let notebookId: string;
let otherNotebookId: string;
let reportId: string;
let memoId: string;
let untickedId: string;
let processingId: string;
let failedId: string;
let otherSourceId: string;
// What the chat would pass: the ticked sources, ready or not.
let ticked: string[];

async function addSource(
  notebook: string,
  values: Partial<typeof schema.source.$inferInsert>,
  chunks: Key[],
) {
  const [row] = await getDb()
    .insert(schema.source)
    .values({ notebookId: notebook, kind: "text", status: "ready", ...values })
    .returning();
  if (chunks.length === 0) return row!.id;
  const inserted = await getDb()
    .insert(schema.chunk)
    .values(
      chunks.map((key, position) => ({
        notebookId: notebook,
        sourceId: row!.id,
        position,
        text: TEXTS[key],
        embedding: unit({ [key]: 1 }),
        startOffset: position * 100,
        endOffset: position * 100 + TEXTS[key].length,
        page: key === "revenue" ? 3 : null,
        pageLabel: key === "revenue" ? "iii" : null,
      })),
    )
    .returning({ id: schema.chunk.id });
  chunks.forEach((key, index) => (ids[key] = inserted[index]!.id));
  return row!.id;
}

beforeAll(async () => {
  const user = await createTestUser();
  notebookId = (await createNotebook(user.id)).id;
  reportId = await addSource(
    notebookId,
    {
      title: "Annual report",
      site: "example.com",
      publishedDate: "2025-11-03",
      note: "advertorial",
    },
    ["revenue", "cfo", "cars", "lisbonTwice", "lisbonOnce"],
  );
  memoId = await addSource(notebookId, { title: "Memo" }, ["rents", "parking"]);
  untickedId = await addSource(notebookId, { title: "Unticked", selected: false }, [
    "unticked",
  ]);
  processingId = await addSource(
    notebookId,
    { title: "Processing", status: "processing" },
    ["processing"],
  );
  failedId = await addSource(notebookId, { title: "Failed", status: "failed" }, [
    "failed",
  ]);
  const other = await createTestUser();
  otherNotebookId = (await createNotebook(other.id)).id;
  otherSourceId = await addSource(otherNotebookId, { title: "Other" }, ["otherNotebook"]);
  ticked = [reportId, memoId, processingId, failedId];
});

// An embedQuery that records what it was asked and answers with the given vector.
function embedding(vector: number[]) {
  const calls: string[] = [];
  return {
    calls,
    embedQuery: (text: string) => {
      calls.push(text);
      return Promise.resolve(vector);
    },
  };
}

function search(
  query: string,
  vector: number[],
  overrides: { sourceIds?: string[]; notebookId?: string; limit?: number } = {},
) {
  const fake = embedding(vector);
  const hits = searchChunks(
    { notebookId, sourceIds: ticked, query, ...overrides },
    { embedQuery: fake.embedQuery },
  );
  return { hits, calls: fake.calls };
}

const rrf = (...ranks: number[]) =>
  ranks.reduce((sum, rank) => sum + 1 / (RRF_K + rank), 0);

describe("searchChunks", () => {
  test("an exact name is found by full text when the embedding misses it", async () => {
    // The query's vector points at the cars chunk and away from the name's.
    const vector = unit({ cars: 1, cfo: -0.5 });
    const hits = await search("Okonkwo", vector).hits;
    expect(hits[0]).toEqual({
      chunkId: ids.cfo,
      sourceId: reportId,
      title: "Annual report",
      site: "example.com",
      publishedDate: "2025-11-03",
      note: "advertorial",
      text: TEXTS.cfo,
      page: null,
      pageLabel: null,
      // Last of the 7 searched chunks by vector, first (and only) by full text.
      score: rrf(7, 1),
    });
    expect(hits[1]).toMatchObject({ chunkId: ids.cars, score: rrf(1) });
  });

  test("a number is found by full text, with its page", async () => {
    const hits = await search("4.7 million", ranked("parking")).hits;
    expect(hits[0]).toMatchObject({
      chunkId: ids.revenue,
      page: 3,
      pageLabel: "iii",
      title: "Annual report",
    });
  });

  test("a paraphrase is found by vectors", async () => {
    // No chunk has all of these words: full text finds nothing.
    const hits = await search("Which cars does the company build?", ranked("cars")).hits;
    expect(hits[0]).toMatchObject({ chunkId: ids.cars, score: rrf(1) });
    expect(hits.every((hit) => hit.score <= rrf(1))).toBe(true);
  });

  test("fusion: agreement beats one list's first place", async () => {
    // Full text: lisbonTwice (two matches), then lisbonOnce. Vectors: revenue first,
    // lisbonOnce second, lisbonTwice last.
    const vector = ranked("revenue", "lisbonOnce", "rents", "cfo", "cars", "parking");
    const hits = await search("Lisbon", vector).hits;
    expect(hits.map((hit) => hit.chunkId)).toEqual([
      ids.lisbonOnce,
      ids.lisbonTwice,
      ids.revenue,
      ids.rents,
      ids.cfo,
      ids.cars,
      ids.parking,
    ]);
    expect(hits[0]!.score).toBeCloseTo(rrf(2, 2), 12);
    expect(hits[1]!.score).toBeCloseTo(rrf(7, 1), 12);
    expect(hits[2]!.score).toBeCloseTo(rrf(1), 12);
  });

  test("the limit, 8 by default", async () => {
    expect(await search("Lisbon", ranked("revenue"), { limit: 2 }).hits).toHaveLength(2);
    expect(await search("office", ranked("revenue"), { limit: 0 }).hits).toEqual([]);
    // Only 7 chunks are searched, so the default can't be seen here; the fused list is
    // cut, not each ranking (covered by fuseRankings below).
    expect(await search("office", ranked("revenue")).hits).toHaveLength(7);
  });

  test("never another notebook's, an unticked or a not-ready source's chunks", async () => {
    const vector = unit({
      otherNotebook: 1,
      unticked: 1,
      processing: 1,
      failed: 1,
      cars: 0.1,
    });
    const excluded = new Set([
      ids.otherNotebook,
      ids.unticked,
      ids.processing,
      ids.failed,
    ]);
    // The other notebook's source passed in as if it were ticked here.
    const hits = await search("Okonkwo", vector, {
      sourceIds: [...ticked, otherSourceId],
      limit: 50,
    }).hits;
    expect(hits.map((hit) => hit.chunkId)).toContain(ids.cfo);
    expect(hits.some((hit) => excluded.has(hit.chunkId))).toBe(false);
    expect(hits.every((hit) => [reportId, memoId].includes(hit.sourceId))).toBe(true);
    // And from the other notebook's side: this notebook's sources don't leak there.
    const theirs = await search("Okonkwo", vector, {
      notebookId: otherNotebookId,
      sourceIds: [otherSourceId, reportId, untickedId],
    }).hits;
    expect(theirs.map((hit) => hit.chunkId)).toEqual([ids.otherNotebook]);
  });

  test("nothing to search: empty result, no embedding", async () => {
    const vector = ranked("cfo");
    const cases = [
      search("", vector),
      search("   \n\t ", vector),
      search("\0\0", vector),
      search("Okonkwo", vector, { sourceIds: [] }),
      // Ticked, but none ready.
      search("Okonkwo", vector, { sourceIds: [processingId, failedId] }),
      // Only another notebook's source.
      search("Okonkwo", vector, { sourceIds: [otherSourceId] }),
      search("Okonkwo", vector, { notebookId: crypto.randomUUID() }),
    ];
    for (const { hits, calls } of cases) {
      expect(await hits).toEqual([]);
      expect(calls).toEqual([]);
    }
  });

  test("a ready source without chunks finds nothing", async () => {
    const user = await createTestUser();
    const empty = (await createNotebook(user.id)).id;
    const sourceId = await addSource(empty, { title: "Empty" }, []);
    const { hits, calls } = search("Okonkwo", ranked("cfo"), {
      notebookId: empty,
      sourceIds: [sourceId],
    });
    expect(await hits).toEqual([]);
    expect(calls).toEqual(["Okonkwo"]);
  });

  test.each([
    ["'"],
    ["&"],
    ["|"],
    [":*"],
    ["Okonkwo:*"],
    ["!(Okonkwo | Lisbon) & 'x'"],
    ['"unclosed quote'],
    ["- or OR -"],
    ["\\"],
    ["%_"],
    ["<->"],
    ["Okon\0kwo"],
    ["'; DROP TABLE chunk; --"],
    ["x".repeat(3000)],
    ["Okonkwo ".repeat(375)],
    ["🦆".repeat(3000)],
  ])("a hostile query doesn't throw: %p", async (query) => {
    const { hits, calls } = search(query, ranked("parking"));
    expect(Array.isArray(await hits)).toBe(true);
    for (const call of calls) {
      expect(Array.from(call).length).toBeLessThanOrEqual(MAX_SEARCH_QUERY_LENGTH);
      expect(call).not.toContain("\0");
    }
  });

  test("a long query is cut to 300 characters and still searched", async () => {
    // websearch_to_tsquery's `or`: the word the cut halves ("Okonk") doesn't spoil it.
    const query = `  ${"Okonkwo or ".repeat(300)}`;
    const { hits, calls } = search(query, ranked("parking"));
    expect((await hits)[0]?.chunkId).toBe(ids.cfo);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.startsWith("Okonkwo")).toBe(true);
    expect(calls[0]!.length).toBeLessThanOrEqual(MAX_SEARCH_QUERY_LENGTH);
  });
});

describe("normalizeQuery", () => {
  test("trims, drops NUL bytes and cuts at whole code points", () => {
    expect(normalizeQuery("  a\0b  ")).toBe("a b");
    const ducks = normalizeQuery("🦆".repeat(500));
    expect(Array.from(ducks)).toHaveLength(MAX_SEARCH_QUERY_LENGTH);
    expect(ducks.isWellFormed()).toBe(true);
    // A cut that ends in spaces is trimmed again.
    expect(normalizeQuery(`${"a".repeat(299)}    b`)).toBe("a".repeat(299));
  });
});

describe("fuseRankings", () => {
  test("sums 1 / (60 + rank) per list", () => {
    const fused = fuseRankings(["a", "b", "c"], ["c", "d"]);
    expect(fused.map((hit) => hit.id)).toEqual(["c", "a", "b", "d"]);
    expect(fused[0]!.score).toBeCloseTo(1 / 63 + 1 / 61, 12);
    expect(fused[1]!.score).toBeCloseTo(1 / 61, 12);
    expect(fused[3]!.score).toBeCloseTo(1 / 62, 12);
  });

  test("ties go to the vector rank, then the full-text rank", () => {
    // a: vector 1; x: full text 1. Equal scores, the vector's first wins.
    expect(fuseRankings(["a"], ["x"]).map((hit) => hit.id)).toEqual(["a", "x"]);
    // b and c: each rank 1 in one list and rank 2 in the other.
    expect(fuseRankings(["c", "b"], ["b", "c"]).map((hit) => hit.id)).toEqual(["c", "b"]);
  });

  test("an ID twice in one list counts once", () => {
    expect(fuseRankings(["a", "a"], [])).toEqual([{ id: "a", score: 1 / 61 }]);
  });

  test("empty lists", () => {
    expect(fuseRankings([], [])).toEqual([]);
  });
});
