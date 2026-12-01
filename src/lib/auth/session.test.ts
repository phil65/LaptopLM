import { beforeAll, expect, mock, test } from "bun:test";

// headers() only works inside a Next request; here it returns the test's own. The rest of
// the module stays real (nextCookies() imports it too).
let requestHeaders = new Headers();
const nextHeaders = await import("next/headers");
await mock.module("next/headers", () => ({
  ...nextHeaders,
  headers: async () => requestHeaders,
}));

const { getAuth } = await import("./server");
const { requireApiUser } = await import("./session");

const BASE_URL = "http://localhost:3000";

beforeAll(() => {
  // getAuth() reads the environment once; no other test file uses it (they make their
  // own instances).
  process.env.BETTER_AUTH_SECRET ??= crypto.randomUUID() + crypto.randomUUID();
  process.env.BETTER_AUTH_URL ??= BASE_URL;
  process.env.GITHUB_CLIENT_ID ??= "test-client-id";
  process.env.GITHUB_CLIENT_SECRET ??= "test-client-secret";
});

test("without a session a route handler gets a 401, not a redirect", async () => {
  requestHeaders = new Headers();
  const result = await requireApiUser();
  expect(result).toBeInstanceOf(Response);
  const response = result as Response;
  expect(response.status).toBe(401);
  expect(response.headers.get("location")).toBeNull();
  expect(await response.json()).toEqual({ error: "unauthorized" });
});

test("a forged session cookie gets a 401 too", async () => {
  requestHeaders = new Headers({ cookie: "better-auth.session_token=forged.token" });
  const result = await requireApiUser();
  expect(result).toBeInstanceOf(Response);
  expect((result as Response).status).toBe(401);
});

test("with a session it returns the user", async () => {
  const { headers, response } = await getAuth().api.signInAnonymous({
    headers: new Headers(),
    returnHeaders: true,
  });
  const cookie = headers
    .getSetCookie()
    .map((header) => header.split(";")[0])
    .join("; ");
  requestHeaders = new Headers({ cookie });

  const user = await requireApiUser();
  expect(user).not.toBeInstanceOf(Response);
  expect(user).toMatchObject({ id: response?.user.id, isAnonymous: true });
});
