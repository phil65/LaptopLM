import "server-only";

import { BodyTooLargeError, readCappedBody } from "@/lib/http/body";

// The browser's envelopes on their way to Rustrak (src/app/api/e/route.ts; the browser's
// side is src/lib/browser-observability.ts). Sentry's tunnel (`handleTunnelRequest`)
// forwards an envelope only if its DSN is ours, an exact match, so nothing reaches another
// host or project; this is what goes around it: a cap on the body, a deadline for reading
// it, and only the headers Rustrak needs. Sentry's own forwarding would pass on the
// client's IP (X-Forwarded-For, as X-Sentry-Forwarded-For), its referrer and its client
// hints, and would stream a body of any size for as long as the client takes.

// An error, a session or a page load's spans: well below Sentry's own 1 MiB per event.
// Caddy caps the path at the same size (Caddyfile.laptoplm).
export const MAX_ENVELOPE_BYTES = 1024 * 1024;
// The browser sends an envelope in one go; a body that trickles in is no report.
export const READ_TIMEOUT_MS = 10_000;

export type Forward = (request: Request, allowedDsns: string[]) => Promise<Response>;

export interface TunnelOptions {
  /** The server's SENTRY_DSN: the only one forwarded. */
  dsn: string;
  /** Sentry's forwarding with its DSN check (`handleTunnelRequest`). */
  forward: Forward;
  readTimeoutMs?: number;
}

/** The body, at most MAX_ENVELOPE_BYTES, read within the deadline. */
function readEnvelope(request: Request, timeoutMs: number): Promise<Uint8Array> {
  return readCappedBody(request, MAX_ENVELOPE_BYTES, AbortSignal.timeout(timeoutMs));
}

function plain(status: number, text: string): Response {
  return new Response(text, { status, headers: { "content-type": "text/plain" } });
}

export async function serveTunnel(
  request: Request,
  options: TunnelOptions,
): Promise<Response> {
  let body: Uint8Array;
  try {
    body = await readEnvelope(request, options.readTimeoutMs ?? READ_TIMEOUT_MS);
  } catch (error) {
    if (error instanceof BodyTooLargeError) return plain(413, "Envelope too large");
    if (error instanceof DOMException && error.name === "TimeoutError") {
      return plain(408, "Request timeout");
    }
    throw error;
  }
  if (body.byteLength === 0) return plain(400, "Empty envelope");
  // Only what Rustrak reads: the envelope's type and the browser's name (it tells the
  // browsers apart). No IP, cookie, referrer or client hints.
  const headers = new Headers({
    "content-type": "application/x-sentry-envelope",
    "content-length": String(body.byteLength),
  });
  const agent = request.headers.get("user-agent");
  if (agent) headers.set("user-agent", agent.slice(0, 512));
  const forwarded = new Request("http://localhost/", {
    method: "POST",
    headers,
    body: new Uint8Array(body),
  });
  return options.forward(forwarded, [options.dsn]);
}
