import { getSessionCookie } from "better-auth/cookies";
import { NextResponse, type NextRequest } from "next/server";

// Reachable signed out: the sign-in page, Better Auth's routes (OAuth callbacks), the
// health check, Next's assets and static files by extension (`public/`). A dotted route
// like /notebooks/v1.0 stays protected, and so does everything under /api/ and
// /notebooks/ whatever its extension: a stored file's key or a source's name can end in
// .png or .txt.
const PUBLIC_PATH =
  /^\/(?:(?:sign-in|api\/auth|api\/health)(?:\/|$)|_next\/|favicon\.ico$)/;
const STATIC_FILE =
  /^\/(?!(?:api|notebooks)(?:\/|$)).*\.(?:png|jpe?g|svg|gif|webp|ico|css|js|map|txt|woff2?)$/;

export type SignedOutAction = "pass" | "redirect" | "unauthorized";

export function signedOutAction(
  method: string,
  pathname: string,
  hasCookie: boolean,
): SignedOutAction {
  if (hasCookie || PUBLIC_PATH.test(pathname) || STATIC_FILE.test(pathname))
    return "pass";
  if (pathname === "/api" || pathname.startsWith("/api/")) return "unauthorized";
  // Server Action POSTs (and any other non-GET): requireUser() there answers with a
  // redirect the client router follows; a 307 here would replay the POST at /sign-in.
  if (method !== "GET" && method !== "HEAD") return "pass";
  return "redirect";
}

// Only whether a session cookie exists (no database here): a stale or forged one gets
// through, and the page's requireUser() turns it away.
export function proxy(request: NextRequest) {
  // Finds the cookie under its plain and its __Secure- (HTTPS) name.
  const hasCookie = getSessionCookie(request) !== null;
  switch (signedOutAction(request.method, request.nextUrl.pathname, hasCookie)) {
    case "pass":
      return NextResponse.next();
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
  // The same paths as PUBLIC_PATH and STATIC_FILE (Next needs a literal); proxy.test.ts
  // checks both against one table.
  matcher: [
    "/((?!(?:sign-in|api/auth|api/health)(?:/|$)|_next/|favicon\\.ico$|(?!(?:api|notebooks)(?:/|$)).*\\.(?:png|jpe?g|svg|gif|webp|ico|css|js|map|txt|woff2?)$).*)",
  ],
};
