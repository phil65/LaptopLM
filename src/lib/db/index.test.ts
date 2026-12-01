import { afterEach, describe, expect, test } from "bun:test";

import { sql as q } from "drizzle-orm";

import { dbEnv } from "@/lib/env";

import { closeDb, createClient, getDb, isUniqueViolation, listen } from "./index";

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

describe("listen", () => {
  test("receives NOTIFY on its channel, sent on commit, until unlisten", async () => {
    const channel = `test_${crypto.randomUUID().replaceAll("-", "")}`;
    const received: string[] = [];
    let listening = 0;
    let delivered: (() => void) | undefined;
    const subscription = await listen(
      channel,
      (payload) => {
        received.push(payload);
        delivered?.();
      },
      () => listening++,
    );
    try {
      expect(listening).toBe(1);

      const arrived = new Promise<void>((resolve) => (delivered = resolve));
      await getDb().transaction(async (tx) => {
        await tx.execute(q`SELECT pg_notify(${channel}, 'first')`);
        // Not before the commit: a job enqueued in a transaction can't be claimed yet.
        await Bun.sleep(50);
        expect(received).toEqual([]);
      });
      await arrived;
      expect(received).toEqual(["first"]);

      // Rolled back: never delivered.
      await getDb()
        .transaction(async (tx) => {
          await tx.execute(q`SELECT pg_notify(${channel}, 'rolled back')`);
          throw new Error("rollback");
        })
        .catch(() => {});
    } finally {
      await subscription.unlisten();
    }
    await getDb().execute(q`SELECT pg_notify(${channel}, 'after')`);
    await Bun.sleep(100);
    expect(received).toEqual(["first"]);
  });
});

test("isUniqueViolation sees 23505 through drizzle's wrapper, by index", async () => {
  const dedupeKey = `test-${crypto.randomUUID()}`;
  const insert = () =>
    getDb().execute(q`INSERT INTO job (type, dedupe_key) VALUES ('test', ${dedupeKey})`);
  await insert();
  const error = await insert().then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(isUniqueViolation(error)).toBe(true);
  expect(isUniqueViolation(error, "job_dedupe_key_queued_idx")).toBe(true);
  expect(isUniqueViolation(error, "another_idx")).toBe(false);

  const other = await getDb()
    .execute(q`SELECT 1 / 0`)
    .then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
  expect(other).toBeInstanceOf(Error);
  expect(isUniqueViolation(other)).toBe(false);
  expect(isUniqueViolation(new Error("plain"))).toBe(false);
  await getDb().execute(q`DELETE FROM job WHERE dedupe_key = ${dedupeKey}`);
});
