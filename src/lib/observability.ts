// Error reporting to Rustrak (Sentry protocol), server side only: the tracker is in the
// owner's tailnet, browsers can't reach it. The app (src/instrumentation.ts) and the
// worker (src/worker/index.ts) init their SDK with these options.
import "server-only";

import type { Breadcrumb, Event } from "@sentry/nextjs";

import type { observabilityEnv } from "./env";

export interface SentryOptions {
  dsn: string;
  environment: "production" | "development";
  release?: string;
  sendDefaultPii: false;
  beforeSend: typeof scrubEvent;
  beforeSendTransaction: typeof scrubEvent;
  beforeBreadcrumb: typeof scrubBreadcrumb;
}

// Undefined without a DSN: then no SDK is initialised and nothing leaves the process.
// No tracesSampleRate: tracing stays off, only errors (and release sessions) are sent.
export function sentryOptions(
  env: ReturnType<typeof observabilityEnv>,
): SentryOptions | undefined {
  if (!env.SENTRY_DSN) return undefined;
  return {
    dsn: env.SENTRY_DSN,
    environment: env.NODE_ENV === "production" ? "production" : "development",
    ...(env.APP_COMMIT ? { release: env.APP_COMMIT } : {}),
    sendDefaultPii: false,
    beforeSend: scrubEvent,
    beforeSendTransaction: scrubEvent,
    beforeBreadcrumb: scrubBreadcrumb,
  };
}

// Everything else goes: cookies, authorization, client IPs (x-forwarded-for, x-real-ip),
// and whatever a proxy adds. The text of an event is enough to find a bug.
const KEPT_HEADERS = new Set(["user-agent", "content-type", "accept", "referer", "host"]);

// Query strings carry OAuth codes and states (/api/auth/callback/github?code=…), tokens
// and search terms.
export function withoutQuery(url: string): string {
  const end = url.search(/[?#]/);
  return end === -1 ? url : url.slice(0, end);
}

// sendDefaultPii: false still sends the request's headers, its URL with the query, and
// Next's request path; this is the last step before an event leaves the process.
export function scrubEvent<T extends Event>(event: T): T {
  const { request } = event;
  if (request) {
    delete request.cookies;
    delete request.data;
    delete request.query_string;
    delete request.env;
    if (request.url) request.url = withoutQuery(request.url);
    if (request.headers) {
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(request.headers)) {
        const key = name.toLowerCase();
        if (!KEPT_HEADERS.has(key)) continue;
        headers[key] = key === "referer" ? withoutQuery(value) : value;
      }
      request.headers = headers;
    }
  }
  if (event.user) {
    delete event.user.ip_address;
  }
  const nextjs = event.contexts?.nextjs;
  if (nextjs && typeof nextjs.request_path === "string") {
    nextjs.request_path = withoutQuery(nextjs.request_path);
  }
  if (event.breadcrumbs) event.breadcrumbs = event.breadcrumbs.map(scrubBreadcrumb);
  return event;
}

// HTTP breadcrumbs (fetch, http) record the URLs the server called.
export function scrubBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb {
  const data = breadcrumb.data;
  if (data) {
    if (typeof data.url === "string") data.url = withoutQuery(data.url);
    // Older and newer attribute names; the SDK masks the values, not the parameters.
    for (const key of ["http.query", "http.fragment", "url.query", "url.fragment"]) {
      delete data[key];
    }
  }
  return breadcrumb;
}
