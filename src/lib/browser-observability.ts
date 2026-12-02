// Errors, sessions and Web Vitals from the browser to Rustrak (Sentry protocol), sent to
// our own server, which forwards them (src/instrumentation.ts): Rustrak is reachable only
// inside the owner's tailnet, and the browser talks to no one but us (the CSP's
// `connect-src 'self'`). Not `server-only`: src/instrumentation-client.ts runs it in the
// browser. It holds no secret: the DSN's key is public by design (it only lets you send
// events, and here only through our tunnel).
import type { Breadcrumb, BrowserOptions, Event } from "@sentry/nextjs";

/**
 * Where the browser posts its envelopes, and the server takes them (serveTunnelIntegration,
 * ahead of Next.js and its proxy). A fixed path, not the DSN-derived one of `tunnel: true`,
 * so Caddy can cap its bodies (Caddyfile.laptoplm). Short and plain: filter lists block
 * paths that name Sentry.
 */
export const TUNNEL_PATH = "/api/e";

type TransactionEvent = Event & { type: "transaction" };

export interface BrowserSentryEnv {
  /** NEXT_PUBLIC_SENTRY_DSN: the server's SENTRY_DSN, inlined at build time. */
  dsn: string | undefined;
  /** NEXT_PUBLIC_APP_COMMIT: the deployed commit, the server's release (APP_COMMIT). */
  release: string | undefined;
  /** NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE: the share of page loads and navigations. */
  tracesSampleRate: string | undefined;
  production: boolean;
}

// Every page load and navigation by default: a handful of users, every trace counts (the
// owner, as for the server's AI traces). Lower it with the build setting; a value that
// isn't a share from 0 to 1 means the default.
export function browserTracesSampleRate(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 1;
  const rate = Number(value);
  return Number.isFinite(rate) && rate >= 0 && rate <= 1 ? rate : 1;
}

// Undefined without a DSN: then the SDK isn't initialised and nothing is sent.
export function browserSentryOptions(env: BrowserSentryEnv): BrowserOptions | undefined {
  if (!env.dsn) return undefined;
  return {
    dsn: env.dsn,
    // As the server names them (src/lib/observability.ts).
    environment: env.production ? "production" : "development",
    ...(env.release ? { release: env.release } : {}),
    tunnel: { path: TUNNEL_PATH },
    // Page loads and navigations, with their Web Vitals.
    tracesSampleRate: browserTracesSampleRate(env.tracesSampleRate),
    // No trace headers on our own requests either: the server decides its sampling by
    // itself (src/lib/observability.ts), and a fetch elsewhere needs none of our IDs.
    tracePropagationTargets: [],
    // Nothing about the user beyond the browser's name: no IP, cookies, headers, bodies or
    // query strings. No session replay (not in the default integrations).
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
    },
    beforeSend: scrubBrowserEvent,
    beforeSendTransaction: scrubBrowserTransaction,
    beforeBreadcrumb: scrubBrowserBreadcrumb,
  };
}

/** A URL without its query string and fragment: they carry codes, tokens, search terms. */
export function withoutQuery(url: string): string {
  const end = url.search(/[?#]/);
  return end === -1 ? url : url.slice(0, end);
}

// The SDK's own filters (dataCollection) come first; this is the last step before an
// event leaves the page, should one of them miss a field.
export function scrubBrowserEvent<T extends Event>(event: T): T {
  delete event.user;
  const { request } = event;
  if (request) {
    delete request.cookies;
    delete request.data;
    delete request.query_string;
    if (request.url) request.url = withoutQuery(request.url);
    // The page's referrer can be another site's URL, or ours with a query (an OAuth
    // callback's code): only the browser's name stays.
    if (request.headers) {
      const agent = request.headers["User-Agent"] ?? request.headers["user-agent"];
      request.headers = agent ? { "User-Agent": agent } : {};
    }
  }
  if (event.transaction) event.transaction = withoutQuery(event.transaction);
  if (event.breadcrumbs) {
    event.breadcrumbs = event.breadcrumbs.flatMap((breadcrumb) => {
      const kept = scrubBrowserBreadcrumb(breadcrumb);
      return kept ? [kept] : [];
    });
  }
  return event;
}

// What a page logs can quote a source, a note or a model's answer; the error itself
// says enough.
const DROPPED_CATEGORIES = new Set(["console"]);

/** Breadcrumbs: no console messages, URLs (fetches, navigations) without queries. */
export function scrubBrowserBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb | null {
  if (breadcrumb.category && DROPPED_CATEGORIES.has(breadcrumb.category)) return null;
  const data = breadcrumb.data;
  if (data) {
    for (const key of ["url", "from", "to"]) {
      const value = data[key];
      if (typeof value === "string") data[key] = withoutQuery(value);
    }
    for (const key of ["http.query", "http.fragment", "url.query", "url.fragment"]) {
      delete data[key];
    }
  }
  return breadcrumb;
}

// Span attributes that name a URL, and those that hold only its query.
const URL_ATTRIBUTES = ["url", "url.full", "http.url", "http.target", "url.path"];
const QUERY_ATTRIBUTES = ["http.query", "http.fragment", "url.query", "url.fragment"];

function scrubSpanData(data: Record<string, unknown> | undefined): void {
  if (!data) return;
  for (const key of QUERY_ATTRIBUTES) delete data[key];
  for (const key of URL_ATTRIBUTES) {
    const value = data[key];
    if (typeof value === "string") data[key] = withoutQuery(value);
  }
}

/** A page load or navigation: scrubBrowserEvent, and each span's URLs without queries. */
export function scrubBrowserTransaction(event: TransactionEvent): TransactionEvent {
  scrubBrowserEvent(event);
  scrubSpanData(event.contexts?.trace?.data);
  for (const span of event.spans ?? []) {
    scrubSpanData(span.data);
    // "GET /api/…?q=…" for fetches, a resource's URL for resource spans.
    if (span.description) span.description = span.description.replace(/[?#]\S*/, "");
  }
  return event;
}
