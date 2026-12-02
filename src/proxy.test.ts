import { describe, expect, test } from "bun:test";

import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";

import { config, proxy, signedOutAction } from "./proxy";

// Never reach the proxy, so they are served signed out.
const PUBLIC = [
  "/sign-in",
  "/api/auth/x",
  "/api/auth/callback/github",
  "/api/health",
  "/api/e",
  "/_next/static/a.js",
  "/_next/image",
  "/favicon.ico",
  "/logo.svg",
  "/fonts/a.woff2",
  "/robots.txt",
];
// A static file's extension doesn't make a page or an API route public (a source's file
// name, a stored file's key).
const PAGES = [
  "/",
  "/notebooks/abc",
  "/notebooks/v1.0",
  "/notebooks/notes.txt",
  "/notebooks/abc/figure.png",
  "/sign-in-elsewhere",
  "/a.php",
];
const APIS = [
  "/api/healthy",
  "/api/ex",
  "/api/examples",
  "/api/other",
  "/api/notebooks/v1.0",
  "/api/files/a.png",
  "/api/notebooks/abc/sources/notes.txt",
  "/api/x.js",
  // Near the upload route, not it: still behind the proxy.
  "/api/notebooks/sources/upload",
  "/api/notebooks/a/b/sources/upload",
  "/api/notebooks/abc/sources/upload/x",
  "/api/notebooks/abc/sources/uploads",
  "/api/notebooks/abc/sources/upload.txt",
];
// Never reach the proxy, so Next doesn't buffer (and cut) their bodies; the route checks
// the session itself and answers 401.
const STREAMED = ["/api/notebooks/abc/sources/upload"];

describe("signedOutAction", () => {
  test.each(PAGES)("GET %s goes to /sign-in", (path) => {
    expect(signedOutAction("GET", path, false)).toBe("redirect");
    expect(signedOutAction("HEAD", path, false)).toBe("redirect");
  });

  test.each(APIS)("%s answers 401", (path) => {
    expect(signedOutAction("GET", path, false)).toBe("unauthorized");
    expect(signedOutAction("POST", path, false)).toBe("unauthorized");
  });

  // Server Action POSTs: requireUser() in the action answers them in a way the client
  // router understands; a 307 to an HTML page would not be.
  test.each(PAGES)("POST %s passes", (path) => {
    expect(signedOutAction("POST", path, false)).toBe("pass");
  });

  test.each(PUBLIC)("%s passes", (path) => {
    expect(signedOutAction("GET", path, false)).toBe("pass");
  });

  test.each(STREAMED)("%s passes, for the route to answer", (path) => {
    expect(signedOutAction("GET", path, false)).toBe("pass");
    expect(signedOutAction("POST", path, false)).toBe("pass");
  });

  test.each([...PAGES, ...APIS, ...PUBLIC, ...STREAMED])(
    "%s passes with a cookie",
    (path) => {
      expect(signedOutAction("GET", path, true)).toBe("pass");
      expect(signedOutAction("POST", path, true)).toBe("pass");
    },
  );
});

// The matcher is a literal Next reads at build time, so it can't reuse signedOutAction's
// patterns: this keeps the two in step.
describe("config.matcher", () => {
  test.each([...PAGES, ...APIS])("runs the proxy for %s", (url) => {
    expect(unstable_doesMiddlewareMatch({ config, url })).toBe(true);
  });

  test.each([...PUBLIC, ...STREAMED])("skips %s", (url) => {
    expect(unstable_doesMiddlewareMatch({ config, url })).toBe(false);
  });
});

describe("proxy", () => {
  // On the request's own origin: Next's adapter then sends it as a relative Location
  // (checked against the dev server; the adapter isn't part of this unit).
  test("redirects a page request without a session cookie", () => {
    const response = proxy(new NextRequest("http://internal:3000/notebooks/abc?x=1"));
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("http://internal:3000/sign-in");
  });

  test("answers an API request without a session cookie with 401", async () => {
    const response = proxy(new NextRequest("http://localhost:3000/api/other"));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });

  test.each([
    "better-auth.session_token",
    "__Host-better-auth.session_token",
    "__Secure-better-auth.session_token",
  ])("lets a request with %s through", (name) => {
    const request = new NextRequest("http://localhost:3000/", {
      headers: { cookie: `${name}=token` },
    });
    const response = proxy(request);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-middleware-next")).toBe("1");
  });
});
