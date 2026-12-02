import { describe, expect, test } from "bun:test";

import type { ErrorEvent } from "@sentry/nextjs";

import {
  aiIntegrationOptions,
  scrubBreadcrumb,
  scrubError,
  scrubEvent,
  scrubTransaction,
  sentryOptions,
  traceSampleRate,
  tracesModelCalls,
  withoutQuery,
  type TransactionEvent,
} from "./observability";

const dsn = "http://key@rustrak:8080/3";

type Env = Parameters<typeof sentryOptions>[0];
const TRACING = {
  SENTRY_AI_TRACES_SAMPLE_RATE: 1,
  SENTRY_TRACES_SAMPLE_RATE: 0.1,
  AI_TRACE_CONTENT: false,
};
const env = (values: Partial<Env>): Env => ({ ...TRACING, ...values });

test("no DSN, no reporting and no tracing", () => {
  expect(
    sentryOptions(env({ NODE_ENV: "production", APP_COMMIT: "abc1234" })),
  ).toBeUndefined();
});

test("production with the deployed commit as release, scrubbed, traces sampled", () => {
  const options = sentryOptions(
    env({ SENTRY_DSN: dsn, NODE_ENV: "production", APP_COMMIT: "abc1234" }),
  );
  expect(options).toMatchObject({
    dsn,
    environment: "production",
    release: "abc1234",
    sendDefaultPii: false,
    traceLifecycle: "static",
    tracePropagationTargets: [],
  });
  expect(options?.beforeSend).toBe(scrubError);
  expect(options?.beforeBreadcrumb).toBe(scrubBreadcrumb);
  // A sampler, no fixed rate: each request and job decides on its own.
  expect(options && "tracesSampleRate" in options).toBe(false);
  expect(typeof options?.tracesSampler).toBe("function");
});

test("no prompts or outputs by default; AI_TRACE_CONTENT turns them on", () => {
  const off = sentryOptions(env({ SENTRY_DSN: dsn }));
  expect(off?.dataCollection).toMatchObject({
    genAI: { inputs: false, outputs: false },
    httpBodies: [],
    cookies: false,
    urlQueryParams: false,
    databaseQueryData: false,
  });
  expect(aiIntegrationOptions(env({}))).toEqual({
    recordInputs: false,
    recordOutputs: false,
  });
  const on = sentryOptions(env({ SENTRY_DSN: dsn, AI_TRACE_CONTENT: true }));
  expect(on?.dataCollection.genAI).toEqual({ inputs: true, outputs: true });
  expect(aiIntegrationOptions(env({ AI_TRACE_CONTENT: true }))).toEqual({
    recordInputs: true,
    recordOutputs: true,
  });
});

test("anything but production is development; no commit, no release", () => {
  for (const NODE_ENV of ["development", "test", undefined]) {
    const options = sentryOptions(env({ SENTRY_DSN: dsn, NODE_ENV }));
    expect(options?.environment).toBe("development");
    expect(options && "release" in options).toBe(false);
  }
});

const request = (url: string, name = "GET /") => ({
  name,
  attributes: {},
  normalizedRequest: { url },
});
const op = (value: string) => ({ name: "x", attributes: { "sentry.op": value } });

describe("traceSampleRate", () => {
  const rates = { ai: 1, other: 0.25 };

  test("the routes with model calls at the AI rate, health checks never", () => {
    for (const path of ["/api/notebooks/abc/chat", "/api/notebooks/abc/studio/report"]) {
      expect(traceSampleRate(request(`http://localhost${path}`), rates)).toBe(1);
    }
    expect(traceSampleRate(request("http://localhost/api/health"), rates)).toBe(0);
    expect(traceSampleRate(request("http://localhost/notebooks/abc"), rates)).toBe(0.25);
    expect(
      traceSampleRate(request("http://localhost/api/notebooks/abc/sources"), rates),
    ).toBe(0.25);
  });

  test("without a URL, the span's route or name", () => {
    expect(
      traceSampleRate(
        { name: "x", attributes: { "http.route": "/api/notebooks/[id]/chat" } },
        rates,
      ),
    ).toBe(1);
    expect(traceSampleRate({ name: "POST /api/health", attributes: {} }, rates)).toBe(0);
    expect(traceSampleRate({ name: "middleware", attributes: {} }, rates)).toBe(0.25);
  });

  test("jobs and model calls outside a request at the AI rate", () => {
    expect(traceSampleRate(op("queue.process"), rates)).toBe(1);
    expect(traceSampleRate(op("gen_ai.invoke_agent"), rates)).toBe(1);
    expect(traceSampleRate(op("http.server"), rates)).toBe(0.25);
  });
});

test("withoutQuery drops the query and the fragment", () => {
  expect(withoutQuery("https://a.example/p?code=1&state=2#x")).toBe(
    "https://a.example/p",
  );
  expect(withoutQuery("/p#x")).toBe("/p");
  expect(withoutQuery("/p")).toBe("/p");
});

// Shaped like the events onRequestError sent in the fake-ingest check (task 0.8).
function callbackEvent(): ErrorEvent {
  const url = "https://laptoplm.phil65.cloud/api/auth/callback/github?code=c0de&state=s7";
  return {
    type: undefined,
    exception: { values: [{ type: "Error", value: "boom" }] },
    request: {
      method: "GET",
      url,
      query_string: "code=c0de&state=s7",
      cookies: { "__Secure-better-auth.session_token": "secret" },
      data: { password: "x" },
      env: { REMOTE_ADDR: "203.0.113.7" },
      headers: {
        host: "laptoplm.phil65.cloud",
        "User-Agent": "Mozilla/5.0",
        accept: "*/*",
        referer: "https://github.com/login/oauth/authorize?client_id=1&state=s7",
        cookie: "__Secure-better-auth.session_token=secret",
        authorization: "Bearer t0ken",
        "x-forwarded-for": "203.0.113.7",
        "x-real-ip": "203.0.113.7",
        "x-forwarded-host": "laptoplm.phil65.cloud",
      },
    },
    user: { id: "u1", ip_address: "203.0.113.7" },
    contexts: {
      nextjs: {
        request_path: "/api/auth/callback/github?code=c0de&state=s7",
        router_path: "/api/auth/[...all]",
      },
    },
    breadcrumbs: [
      {
        category: "fetch",
        data: {
          url: "https://github.com/login/oauth/access_token?code=c0de",
          "http.query": "?code=c0de",
          "url.query": "code=[Filtered]",
          method: "POST",
        },
      },
    ],
  };
}

test("scrubEvent keeps only allowlisted headers, no query, no cookies, no IP", () => {
  const event = scrubEvent(callbackEvent());
  expect(event.request).toEqual({
    method: "GET",
    url: "https://laptoplm.phil65.cloud/api/auth/callback/github",
    headers: {
      host: "laptoplm.phil65.cloud",
      "user-agent": "Mozilla/5.0",
      accept: "*/*",
      referer: "https://github.com/login/oauth/authorize",
    },
  });
  expect(event.user).toEqual({ id: "u1" });
  expect(event.contexts?.nextjs).toEqual({
    request_path: "/api/auth/callback/github",
    router_path: "/api/auth/[...all]",
  });
  expect(event.breadcrumbs?.[0]?.data).toEqual({
    url: "https://github.com/login/oauth/access_token",
    method: "POST",
  });
  // Nothing of it is left anywhere in the event.
  const text = JSON.stringify(event);
  for (const secret of ["c0de", "s7", "secret", "t0ken", "203.0.113.7", "password"]) {
    expect(text).not.toContain(secret);
  }
});

test("scrubEvent leaves an event without a request alone", () => {
  const event: ErrorEvent = { type: undefined, message: "worker crashed" };
  expect(scrubEvent(event)).toEqual({ type: undefined, message: "worker crashed" });
});

// Shaped like a chat request's transaction with its model call and search.
function chatTransaction(): TransactionEvent {
  return {
    type: "transaction",
    transaction: "POST /api/notebooks/[id]/chat",
    request: { url: "https://laptoplm.phil65.cloud/api/notebooks/n1/chat?x=secret" },
    contexts: {
      trace: {
        trace_id: "t",
        span_id: "s",
        data: {
          "url.query": "x=secret",
          // As the SDK puts the allowed request headers on the root span (review #1).
          "http.request.header.referer": [
            "https://laptoplm.phil65.cloud/api/auth/callback/github?code=secret",
          ],
          "http.request.header.user-agent": ["Bun/1.4.5"],
          "http.request.header.accept-language": ["de-CH"],
          "http.request.header.x-forwarded-host": ["laptoplm.phil65.cloud"],
        },
      },
    },
    spans: [
      {
        span_id: "a",
        trace_id: "t",
        start_timestamp: 0,
        status: "ok",
        op: "gen_ai.invoke_agent",
        description: "invoke_agent chat",
        data: {
          "gen_ai.function_id": "chat",
          "gen_ai.request.model": "gemini-3.8-flash",
          "gen_ai.usage.input_tokens": 120,
          "gen_ai.input.messages": '[{"role":"user","content":"my diary"}]',
          "gen_ai.system_instructions": "You answer from the diary",
          "gen_ai.output.messages": '[{"role":"assistant","parts":["diary says"]}]',
          "vercel.ai.settings.context.notebookId": "n1",
        },
      },
      {
        span_id: "b",
        trace_id: "t",
        start_timestamp: 0,
        // A failed tool's span: the error's message (review #2).
        status: "Search failed for diary",
        op: "gen_ai.execute_tool",
        description: "execute_tool search",
        data: {
          "gen_ai.tool.name": "search",
          "gen_ai.tool.call.arguments": '{"query":"diary"}',
          "gen_ai.tool.call.result": "the diary's passage",
        },
      },
      {
        span_id: "c",
        trace_id: "t",
        start_timestamp: 0,
        status: "ok",
        op: "http.client",
        description: "POST https://generativelanguage.googleapis.com/v1/m?key=secret",
        data: { "url.full": "https://generativelanguage.googleapis.com/v1/m?key=secret" },
      },
    ],
  };
}

test("scrubTransaction drops the text of model calls and tools, keeps the rest", () => {
  const event = scrubTransaction(chatTransaction(), { content: false });
  const text = JSON.stringify(event);
  for (const secret of ["diary", "secret"]) expect(text).not.toContain(secret);
  expect(event.spans?.[0]?.data).toEqual({
    "gen_ai.function_id": "chat",
    "gen_ai.request.model": "gemini-3.8-flash",
    "gen_ai.usage.input_tokens": 120,
    "vercel.ai.settings.context.notebookId": "n1",
  });
  expect(event.spans?.[1]?.data).toEqual({ "gen_ai.tool.name": "search" });
  expect(event.spans?.[1]?.status).toBe("internal_error");
  expect(event.spans?.[0]?.status).toBe("ok");
  expect(event.contexts?.trace?.data).toEqual({
    "http.request.header.referer": [
      "https://laptoplm.phil65.cloud/api/auth/callback/github",
    ],
    "http.request.header.user-agent": ["Bun/1.4.5"],
  });
  expect(event.spans?.[2]?.description).toBe(
    "POST https://generativelanguage.googleapis.com/v1/m",
  );
});

test("scrubTransaction keeps the text with AI_TRACE_CONTENT, never the queries", () => {
  const event = scrubTransaction(chatTransaction(), { content: true });
  expect(event.spans?.[0]?.data?.["gen_ai.input.messages"]).toContain("my diary");
  expect(event.spans?.[1]?.data?.["gen_ai.tool.call.result"]).toBe("the diary's passage");
  expect(JSON.stringify(event)).not.toContain("secret");
});

test("scrubError drops the AI integration's tool errors, scrubs the others", () => {
  const tool: ErrorEvent = {
    type: undefined,
    exception: {
      values: [
        {
          type: "Error",
          value: "Search failed for my diary",
          mechanism: { type: "auto.ai.vercelai", handled: false },
        },
      ],
    },
  };
  expect(scrubError(tool)).toBeNull();
  const other = scrubError(callbackEvent());
  expect(other?.request?.url).toBe(
    "https://laptoplm.phil65.cloud/api/auth/callback/github",
  );
});

test("model calls are traced with a DSN and an AI sample rate above 0", () => {
  expect(tracesModelCalls(env({ SENTRY_DSN: dsn }))).toBe(true);
  expect(tracesModelCalls(env({}))).toBe(false);
  expect(
    tracesModelCalls(env({ SENTRY_DSN: dsn, SENTRY_AI_TRACES_SAMPLE_RATE: 0 })),
  ).toBe(false);
});
