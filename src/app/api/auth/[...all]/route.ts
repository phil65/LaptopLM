import { toNextJsHandler } from "better-auth/next-js";

import { getAuth } from "@/lib/auth/server";

// Looked up per request: building the auth instance at import time would read the
// environment during `next build`. Nothing here is prerendered: a catch-all without
// generateStaticParams runs per request (and Better Auth reads the request right away).
const handler = (request: Request) => getAuth().handler(request);

export const { GET, POST, PATCH, PUT, DELETE } = toNextJsHandler(handler);
