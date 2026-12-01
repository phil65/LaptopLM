import { describe, expect, test } from "bun:test";

import { createTestUser } from "../../../test/users";

import { NotFoundError, requireNotebook } from "./access";
import { createNotebook } from "./queries";

describe("requireNotebook", () => {
  test("returns the owner's notebook", async () => {
    const owner = await createTestUser();
    const created = await createNotebook(owner.id, { title: "Mine" });

    const found = await requireNotebook(owner.id, created.id);
    expect(found).toEqual(created);
  });

  test("another user's notebook is not found", async () => {
    const owner = await createTestUser();
    const other = await createTestUser();
    const created = await createNotebook(owner.id);

    await expect(requireNotebook(other.id, created.id)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  test("a notebook that doesn't exist is not found", async () => {
    const owner = await createTestUser();
    await expect(requireNotebook(owner.id, crypto.randomUUID())).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  test.each(["", "nope", "123", `${crypto.randomUUID()}x`, "' OR 1=1 --"])(
    "a malformed id (%p) is not found, not a database error",
    async (id) => {
      const owner = await createTestUser();
      await expect(requireNotebook(owner.id, id)).rejects.toBeInstanceOf(NotFoundError);
    },
  );
});
