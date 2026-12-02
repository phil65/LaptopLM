import "server-only";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";

import { authEnv } from "@/lib/env";

import { getAuth } from "./server";

// For server components, actions and route handlers. Reads the request's headers, so with
// Cache Components a page calls it inside a <Suspense> boundary. Once per request: a page
// has several boundaries that each need the user (React's cache() is per render).
export const getSession = cache(async () => {
  // headers() first: during `next build` it ends the prerender here, before getAuth()
  // would read an environment the build doesn't have.
  const requestHeaders = await headers();
  return getAuth().api.getSession({ headers: requestHeaders });
});

export type Session = NonNullable<Awaited<ReturnType<typeof getSession>>>;

// The check that counts: the proxy only sees that some session cookie exists. For pages
// and Server Actions (the client router follows the redirect); route handlers use
// requireApiUser().
export async function requireUser(): Promise<Session["user"]> {
  const session = await getSession();
  if (!session) redirect("/sign-in");
  return session.user;
}

// For route handlers: a 401 the client's fetch can act on, where requireUser()'s redirect
// would be followed (a POST replayed at /sign-in). Pages and Server Actions use
// requireUser(). `const user = await requireApiUser(); if (user instanceof Response)
// return user;`
export async function requireApiUser(): Promise<Session["user"] | Response> {
  const session = await getSession();
  if (!session) return Response.json({ error: "unauthorized" }, { status: 401 });
  return session.user;
}

// Defense in depth against CSRF for mutating route handlers (POST, PUT, PATCH, DELETE),
// next to the session cookie's SameSite=Lax: a multipart POST is a "simple" request, so
// a page elsewhere could send one with the cookie in an older or unusual browser. Our
// origin is BETTER_AUTH_URL's, not the request's Host (a proxy may rewrite it, and the
// client controls it). Browsers send Origin with every POST; without it Sec-Fetch-Site
// speaks for the browser, and without both the Referer (as Better Auth's own check
// does). A request with none of them is refused when it carries a cookie: that's the
// browser (or a header-stripping proxy) this check is for, and every such route needs
// the session cookie anyway (security review M7, Gemini auth #5). Without a cookie it
// isn't a browser's on a user's behalf (curl, a script); the session check answers it.
// `const refused = requireSameOrigin(request); if (refused) return refused;`
export function requireSameOrigin(
  request: Request,
  ownOrigin: string = new URL(authEnv().BETTER_AUTH_URL).origin,
): Response | null {
  const origin = request.headers.get("origin");
  if (origin !== null) return origin === ownOrigin ? null : forbidden();
  const site = request.headers.get("sec-fetch-site");
  if (site !== null) return site === "same-origin" ? null : forbidden();
  const referer = request.headers.get("referer");
  if (referer !== null) return refererOrigin(referer) === ownOrigin ? null : forbidden();
  return request.headers.has("cookie") ? forbidden() : null;
}

function refererOrigin(referer: string): string | null {
  try {
    return new URL(referer).origin;
  } catch {
    return null;
  }
}

function forbidden(): Response {
  return Response.json(
    { error: "forbidden", message: "Cross-origin requests are not allowed" },
    { status: 403 },
  );
}
