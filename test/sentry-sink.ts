import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";

// The E2E run's stand-in for Rustrak (scripts/e2e.ts): the app's SENTRY_DSN points here,
// so the server's own events and those the browser sends through the tunnel
// (src/instrumentation.ts) arrive at /api/<project>/envelope/. The tests read what came
// in from GET /envelopes.

export interface ReceivedEnvelope {
  /** The path and query the envelope was posted to (the DSN's key is in the query). */
  url: string;
  /** The request's headers, as the tunnel forwarded them. */
  headers: Record<string, string>;
  /** The envelope: a header line, then item headers and payloads. */
  body: string;
}

export const E2E_SENTRY_KEY = "e2e";
export const E2E_SENTRY_PROJECT = "3";

export function e2eSentryDsn(port: number | string): string {
  return `http://${E2E_SENTRY_KEY}@127.0.0.1:${port}/${E2E_SENTRY_PROJECT}`;
}

export async function startSentrySink(): Promise<{
  port: number;
  dsn: string;
  close(): Promise<void>;
}> {
  const received: ReceivedEnvelope[] = [];
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/envelopes") {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(received));
      return;
    }
    if (req.method !== "POST" || !/^\/api\/\d+\/envelope\/?(\?|$)/.test(req.url ?? "")) {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers[name] = value;
      }
      // The server's SDK compresses its larger envelopes.
      const raw = Buffer.concat(chunks);
      const body = headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw;
      received.push({ url: req.url ?? "", headers, body: body.toString("utf8") });
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    dsn: e2eSentryDsn(port),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
