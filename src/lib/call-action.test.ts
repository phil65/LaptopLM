import { expect, spyOn, test } from "bun:test";

import { redirect } from "next/navigation";

import { callAction, SAVE_FAILED } from "./call-action";

test("passes the action's result through", async () => {
  expect(await callAction(async () => ({ ok: true }))).toEqual({ ok: true });
  const refused = { ok: false as const, error: "No" };
  expect(await callAction(async () => refused)).toEqual(refused);
});

test("a rejected action (network, 500) becomes an error result", async () => {
  // Logged for debugging in the browser; quiet here.
  using _ = spyOn(console, "error").mockImplementation(() => {});
  const result = await callAction(async () => {
    throw new TypeError("Failed to fetch");
  });
  expect(result).toEqual({ ok: false, error: SAVE_FAILED });

  const deleting = await callAction(async () => {
    throw new Error("500");
  }, "Couldn't delete, try again");
  expect(deleting).toEqual({ ok: false, error: "Couldn't delete, try again" });
});

test("a redirect (expired session) is rethrown for the router", async () => {
  // Next rejects an action that redirected with its redirect error; swallowing it would
  // keep a signed-out user on the page.
  await expect(callAction(async () => redirect("/sign-in"))).rejects.toThrow(
    "NEXT_REDIRECT",
  );
});
