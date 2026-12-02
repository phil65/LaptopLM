import { requireSameOrigin } from "@/lib/auth/session";
import { observabilityEnv } from "@/lib/env";
import { serveTunnel } from "@/lib/sentry-tunnel";

// The browser's Sentry envelopes (errors, sessions, Web Vitals; TUNNEL_PATH in
// src/lib/browser-observability.ts), forwarded to Rustrak, which browsers can't reach.
// Public: signed-out pages report too (the proxy lets it through, src/proxy.ts). The
// server's SDK knows the path (serveTunnelIntegration with `intercept: false`,
// src/instrumentation.ts), so these requests get no span or session of their own.

// What the browser SDK reads from Rustrak's answer (its rate limits); the rest describes
// the connection to Rustrak.
const ANSWER_HEADERS = ["content-type", "retry-after", "x-sentry-rate-limits"];

export async function POST(request: Request): Promise<Response> {
  const refused = requireSameOrigin(request);
  if (refused) return refused;
  const dsn = observabilityEnv().SENTRY_DSN;
  if (!dsn) return new Response(null, { status: 404 });
  const Sentry = await import("@sentry/nextjs");
  const answer = await serveTunnel(request, {
    dsn,
    forward: (envelope, allowedDsns) =>
      Sentry.handleTunnelRequest(envelope, { allowedDsns }),
  });
  const headers = new Headers();
  for (const name of ANSWER_HEADERS) {
    const value = answer.headers.get(name);
    if (value) headers.set(name, value);
  }
  return new Response(answer.body, { status: answer.status, headers });
}
