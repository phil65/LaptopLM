import { afterEach, expect, test } from "bun:test";

import { dbEnv } from "@/lib/env";

import { createDatabase, databaseUrl, dropDatabase } from "./admin";
import { createClient } from "./index";

const savedPgDatabase = process.env.PGDATABASE;

afterEach(() => {
  if (savedPgDatabase === undefined) delete process.env.PGDATABASE;
  else process.env.PGDATABASE = savedPgDatabase;
});

const randomName = () =>
  `laptoplm_test_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;

test("create and drop go through the maintenance database", async () => {
  // A fresh server may hold only `postgres`: the URL's own database needn't exist.
  const serverUrl = databaseUrl(dbEnv().DATABASE_URL, randomName());
  process.env.PGDATABASE = randomName();
  const name = randomName();

  await createDatabase(serverUrl, name);
  try {
    const sql = createClient(databaseUrl(serverUrl, name));
    try {
      const [row] = await sql`SELECT current_database() AS db`;
      expect(row.db).toBe(name);
    } finally {
      await sql.close();
    }
  } finally {
    await dropDatabase(serverUrl, name);
  }

  const sql = createClient(databaseUrl(serverUrl, "postgres"));
  try {
    const rows = await sql`SELECT 1 FROM pg_database WHERE datname = ${name}`;
    expect(rows).toHaveLength(0);
  } finally {
    await sql.close();
  }
});

test("names that aren't plain identifiers are refused", () => {
  expect(() => databaseUrl("postgres://u@h/db", 'x"; DROP DATABASE y; --')).toThrow();
});
