import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { getAuth } from "./server";

// For server components, actions and route handlers. Reads the request's headers, so with
// Cache Components a page calls it inside a <Suspense> boundary.
export async function getSession() {
  // headers() first: during `next build` it ends the prerender here, before getAuth()
  // would read an environment the build doesn't have.
  const requestHeaders = await headers();
  return getAuth().api.getSession({ headers: requestHeaders });
}

export type Session = NonNullable<Awaited<ReturnType<typeof getSession>>>;

// The check that counts: the proxy only sees that some session cookie exists.
export async function requireUser(): Promise<Session["user"]> {
  const session = await getSession();
  if (!session) redirect("/sign-in");
  return session.user;
}
