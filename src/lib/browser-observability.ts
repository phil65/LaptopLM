// Errors, sessions and Web Vitals from the browser to Rustrak (Sentry protocol), sent to
// our own server, which forwards them (src/instrumentation.ts): Rustrak is reachable only
// inside the owner's tailnet, and the browser talks to no one but us (the CSP's
// `connect-src 'self'`). Not `server-only`: src/instrumentation-client.ts runs it in the
// browser. It holds no secret: the DSN's key is public by design (it only lets you send
// events, and here only through our tunnel).
import type { Breadcrumb, BrowserOptions, Event } from "@sentry/nextjs";

/**
 * Where the browser posts its envelopes, and our route forwards them (src/app/api/e,
 * src/lib/sentry-tunnel.ts). A fixed path, not the DSN-derived one of `tunnel: true`: the
 * route and Caddy's body cap (Caddyfile.laptoplm) need to know it. Short and plain: filter
 * lists block paths that name Sentry.
 */
export const TUNNEL_PATH = "/api/e";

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
    beforeSendSpan: scrubBrowserSpan,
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
  // The arguments of a wrapped browser callback (BrowserApiErrors): an element in them is
  // its selector.
  if (event.extra) event.extra = maskStrings(event.extra) as typeof event.extra;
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

/**
 * Breadcrumbs: no console messages, URLs (fetches, navigations) without queries, clicks
 * and inputs without attribute values.
 */
export function scrubBrowserBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb | null {
  if (breadcrumb.category && DROPPED_CATEGORIES.has(breadcrumb.category)) return null;
  if (breadcrumb.category?.startsWith("ui.") && breadcrumb.message) {
    breadcrumb.message = maskSelector(breadcrumb.message);
  }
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

type StreamedSpan = Parameters<NonNullable<BrowserOptions["beforeSendSpan"]>>[0];

// htmlTreeAsString's selectors (`ui.click` breadcrumbs, the Web Vitals' elements: LCP,
// CLS sources, the INP target) copy aria-label, title, alt and name, and here those hold
// notebook, source and note titles and file names (`Citation 1: <source>`): the
// attribute names stay, their values go.
const SELECTOR_ATTRIBUTE = /\[([\w-]+)="(?:[^"]|"(?!\]))*"\]/g;

export function maskSelector(text: string): string {
  return text.replaceAll(SELECTOR_ATTRIBUTE, "[$1]");
}

function maskStrings(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return maskSelector(value);
  if (depth > 5 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => maskStrings(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, maskStrings(item, depth + 1)]),
  );
}

// A URL in a span (a fetch's, a resource's, a script's `code.filepath`: the page's own
// URL for an inline script) without its query string and fragment.
const URL_LIKE = /^(?:[a-z][a-z\d+.-]*:\/\/|\/)/i;
const QUERY_ATTRIBUTE = /(?:^|\.)(?:query|fragment)$/;

function scrubText(value: string): string {
  return maskSelector(URL_LIKE.test(value) ? withoutQuery(value) : value);
}

/**
 * The last step for every span (page loads, navigations, their children, the Web Vitals):
 * the browser SDK streams spans, so beforeSendTransaction never runs. Query strings and
 * fragments go from URLs, attribute values from DOM selectors.
 */
export function scrubBrowserSpan(span: StreamedSpan): StreamedSpan {
  // "GET /api/…?q=…" for fetches, a selector for interactions.
  span.name = maskSelector(span.name.replace(/[?#]\S*/, ""));
  const attributes = span.attributes as Record<string, unknown>;
  for (const [key, value] of Object.entries(attributes)) {
    if (QUERY_ATTRIBUTE.test(key)) delete attributes[key];
    else if (typeof value === "string") attributes[key] = scrubText(value);
    else if (Array.isArray(value)) {
      attributes[key] = value.map((item) =>
        typeof item === "string" ? scrubText(item) : item,
      );
    }
  }
  return span;
}
