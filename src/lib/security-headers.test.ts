import { describe, expect, test } from "bun:test";

import { contentSecurityPolicy, headerRules, securityHeaders } from "./security-headers";

function directives(policy: string): Map<string, string[]> {
  return new Map(
    policy.split("; ").map((directive) => {
      const [name = "", ...values] = directive.split(" ");
      return [name, values];
    }),
  );
}

describe("contentSecurityPolicy", () => {
  test("production", () => {
    const policy = directives(contentSecurityPolicy({ dev: false }));
    expect(Object.fromEntries(policy)).toEqual({
      "default-src": ["'self'"],
      "script-src": ["'self'", "'unsafe-inline'"],
      "style-src": ["'self'", "'unsafe-inline'"],
      "img-src": ["'self'", "data:", "blob:"],
      "font-src": ["'self'"],
      "connect-src": ["'self'"],
      "object-src": ["'none'"],
      "base-uri": ["'self'"],
      "form-action": ["'self'"],
      "frame-ancestors": ["'none'"],
    });
  });

  test("eval only for the dev server", () => {
    expect(contentSecurityPolicy({ dev: false })).not.toContain("unsafe-eval");
    expect(directives(contentSecurityPolicy({ dev: true })).get("script-src")).toEqual([
      "'self'",
      "'unsafe-inline'",
      "'unsafe-eval'",
    ]);
  });
});

test("securityHeaders", () => {
  expect(
    Object.fromEntries(securityHeaders({ dev: false }).map((h) => [h.key, h.value])),
  ).toEqual({
    "Content-Security-Policy": contentSecurityPolicy({ dev: false }),
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Content-Type-Options": "nosniff",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Cross-Origin-Opener-Policy": "same-origin",
  });
});

describe("headerRules", () => {
  const rules = headerRules({ dev: false });

  // What Next does with them: every rule whose source matches applies, and for the same
  // key the last one wins (headers() docs, "Header Overriding Behavior").
  function headersFor(path: string): Record<string, string> {
    const result: Record<string, string> = {};
    for (const rule of rules) {
      const prefix = rule.source.replace(/\/?:path\*$/, "");
      if (path === prefix || path.startsWith(`${prefix}/`) || prefix === "") {
        for (const { key, value } of rule.headers) result[key] = value;
      }
    }
    return result;
  }

  test("pages get the app's policy", () => {
    expect(headersFor("/notebooks/abc")["Content-Security-Policy"]).toBe(
      contentSecurityPolicy({ dev: false }),
    );
  });

  // A stored file opened as a document (an SVG or HTML someone uploaded, a link to it in
  // a source) runs nothing and loads nothing, on top of the route's attachment header.
  // Studio outputs' files likewise (audio, video, slides, images made from sources).
  test.each(["/api/files/abc", "/api/studio-outputs/abc/files/0"])(
    "stored files get a sandbox that allows nothing: %s",
    (path) => {
      const headers = headersFor(path);
      expect(headers["Content-Security-Policy"]).toBe(
        "default-src 'none'; frame-ancestors 'none'; sandbox",
      );
      expect(headers["X-Content-Type-Options"]).toBe("nosniff");
      expect(headers["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");
    },
  );

  test("the file rules come after the app's", () => {
    expect(rules.slice(-2).map((rule) => rule.source)).toEqual([
      "/api/files/:path*",
      "/api/studio-outputs/:path*",
    ]);
  });
});
