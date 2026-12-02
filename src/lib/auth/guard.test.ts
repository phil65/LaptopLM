import { describe, expect, mock, test } from "bun:test";

import { eq, like } from "drizzle-orm";

import { getDb, schema } from "@/lib/db";

import { guardAuthHandler, isAllowedAuthRequest, MAX_AUTH_BODY_BYTES } from "./guard";
import { createAuth } from "./server";

const BASE_URL = "http://localhost:3000";

// Its own instance (as server.test.ts): a guest limit that never gets in the way.
const auth = createAuth(
  {
    BETTER_AUTH_SECRET: crypto.randomUUID() + crypto.randomUUID(),
    BETTER_AUTH_URL: BASE_URL,
    GITHUB_CLIENT_ID: "test-client-id",
    GITHUB_CLIENT_SECRET: "test-client-secret",
    GUEST_SIGNINS_PER_HOUR: 1000,
  },
  getDb(),
);
const handler = guardAuthHandler(auth.handler);

function randomIp(): string {
  const [a = 0, b = 0, c = 0] = crypto.getRandomValues(new Uint8Array(3));
  return `10.${a}.${b}.${c}`;
}

function cookieOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((header) => header.split(";")[0])
    .join("; ");
}

// As the browser sends it: same origin, JSON.
function post(path: string, body: string, headers: Record<string, string> = {}) {
  return new Request(`${BASE_URL}/api/auth${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: BASE_URL,
      "x-forwarded-for": headers["x-forwarded-for"] ?? randomIp(),
      ...headers,
    },
    body,
  });
}

async function signInGuest(): Promise<{ id: string; cookie: string }> {
  const response = await handler(post("/sign-in/anonymous", "{}"));
  expect(response.status).toBe(200);
  const { user } = (await response.json()) as { user: { id: string } };
  return { id: user.id, cookie: cookieOf(response) };
}

describe("isAllowedAuthRequest", () => {
  test.each([
    ["POST", "/api/auth/sign-in/anonymous"],
    ["POST", "/api/auth/sign-in/social"],
    ["POST", "/api/auth/sign-out"],
    ["GET", "/api/auth/callback/github"],
    ["GET", "/api/auth/error"],
  ])("%s %s gets through", (method, path) => {
    expect(isAllowedAuthRequest(method, path)).toBe(true);
  });

  test.each([
    // Endpoints the app doesn't use (security review M7, AUTH-1, AUTH-5).
    ["POST", "/api/auth/update-user"],
    ["POST", "/api/auth/delete-anonymous-user"],
    ["GET", "/api/auth/get-session"],
    ["GET", "/api/auth/list-sessions"],
    ["POST", "/api/auth/get-access-token"],
    ["GET", "/api/auth/list-accounts"],
    ["POST", "/api/auth/link-social"],
    ["GET", "/api/auth/ok"],
    // An allowed path with another method.
    ["GET", "/api/auth/sign-out"],
    ["POST", "/api/auth/callback/github"],
    ["HEAD", "/api/auth/callback/github"],
    // Other spellings of an allowed one.
    ["POST", "/api/auth/sign-in/anonymous/"],
    ["POST", "/api/auth/sign-in/%61nonymous"],
    ["POST", "/api/auth/Sign-in/anonymous"],
    ["POST", "/api/auth"],
    ["POST", "/api/authsign-out"],
  ])("%s %s is refused", (method, path) => {
    expect(isAllowedAuthRequest(method, path)).toBe(false);
  });
});

describe("guardAuthHandler", () => {
  test("a guest signs in and out through it", async () => {
    const guest = await signInGuest();
    const session = await auth.api.getSession({
      headers: new Headers({ cookie: guest.cookie }),
    });
    expect(session?.user.id).toBe(guest.id);

    const signOut = await handler(post("/sign-out", "{}", { cookie: guest.cookie }));
    expect(signOut.status).toBe(200);
    expect(
      await auth.api.getSession({ headers: new Headers({ cookie: guest.cookie }) }),
    ).toBeNull();
  });

  test("/update-user is refused: the name stays as it was (AUTH-1)", async () => {
    const guest = await signInGuest();
    const response = await handler(
      post("/update-user", JSON.stringify({ name: "x".repeat(1000) }), {
        cookie: guest.cookie,
      }),
    );
    expect(response.status).toBe(404);
    const [row] = await getDb()
      .select({ name: schema.user.name })
      .from(schema.user)
      .where(eq(schema.user.id, guest.id));
    expect(row?.name).not.toBe("x".repeat(1000));
  });

  test("/delete-anonymous-user is refused: the guest stays (AUTH-5)", async () => {
    const guest = await signInGuest();
    const response = await handler(
      post("/delete-anonymous-user", "{}", { cookie: guest.cookie }),
    );
    expect(response.status).toBe(404);
    const rows = await getDb()
      .select({ id: schema.user.id })
      .from(schema.user)
      .where(eq(schema.user.id, guest.id));
    expect(rows).toHaveLength(1);
  });

  test("/get-session doesn't hand the session token to a script", async () => {
    const guest = await signInGuest();
    const response = await handler(
      new Request(`${BASE_URL}/api/auth/get-session`, {
        headers: { cookie: guest.cookie },
      }),
    );
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain(
      guest.cookie.split("=")[1]!.split(".")[0],
    );
  });

  test("an unknown path writes no rate-limit row (AUTH-5)", async () => {
    const marker = `/probe-${crypto.randomUUID()}`;
    const response = await handler(
      new Request(`${BASE_URL}/api/auth${marker}`, {
        headers: { "x-forwarded-for": randomIp() },
      }),
    );
    expect(response.status).toBe(404);
    const rows = await getDb()
      .select({ key: schema.rateLimit.key })
      .from(schema.rateLimit)
      .where(like(schema.rateLimit.key, `%${marker}%`));
    expect(rows).toEqual([]);
  });

  test("a body over the cap is refused before Better Auth reads it (AUTH-2)", async () => {
    const inner = mock((_request: Request) => Promise.resolve(new Response("reached")));
    const guarded = guardAuthHandler(inner);
    const large = "x".repeat(MAX_AUTH_BODY_BYTES + 1);

    // With a Content-Length: refused without reading.
    const declared = await guarded(post("/sign-out", large));
    expect(declared.status).toBe(413);
    expect(await declared.json()).toEqual({
      error: "too-large",
      message: "The request is too large",
    });

    // Chunked, no Content-Length: refused once the bytes pass the cap.
    const bytes = new TextEncoder().encode(large);
    const chunked = new Request(`${BASE_URL}/api/auth/sign-out`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE_URL },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          for (let at = 0; at < bytes.length; at += 1024) {
            controller.enqueue(bytes.subarray(at, at + 1024));
          }
          controller.close();
        },
      }),
    });
    expect(chunked.headers.get("content-length")).toBeNull();
    expect((await guarded(chunked)).status).toBe(413);
    expect(inner).not.toHaveBeenCalled();
  });

  test("a body up to the cap reaches Better Auth whole", async () => {
    const inner = mock(async (request: Request) => new Response(await request.text()));
    const body = JSON.stringify({ pad: "x".repeat(MAX_AUTH_BODY_BYTES - 20) });
    expect(body.length).toBeLessThanOrEqual(MAX_AUTH_BODY_BYTES);
    const response = await guardAuthHandler(inner)(post("/sign-in/social", body));
    expect(await response.text()).toBe(body);
    const [request] = inner.mock.calls[0]!;
    expect(request.headers.get("content-length")).toBe(String(body.length));
    expect(request.headers.get("origin")).toBe(BASE_URL);
  });

  test("a GET goes through as it is", async () => {
    const inner = mock((_request: Request) => Promise.resolve(new Response("reached")));
    const request = new Request(`${BASE_URL}/api/auth/callback/github?code=x&state=y`);
    await guardAuthHandler(inner)(request);
    expect(inner).toHaveBeenCalledWith(request);
  });
});
