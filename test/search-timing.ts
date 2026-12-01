// Hybrid search on a notebook of realistic size, outside the suite: plans and timings.
// Creates its own database (like test/preload.ts), fills one notebook with 2,000 chunks
// and four others with 5,000 each, prints EXPLAIN ANALYZE of both rankings and the time
// of searchChunks (embedding stubbed: the model call isn't measured), then drops it.
//
//   bun --preload ./src/bun-preload.ts test/search-timing.ts
//
// DATABASE_URL names the server (default: compose.dev.yml's).
import { drizzle } from "drizzle-orm/bun-sql";

import { closeDb, createClient, getDb, schema, type Db } from "@/lib/db";
import { createDatabase, databaseUrl, dropDatabase } from "@/lib/db/admin";
import { runMigrations } from "@/lib/db/migrate";
import { createNotebook } from "@/lib/notebooks/queries";
import { searchChunks } from "@/lib/search";

import { createTestUser } from "./users";

const TARGET_CHUNKS = 2000;
const SOURCES = 10;
const OTHER_NOTEBOOKS = 4;
const OTHER_CHUNKS = 5000;
const RUNS = 50;

const serverUrl =
  process.env.DATABASE_URL || "postgres://postgres:dev@127.0.0.1:5433/laptoplm";
const name = `laptoplm_bench_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;

// A fixed vocabulary of made-up words, so full-text queries hit a realistic share of rows.
const VOCABULARY = Array.from({ length: 3000 }, (_, index) => `w${index.toString(36)}`);

function randomText(words: number): string {
  return Array.from(
    { length: words },
    () => VOCABULARY[Math.floor(Math.random() * VOCABULARY.length)],
  ).join(" ");
}

function randomUnit(): number[] {
  const vector = Array.from(
    { length: schema.EMBEDDING_DIMENSIONS },
    () => Math.random() - 0.5,
  );
  const norm = Math.hypot(...vector);
  return vector.map((value) => value / norm);
}

async function fill(notebookId: string, sources: number, chunks: number) {
  const sourceIds: string[] = [];
  for (let s = 0; s < sources; s++) {
    const [row] = await getDb()
      .insert(schema.source)
      .values({ notebookId, kind: "text", status: "ready", title: `Source ${s}` })
      .returning();
    sourceIds.push(row!.id);
    const perSource = chunks / sources;
    for (let start = 0; start < perSource; start += 250) {
      const rows = Array.from({ length: Math.min(250, perSource - start) }, (_, i) => {
        const text = randomText(150);
        return {
          notebookId,
          sourceId: row!.id,
          position: start + i,
          text,
          embedding: randomUnit(),
          startOffset: 0,
          endOffset: text.length,
        };
      });
      await getDb().insert(schema.chunk).values(rows);
    }
  }
  return sourceIds;
}

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!;
}

await createDatabase(serverUrl, name);
process.env.DATABASE_URL = databaseUrl(serverUrl, name);
try {
  await runMigrations();
  const user = await createTestUser();
  const notebook = await createNotebook(user.id);
  console.log(
    `Filling: ${TARGET_CHUNKS} chunks + ${OTHER_NOTEBOOKS}×${OTHER_CHUNKS} others`,
  );
  const sourceIds = await fill(notebook.id, SOURCES, TARGET_CHUNKS);
  for (let n = 0; n < OTHER_NOTEBOOKS; n++) {
    const other = await createNotebook(user.id);
    await fill(other.id, SOURCES, OTHER_CHUNKS);
  }
  await getDb().$client.unsafe("ANALYZE");

  // A second connection that records the statements searchChunks sends.
  const statements: { query: string; params: unknown[] }[] = [];
  const recording = drizzle({
    client: createClient(process.env.DATABASE_URL),
    schema,
    logger: { logQuery: (query, params) => statements.push({ query, params }) },
  }) as Db;
  const query = `${VOCABULARY[7]} ${VOCABULARY[42]} or ${VOCABULARY[99]}`;
  const embedQuery = () => Promise.resolve(randomUnit());
  const hits = await searchChunks(
    { notebookId: notebook.id, sourceIds, query },
    { embedQuery, db: recording },
  );
  console.log(`Query "${query}": ${hits.length} hits`);
  for (const { query: statement, params } of statements) {
    const plan = (await recording.$client.unsafe(
      `EXPLAIN (ANALYZE, BUFFERS) ${statement}`,
      params,
    )) as { "QUERY PLAN": string }[];
    console.log(`\n${statement.slice(0, 160)}…`);
    console.log(plan.map((row) => row["QUERY PLAN"]).join("\n"));
  }

  const times: number[] = [];
  for (let run = 0; run < RUNS + 5; run++) {
    const started = performance.now();
    await searchChunks({ notebookId: notebook.id, sourceIds, query }, { embedQuery });
    if (run >= 5) times.push(performance.now() - started);
  }
  times.sort((a, b) => a - b);
  console.log(
    `\nsearchChunks over ${TARGET_CHUNKS} chunks, ${RUNS} runs: ` +
      `median ${percentile(times, 0.5).toFixed(1)} ms, ` +
      `p95 ${percentile(times, 0.95).toFixed(1)} ms, max ${times.at(-1)!.toFixed(1)} ms`,
  );
  await recording.$client.close();
} finally {
  await closeDb();
  await dropDatabase(serverUrl, name);
}
