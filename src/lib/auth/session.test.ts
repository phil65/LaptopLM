import { beforeAll, describe, expect, mock, test } from "bun:test";

// headers() only works inside a Next request; here it returns the test's own. The rest of
// the module stays real (nextCookies() imports it too).
let requestHeaders = new Headers();
const nextHeaders = await import("next/headers");
await mock.module("next/headers", () => ({
  ...nextHeaders,
  headers: async () => requestHeaders,
}));

const { getAuth } = await import("./server");
const { requireApiUser, requireSameOrigin } = await import("./session");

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

describe("requireSameOrigin", () => {
  const OWN = "https://laptoplm.example";

  function post(headers: Record<string, string>) {
    return new Request(`${OWN}/api/notebooks/x/sources/upload`, {
      method: "POST",
      headers,
    });
  }

  test.each([
    ["another origin", { origin: "https://evil.example" }],
    ["another port", { origin: "https://laptoplm.example:8443" }],
    ["http instead of https", { origin: "http://laptoplm.example" }],
    ["an opaque origin", { origin: "null" }],
    // Origin wins: a forged Sec-Fetch-Site can't vouch for a foreign one.
    [
      "another origin, claimed same-origin",
      { origin: "https://evil.example", "sec-fetch-site": "same-origin" },
    ],
    ["no Origin, cross-site", { "sec-fetch-site": "cross-site" }],
    // A sibling subdomain is same-site, not same-origin.
    ["no Origin, same-site", { "sec-fetch-site": "same-site" }],
    // Neither, as from an old browser or through a proxy that strips them, with the
    // cookie (security review M7, Gemini auth #5): Referer speaks, or nothing does.
    [
      "only a Referer from elsewhere",
      { referer: "https://evil.example/page", cookie: "s=1" },
    ],
    ["only a malformed Referer", { referer: "not a url", cookie: "s=1" }],
    ["no browser headers, with a cookie", { cookie: "s=1" }],
  ])("refuses %s with a 403", async (_, headers) => {
    const result = requireSameOrigin(post(headers), OWN);
    expect(result).toBeInstanceOf(Response);
    expect(result!.status).toBe(403);
    expect(await result!.json()).toEqual({
      error: "forbidden",
      message: "Cross-origin requests are not allowed",
    });
  });

  test.each([
    ["our own origin", { origin: OWN }],
    ["no Origin, same-origin", { "sec-fetch-site": "same-origin" }],
    ["only our own Referer", { referer: `${OWN}/notebooks/x`, cookie: "s=1" }],
    // No header and no cookie: not a browser on a user's behalf; the session check
    // answers (401).
    ["no browser headers and no cookie", {}],
  ])("accepts %s", (_, headers) => {
    expect(requireSameOrigin(post(headers), OWN)).toBeNull();
  });

  test("by default the origin is BETTER_AUTH_URL's", () => {
    const own = new URL(process.env.BETTER_AUTH_URL!).origin;
    expect(requireSameOrigin(post({ origin: own }))).toBeNull();
    expect(requireSameOrigin(post({ origin: "https://evil.example" }))?.status).toBe(403);
  });
});
