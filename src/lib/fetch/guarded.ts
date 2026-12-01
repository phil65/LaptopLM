import "server-only";

import { lookup as systemLookup } from "node:dns/promises";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { isIP } from "node:net";
import type { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

import { limitsEnv } from "@/lib/env";
import type { HeadType, SniffedType } from "@/lib/sniff";
import { SNIFF_BYTES, sniffFile, sniffHead } from "@/lib/sniff";

import { isPublicAddress } from "./address";

// Fetching a URL a user gave us, from a worker that sits next to internal services
// (the spec's Security section, URL fetching). Every hop's host is resolved here, all
// its addresses are checked, and the connection goes to a checked address: the socket's
// `lookup` hands out only those, so a second DNS answer (rebinding) never comes into it.
// Bun's node:http honours `lookup` (guarded.test.ts checks that it connects where the
// lookup points). node:http reads no proxy variables (HTTP_PROXY and friends; Node's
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

// The test seam: tests resolve names to their local server and allow its loopback
// address. Production code never passes it.
export type Transport = {
  resolve: Resolver;
  isAllowed: (address: string) => boolean;
  timeoutMs: number;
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
  unresolvable: "This site couldn't be found.",
  // Deliberately vague: which internal range it hit is nobody's business.
  "blocked-address": "This address can't be fetched.",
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
  return url;
}

// The URL parser already normalizes IPv4 in other notations (`0x7f.1`, `2130706433`)
// to dotted quads; IPv6 literals keep their brackets.
function hostOf(url: URL): string {
  return url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
}

// Rejects with the signal's reason once it aborts.
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

// All of a host's addresses, each checked: one blocked record refuses the host, whichever
// the connection would have picked. IPv4 first: containers often have no IPv6 route.
async function checkedAddresses(
  host: string,
  transport: Transport,
  signal: AbortSignal,
): Promise<ResolvedAddress[]> {
  const family = isIP(host);
  let addresses: ResolvedAddress[];
  if (family === 4 || family === 6) {
    addresses = [{ address: host, family }];
  } else {
    try {
      addresses = await abortable(transport.resolve(host), signal);
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      throw new FetchRefused("unresolvable", undefined, undefined, { cause: error });
    }
    if (addresses.length === 0) throw new FetchRefused("unresolvable");
  }
  if (addresses.some(({ address }) => !transport.isAllowed(address))) {
    throw new FetchRefused("blocked-address");
  }
  return addresses.toSorted((a, b) => a.family - b.family);
}

// Hands the socket the checked addresses, whatever name it asks about.
function pinnedLookup(addresses: ResolvedAddress[]): LookupFunction {
  return (_hostname, options, callback) => {
    const family = options.family === 4 || options.family === 6 ? options.family : 0;
    const matching = addresses.filter((entry) => family === 0 || entry.family === family);
    const first = matching[0];
    if (!first) {
      const error: NodeJS.ErrnoException = new Error("No checked address of that family");
      error.code = "ENOTFOUND";
      callback(error, "");
    } else if (options.all) {
      callback(null, matching);
    } else {
      callback(null, first.address, first.family);
    }
  };
}

function request(
  url: URL,
  addresses: ResolvedAddress[],
  signal: AbortSignal,
): Promise<IncomingMessage> {
  const host = hostOf(url);
  const secure = url.protocol === "https:";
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
        method: "GET",
        headers: { ...REQUEST_HEADERS, host: url.host },
        agent: false,
        lookup: pinnedLookup(addresses),
        // The certificate is checked against the name (SNI too), not the address.
        ...(secure && {
          servername: isIP(host) ? undefined : host,
          rejectUnauthorized: true,
        }),
      },
      (response) => {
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
    req.end();
  });
}

function encodingOf(response: IncomingMessage): string {
  return (response.headers["content-encoding"] ?? "").trim().toLowerCase() || "identity";
}

function decoded(response: IncomingMessage): Readable {
  const encoding = encodingOf(response);
  const decoder =
    encoding === "gzip" || encoding === "x-gzip"
      ? createGunzip()
      : encoding === "deflate"
        ? createInflate()
        : encoding === "br"
          ? createBrotliDecompress()
          : null;
  if (decoder === null) {
    if (encoding === "identity") return response;
    throw new FetchRefused("unsupported-encoding");
  }
  response.on("error", (error) => decoder.destroy(error));
  return response.pipe(decoder);
}

function concat(chunks: Uint8Array[], size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}

// The cap by what the first bytes say: pages and text are small, documents and images
// may be as large as an upload. Anything else (sniffHead's null) isn't read further.
function capFor(head: HeadType, maxFileBytes: number): number {
  return head === "html" || head === "text" ? MAX_TEXT_BYTES : maxFileBytes;
}

async function readBody(
  response: IncomingMessage,
  signal: AbortSignal,
  maxFileBytes: number,
): Promise<{ bytes: Uint8Array; type: SniffedType }> {
  const onAbort = () => response.destroy(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal.aborted) throw signal.reason;
    // Content-Length counts the encoded bytes, a lower bound for what comes out; a claim
    // over the cap is refused before reading on.
    const identity = encodingOf(response) === "identity";
    const declared = Number(response.headers["content-length"]);
    const claims = (cap: number) =>
      identity && Number.isFinite(declared) && declared > cap;
    if (claims(Math.max(MAX_TEXT_BYTES, maxFileBytes)))
      throw new FetchRefused("too-large");

    const body = decoded(response);
    const chunks: Uint8Array[] = [];
    let size = 0;
    let sniffed: { head: HeadType; cap: number } | null = null;
    const sniff = () => {
      const head = sniffHead(concat(chunks, size).subarray(0, SNIFF_BYTES));
      if (head === null) throw new FetchRefused("unsupported-type");
      const cap = capFor(head, maxFileBytes);
      if (claims(cap)) throw new FetchRefused("too-large");
      return { head, cap };
    };
    try {
      for await (const chunk of body as AsyncIterable<Uint8Array>) {
        chunks.push(chunk);
        size += chunk.length;
        if (sniffed === null && size >= SNIFF_BYTES) sniffed = sniff();
        if (sniffed !== null && size > sniffed.cap) throw new FetchRefused("too-large");
      }
    } catch (error) {
      if (error instanceof FetchRefused) throw error;
      if (signal.aborted) throw signal.reason;
      throw new FetchRefused("broken-response", undefined, undefined, { cause: error });
    }
    const { head } = sniffed ?? sniff();
    const bytes = concat(chunks, size);
    if (head !== "zip") return { bytes, type: head };
    // Only Word and PowerPoint, plainly built and not a zip bomb.
    const office = await sniffFile(bytes);
    if (!office.ok) throw new FetchRefused("unsupported-type", office.message);
    return { bytes, type: office.type };
  } finally {
    signal.removeEventListener("abort", onAbort);
    response.destroy();
  }
}

function toHeaders(raw: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  return headers;
}

export type GuardedFetchOptions = {
  // Cancels the fetch (a job that was cancelled or lost its lease); it rejects with the
  // signal's reason.
  signal?: AbortSignal;
};

// GETs a URL given by a user: http(s) only, public addresses only (every hop), at most
// MAX_REDIRECTS redirects, TIMEOUT_MS for everything (redirects and body included), the
// size cap by the sniffed type. Refusals are FetchRefused, with a message for the user.
export async function guardedFetch(
  input: string,
  options: GuardedFetchOptions = {},
  transport: Transport = PRODUCTION,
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
      const addresses = await checkedAddresses(hostOf(url), transport, signal);
      // oxlint-disable-next-line no-await-in-loop -- as above
      const response = await request(url, addresses, signal);
      const status = response.statusCode ?? 0;

      if (REDIRECT_STATUSES.has(status)) {
        response.destroy();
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
