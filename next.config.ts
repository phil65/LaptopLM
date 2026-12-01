import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";

import { securityHeaders } from "./src/lib/security-headers";

const nextConfig = (phase: string): NextConfig => ({
  /* config options here */
  cacheComponents: true,
  partialPrefetching: true,
  // Loaded at run time, not bundled: Bun then resolves its `bun` export, the Next.js SDK
  // with @sentry/bun's integrations (what withSentryConfig does on Bun). No
  // withSentryConfig itself: it would add loaders and `clientTraceMetadata`, whose meta
  // tags put the DSN's key in every page, all for a browser SDK we don't have
  // (src/instrumentation.ts reports server errors only).
  serverExternalPackages: ["@sentry/nextjs"],
  // Every response: pages, route handlers, the proxy's redirects, static files.
  async headers() {
    const headers = securityHeaders({ dev: phase === PHASE_DEVELOPMENT_SERVER });
    return [{ source: "/:path*", headers }];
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
