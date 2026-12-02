import { getSessionCookie } from "better-auth/cookies";
import { NextResponse, type NextRequest } from "next/server";

import {
  HOST_COOKIE_PREFIX,
  LEGACY_SESSION_COOKIE,
  LEGACY_SESSION_COOKIE_UNTIL,
  SESSION_COOKIE,
  SESSION_MAX_AGE_SECONDS,
} from "@/lib/auth/cookies";

// Reachable signed out: the sign-in page, Better Auth's routes (OAuth callbacks), the
// health check, Next's assets and static files by extension (`public/`). A dotted route
// like /notebooks/v1.0 stays protected, and so does everything under /api/ and
// /notebooks/ whatever its extension: a stored file's key or a source's name can end in
// .png or .txt.
const PUBLIC_PATH =
  /^\/(?:(?:sign-in|api\/auth|api\/health)(?:\/|$)|_next\/|favicon\.ico$)/;
const STATIC_FILE =
  /^\/(?!(?:api|notebooks)(?:\/|$)).*\.(?:png|jpe?g|svg|gif|webp|ico|css|js|map|txt|woff2?)$/;
// Routes that stream a large request body, kept away from the proxy: for a request the
// proxy runs on, Next buffers the body (to let both read it) and cuts it at
// `proxyClientMaxBodySize` (10 MB), so the route would see a truncated upload. Raising
// that limit would buffer every upload in memory instead. Each of these checks the
// session itself (requireApiUser, requireSameOrigin). A new one (a streamed import, say)
// goes here and into the matcher.
const STREAMED_BODY = [
  // POST /api/notebooks/[id]/sources/upload
  /^\/api\/notebooks\/[^/]+\/sources\/upload$/,
];

export type SignedOutAction = "pass" | "redirect" | "unauthorized";

export function signedOutAction(
  method: string,
  pathname: string,
  hasCookie: boolean,
): SignedOutAction {
  if (
    hasCookie ||
    PUBLIC_PATH.test(pathname) ||
    STATIC_FILE.test(pathname) ||
    STREAMED_BODY.some((route) => route.test(pathname))
  )
    return "pass";
  if (pathname === "/api" || pathname.startsWith("/api/")) return "unauthorized";
  // Server Action POSTs (and any other non-GET): requireUser() there answers with a
  // redirect the client router follows; a 307 here would replay the POST at /sign-in.
  if (method !== "GET" && method !== "HEAD") return "pass";
  return "redirect";
}

// A session cookie under its name from before AUTH-6 (src/lib/auth/cookies.ts) moves to
// the current one: in this request's headers, for the page or route behind the proxy,
// and in the browser. Until LEGACY_SESSION_COOKIE_UNTIL; null when there's nothing to do.
export function moveLegacySessionCookie(
  request: NextRequest,
  now: number = Date.now(),
): NextResponse | null {
  if (now >= LEGACY_SESSION_COOKIE_UNTIL) return null;
  const legacy = request.cookies.get(LEGACY_SESSION_COOKIE)?.value;
  if (!legacy || request.cookies.has(SESSION_COOKIE)) return null;
  // Appended, the others byte for byte (Better Auth reads only the current name). The
  // value as Better Auth wrote it: URI-encoded (Next decoded it).
  const headers = new Headers(request.headers);
  const cookie = `${SESSION_COOKIE}=${encodeURIComponent(legacy)}`;
  headers.set("cookie", `${request.headers.get("cookie")}; ${cookie}`);
  const response = NextResponse.next({ request: { headers } });
  const attributes = {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
  } as const;
  response.cookies.set(SESSION_COOKIE, legacy, {
    ...attributes,
    maxAge: SESSION_MAX_AGE_SECONDS,
  });
  response.cookies.set(LEGACY_SESSION_COOKIE, "", { ...attributes, maxAge: 0 });
  return response;
}

// Only whether a session cookie exists (no database here): a stale or forged one gets
// through, and the page's requireUser() turns it away.
export function proxy(request: NextRequest) {
  // Finds the cookie under its plain (HTTP), its __Host- (HTTPS) and its old __Secure-
  // name.
  const hasCookie =
    getSessionCookie(request) !== null ||
    getSessionCookie(request, { cookiePrefix: HOST_COOKIE_PREFIX }) !== null;
  switch (signedOutAction(request.method, request.nextUrl.pathname, hasCookie)) {
    case "pass":
      return moveLegacySessionCookie(request) ?? NextResponse.next();
    case "unauthorized":
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    case "redirect": {
      // On the request's own origin, which Next turns into a relative Location
      // (`/sign-in`), so whatever scheme or host Caddy hands us never reaches the browser.
      // A relative Location here would make Next's proxy adapter throw (Invalid URL).
      const url = request.nextUrl.clone();
      url.pathname = "/sign-in";
      url.search = "";
      return NextResponse.redirect(url);
    }
  }
}

export const config = {
  // The same paths as PUBLIC_PATH, STATIC_FILE and STREAMED_BODY (Next needs a literal);
  // proxy.test.ts checks both against one table.
  matcher: [
    "/((?!(?:sign-in|api/auth|api/health)(?:/|$)|_next/|favicon\\.ico$|api/notebooks/[^/]+/sources/upload$|(?!(?:api|notebooks)(?:/|$)).*\\.(?:png|jpe?g|svg|gif|webp|ico|css|js|map|txt|woff2?)$).*)",
  ],
};
