import { describe, expect, test } from "bun:test";

import { betterAuth } from "better-auth";
import { eq, inArray } from "drizzle-orm";

import { getDb, schema } from "@/lib/db";

import { authOptions, createAuth } from "./server";

const BASE_URL = "http://localhost:3000";
const LIMIT = 5;

// Its own instance rather than getAuth(): authEnv() caches the first environment it sees,
// and this file needs a low guest limit without changing it for other files.
const auth = createAuth(
  {
    BETTER_AUTH_SECRET: crypto.randomUUID() + crypto.randomUUID(),
    BETTER_AUTH_URL: BASE_URL,
    GITHUB_CLIENT_ID: "test-client-id",
    GITHUB_CLIENT_SECRET: "test-client-secret",
    GUEST_SIGNINS_PER_HOUR: LIMIT,
  },
  getDb(),
);

// The test database lives for the whole run, so each test signs in from its own address.
function randomIp(): string {
  const [a = 0, b = 0, c = 0] = crypto.getRandomValues(new Uint8Array(3));
  return `10.${a}.${b}.${c}`;
}

// The Cookie header a browser would send after this response.
function cookieOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((header) => header.split(";")[0])
    .join("; ");
}

// Through the handler, as the browser does: `auth.api.*` calls skip rate limiting.
function guestSignIn(ip: string): Promise<Response> {
  return auth.handler(
    new Request(`${BASE_URL}/api/auth/sign-in/anonymous`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: BASE_URL,
        "x-forwarded-for": ip,
      },
      body: "{}",
    }),
  );
}

test("a guest sign-in creates an anonymous user", async () => {
  const result = await auth.api.signInAnonymous({ headers: new Headers() });
  expect(result?.token).toBeString();

  const [row] = await getDb()
    .select({ isAnonymous: schema.user.isAnonymous })
    .from(schema.user)
    .where(eq(schema.user.id, result!.user.id));
  expect(row?.isAnonymous).toBe(true);
});

test("the session cookie of a guest sign-in resolves to that user", async () => {
  const response = await guestSignIn(randomIp());
  expect(response.status).toBe(200);
  const { user } = (await response.json()) as { user: { id: string } };

  const session = await auth.api.getSession({
    headers: new Headers({ cookie: cookieOf(response) }),
  });
  expect(session?.user.id).toBe(user.id);
  expect(session?.user.isAnonymous).toBe(true);
});

test("guest sign-ins are limited per IP and hour", async () => {
  const ip = randomIp();
  for (let i = 0; i < LIMIT; i++) {
    expect((await guestSignIn(ip)).status).toBe(200);
  }

  const refused = await guestSignIn(ip);
  expect(refused.status).toBe(429);
  // About an hour. Better Auth counts the window from the last allowed request.
  expect(Number(refused.headers.get("x-retry-after"))).toBeGreaterThan(3500);

  // Another address has its own budget.
  expect((await guestSignIn(randomIp())).status).toBe(200);
});

test("the limit is kept in the database", async () => {
  const ip = randomIp();
  await guestSignIn(ip);

  const [row] = await getDb()
    .select({ count: schema.rateLimit.count })
    .from(schema.rateLimit)
    .where(eq(schema.rateLimit.key, `${ip}|/sign-in/anonymous`));
  expect(row?.count).toBe(1);
});

test("a forwarded chain isn't trusted as a client address", async () => {
  // Caddy replaces the header with one address. A list didn't come from Caddy, so it goes
  // into one shared bucket (127.0.0.1 in tests, "no-trusted-ip" in production), not a
  // fresh one per made-up address.
  const chains = Array.from({ length: LIMIT + 1 }, () => [randomIp(), randomIp()]);
  const statuses: number[] = [];
  for (const chain of chains) statuses.push((await guestSignIn(chain.join(", "))).status);
  expect(statuses.at(-1)).toBe(429);

  const keys = chains.flat().map((ip) => `${ip}|/sign-in/anonymous`);
  const rows = await getDb()
    .select({ key: schema.rateLimit.key })
    .from(schema.rateLimit)
    .where(inArray(schema.rateLimit.key, keys));
  expect(rows).toHaveLength(0);
});

test("IPv6 addresses in one /56 share a budget, across its /64s (AUTH-3)", async () => {
  const [a = 0, b = 0] = crypto.getRandomValues(new Uint16Array(2));
  const high = b & 0xff00;
  const net = (low: number) => `2001:db8:${a.toString(16)}:${(high | low).toString(16)}`;
  for (let i = 0; i < LIMIT; i++) {
    // A /64 of its own each time, all in the same /56.
    expect((await guestSignIn(`${net(i)}::1`)).status).toBe(200);
  }
  expect((await guestSignIn(`${net(0xff)}:ffff:ffff:ffff:ffff`)).status).toBe(429);

  // The neighbouring /56 is another network.
  const next = `2001:db8:${a.toString(16)}:${((high + 0x100) % 0x10000).toString(16)}::1`;
  expect((await guestSignIn(next)).status).toBe(200);
});

test("concurrent guest sign-ins from one IP can't overshoot the limit", async () => {
  const ip = randomIp();
  const responses = await Promise.all(
    Array.from({ length: 4 * LIMIT }, () => guestSignIn(ip)),
  );
  const statuses = responses.map((response) => response.status);
  expect(statuses.filter((status) => status === 200)).toHaveLength(LIMIT);
  expect(statuses.filter((status) => status === 429)).toHaveLength(3 * LIMIT);
});

// A stale /sign-in tab's "Try as guest" must not replace a signed-in account with an
// empty guest. Email and password stand in for GitHub (no github.com in tests), as in
// link.test.ts.
describe("a guest sign-in over a session", () => {
  const withAccounts = betterAuth({
    ...authOptions(
      {
        BETTER_AUTH_SECRET: crypto.randomUUID() + crypto.randomUUID(),
        BETTER_AUTH_URL: BASE_URL,
        GITHUB_CLIENT_ID: "test-client-id",
        GITHUB_CLIENT_SECRET: "test-client-secret",
        GUEST_SIGNINS_PER_HOUR: 1000,
      },
      getDb(),
    ),
    emailAndPassword: { enabled: true },
  });

  function post(path: string, body: object, cookie?: string): Promise<Response> {
    return withAccounts.handler(
      new Request(`${BASE_URL}/api/auth${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: BASE_URL,
          "x-forwarded-for": randomIp(),
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      }),
    );
  }

  test("is refused for a signed-in account, which stays signed in", async () => {
    const signUp = await post("/sign-up/email", {
      email: `${crypto.randomUUID()}@test.invalid`,
      password: crypto.randomUUID(),
      name: "Ada",
    });
    expect(signUp.status).toBe(200);
    const { user } = (await signUp.json()) as { user: { id: string } };
    const cookie = cookieOf(signUp);

    const refused = await post("/sign-in/anonymous", {}, cookie);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: "ALREADY_SIGNED_IN" });
    expect(refused.headers.getSetCookie()).toEqual([]);

    const session = await withAccounts.api.getSession({
      headers: new Headers({ cookie }),
    });
    expect(session?.user.id).toBe(user.id);
    expect(session?.user.isAnonymous).toBeFalsy();
  });

  test("a guest gets the plugin's own answer", async () => {
    const guest = await post("/sign-in/anonymous", {});
    expect(guest.status).toBe(200);
    const again = await post("/sign-in/anonymous", {}, cookieOf(guest));
    expect(again.status).toBe(400);
    expect(await again.json()).toMatchObject({
      code: "ANONYMOUS_USERS_CANNOT_SIGN_IN_AGAIN_ANONYMOUSLY",
    });
  });

  test("a forged session cookie doesn't stop it", async () => {
    const response = await post(
      "/sign-in/anonymous",
      {},
      "better-auth.session_token=forged.token",
    );
    expect(response.status).toBe(200);
  });
});
