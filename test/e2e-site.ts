import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

// The E2E run's stand-in for the web (scripts/e2e.ts): the mock web search proposes its
// pages (src/lib/ai/mock.ts), and the worker's guarded fetch reaches it under
// E2E_SITE_HOST (src/lib/fetch/guarded.ts), so those sources ingest. Each page has its
// own text: the same text twice would be refused as a duplicate source.

function page(n: string): string {
  const paragraphs = Array.from(
    { length: 6 },
    (_paragraph, index) =>
      `<p>Discovered page ${n}, paragraph ${index + 1}: city blocks with trees and light ` +
      `roofs stay cooler on summer afternoons than blocks of asphalt and dark tiles, ` +
      `and the difference grows after sunset.</p>`,
  ).join("\n");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Discovered page ${n}</title></head><body><main><article>
<h1>Discovered page ${n}</h1>
${paragraphs}
</article></main></body></html>`;
}

export async function startE2eSite(): Promise<{ port: number; close(): Promise<void> }> {
  const server = createServer((req, res) => {
    const match = /^\/discover\/(\d+)$/.exec(req.url ?? "");
    if (req.method !== "GET" || !match) {
      res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return;
    }
    res
      .writeHead(200, { "content-type": "text/html; charset=utf-8" })
      .end(page(match[1]!));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
