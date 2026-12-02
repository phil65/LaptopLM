import { describe, expect, test } from "bun:test";

import type { Event } from "@sentry/nextjs";

import {
  browserSentryOptions,
  browserTracesSampleRate,
  scrubBrowserBreadcrumb,
  scrubBrowserEvent,
  scrubBrowserTransaction,
  TUNNEL_PATH,
} from "./browser-observability";

const DSN = "http://key@rustrak:8080/3";

describe("browserSentryOptions", () => {
  test("off without a DSN", () => {
    expect(
      browserSentryOptions({
        dsn: undefined,
        release: "abc1234",
        tracesSampleRate: undefined,
        production: true,
      }),
    ).toBeUndefined();
    expect(
      browserSentryOptions({
        dsn: "",
        release: undefined,
        tracesSampleRate: undefined,
        production: true,
      }),
    ).toBeUndefined();
  });

  test("through the tunnel, without user data, as the server names release and environment", () => {
    const options = browserSentryOptions({
      dsn: DSN,
      release: "abc1234",
      tracesSampleRate: undefined,
      production: true,
    })!;
    expect(options.dsn).toBe(DSN);
    expect(options.tunnel).toEqual({ path: TUNNEL_PATH });
    expect(options.environment).toBe("production");
    expect(options.release).toBe("abc1234");
    expect(options.tracesSampleRate).toBe(1);
    expect(options.tracePropagationTargets).toEqual([]);
    expect(options.dataCollection).toEqual({
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
    });
    // No replay among the integrations (none are added).
    expect(options.integrations).toBeUndefined();
  });

  test("no release without a commit; development outside production builds", () => {
    const options = browserSentryOptions({
      dsn: DSN,
      release: "",
      tracesSampleRate: "0.2",
      production: false,
    })!;
    expect("release" in options).toBe(false);
    expect(options.environment).toBe("development");
    expect(options.tracesSampleRate).toBe(0.2);
  });
});

describe("browserTracesSampleRate", () => {
  test("every trace by default, a share when set, the default for nonsense", () => {
    expect(browserTracesSampleRate(undefined)).toBe(1);
    expect(browserTracesSampleRate("")).toBe(1);
    expect(browserTracesSampleRate("0")).toBe(0);
    expect(browserTracesSampleRate("0.05")).toBe(0.05);
    expect(browserTracesSampleRate("1")).toBe(1);
    expect(browserTracesSampleRate("2")).toBe(1);
    expect(browserTracesSampleRate("-1")).toBe(1);
    expect(browserTracesSampleRate("half")).toBe(1);
  });
});

describe("scrubBrowserEvent", () => {
  test("drops the user, cookies, bodies, queries and every header but the browser's name", () => {
    const event: Event = {
      user: { id: "u1", ip_address: "1.2.3.4" },
      transaction: "/notebooks/n1?tab=chat",
      request: {
        url: "https://laptoplm.example/sign-in?code=SECRET#frag",
        query_string: "code=SECRET",
        cookies: { session: "s" },
        data: "body",
        headers: {
          "User-Agent": "Chrome",
          Referer: "https://elsewhere.example/?token=SECRET",
        },
      },
      breadcrumbs: [
        { category: "console", message: "a source's text" },
        { category: "fetch", data: { url: "/api/search?q=SECRET", method: "GET" } },
      ],
    };
    const scrubbed = scrubBrowserEvent(event);
    expect(scrubbed.user).toBeUndefined();
    expect(scrubbed.transaction).toBe("/notebooks/n1");
    expect(scrubbed.request).toEqual({
      url: "https://laptoplm.example/sign-in",
      headers: { "User-Agent": "Chrome" },
    });
    expect(scrubbed.breadcrumbs).toEqual([
      { category: "fetch", data: { url: "/api/search", method: "GET" } },
    ]);
    expect(JSON.stringify(scrubbed)).not.toContain("SECRET");
  });

  test("no headers left when there is no user agent", () => {
    const event: Event = { request: { headers: { Referer: "x" } } };
    const scrubbed = scrubBrowserEvent(event);
    expect(scrubbed.request?.headers).toEqual({});
  });
});

describe("scrubBrowserBreadcrumb", () => {
  test("drops console messages", () => {
    expect(scrubBrowserBreadcrumb({ category: "console", message: "x" })).toBeNull();
  });

  test("navigations and requests without their queries", () => {
    expect(
      scrubBrowserBreadcrumb({
        category: "navigation",
        data: { from: "/sign-in?code=SECRET", to: "/notebooks/n1#x" },
      }),
    ).toEqual({
      category: "navigation",
      data: { from: "/sign-in", to: "/notebooks/n1" },
    });
    expect(
      scrubBrowserBreadcrumb({
        category: "xhr",
        data: { url: "/api/x?y=SECRET", "http.query": "?y=SECRET", "url.fragment": "f" },
      }),
    ).toEqual({ category: "xhr", data: { url: "/api/x" } });
    expect(scrubBrowserBreadcrumb({ category: "ui.click", message: "button" })).toEqual({
      category: "ui.click",
      message: "button",
    });
  });
});

describe("scrubBrowserTransaction", () => {
  test("span URLs and descriptions without their queries", () => {
    const scrubbed = scrubBrowserTransaction({
      type: "transaction",
      transaction: "/notebooks/n1",
      contexts: {
        trace: {
          trace_id: "t",
          span_id: "s",
          data: {
            "url.full": "https://h/notebooks/n1?x=SECRET",
            "url.query": "x=SECRET",
          },
        },
      },
      spans: [
        {
          span_id: "a",
          trace_id: "t",
          start_timestamp: 0,
          op: "http.client",
          status: "ok",
          description: "GET /api/search?q=SECRET",
          data: { url: "/api/search?q=SECRET", "http.query": "q=SECRET" },
        },
        {
          span_id: "b",
          trace_id: "t",
          start_timestamp: 0,
          op: "resource.script",
          status: "ok",
          data: {},
          description: "/_next/static/chunks/a.js?v=1",
        },
      ],
    });
    expect(scrubbed.contexts?.trace?.data).toEqual({
      "url.full": "https://h/notebooks/n1",
    });
    expect(scrubbed.spans?.[0]?.description).toBe("GET /api/search");
    expect(scrubbed.spans?.[0]?.data).toEqual({ url: "/api/search" });
    expect(scrubbed.spans?.[1]?.description).toBe("/_next/static/chunks/a.js");
    expect(JSON.stringify(scrubbed)).not.toContain("SECRET");
  });
});
