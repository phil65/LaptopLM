// Errors and traces to Rustrak (Sentry protocol), server side only: the tracker is in the
// owner's tailnet, browsers can't reach it. The app (src/instrumentation.ts) and the
// worker (src/worker/index.ts) init their SDK with these options.
import "server-only";

import type { Breadcrumb, Event, NodeOptions } from "@sentry/nextjs";

import type { observabilityEnv } from "./env";

type ObservabilityEnv = ReturnType<typeof observabilityEnv>;
type TracesSamplerSamplingContext = Parameters<
  NonNullable<NodeOptions["tracesSampler"]>
>[0];
export type TransactionEvent = Event & { type: "transaction" };

export interface SentryOptions {
  dsn: string;
  environment: "production" | "development";
  release?: string;
  sendDefaultPii: false;
  tracesSampler: (context: TracesSamplerSamplingContext) => number;
  traceLifecycle: "static";
  tracePropagationTargets: [];
  dataCollection: {
    userInfo: false;
    cookies: false;
    httpHeaders: { request: { allow: string[] }; response: false };
    httpBodies: [];
    urlQueryParams: false;
    databaseQueryData: false;
    queues: false;
    stackFrameVariables: false;
    genAI: { inputs: boolean; outputs: boolean };
    mcp: { inputs: false; outputs: false };
  };
  beforeSend: typeof scrubEvent;
  beforeSendTransaction: (event: TransactionEvent) => TransactionEvent;
  beforeBreadcrumb: typeof scrubBreadcrumb;
}

// Undefined without a DSN: then no SDK is initialised and nothing leaves the process (no
// errors, no traces).
export function sentryOptions(env: ObservabilityEnv): SentryOptions | undefined {
  if (!env.SENTRY_DSN) return undefined;
  const content = env.AI_TRACE_CONTENT;
  const rates = {
    ai: env.SENTRY_AI_TRACES_SAMPLE_RATE,
    other: env.SENTRY_TRACES_SAMPLE_RATE,
  };
  return {
    dsn: env.SENTRY_DSN,
    environment: env.NODE_ENV === "production" ? "production" : "development",
    ...(env.APP_COMMIT ? { release: env.APP_COMMIT } : {}),
    sendDefaultPii: false,
    // Its own decision for each request and job: a `sentry-trace` header from outside
    // mustn't switch tracing on for everything.
    tracesSampler: (context) => traceSampleRate(context, rates),
    // Whole transactions, not streamed spans: beforeSendTransaction (the scrubbing below)
    // only runs for those, and Rustrak keeps a transaction's user only so.
    traceLifecycle: "static",
    // No trace headers on outgoing requests: the model providers, docler and fetched
    // URLs don't need our trace IDs.
    tracePropagationTargets: [],
    // What the SDK collects in the first place (beforeSend* is the last step): no bodies
    // (prompts to the providers, uploads), cookies, query strings, SQL parameters, local
    // variables; the models' prompts and outputs only with AI_TRACE_CONTENT (createAi
    // also turns them off per call, src/lib/ai/telemetry.ts).
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: { request: { allow: [...KEPT_HEADERS] }, response: false },
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
      genAI: { inputs: content, outputs: content },
      mcp: { inputs: false, outputs: false },
    },
    beforeSend: scrubEvent,
    beforeSendTransaction: (event) => scrubTransaction(event, { content }),
    beforeBreadcrumb: scrubBreadcrumb,
  };
}

// The Vercel AI integration's own recording options, which outrank everything per call:
// the same as dataCollection.genAI.
export function aiIntegrationOptions(env: ObservabilityEnv): {
  recordInputs: boolean;
  recordOutputs: boolean;
} {
  return { recordInputs: env.AI_TRACE_CONTENT, recordOutputs: env.AI_TRACE_CONTENT };
}

// Routes whose requests make model calls (and so carry the answer's agent run): sampled
// with the AI rate, as the worker's jobs are. A request left out loses its model calls'
// spans, which are its children.
const AI_ROUTES = /^\/api\/notebooks\/[^/]+\/(chat|studio\/report)\/?$/;
// compose's healthcheck, every few seconds.
const NEVER = /^\/api\/health(\/|$)/;
// The worker's job transactions (src/worker/index.ts) and model calls outside any
// request or job.
const AI_OPS = /^(queue\.process|gen_ai\.)/;

type SamplingContext = Pick<TracesSamplerSamplingContext, "name" | "attributes"> & {
  normalizedRequest?: { url?: string };
};

export function traceSampleRate(
  context: SamplingContext,
  rates: { ai: number; other: number },
): number {
  const op = context.attributes?.["sentry.op"];
  if (typeof op === "string" && AI_OPS.test(op)) return rates.ai;
  const path = samplingPath(context);
  if (path === undefined) return rates.other;
  if (NEVER.test(path)) return 0;
  if (AI_ROUTES.test(path)) return rates.ai;
  return rates.other;
}

// The request's path: its URL, else its span's attributes or name ("POST /api/…").
function samplingPath(context: SamplingContext): string | undefined {
  const url = context.normalizedRequest?.url;
  if (url) {
    try {
      return new URL(url, "http://localhost").pathname;
    } catch {
      // the attributes then
    }
  }
  for (const key of ["url.path", "http.target", "http.route", "next.route"]) {
    const value = context.attributes?.[key];
    if (typeof value === "string") return withoutQuery(value);
  }
  return context.name.split(" ").find((part) => part.startsWith("/"));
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

// Span attributes that carry what users wrote or the models answered: the OpenTelemetry
// GenAI conventions' and the older Vercel AI ones. Dropped from every span unless
// AI_TRACE_CONTENT is on, whatever the SDK or the AI SDK decided per call.
const CONTENT_ATTRIBUTE =
  /^(gen_ai\.(input\.messages|output\.messages|system_instructions|request\.messages|response\.text|response\.tool_calls|prompt|completion|tool\.call\.(arguments|result)|tool\.(input|output)|tool\.definitions|embeddings\.input)|ai\.(prompt|response\.(text|object|toolCalls))|vercel\.ai\.(prompt|response\.(text|object|toolCalls))|ai\.toolCall\.(args|result))/;
// The URL attributes of HTTP spans: their query strings carry codes, tokens and search
// terms (as in scrubEvent).
const URL_ATTRIBUTES = ["url.full", "http.url", "url", "http.target", "next.url"];
const QUERY_ATTRIBUTES = ["url.query", "http.query", "url.fragment", "http.fragment"];

function scrubSpanData(
  data: Record<string, unknown> | undefined,
  content: boolean,
): void {
  if (!data) return;
  for (const key of Object.keys(data)) {
    if (!content && CONTENT_ATTRIBUTE.test(key)) delete data[key];
  }
  for (const key of QUERY_ATTRIBUTES) delete data[key];
  for (const key of URL_ATTRIBUTES) {
    const value = data[key];
    if (typeof value === "string") data[key] = withoutQuery(value);
  }
}

// An HTTP span's description names its URL: "GET https://host/path?query".
function scrubDescription(span: {
  op?: string;
  description?: string;
}): string | undefined {
  if (!span.op?.startsWith("http")) return span.description;
  return span.description?.replace(/[?#]\S*/, "");
}

/** scrubEvent, and for each span of the transaction its URLs and, by default, its text. */
export function scrubTransaction(
  event: TransactionEvent,
  options: { content: boolean },
): TransactionEvent {
  scrubEvent(event);
  if (event.transaction) event.transaction = withoutQuery(event.transaction);
  scrubSpanData(event.contexts?.trace?.data, options.content);
  for (const span of event.spans ?? []) {
    scrubSpanData(span.data, options.content);
    span.description = scrubDescription(span);
  }
  return event;
}
