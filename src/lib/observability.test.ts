import { expect, test } from "bun:test";

import type { ErrorEvent } from "@sentry/nextjs";

import {
  scrubBreadcrumb,
  scrubEvent,
  sentryOptions,
  withoutQuery,
} from "./observability";

const dsn = "http://key@rustrak:8080/3";

test("no DSN, no reporting", () => {
  expect(
    sentryOptions({ NODE_ENV: "production", APP_COMMIT: "abc1234" }),
  ).toBeUndefined();
});

test("production with the deployed commit as release, scrubbed, no tracing", () => {
  const options = sentryOptions({
    SENTRY_DSN: dsn,
    NODE_ENV: "production",
    APP_COMMIT: "abc1234",
  });
  expect(options).toMatchObject({
    dsn,
    environment: "production",
    release: "abc1234",
    sendDefaultPii: false,
  });
  expect(options?.beforeSend).toBe(scrubEvent);
  expect(options?.beforeSendTransaction).toBe(scrubEvent);
  expect(options?.beforeBreadcrumb).toBe(scrubBreadcrumb);
  expect(options && "tracesSampleRate" in options).toBe(false);
});

test("anything but production is development; no commit, no release", () => {
  for (const NODE_ENV of ["development", "test", undefined]) {
    const options = sentryOptions({ SENTRY_DSN: dsn, NODE_ENV });
    expect(options?.environment).toBe("development");
    expect(options && "release" in options).toBe(false);
  }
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
