import { afterEach, expect, test } from "bun:test";

import { sql as q } from "drizzle-orm";

import { dbEnv } from "@/lib/env";

import { closeDb, createClient, getDb } from "./index";

const PG_VARS = ["PGHOST", "PGPORT", "PGUSER", "PGUSERNAME", "PGPASSWORD", "PGDATABASE"];
const saved = Object.fromEntries(PG_VARS.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const key of PG_VARS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

test("the URL wins over PG* variables", async () => {
  const url = new URL(dbEnv().DATABASE_URL);
  // PGDATABASE names a database that exists, so a client that obeyed it would connect.
  process.env.PGDATABASE = "postgres";
  process.env.PGHOST = "pg-host.invalid";
  process.env.PGPORT = "1";
  process.env.PGUSER = "nobody";
  process.env.PGUSERNAME = "nobody";
  process.env.PGPASSWORD = "wrong";

  const sql = createClient(url.toString());
  try {
    const [row] = await sql`SELECT current_database() AS db, current_user AS usr`;
    expect(row).toEqual({ db: url.pathname.slice(1), usr: url.username });
  } finally {
    await sql.close();
  }
});

test("getDb keeps one client until closeDb", async () => {
  const db = getDb();
  expect(getDb()).toBe(db);

  await closeDb();
  const next = getDb();
  expect(next).not.toBe(db);
  // The preload's database, still there for the files after this one.
  const [row] = await next.execute<{ db: string }>(q`SELECT current_database() AS db`);
  expect(row?.db).toBe(new URL(dbEnv().DATABASE_URL).pathname.slice(1));
});
