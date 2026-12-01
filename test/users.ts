import { getDb, schema } from "@/lib/db";

// A user row straight into the database: tests of our own tables don't need Better Auth's
// sign-in flow. Random IDs and emails keep files apart in the shared test database.
export async function createTestUser(options: { isAnonymous?: boolean } = {}) {
  const id = crypto.randomUUID();
  const now = new Date();
  const [row] = await getDb()
    .insert(schema.user)
    .values({
      id,
      name: options.isAnonymous ? "Anonymous" : `Test ${id.slice(0, 8)}`,
      email: `${id}@test.invalid`,
      isAnonymous: options.isAnonymous ?? false,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  return row!;
}
