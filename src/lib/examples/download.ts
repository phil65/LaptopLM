import "server-only";

// The example notebooks' PDFs, downloaded by the seed (scripts/seed-examples.ts), which the
// owner runs in the worker's container.

export type DownloadOptions = {
  // Seams for tests.
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  maxBytes?: number;
};

// Some EU sites answer a bare client with a bot check or a 403 (the research notes say
// which); a browser's headers get the PDF.
const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) " +
    "Chrome/142.0.0.0 Safari/537.36",
  Accept: "application/pdf,text/html;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-GB,en;q=0.9,de;q=0.8",
};
export const MAX_PDF_BYTES = 200 * 1024 * 1024;
const MAX_REDIRECTS = 5;

// The definitions' URLs are fixed, but the sites behind them aren't ours: redirects are
// followed only to https (never to a name on the worker's networks, like
// http://docler:9090), and the body is counted while it streams (security review INPUT-6).
export async function download(
  url: string,
  { fetch: get = fetch, maxBytes = MAX_PDF_BYTES }: DownloadOptions = {},
): Promise<Uint8Array> {
  let target = new URL(url);
  let response: Response | undefined;
  const signal = AbortSignal.timeout(120_000);
  for (let hop = 0; ; hop++) {
    if (target.protocol !== "https:") throw new Error(`not https: ${target.href}`);
    // oxlint-disable-next-line no-await-in-loop -- one redirect after another
    response = await get(target, {
      headers: BROWSER_HEADERS,
      redirect: "manual",
      signal,
    });
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || location === null) break;
    // oxlint-disable-next-line no-await-in-loop -- the redirect's own body is not wanted
    await response.body?.cancel();
    if (hop === MAX_REDIRECTS) throw new Error("too many redirects");
    target = new URL(location, target);
  }
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (!response.ok || declared > maxBytes) {
    await response.body?.cancel();
    throw new Error(
      response.ok ? `too large (${declared} bytes)` : `HTTP ${response.status}`,
    );
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error(`too large (over ${maxBytes} bytes)`);
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(Buffer.concat(chunks));
  // A challenge page comes with 200 too.
  if (new TextDecoder().decode(bytes.subarray(0, 5)) !== "%PDF-") {
    throw new Error("not a PDF (a bot check?)");
  }
  return bytes;
}
