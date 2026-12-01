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
// speaks for the browser. A request with neither isn't from a browser (curl, a script),
// and so carries no cookie a foreign page could have made it send.
// `const refused = requireSameOrigin(request); if (refused) return refused;`
export function requireSameOrigin(
  request: Request,
  ownOrigin: string = new URL(authEnv().BETTER_AUTH_URL).origin,
): Response | null {
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  const allowed =
    origin === null ? site === null || site === "same-origin" : origin === ownOrigin;
  if (allowed) return null;
  return Response.json(
    { error: "forbidden", message: "Cross-origin requests are not allowed" },
    { status: 403 },
  );
}
