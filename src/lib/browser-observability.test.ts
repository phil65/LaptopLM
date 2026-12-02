import { describe, expect, test } from "bun:test";

import type { Event } from "@sentry/nextjs";

import {
  browserSentryOptions,
  browserTracesSampleRate,
  scrubBrowserBreadcrumb,
  scrubBrowserEvent,
  scrubBrowserSpan,
  maskSelector,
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
    expect(options.beforeSendSpan).toBe(scrubBrowserSpan);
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
      extra: { arguments: [{ target: '[HTMLElement: a[title="SECRET"]]' }] },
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
    expect(scrubbed.extra).toEqual({
      arguments: [{ target: "[HTMLElement: a[title]]" }],
    });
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

  test("clicks without the titles in their selectors", () => {
    expect(
      scrubBrowserBreadcrumb({
        category: "ui.click",
        message: 'li > button[aria-label="Actions for My diary"]',
      }),
    ).toEqual({ category: "ui.click", message: "li > button[aria-label]" });
  });
});

describe("maskSelector", () => {
  test("keeps tags, classes and attribute names, drops attribute values", () => {
    expect(
      maskSelector(
        'div.list > button.chip[aria-label="Citation 1: Q4 Layoff Plan.pdf"][type="button"]',
      ),
    ).toBe("div.list > button.chip[aria-label][type]");
    expect(maskSelector('img[alt="a [b] c"][title="x"]')).toBe("img[alt][title]");
    expect(maskSelector("plain text")).toBe("plain text");
  });
});

function span(name: string, attributes: Record<string, unknown>) {
  return {
    trace_id: "t",
    span_id: "s",
    name,
    start_timestamp: 0,
    status: "ok" as const,
    is_segment: false,
    attributes,
  };
}

describe("scrubBrowserSpan", () => {
  test("URLs without queries, query attributes gone", () => {
    const scrubbed = scrubBrowserSpan(
      span("GET /api/search?q=SECRET", {
        "url.full": "https://h/api/search?q=SECRET",
        "url.query": "q=SECRET",
        "http.fragment": "x",
        "code.filepath": "https://h/sign-in?code=SECRET",
        "server.address": "h",
        "http.response.status_code": 200,
      }),
    );
    expect(scrubbed.name).toBe("GET /api/search");
    expect(scrubbed.attributes).toEqual({
      "url.full": "https://h/api/search",
      "code.filepath": "https://h/sign-in",
      "server.address": "h",
      "http.response.status_code": 200,
    });
    expect(JSON.stringify(scrubbed)).not.toContain("SECRET");
  });

  test("Web Vitals' elements and interaction names without attribute values", () => {
    const scrubbed = scrubBrowserSpan(
      span('body > button[aria-label="Use Medical notes.pdf"]', {
        "lcp.element": 'img[alt="Medical notes"]',
        "browser.web_vital.cls.source.1": 'div[title="Medical notes"]',
        "browser.web_vital.inp.target": 'button[aria-label="Use Medical notes.pdf"]',
        list: ['a[title="Medical"]', 3],
      }),
    );
    expect(scrubbed.name).toBe("body > button[aria-label]");
    expect(scrubbed.attributes).toEqual({
      "lcp.element": "img[alt]",
      "browser.web_vital.cls.source.1": "div[title]",
      "browser.web_vital.inp.target": "button[aria-label]",
      list: ["a[title]", 3],
    });
  });
});
