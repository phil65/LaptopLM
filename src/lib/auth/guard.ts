import "server-only";

import { BodyTooLargeError, readCappedBody } from "@/lib/http/body";

import { movedSessionCookie } from "./cookies";

// In front of Better Auth's catch-all route (src/app/api/auth/[...all]/route.ts). Better
// Auth serves every endpoint of its core and plugins there, most of which the app never
// calls: /update-user would store a name of any length (loaded with every session after
// it), /delete-anonymous-user deletes a guest without the app's file cleanup,
// /get-access-token and /list-sessions hand tokens to scripts, and its rate limiter
// writes a row for any path, also an unknown one (security review M7, AUTH-1, AUTH-5).
// So only what the UI and GitHub use gets through, and a body only up to a cap: Better
// Auth parses a JSON body before an endpoint checks the session (AUTH-2).

export const AUTH_BASE_PATH = "/api/auth";

// Method and path below AUTH_BASE_PATH, as the request names them (Next has already
// collapsed `//`, `./` and `..`; an encoded or differently cased path doesn't match).
// The server reads sessions with auth.api.getSession, not over HTTP, and the client
// never subscribes to the session atom (no useSession), so /get-session isn't needed.
const ALLOWED = new Set([
  "POST /sign-in/anonymous",
  "POST /sign-in/social",
  "POST /sign-out",
  // GitHub's redirect back (a top-level GET; no form_post).
  "GET /callback/github",
  // Where Better Auth sends an OAuth error without an error callback URL.
  "GET /error",
]);

// The largest body the allowed endpoints take is /sign-in/social's: a provider and two
// callback URLs, well under 1 KB.
export const MAX_AUTH_BODY_BYTES = 16 * 1024;

export function isAllowedAuthRequest(method: string, pathname: string): boolean {
  if (!pathname.startsWith(`${AUTH_BASE_PATH}/`)) return false;
  return ALLOWED.has(`${method} ${pathname.slice(AUTH_BASE_PATH.length)}`);
}

type Handler = (request: Request) => Promise<Response>;

/** `handler` for the allowed requests only, each with its body read under the cap. */
export function guardAuthHandler(
  handler: Handler,
  // The clock for the old cookie's move (tests).
  now: () => number = Date.now,
): Handler {
  return async (request) => {
    if (!isAllowedAuthRequest(request.method, new URL(request.url).pathname)) {
      return Response.json({ error: "not-found" }, { status: 404 });
    }
    // A session cookie under its old name (./cookies.ts) is read under the current one:
    // these routes aren't behind the proxy, which moves it in the browser. Not set here:
    // Better Auth sets (or, signing out, clears) the current one itself.
    const moved = movedSessionCookie(request.headers.get("cookie"), now());
    const headers = new Headers(request.headers);
    if (moved) headers.set("cookie", moved.header);
    if (request.method === "GET") {
      return handler(moved ? new Request(request, { headers }) : request);
    }
    let body: Uint8Array<ArrayBuffer>;
    try {
      body = await readCappedBody(request, MAX_AUTH_BODY_BYTES);
    } catch (error) {
      if (!(error instanceof BodyTooLargeError)) throw error;
      return Response.json(
        { error: "too-large", message: "The request is too large" },
        { status: 413 },
      );
    }
    // The body is read now; Better Auth gets it from a request of its own.
    headers.delete("transfer-encoding");
    headers.set("content-length", String(body.byteLength));
    return handler(
      new Request(request.url, {
        method: request.method,
        headers,
        body: body.byteLength > 0 ? body : undefined,
        signal: request.signal,
      }),
    );
  };
}
