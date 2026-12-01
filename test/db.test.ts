import { expect, test } from "bun:test";

import { sql } from "drizzle-orm";

import { getDb } from "@/lib/db";

test("the vector extension is installed", async () => {
  const rows = await getDb().execute<{ extname: string }>(
    sql`SELECT extname FROM pg_extension`,
  );
  expect(rows.map((row) => row.extname)).toContain("vector");
});
