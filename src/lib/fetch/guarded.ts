import "server-only";

import { lookup as systemLookup } from "node:dns/promises";
import type { LookupOptions } from "node:dns";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { isIP } from "node:net";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

import { limitsEnv, testSiteEnv } from "@/lib/env";
import type { HeadType, SniffedType } from "@/lib/sniff";
import { SNIFF_BYTES, sniffFile, sniffHead } from "@/lib/sniff";
import { PRIVATE_ADDRESS } from "@/lib/sources/errors";

import { isPublicAddress } from "./address";

// Fetching a URL a user gave us, from a worker that sits next to internal services
// (the spec's Security section, URL fetching). Every hop's host is resolved here, all
// its addresses are checked, and the connection goes to a checked address: the socket's
// `lookup` hands out only those, so a second DNS answer (rebinding) never comes into it.
// Bun's node:http and node:https honour `lookup` (guarded.test.ts checks that both
// connect where the lookup points). node:http reads no proxy variables (HTTP_PROXY and friends; Node's
// NODE_USE_ENV_PROXY only reaches the global agent, and `agent: false` keeps it out),
// so nothing routes the request around the check.

export const MAX_REDIRECTS = 5;
export const TIMEOUT_MS = 15_000;
export const MAX_TEXT_BYTES = 10 * 1024 * 1024;

// A current Chrome's (reduced) User-Agent: some sites refuse a bare `Mozilla/5.0` or a
// library's name (the European Parliament does). Bump it now and then.
export const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Chrome/158.0.0.0 Safari/537.36";

const REQUEST_HEADERS = {
  "user-agent": USER_AGENT,
  accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf;q=0.9," +
    "image/avif,image/webp,*/*;q=0.8",
  "accept-language": "en, de",
  "accept-encoding": "gzip, deflate, br",
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type ResolvedAddress = { address: string; family: 4 | 6 };
export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

// The test seam: tests resolve names to their local server, allow its loopback address
// and trust its self-signed certificate. Production code never passes it.
export type Transport = {
  resolve: Resolver;
  // `url`: the hop it's for (the E2E site's transport allows loopback for one host and
  // port only).
  isAllowed: (address: string, url: URL) => boolean;
  timeoutMs: number;
  // PEM certificates trusted instead of the system's.
  ca?: string;
};

const systemResolve: Resolver = async (hostname) => {
  const records = await systemLookup(hostname, { all: true });
  return records.map((record) => ({
    address: record.address,
    family: record.family === 6 ? 6 : 4,
  }));
};

const PRODUCTION: Transport = {
  resolve: systemResolve,
  isAllowed: isPublicAddress,
  timeoutMs: TIMEOUT_MS,
};

// The E2E run's local web site (E2E_SITE_PORT, src/lib/env.ts; refused on the server):
// this one name goes to 127.0.0.1 at that port, nothing else changes. `.test` is reserved
// (RFC 2606): no real host has the name. A redirect from it to 127.0.0.1 or any other
// port is refused as before.
export const E2E_SITE_HOST = "site.e2e.test";

export function testSiteTransport(port: number): Transport {
  const isSite = (url: URL) =>
    url.hostname === E2E_SITE_HOST && url.port === String(port);
  return {
    ...PRODUCTION,
    resolve: (hostname) =>
      hostname === E2E_SITE_HOST
        ? Promise.resolve([{ address: "127.0.0.1", family: 4 }])
        : systemResolve(hostname),
    isAllowed: (address, url) =>
      isSite(url) ? address === "127.0.0.1" : isPublicAddress(address),
  };
}

// The production transport, or the E2E run's (scripts/e2e.ts sets the port).
function defaultTransport(): Transport {
  const port = testSiteEnv().E2E_SITE_PORT;
  return port === undefined ? PRODUCTION : testSiteTransport(port);
}

export type FetchedResource = {
  // After redirects.
  finalUrl: string;
  status: number;
  headers: Headers;
  bytes: Uint8Array;
  // From the bytes, never from Content-Type.
  type: SniffedType;
};

export type FetchFailure =
  | "invalid-url"
  | "unsupported-protocol"
  | "credentials-in-url"
  | "unresolvable"
  | "blocked-address"
  | "unreachable"
  | "broken-response"
  | "timeout"
  | "too-many-redirects"
  | "bad-redirect"
  | "http-error"
  | "too-large"
  | "unsupported-type"
  | "unsupported-encoding";

const MESSAGES: Record<FetchFailure, string> = {
  "invalid-url": "This isn't a valid web address.",
  "unsupported-protocol": "Only http and https addresses can be added.",
  "credentials-in-url": "Addresses with a user name or password can't be added.",
  unresolvable: "This site couldn't be found.",
  // Deliberately vague: which internal range it hit is nobody's business.
  "blocked-address": PRIVATE_ADDRESS,
  unreachable: "This site couldn't be reached.",
  "broken-response": "The site's response was cut off or damaged.",
  timeout: "The site took too long to answer.",
  "too-many-redirects": "This address redirects too often.",
  "bad-redirect": "This address redirects somewhere invalid.",
  "http-error": "The site answered with an error.",
  "too-large": "This file is too large.",
  "unsupported-type": "This type of content isn't supported.",
  "unsupported-encoding": "The site sent its content in an unsupported encoding.",
};

export class FetchRefused extends Error {
  constructor(
    readonly reason: FetchFailure,
    message: string = MESSAGES[reason],
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "FetchRefused";
  }
}

function parseUrl(input: string, base?: URL): URL {
  let url: URL;
  try {
    url = new URL(input, base);
  } catch {
    throw new FetchRefused(base ? "bad-redirect" : "invalid-url");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new FetchRefused("unsupported-protocol");
  }
  // Never sent, but kept in finalUrl they'd be stored and shown; and `trusted.org@evil`
  // is how a link pretends to go elsewhere.
  if (url.username !== "" || url.password !== "") {
    throw new FetchRefused("credentials-in-url");
  }
  return url;
}

/**
 * The checks guardedFetch makes before it connects anywhere, without a DNS lookup: http(s)
 * only, no user name or password, an address in the URL itself must be public. For URLs
 * a model proposes (src/lib/sources/discover.ts); guardedFetch checks them all again,
 * every hop's resolved addresses too, when the source is fetched. Throws FetchRefused.
 */
export function precheckUrl(
  input: string,
  transport: Transport = defaultTransport(),
): URL {
  const url = parseUrl(input);
  const host = hostOf(url);
  if (isIP(host) !== 0 && !transport.isAllowed(host, url)) {
    throw new FetchRefused("blocked-address");
  }
  return url;
}

// The URL parser already normalizes IPv4 in other notations (`0x7f.1`, `2130706433`)
// to dotted quads; IPv6 literals keep their brackets.
function hostOf(url: URL): string {
  return url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
}

// Starts the work only while the signal hasn't aborted, and rejects with its reason once
// it does. The work may still settle later: its rejection is caught then, not unhandled.
function abortable<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  const work = start();
  work.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

// All of a host's addresses, each checked: one blocked record refuses the host, whichever
// the connection would have picked. IPv4 first: containers often have no IPv6 route.
async function checkedAddresses(
  url: URL,
  transport: Transport,
  signal: AbortSignal,
): Promise<ResolvedAddress[]> {
  const host = hostOf(url);
  const family = isIP(host);
  let addresses: ResolvedAddress[];
  if (family === 4 || family === 6) {
    addresses = [{ address: host, family }];
  } else {
    try {
      addresses = await abortable(() => transport.resolve(host), signal);
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      throw new FetchRefused("unresolvable", undefined, undefined, { cause: error });
    }
    if (addresses.length === 0) throw new FetchRefused("unresolvable");
  }
  if (addresses.some(({ address }) => !transport.isAllowed(address, url))) {
    throw new FetchRefused("blocked-address");
  }
  return addresses.toSorted((a, b) => a.family - b.family);
}

// Hands the socket the checked addresses, whatever name it asks about. Bun 1.4.5 calls it
// with `{ hints, all: true }` for http and https and tries the addresses in order (one
// refusing the connection, the next is used); Node may pass a family, a number or nothing.
// Asynchronous like dns.lookup: the request's error listener is attached by then.
export function pinnedLookup(addresses: ResolvedAddress[]): LookupFunction {
  return ((
    _hostname: string,
    options: LookupOptions | number | undefined,
    callback: Parameters<LookupFunction>[2],
  ) => {
    const settings = typeof options === "number" ? { family: options } : (options ?? {});
    const family =
      settings.family === 4 || settings.family === "IPv4"
        ? 4
        : settings.family === 6 || settings.family === "IPv6"
          ? 6
          : 0;
    const matching = addresses.filter((entry) => family === 0 || entry.family === family);
    const first = matching[0];
    process.nextTick(() => {
      if (!first) {
        const error: NodeJS.ErrnoException = new Error(
          "No checked address of that family",
        );
        error.code = "ENOTFOUND";
        callback(error, "");
      } else if (settings.all) {
        callback(null, matching);
      } else {
        callback(null, first.address, first.family);
      }
    });
  }) as LookupFunction;
}

function request(
  url: URL,
  addresses: ResolvedAddress[],
  transport: Transport,
  signal: AbortSignal,
  post?: GuardedPost,
): Promise<IncomingMessage> {
  const host = hostOf(url);
  const secure = url.protocol === "https:";
  const body = post ? Buffer.from(post.body, "utf8") : null;
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const req = (secure ? https : http).request(
      {
        hostname: host,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method: body ? "POST" : "GET",
        headers: {
          ...REQUEST_HEADERS,
          host: url.host,
          ...(post && {
            accept: post.contentType,
            "content-type": post.contentType,
            "content-length": String(body!.byteLength),
          }),
        },
        agent: false,
        lookup: pinnedLookup(addresses),
        // The certificate is checked against the name (SNI too), not the address.
        ...(secure && {
          servername: isIP(host) ? undefined : host,
          rejectUnauthorized: true,
          ...(transport.ca !== undefined && { ca: transport.ca }),
        }),
      },
      (response) => {
        // An error on the response (a reset right after the headers) before anyone reads
        // it would be thrown as an unhandled 'error' event. The stream is destroyed by it,
        // and whatever reads it next (the pipeline in readBody) sees that.
        response.on("error", () => {});
        signal.removeEventListener("abort", onAbort);
        resolve(response);
      },
    );
    const onAbort = () => req.destroy(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    req.on("error", (error) => {
      signal.removeEventListener("abort", onAbort);
      reject(
        signal.aborted
          ? signal.reason
          : new FetchRefused("unreachable", undefined, undefined, { cause: error }),
      );
    });
    req.end(body ?? undefined);
  });
}

// zlib's streams respect backpressure: they inflate an input chunk in pieces of
// `chunkSize` and wait while their output isn't read, so a bomb's output never piles up
// past the reader, which stops at the cap.
function decoderFor(encoding: string): Transform | null {
  const chunkSize = 16 * 1024;
  switch (encoding) {
    case "identity":
      return null;
    case "gzip":
    case "x-gzip":
      return createGunzip({ chunkSize });
    case "deflate":
      return createInflate({ chunkSize });
    case "br":
      return createBrotliDecompress({ chunkSize });
    default:
      throw new FetchRefused("unsupported-encoding");
  }
}

// The first bytes of what was read, without copying the rest.
function prefix(chunks: Uint8Array[], length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    if (at >= length) break;
    const piece = chunk.subarray(0, length - at);
    bytes.set(piece, at);
    at += piece.length;
  }
  return bytes.subarray(0, at);
}

// Writes the response into the pipeline, with backpressure; an error or an early close
// (connection dropped) fails the pipeline. Not part of the pipeline itself: in Bun 1.4.5 a
// destroyed IncomingMessage doesn't always emit 'close' (a compression bomb's body that
// had all arrived unread, a stalled body), and a pipeline would wait for it forever.
function feed(response: IncomingMessage, into: Writable): void {
  const fail = (error: Error) => into.destroy(error);
  response.on("data", (chunk: Uint8Array) => {
    if (!into.write(chunk)) response.pause();
  });
  into.on("drain", () => response.resume());
  response.on("end", () => into.end());
  response.on("error", fail);
  response.on("close", () => {
    if (!response.complete)
      fail(new Error("The connection closed before the body ended"));
  });
  // Whatever happened before the listeners were attached.
  if (response.errored) fail(response.errored);
  else if (response.destroyed && !response.complete) {
    fail(new Error("The connection closed before the body ended"));
  }
}

// The cap by what the first bytes say: pages and text are small, documents and images
// may be as large as an upload. Anything else (sniffHead's null) isn't read further.
function capFor(head: HeadType, maxFileBytes: number): number {
  return head === "html" || head === "text" ? MAX_TEXT_BYTES : maxFileBytes;
}

// The body, capped twice: the bytes off the wire (a flood of compressed data that inflates
// to nothing) and the decoded bytes (a compression bomb). Until the first bytes are
// sniffed the cap is the larger of the two; then the type's.
async function readBody(
  response: IncomingMessage,
  signal: AbortSignal,
  maxFileBytes: number,
): Promise<{ bytes: Uint8Array; type: SniffedType }> {
  try {
    if (signal.aborted) throw signal.reason;
    const decoder = decoderFor(encodingOf(response));
    const header = response.headers["content-length"];
    const declared = header === undefined ? null : Number(header);
    let cap = Math.max(MAX_TEXT_BYTES, maxFileBytes);
    // Content-Length counts the wire bytes, which are capped too.
    if (declared !== null && declared > cap) throw new FetchRefused("too-large");

    const chunks: Uint8Array[] = [];
    let wire = 0;
    let size = 0;
    let head: HeadType | null = null;
    const sniff = () => {
      head = sniffHead(prefix(chunks, SNIFF_BYTES));
      if (head === null) throw new FetchRefused("unsupported-type");
      cap = capFor(head, maxFileBytes);
      if ((declared !== null && declared > cap) || wire > cap) {
        throw new FetchRefused("too-large");
      }
      return head;
    };
    const meter = new Transform({
      transform(chunk: Uint8Array, _encoding, done) {
        wire += chunk.length;
        if (wire > cap) done(new FetchRefused("too-large"));
        else done(null, chunk);
      },
    });
    const sink = new Writable({
      write(chunk: Uint8Array, _encoding, done) {
        try {
          chunks.push(chunk);
          size += chunk.length;
          if (head === null && size >= SNIFF_BYTES) sniff();
          if (size > cap) throw new FetchRefused("too-large");
          done();
        } catch (error) {
          done(error as Error);
        }
      },
    });
    try {
      // The pipeline tears every stage down when one fails or the signal aborts (the
      // timeout included); the response, which feeds it, is destroyed in `finally`.
      const done = decoder
        ? pipeline(meter, decoder, sink, { signal })
        : pipeline(meter, sink, { signal });
      feed(response, meter);
      await done;
    } catch (error) {
      if (error instanceof FetchRefused) throw error;
      if (signal.aborted) throw signal.reason;
      throw new FetchRefused("broken-response", undefined, undefined, { cause: error });
    }
    // A connection that ended early without an error: cut off all the same.
    if (!response.complete || (declared !== null && wire !== declared)) {
      throw new FetchRefused("broken-response");
    }
    const type = head ?? sniff();
    const bytes = Buffer.concat(chunks, size);
    if (type !== "zip") return { bytes, type };
    // Only Word and PowerPoint, plainly built and not a zip bomb.
    const office = await sniffFile(bytes);
    if (!office.ok) throw new FetchRefused("unsupported-type", office.message);
    return { bytes, type: office.type };
  } finally {
    response.destroy();
  }
}

function encodingOf(response: IncomingMessage): string {
  return (response.headers["content-encoding"] ?? "").trim().toLowerCase() || "identity";
}

function toHeaders(raw: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  return headers;
}

// A POST of our own making (an API call, YouTube's player: src/lib/ingest/extract/
// youtube.ts): the body is ours, never the user's, and it goes only to the URL given.
export type GuardedPost = { body: string; contentType: string };

export type GuardedFetchOptions = {
  // Cancels the fetch (a job that was cancelled or lost its lease); it rejects with the
  // signal's reason.
  signal?: AbortSignal;
  // A POST instead of a GET. It follows no redirect: a 307 would send the body on to
  // wherever the answer points, a 303 turn it into a GET of somewhere else.
  post?: GuardedPost;
  // No redirect followed (a refusal instead): for a URL that must be answered where it
  // is (a YouTube caption track, src/lib/ingest/extract/youtube.ts).
  noRedirects?: boolean;
};

// GETs (or POSTs to) a URL given by a user: http(s) only, public addresses only (every hop), at most
// MAX_REDIRECTS redirects, TIMEOUT_MS for everything (redirects and body included), the
// size cap by the sniffed type. Refusals are FetchRefused, with a message for the user.
export async function guardedFetch(
  input: string,
  options: GuardedFetchOptions = {},
  transport: Transport = defaultTransport(),
): Promise<FetchedResource> {
  let url = parseUrl(input);
  const maxFileBytes = limitsEnv().MAX_UPLOAD_MB * 1024 * 1024;

  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(
    () => controller.abort(new FetchRefused("timeout")),
    transport.timeoutMs,
  );
  const forward = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) forward();
  options.signal?.addEventListener("abort", forward, { once: true });

  try {
    for (let redirects = 0; ; redirects++) {
      // oxlint-disable-next-line no-await-in-loop -- each hop depends on the one before
      const addresses = await checkedAddresses(url, transport, signal);
      // oxlint-disable-next-line no-await-in-loop -- as above
      const response = await request(url, addresses, transport, signal, options.post);
      const status = response.statusCode ?? 0;

      if (REDIRECT_STATUSES.has(status)) {
        response.destroy();
        if (options.post || options.noRedirects) throw new FetchRefused("bad-redirect");
        const location = response.headers.location;
        if (!location) throw new FetchRefused("bad-redirect");
        if (redirects === MAX_REDIRECTS) throw new FetchRefused("too-many-redirects");
        url = parseUrl(location, url);
        continue;
      }
      if (status < 200 || status > 299) {
        response.destroy();
        throw new FetchRefused(
          "http-error",
          `The site answered with an error (HTTP ${status}).`,
          status,
        );
      }
      // oxlint-disable-next-line no-await-in-loop -- the last hop: the loop ends here
      const { bytes, type } = await readBody(response, signal, maxFileBytes);
      return {
        finalUrl: url.href,
        status,
        headers: toHeaders(response.headers),
        bytes,
        type,
      };
    }
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", forward);
  }
}
