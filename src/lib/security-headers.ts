// The security headers on every response (next.config.ts `headers()`). Not
// `server-only`: next.config.ts loads this in plain Node, where the marker throws; it
// holds no secrets.
//
// Scripts: 'self' plus 'unsafe-inline', no nonce. Next.js applies a nonce only while
// rendering a request, and its CSP guide says "Partial Prerendering (PPR) is
// incompatible with nonce-based CSP since static shell scripts won't have access to the
// nonce". Our pages are Cache Components static shells (prerendered at build time):
// their inline scripts (next-themes' theme script, React's reveal functions for
// Suspense boundaries, Turbopack's chunk list) carry no nonce, so a nonce policy would
// block them, and with them every streamed-in boundary. Nonces would mean rendering
// every page per request, giving up the shells. Hashes don't fit either: the streamed
// RSC payload (`self.__next_f.push(…)`) is inline script whose text changes per request.
//
// What the policy still enforces with inline scripts allowed: scripts only from our own
// origin, no images, fetches, frames, fonts or plugins from elsewhere (the exfiltration
// path through Markdown images: `img-src`, `connect-src`), no framing of our pages, no
// <base> or form posts elsewhere: exfiltration without script. An injected script would
// get past it (it could navigate away with data, `location.href = …`, which no directive
// covers), so script injection itself is stopped before the browser: React escapes
// text, the Markdown renderer emits no raw HTML, and lint bans the HTML sinks
// (`dangerouslySetInnerHTML`, `innerHTML`, …).
//
// Styles: 'unsafe-inline' too. Sonner inserts its stylesheet as a <style> element when it
// loads, React renders `style` props as attributes on the server (Sonner's toaster,
// GFM table alignment), and Radix positions popovers with inline styles; a style nonce
// has the same static-shell problem as a script nonce.

export type HeaderEntry = { key: string; value: string };
export type HeaderRule = { source: string; headers: HeaderEntry[] };

export function contentSecurityPolicy({ dev }: { dev: boolean }): string {
  const directives: Record<string, string[]> = {
    "default-src": ["'self'"],
    // React uses eval in development only (rebuilding server error stacks in the
    // browser); production needs none.
    "script-src": ["'self'", "'unsafe-inline'", ...(dev ? ["'unsafe-eval'"] : [])],
    "style-src": ["'self'", "'unsafe-inline'"],
    // data: and blob: for images the app makes itself (object URLs, inline SVG);
    // untrusted Markdown gets neither (src/components/markdown.tsx).
    "img-src": ["'self'", "data:", "blob:"],
    "font-src": ["'self'"],
    // Same-origin WebSockets too (the dev server's HMR): CSP 3 matches ws: and wss: of
    // our own host with 'self'.
    "connect-src": ["'self'"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    // GitHub sign-in leaves through `location.href` after a fetch, not a form post, so
    // github.com isn't needed here.
    "form-action": ["'self'"],
    "frame-ancestors": ["'none'"],
  };
  return Object.entries(directives)
    .map(([name, values]) => `${name} ${values.join(" ")}`)
    .join("; ");
}

export function securityHeaders({ dev }: { dev: boolean }): HeaderEntry[] {
  return [
    { key: "Content-Security-Policy", value: contentSecurityPolicy({ dev }) },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
    // A page that opens ours (or that ours opens) gets no handle on it. Free here: GitHub
    // sign-in is a full-page redirect, not a popup (security review M7, OUTPUT-6).
    { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  ];
}

// A stored file opened as a document (a link to it in a source, an SVG or HTML someone
// uploaded): no script, no requests, a unique origin, not framed. The files route sends
// them as attachments with nosniff already; this holds if a browser renders one anyway.
// Replaces the app's policy rather than adding to it: a second CSP header could only
// restrict further, but Next sends one value per key.
export const FILE_POLICY = "default-src 'none'; frame-ancestors 'none'; sandbox";

// The routes that serve stored files: uploads, and what studio outputs made (audio, video,
// slides, images; src/lib/studio-outputs/files.ts). All of /api/studio-outputs: the policy
// is harmless on its JSON, and a narrower pattern could miss a file route added later.
export const FILE_ROUTES = ["/api/files/:path*", "/api/studio-outputs/:path*"];

// For next.config.ts `headers()`. Next applies every rule whose source matches, and for
// the same key the last one wins: the file rules come last.
export function headerRules({ dev }: { dev: boolean }): HeaderRule[] {
  return [
    { source: "/:path*", headers: securityHeaders({ dev }) },
    ...FILE_ROUTES.map((source) => ({
      source,
      headers: [
        { key: "Content-Security-Policy", value: FILE_POLICY },
        { key: "X-Content-Type-Options", value: "nosniff" },
      ],
    })),
  ];
}
