import { guardAuthHandler } from "@/lib/auth/guard";
import { getAuth } from "@/lib/auth/server";

// Looked up per request: building the auth instance at import time would read the
// environment during `next build`. Nothing here is prerendered: a catch-all without
// generateStaticParams runs per request (and Better Auth reads the request right away).
// Only the endpoints the app uses, with a capped body (src/lib/auth/guard.ts); the
// allowed ones are GETs and POSTs, so other methods get Next's 405.
const handler = guardAuthHandler((request) => getAuth().handler(request));

export const GET = handler;
export const POST = handler;
