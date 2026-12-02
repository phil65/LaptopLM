import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";

import { headerRules } from "./src/lib/security-headers";

const nextConfig = (phase: string): NextConfig => ({
  /* config options here */
  cacheComponents: true,
  partialPrefetching: true,
  // No `X-Powered-By: Next.js` (security review M7, OUTPUT-6).
  poweredByHeader: false,
  experimental: {
    // For a request the proxy runs on, Next copies the body as it arrives, up to this
    // much, before the route reads it, also for a forged cookie or none (a POST to a page
    // passes as a possible Server Action): 10 MB by default, so a hundred slow POSTs
    // could fill the app's memory (security review M7, AUTH-2, LIMITS-7). The bodies
    // behind the proxy are small: the chat's at most 64 KB, the studio's 16 KB, Server
    // Actions 1 MB (Next's default, refused with a 413 above it); a bit more than that
    // here, so an oversized action still gets its 413 rather than a cut-off body. The
    // upload route isn't proxied (src/proxy.ts) and caps its own stream.
    proxyClientMaxBodySize: 1024 * 1024 + 64 * 1024,
  },
  // Loaded at run time, not bundled: Bun then resolves its `bun` export, the Next.js SDK
  // with @sentry/bun's integrations (what withSentryConfig does on Bun). No
  // withSentryConfig itself: it would add loaders, source map uploads and
  // `clientTraceMetadata` (trace meta tags in every page, to join the browser's traces to
  // the server's, which sample on their own). The browser SDK needs none of it
  // (src/instrumentation-client.ts).
  serverExternalPackages: ["@sentry/nextjs"],
  // Every response: pages, route handlers, the proxy's redirects, static files; stored
  // files get a stricter policy.
  async headers() {
    return headerRules({ dev: phase === PHASE_DEVELOPMENT_SERVER });
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
});

export default nextConfig;
