import { describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";

import { getDb, schema } from "@/lib/db";
import { moveLegacySessionCookie } from "@/proxy";

import { guardAuthHandler } from "./guard";

import {
  LEGACY_SESSION_COOKIE,
  LEGACY_SESSION_COOKIE_UNTIL,
  SESSION_COOKIE,
} from "./cookies";
import { createAuth } from "./server";

function authAt(baseURL: string) {
  return createAuth(
    {
      BETTER_AUTH_SECRET: crypto.randomUUID() + crypto.randomUUID(),
      BETTER_AUTH_URL: baseURL,
      GITHUB_CLIENT_ID: "test-client-id",
      GITHUB_CLIENT_SECRET: "test-client-secret",
      GUEST_SIGNINS_PER_HOUR: 1000,
    },
    getDb(),
  );
}

// As production runs: BETTER_AUTH_URL is https.
const HTTPS = "https://laptoplm.example";
const auth = authAt(HTTPS);

function randomIp(): string {
  const [a = 0, b = 0, c = 0] = crypto.getRandomValues(new Uint8Array(3));
  return `10.${a}.${b}.${c}`;
}

function post(baseURL: string, path: string, body: unknown, cookie?: string) {
  return new Request(`${baseURL}/api/auth${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: baseURL,
      "x-forwarded-for": randomIp(),
      ...(cookie && { cookie }),
    },
    body: JSON.stringify(body),
  });
}

// name -> its Set-Cookie attributes, lower-cased.
function setCookies(response: Response): Map<string, { value: string; attrs: string[] }> {
  return new Map(
    response.headers.getSetCookie().map((header) => {
      const [pair = "", ...attrs] = header.split(";").map((part) => part.trim());
      const at = pair.indexOf("=");
      return [
        pair.slice(0, at),
        { value: pair.slice(at + 1), attrs: attrs.map((attr) => attr.toLowerCase()) },
      ];
    }),
  );
}

// What the browser accepts for a __Host- cookie: Secure, Path=/, no Domain.
function expectHostCookie(attrs: string[]) {
  expect(attrs).toContain("secure");
  expect(attrs).toContain("path=/");
  expect(attrs.some((attr) => attr.startsWith("domain="))).toBe(false);
  expect(attrs).toContain("httponly");
}

describe("over HTTPS (AUTH-6)", () => {
  test("a guest's session cookie is __Host-, and it resolves to the guest", async () => {
    const response = await auth.handler(post(HTTPS, "/sign-in/anonymous", {}));
    expect(response.status).toBe(200);
    const { user } = (await response.json()) as { user: { id: string } };
    const cookies = setCookies(response);
    expect([...cookies.keys()]).toEqual([SESSION_COOKIE]);
    expectHostCookie(cookies.get(SESSION_COOKIE)!.attrs);

    const cookie = `${SESSION_COOKIE}=${cookies.get(SESSION_COOKIE)!.value}`;
    const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
    expect(session?.user.id).toBe(user.id);
    // The name from before is no longer read.
    const legacy = `${LEGACY_SESSION_COOKIE}=${cookies.get(SESSION_COOKIE)!.value}`;
    expect(await auth.api.getSession({ headers: new Headers({ cookie: legacy }) })).toBe(
      null,
    );
  });

  test("GitHub sign-in's state cookie is __Host- too", async () => {
    const response = await auth.handler(
      post(HTTPS, "/sign-in/social", { provider: "github", callbackURL: "/" }),
    );
    expect(response.status).toBe(200);
    const cookies = setCookies(response);
    expect(cookies.size).toBeGreaterThan(0);
    for (const [name, { attrs }] of cookies) {
      expect(name.startsWith("__Host-")).toBe(true);
      expectHostCookie(attrs);
    }
  });

  test("over HTTP (development) the names stay plain", async () => {
    const http = authAt("http://localhost:3000");
    const response = await http.handler(
      post("http://localhost:3000", "/sign-in/anonymous", {}),
    );
    expect([...setCookies(response).keys()]).toEqual(["better-auth.session_token"]);
  });
});

// A guest signed in over HTTPS: their session cookie's value.
async function legacyCookie(): Promise<{ userId: string; value: string }> {
  const response = await auth.handler(post(HTTPS, "/sign-in/anonymous", {}));
  const { user } = (await response.json()) as { user: { id: string } };
  return { userId: user.id, value: setCookies(response).get(SESSION_COOKIE)!.value };
}

describe("the move from the old cookie name", () => {
  test("a session from before the deploy stays signed in", async () => {
    const { userId, value } = await legacyCookie();
    // Raw, as the browser sends it (URI-encoded by Better Auth).
    const request = new NextRequest(`${HTTPS}/`, {
      headers: { cookie: `theme=dark; ${LEGACY_SESSION_COOKIE}=${value}` },
    });
    const response = moveLegacySessionCookie(request, LEGACY_SESSION_COOKIE_UNTIL - 1);
    expect(response).not.toBeNull();

    // The page behind the proxy sees the current name.
    const forwarded = response!.headers.get("x-middleware-request-cookie")!;
    const session = await auth.api.getSession({
      headers: new Headers({ cookie: forwarded }),
    });
    expect(session?.user.id).toBe(userId);
    expect(forwarded).toContain("theme=dark");

    // The browser gets the current one and drops the old one.
    const cookies = setCookies(response!);
    expect(cookies.get(SESSION_COOKIE)?.value).toBe(value);
    expectHostCookie(cookies.get(SESSION_COOKIE)!.attrs);
    expect(cookies.get(LEGACY_SESSION_COOKIE)?.attrs).toContain("max-age=0");
    const browserCookie = `${SESSION_COOKIE}=${cookies.get(SESSION_COOKIE)!.value}`;
    const again = await auth.api.getSession({
      headers: new Headers({ cookie: browserCookie }),
    });
    expect(again?.user.id).toBe(userId);
  });

  test("a session cookie under the old name twice moves neither (one came from elsewhere)", async () => {
    const { value } = await legacyCookie();
    const request = new NextRequest(`${HTTPS}/`, {
      headers: {
        cookie: `${LEGACY_SESSION_COOKIE}=${value}; ${LEGACY_SESSION_COOKIE}=tossed.value`,
      },
    });
    expect(moveLegacySessionCookie(request, LEGACY_SESSION_COOKIE_UNTIL - 1)).toBeNull();
  });

  test("signing out with only the old cookie (a tab from before the deploy) revokes the session", async () => {
    const { userId, value } = await legacyCookie();
    const guarded = guardAuthHandler(auth.handler, () => LEGACY_SESSION_COOKIE_UNTIL - 1);
    const current = new Headers({ cookie: `${SESSION_COOKIE}=${value}` });
    expect((await auth.api.getSession({ headers: current }))?.user.id).toBe(userId);

    const response = await guarded(
      post(HTTPS, "/sign-out", {}, `${LEGACY_SESSION_COOKIE}=${value}`),
    );
    expect(response.status).toBe(200);
    // Revoked in the database: the old cookie, moved again later, signs nobody in.
    expect(await auth.api.getSession({ headers: current })).toBeNull();
  });

  test("nothing moves with the current cookie present, without the old one, or after the date", async () => {
    const { value } = await legacyCookie();
    const before = LEGACY_SESSION_COOKIE_UNTIL - 1;
    const both = new NextRequest(`${HTTPS}/`, {
      headers: { cookie: `${LEGACY_SESSION_COOKIE}=old; ${SESSION_COOKIE}=${value}` },
    });
    expect(moveLegacySessionCookie(both, before)).toBeNull();
    const none = new NextRequest(`${HTTPS}/`, { headers: { cookie: "theme=dark" } });
    expect(moveLegacySessionCookie(none, before)).toBeNull();
    const late = new NextRequest(`${HTTPS}/`, {
      headers: { cookie: `${LEGACY_SESSION_COOKIE}=${value}` },
    });
    expect(moveLegacySessionCookie(late, LEGACY_SESSION_COOKIE_UNTIL)).toBeNull();
  });
});

describe("GitHub's tokens (AUTH I-3)", () => {
  test("aren't stored when an account is created or updated", async () => {
    const context = await auth.$context;
    const { user } = await auth.api
      .signInAnonymous({ headers: new Headers() })
      .then((result) => ({ user: result!.user }));
    const created = await context.internalAdapter.createAccount({
      userId: user.id,
      providerId: "github",
      accountId: crypto.randomUUID(),
      accessToken: "gho_access",
      refreshToken: "ghr_refresh",
      idToken: "id-token",
      scope: "read:user,user:email",
    });
    const tokens = async () => {
      const [row] = await getDb()
        .select({
          accessToken: schema.account.accessToken,
          refreshToken: schema.account.refreshToken,
          idToken: schema.account.idToken,
          scope: schema.account.scope,
        })
        .from(schema.account)
        .where(eq(schema.account.id, created.id));
      return row;
    };
    expect(await tokens()).toEqual({
      accessToken: null,
      refreshToken: null,
      idToken: null,
      scope: "read:user,user:email",
    });

    // A later sign-in writes the fresh tokens (updateAccountOnSignIn).
    await context.internalAdapter.updateAccount(created.id, {
      accessToken: "gho_fresh",
      refreshToken: "ghr_fresh",
    });
    expect(await tokens()).toMatchObject({ accessToken: null, refreshToken: null });
  });
});
