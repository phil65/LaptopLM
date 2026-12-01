import "server-only";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";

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
